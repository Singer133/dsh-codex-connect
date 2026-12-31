/** Same-origin routes for exact GPT Image output bytes and conversation thumbnails. */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { OpenAICodexTrustedOriginsStore } from './trusted-origins.ts'
import { trustedRequestDecision } from './auth-routes.ts'
import { harnessHttpRejection } from './http-auth.ts'
import {
  OPENAI_CODEX_IMAGE_ASSET_ID_PATTERN,
  OPENAI_CODEX_IMAGE_ATTACHMENT_ID_PATTERN,
  OPENAI_CODEX_ORIGINAL_IMAGE_PATH,
  OPENAI_CODEX_THUMBNAIL_IMAGE_PATH,
} from './image-assets-contract.ts'
import type { ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type { OpenAICodexImageAssetStore } from './image-assets.ts'
import { inheritedImageOriginal, sessionImageInventory } from './image-history.ts'

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

function query(req: IncomingMessage): { sessionId: string; assetId: string } | undefined {
  if (typeof req.url !== 'string') return undefined
  try {
    const parsed = new URL(req.url, 'http://dsh.invalid')
    const sessionIds = parsed.searchParams.getAll('sessionId')
    const assetIds = parsed.searchParams.getAll('assetId')
    const sessionId = sessionIds[0]
    const assetId = assetIds[0]
    if (sessionIds.length !== 1 || assetIds.length !== 1
      || sessionId === undefined || sessionId.length < 1 || sessionId.length > 512
      || assetId === undefined || !OPENAI_CODEX_IMAGE_ASSET_ID_PATTERN.test(assetId)) return undefined
    return { sessionId, assetId }
  } catch {
    return undefined
  }
}

function thumbnailQuery(req: IncomingMessage): { sessionId: string; attachmentId: string } | undefined {
  if (typeof req.url !== 'string') return undefined
  try {
    const parsed = new URL(req.url, 'http://dsh.invalid')
    const sessionIds = parsed.searchParams.getAll('sessionId')
    const attachmentIds = parsed.searchParams.getAll('attachmentId')
    const sessionId = sessionIds[0]
    const attachmentId = attachmentIds[0]
    if (sessionIds.length !== 1 || attachmentIds.length !== 1
      || sessionId === undefined || sessionId.length < 1 || sessionId.length > 512
      || attachmentId === undefined || !OPENAI_CODEX_IMAGE_ATTACHMENT_ID_PATTERN.test(attachmentId)) return undefined
    return { sessionId, attachmentId }
  } catch {
    return undefined
  }
}

/** Conversation-size projection target; the Host caches the derived bytes by attachment and target. */
const THUMBNAIL_TARGET = {
  width: 640,
  height: 640,
  // 0.2-era Hosts read maxBytes; current Hosts read the hard and preferred budgets below.
  maxBytes: 160 * 1024,
  maxImageBytes: 512 * 1024,
  imageTargetBytes: 160 * 1024,
} as const satisfies ImageRequestTarget & Record<'maxBytes', number> & Record<'maxImageBytes' | 'imageTargetBytes', number>

/** Register a history-safe route even while new image generation is disabled. */
export function registerOpenAICodexOriginalImageRoute(
  ctx: Context,
  trustedOrigins: OpenAICodexTrustedOriginsStore,
  assets: OpenAICodexImageAssetStore,
): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: OPENAI_CODEX_ORIGINAL_IMAGE_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      const rejection = harnessHttpRejection(ctx, req, peer)
      if (rejection !== undefined) return json(res, rejection.status, { error: rejection.error })
      const decision = await trustedRequestDecision(req, trustedOrigins)
      if (!decision.trusted) return json(res, 403, { error: decision.error })
      const requested = query(req)
      if (requested === undefined) return json(res, 400, { error: 'invalid input' })
      const session = ctx.get('sessions')?.get(SessionId(requested.sessionId))
      const stored = await assets.read(requested.sessionId, requested.assetId, inheritedImageOriginal(session, requested.assetId))
      if (stored === undefined) return json(res, 404, { error: 'original image not found' })
      res.writeHead(200, {
        'content-type': stored.ref.mediaType,
        'content-length': String(stored.ref.bytes),
        'content-disposition': `attachment; filename="${stored.ref.name}"`,
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(Buffer.from(stored.data))
    },
  }), 'dsh-codex-connect: original image download route')
}

/** Register the read-only thumbnail route for generated conversation previews. */
export function registerOpenAICodexThumbnailImageRoute(
  ctx: Context,
  trustedOrigins: OpenAICodexTrustedOriginsStore,
): void {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: OPENAI_CODEX_THUMBNAIL_IMAGE_PATH,
    handler: async (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
      const rejection = harnessHttpRejection(ctx, req, peer)
      if (rejection !== undefined) return json(res, rejection.status, { error: rejection.error })
      const decision = await trustedRequestDecision(req, trustedOrigins)
      if (!decision.trusted) return json(res, 403, { error: decision.error })
      const requested = thumbnailQuery(req)
      if (requested === undefined) return json(res, 400, { error: 'invalid input' })
      const session = ctx.get('sessions')?.get(SessionId(requested.sessionId))
      if (session === undefined) return json(res, 404, { error: 'image not found' })
      const preview = sessionImageInventory(session).results.get(requested.attachmentId)?.values().next().value?.preview
      if (preview === undefined) return json(res, 404, { error: 'image not found' })
      const attachments = ctx.get('attachments')
      if (attachments === undefined || typeof attachments.readImageRequest !== 'function') {
        return json(res, 404, { error: 'thumbnail unavailable' })
      }
      let projected
      try {
        projected = await attachments.readImageRequest(preview, THUMBNAIL_TARGET)
      } catch {
        return json(res, 404, { error: 'thumbnail unavailable' })
      }
      res.writeHead(200, {
        'content-type': projected.mediaType,
        'content-length': String(projected.bytes),
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
      })
      res.end(Buffer.from(projected.data))
    },
  }), 'dsh-codex-connect: image thumbnail route')
}
