import { mkdtemp, rm } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { describe, expect, it, vi } from 'vitest'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { httpRouteTestContext } from './http-route-test-context.ts'
import { OPENAI_CODEX_THUMBNAIL_IMAGE_PATH, openAICodexThumbnailImageUrl } from '../src/image-assets-contract.ts'
import { registerOpenAICodexThumbnailImageRoute } from '../src/image-asset-routes.ts'
import type { OpenAICodexTrustedOriginsStore } from '../src/trusted-origins.ts'

function crc32(input: Uint8Array): number {
  let crc = 0xffff_ffff
  for (const byte of input) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb8_8320 : 0)
  }
  return (crc ^ 0xffff_ffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const name = Buffer.from(type, 'ascii')
  const chunk = Buffer.alloc(12 + data.byteLength)
  chunk.writeUInt32BE(data.byteLength, 0)
  name.copy(chunk, 4)
  Buffer.from(data).copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.byteLength)), 8 + data.byteLength)
  return chunk
}

function patternPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const offset = y * stride
    raw[offset] = 0
    for (let x = 0; x < width; x += 1) {
      const index = offset + 1 + x * 3
      raw[index] = (x + y) & 0xff
      raw[index + 1] = (x * 3 + y * 5) & 0xff
      raw[index + 2] = (x ^ y) & 0xff
    }
  }
  return Uint8Array.from(Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]))
}

function request(url: string): IncomingMessage {
  return { method: 'GET', url, socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:3081' } } as unknown as IncomingMessage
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

describe('OpenAI Codex image thumbnail projection with a real Host attachment store', () => {
  it('serves a smaller cached projection from a stored generated preview', async () => {
    const home = await mkdtemp(join(tmpdir(), 'codex-thumb-projection-'))
    let preview: Record<string, unknown> | undefined
    const sessions = {
      get: vi.fn(() => preview === undefined ? undefined : {
        header: {},
        snapshotEvents: () => [{
          seq: 0,
          type: 'tool/result',
          data: {
            message: { isError: false, content: [] },
            meta: {
              kind: 'codex-connect-images',
              schemaVersion: 1,
              prompt: 'draw a lighthouse',
              images: [{
                original: {
                  assetId: `img_${'a'.repeat(32)}`, mediaType: 'image/png', width: 2048, height: 1536,
                  bytes: 2_000_000, name: 'codex-image-1.png', sha256: 'b'.repeat(64),
                },
                preview,
              }],
            },
          },
        }],
      }),
    }
    const { ctx, routes } = httpRouteTestContext({ sessions })
    try {
      await ctx.plugin(LocalAttachmentStore, { dshHome: home, normalizedImageMaxDimension: 4096 })
      const source = patternPng(2048, 1536)
      const ref: ImageAttachmentRef = await ctx.attachments.saveImage({ data: source, mediaType: 'image/png', name: 'codex-image-1.png' })
      preview = {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        width: ref.width,
        height: ref.height,
        bytes: ref.bytes,
        ...(ref.name === undefined ? {} : { name: ref.name }),
      }
      registerOpenAICodexThumbnailImageRoute(ctx, { has: async () => false } as unknown as OpenAICodexTrustedOriginsStore)
      const route = routes.get(`exact:${OPENAI_CODEX_THUMBNAIL_IMAGE_PATH}`)
      if (route === undefined) throw new Error('thumbnail route was not registered')

      const res = response()
      await route.handler(request(openAICodexThumbnailImageUrl('session-1', String(ref.attachmentId))), res)

      expect(res.status).toBe(200)
      expect(res.headers?.['content-type']).toBe('image/jpeg')
      expect(res.headers?.['cache-control']).toBe('private, max-age=86400')
      const body = Buffer.from(res.body as Uint8Array)
      expect(body.byteLength).toBeLessThan(source.byteLength)
      expect(res.headers?.['content-length']).toBe(String(body.byteLength))
      expect(body.byteLength).toBeLessThan(ref.bytes)
    } finally {
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  })
})
