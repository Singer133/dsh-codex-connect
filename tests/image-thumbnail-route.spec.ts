import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import type { ImageAttachmentRef, RequestImageAttachment } from '@deepseek-ai/dsh-attachment'
import { httpRouteTestContext, rejectedHttpAdmissions } from './http-route-test-context.ts'
import type { CapturedHttpRoute } from './http-route-test-context.ts'
import {
  OPENAI_CODEX_THUMBNAIL_IMAGE_PATH,
  openAICodexThumbnailImageUrl,
} from '../src/image-assets-contract.ts'
import { registerOpenAICodexThumbnailImageRoute } from '../src/image-asset-routes.ts'
import type { OpenAICodexTrustedOriginsStore } from '../src/trusted-origins.ts'

const preview = {
  attachmentId: 'sha256:thumbnail-preview',
  mediaType: 'image/png' as const,
  width: 2048,
  height: 1536,
  bytes: 2_140_061,
  name: 'codex-image-1.png',
}
const original = {
  assetId: `img_${'a'.repeat(32)}`,
  mediaType: 'image/png' as const,
  width: 2048,
  height: 1536,
  bytes: 2_140_061,
  name: 'codex-image-1.png',
  sha256: 'b'.repeat(64),
}
const resultEvent = {
  seq: 0,
  type: 'tool/result',
  data: {
    message: { isError: false, content: [] },
    meta: {
      kind: 'codex-connect-images',
      schemaVersion: 1,
      prompt: 'draw a lighthouse',
      images: [{ original, preview }],
    },
  },
}

function session(result = resultEvent): { header: Record<string, unknown>; snapshotEvents: () => unknown[] } {
  return { header: {}, snapshotEvents: () => [result] }
}

function request(method: string, url: string, remoteAddress = '127.0.0.1', origin?: string): IncomingMessage {
  return { method, url, socket: { remoteAddress }, headers: {
    host: '127.0.0.1:3081',
    ...(origin === undefined ? {} : { origin }),
  } } as unknown as IncomingMessage
}

function response(): ServerResponse & { status?: number; headers?: Record<string, string>; body?: Uint8Array | string } {
  const observed: { status?: number; headers?: Record<string, string>; body?: Uint8Array | string } = {}
  return {
    writeHead(status: number, headers?: Record<string, string>) {
      observed.status = status
      if (headers !== undefined) observed.headers = headers
      return this
    },
    end(body?: string | Uint8Array) { if (body !== undefined) observed.body = body; return this },
    get status() { return observed.status },
    get headers() { return observed.headers },
    get body() { return observed.body },
  } as unknown as ServerResponse & { status?: number; headers?: Record<string, string>; body?: Uint8Array | string }
}

function projected(): RequestImageAttachment {
  return {
    variantId: 'sha256:projection' as RequestImageAttachment['variantId'],
    attachment: preview as unknown as ImageAttachmentRef,
    data: Uint8Array.from([1, 2, 3]),
    mediaType: 'image/webp',
    bytes: 3,
    width: 640,
    height: 480,
    depth: 'uchar',
    space: 'srgb',
    hasAlpha: false,
  }
}

type Admission = 'allow' | (typeof rejectedHttpAdmissions)[number]['admission']

function capture(options: {
  sessions?: unknown
  attachments?: unknown
  admission?: Admission
} = {}): { route: CapturedHttpRoute; sessions: { get: ReturnType<typeof vi.fn> }; readImageRequest: ReturnType<typeof vi.fn> } {
  const sessions = options.sessions ?? { get: vi.fn() }
  const readImageRequest = vi.fn()
  const attachments = options.attachments ?? { readImageRequest }
  const { ctx, routes } = httpRouteTestContext({ ...(options.admission === undefined ? {} : { admission: options.admission }), sessions })
  ctx.provide('attachments', attachments as never)
  registerOpenAICodexThumbnailImageRoute(ctx, { has: async () => false } as unknown as OpenAICodexTrustedOriginsStore)
  const route = routes.get(`exact:${OPENAI_CODEX_THUMBNAIL_IMAGE_PATH}`)
  if (route === undefined) throw new Error('thumbnail route was not registered')
  return { route, sessions: sessions as { get: ReturnType<typeof vi.fn> }, readImageRequest }
}

function thumbnailUrl(sessionId: string, attachmentId: string): string {
  return openAICodexThumbnailImageUrl(sessionId, attachmentId)
}

describe('OpenAI Codex image thumbnail route', () => {
  it('serves the cached Host projection for a session owned generated preview', async () => {
    const sessions = { get: vi.fn((id: unknown) => String(id) === 'session-1' ? session() : undefined) }
    const projectedImage = projected()
    const readImageRequest = vi.fn(async () => projectedImage)
    const { route, sessions: capturedSessions } = capture({ sessions, attachments: { readImageRequest } })

    const res = response()
    await route.handler(request('GET', thumbnailUrl('session-1', preview.attachmentId)), res)

    expect(capturedSessions.get).toHaveBeenCalledWith('session-1')
    expect(readImageRequest).toHaveBeenCalledWith(preview, {
      width: 640,
      height: 640,
      maxBytes: 160 * 1024,
      maxImageBytes: 512 * 1024,
      imageTargetBytes: 160 * 1024,
    })
    expect(res.status).toBe(200)
    expect(res.headers).toEqual({
      'content-type': 'image/webp',
      'content-length': '3',
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
    })
    expect(Buffer.from(res.body as Uint8Array)).toEqual(Buffer.from(projectedImage.data))
  })

  it.each(rejectedHttpAdmissions)('rejects $admission before reading sessions, attachments, or Origin', async ({ admission, status, error }) => {
    const sessions = { get: vi.fn() }
    const { route, readImageRequest } = capture({ sessions, admission })
    for (const remoteAddress of ['127.0.0.1', '192.168.1.8']) {
      const res = response()
      await route.handler(request('GET', thumbnailUrl('session-1', preview.attachmentId), remoteAddress), res)
      expect(res.status).toBe(status)
      expect(JSON.parse(res.body as string)).toEqual({ error })
    }
    expect(sessions.get).not.toHaveBeenCalled()
    expect(readImageRequest).not.toHaveBeenCalled()
  })

  it('rejects invalid queries and non-GET requests', async () => {
    const sessions = { get: vi.fn() }
    const { route, readImageRequest } = capture({ sessions })

    for (const url of [
      `${OPENAI_CODEX_THUMBNAIL_IMAGE_PATH}`,
      `${OPENAI_CODEX_THUMBNAIL_IMAGE_PATH}?sessionId=session-1&sessionId=session-2&attachmentId=sha256%3Ap`,
      `${OPENAI_CODEX_THUMBNAIL_IMAGE_PATH}?sessionId=session-1&attachmentId=${encodeURIComponent('../escape')}`,
    ]) {
      const res = response()
      await route.handler(request('GET', url), res)
      expect(res.status).toBe(400)
      expect(JSON.parse(res.body as string)).toEqual({ error: 'invalid input' })
    }

    const post = response()
    await route.handler(request('POST', thumbnailUrl('session-1', preview.attachmentId)), post)
    expect(post.status).toBe(405)
    expect(JSON.parse(post.body as string)).toEqual({ error: 'method not allowed' })
    expect(sessions.get).not.toHaveBeenCalled()
    expect(readImageRequest).not.toHaveBeenCalled()
  })

  it('serves only generated result previews and never an arbitrary session attachment', async () => {
    const upload = { ...preview, attachmentId: 'sha256:user-upload' }
    const userMessage = {
      seq: 0,
      type: 'agent/inbox/spliced',
      data: { inserted: [{ source: { kind: 'user' }, content: [{ type: 'image', attachment: upload }] }] },
    }
    const sessions = { get: vi.fn((id: unknown) => String(id) === 'session-1' ? session(userMessage as never) : undefined) }
    const readImageRequest = vi.fn()
    const { route } = capture({ sessions, attachments: { readImageRequest } })

    for (const target of [upload.attachmentId, preview.attachmentId, 'sha256:not-in-session']) {
      const res = response()
      await route.handler(request('GET', thumbnailUrl('session-1', target)), res)
      expect(res.status).toBe(404)
      expect(JSON.parse(res.body as string)).toEqual({ error: 'image not found' })
    }
    const missingSession = response()
    await route.handler(request('GET', thumbnailUrl('session-missing', preview.attachmentId)), missingSession)
    expect(missingSession.status).toBe(404)
    expect(readImageRequest).not.toHaveBeenCalled()
  })

  it('degrades cleanly when the Host cannot project images or the projection fails', async () => {
    const sessions = { get: vi.fn(() => session()) }
    const unavailable = capture({ sessions, attachments: {} })
    const first = response()
    await unavailable.route.handler(request('GET', thumbnailUrl('session-1', preview.attachmentId)), first)
    expect(first.status).toBe(404)
    expect(JSON.parse(first.body as string)).toEqual({ error: 'thumbnail unavailable' })

    const failing = capture({ sessions, attachments: { readImageRequest: vi.fn(async () => { throw new Error('decode failed') }) } })
    const second = response()
    await failing.route.handler(request('GET', thumbnailUrl('session-1', preview.attachmentId)), second)
    expect(second.status).toBe(404)
    expect(JSON.parse(second.body as string)).toEqual({ error: 'thumbnail unavailable' })
  })

  it('releases the thumbnail route without disturbing the original download route', async () => {
    const fixture = httpRouteTestContext()
    const unrelated: CapturedHttpRoute = { kind: 'exact', path: '/unrelated', handler: () => undefined }
    fixture.webServer.register(unrelated)
    registerOpenAICodexThumbnailImageRoute(fixture.ctx, { has: async () => false } as unknown as OpenAICodexTrustedOriginsStore)
    await fixture.ctx.fiber.dispose()
    expect([...fixture.routes.values()]).toEqual([unrelated])
    expect(fixture.disposedPaths).toEqual([OPENAI_CODEX_THUMBNAIL_IMAGE_PATH])
  })
})
