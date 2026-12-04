import { type Server, type ServerResponse, createServer } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_API_TIMEOUT_MS, executeApi } from './api'

// A single API step must not wait forever: an endpoint that never answers (or never finishes
// its body) ends as `blocked` once the step's timeout (default DEFAULT_API_TIMEOUT_MS) passes.

let server: Server
let base: string
const open: ServerResponse[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    open.push(res)
    if (req.url === '/trickle') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"a":') // headers + part of the body, then nothing
    }
    // '/silent': never answers at all
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
})

afterAll(() => {
  for (const r of open) r.destroy()
  server.closeAllConnections()
  server.close()
})

describe('executeApi timeout', () => {
  it('has a 30 s default', () => {
    expect(DEFAULT_API_TIMEOUT_MS).toBe(30_000)
  })

  it('passes a timeout signal to fetch even when the step sets none', async () => {
    let signal: AbortSignal | null | undefined
    const fake = (async (_u: unknown, init?: RequestInit) => {
      signal = init?.signal
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    await executeApi({ kind: 'api', action: 'request', params: { url: `${base}/x` } }, fake)
    expect(signal).toBeInstanceOf(AbortSignal)
  })

  it('blocks an endpoint that never answers after timeoutMs', async () => {
    const t0 = Date.now()
    const r = await executeApi({
      kind: 'api',
      action: 'request',
      params: { url: `${base}/silent`, timeoutMs: 300 },
    })
    expect(r.verdict).toBe('blocked')
    expect(r.message).toContain('timed out after 300 ms')
    expect(Date.now() - t0).toBeLessThan(2_000)
  }, 4_000)

  it('blocks a body that never finishes after timeoutMs', async () => {
    const t0 = Date.now()
    const r = await executeApi({
      kind: 'api',
      action: 'request',
      params: { url: `${base}/trickle`, timeoutMs: 300 },
    })
    expect(r.verdict).toBe('blocked')
    expect(r.message).toContain('timed out after 300 ms')
    expect(Date.now() - t0).toBeLessThan(2_000)
  }, 4_000)
})
