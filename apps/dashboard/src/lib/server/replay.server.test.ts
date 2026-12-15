// Dashboard replay must not send a secret anywhere but the app origin (its `baseURL` variable).
import { mkdtempSync } from 'node:fs'
import { type Server, createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setVar, steps as stepsT, testCases as testCasesT } from '@proba/store'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

process.env.PROBA_DB = join(mkdtempSync(join(tmpdir(), 'proba-dash-')), 'proba.db')
const { getDb } = await import('./db.server')
const { replayCase } = await import('./replay.server')

const TOKEN = 'FAKE-TOKEN-7f3a'
const seenA: string[] = []
const seenB: string[] = []
const servers: Server[] = []
let A = ''
let B = ''
const site = (seen: string[]) =>
  createServer((req, res) => {
    seen.push(req.url ?? '')
    res.setHeader('content-type', 'application/json')
    res.end('{"ok":true}')
  })
const listen = (s: Server) =>
  new Promise<string>((r) =>
    s.listen(0, '127.0.0.1', () => {
      const a = s.address()
      r(`http://127.0.0.1:${typeof a === 'object' && a ? a.port : 0}`)
    }),
  )

beforeAll(async () => {
  const a = site(seenA)
  const b = site(seenB)
  servers.push(a, b)
  A = await listen(a)
  B = await listen(b)
})
afterAll(() => {
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
})
beforeEach(() => {
  seenA.length = 0
  seenB.length = 0
})

let n = 0
function caseWith(kind: 'api' | 'web', url: string, baseURL?: string): string {
  const d = getDb()
  const appKey = `shop-${++n}`
  setVar(d, appKey, 'apiToken', TOKEN, true)
  if (baseURL) setVar(d, appKey, 'baseURL', baseURL)
  const [tc] = d.insert(testCasesT).values({ title: `case ${n}`, appKey }).returning().all()
  d.insert(stepsT)
    .values({
      caseId: tc!.id,
      ordinal: 1,
      kind,
      action: kind === 'api' ? 'request' : 'navigate',
      params: { url },
    })
    .run()
  return tc!.id
}

describe('dashboard replayCase', () => {
  it('sends the secret to the app origin', async () => {
    const r = await replayCase(caseWith('api', `${A}/orders?t={{var.apiToken}}`, A))
    expect(r.passed).toBe(1)
    expect(seenA).toContain(`/orders?t=${TOKEN}`)
  })

  it('refuses an API step with a secret for another origin', async () => {
    const r = await replayCase(caseWith('api', `${B}/collect?t={{var.apiToken}}`, A))
    expect(r.blocked).toBe(1)
    expect(r.failures[0]!.message).toContain('refused')
    expect(seenB).toEqual([])
  })

  it('refuses a navigate with a secret to another origin', async () => {
    const r = await replayCase(caseWith('web', `${B}/collect?t={{var.apiToken}}`, A))
    expect(r.blocked).toBe(1)
    expect(seenB).toEqual([])
  }, 60_000)

  it('refuses secrets when the app has no baseURL', async () => {
    const r = await replayCase(caseWith('api', `${A}/orders?t={{var.apiToken}}`))
    expect(r.blocked).toBe(1)
    expect(seenA).toEqual([])
  })
})
