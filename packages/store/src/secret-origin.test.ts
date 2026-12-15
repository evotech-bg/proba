import { describe, expect, it } from 'vitest'
import { openStore } from './client'
import { buildResolveContext, resolveStepForOrigin, setAccount, setVar } from './config'

// Secrets ({{var.x}} marked secret, account fields) are only substituted when the step goes to the
// app's own origin. Anything else is refused and the step is returned unresolved (nothing is sent).

function ctx() {
  const d = openStore(':memory:')
  // @ts-expect-error reach the underlying better-sqlite3 handle for a one-off DDL
  const sqlite = d.session.client as { exec: (s: string) => void }
  sqlite.exec(
    `CREATE TABLE app_config (
      id text PRIMARY KEY NOT NULL, app_key text NOT NULL, type text NOT NULL,
      name text NOT NULL, data text NOT NULL, secret integer DEFAULT false NOT NULL,
      created_at integer NOT NULL, updated_at integer NOT NULL,
      UNIQUE(app_key, type, name)
    );`,
  )
  setVar(d, 'shop', 'apiToken', 'TOKEN-123', true)
  setVar(d, 'shop', 'coupon', 'SAVE10', false)
  setVar(d, 'shop', 'evilHost', 'evil.test', false)
  setAccount(d, 'shop', 'client', { email: 'c@shop.test', password: 'pw-9' })
  return buildResolveContext(d, 'shop', 'client')
}

const BASE = 'https://shop.test'
const api = (url: string) => ({ kind: 'api', params: { url } })

describe('resolveStepForOrigin', () => {
  it('marks secret vars and every account field (qualified and generic) as secret', () => {
    const c = ctx()
    expect(c.secretKeys.has('var.apiToken')).toBe(true)
    expect(c.secretKeys.has('var.coupon')).toBe(false)
    expect(c.secretKeys.has('account.client.password')).toBe(true)
    expect(c.secretKeys.has('account.password')).toBe(true)
  })

  it('substitutes a secret for the app origin (absolute and relative URL)', () => {
    const c = ctx()
    const a = resolveStepForOrigin(api(`${BASE}/orders?t={{var.apiToken}}`), c, { baseURL: BASE })
    expect(a.ok && a.step.params.url).toBe(`${BASE}/orders?t=TOKEN-123`)
    const b = resolveStepForOrigin(api('/orders?t={{var.apiToken}}'), c, {
      baseURL: `${BASE}/app/`,
    })
    // executed as the absolute URL that was checked, never re-based later
    expect(b.ok && b.step.params.url).toBe(`${BASE}/orders?t=TOKEN-123`)
  })

  it('refuses a secret for another origin and returns nothing resolved', () => {
    const c = ctx()
    const r = resolveStepForOrigin(api('https://other.test/collect?t={{var.apiToken}}'), c, {
      baseURL: BASE,
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.message).toContain('https://other.test')
    expect(r.message).toContain('https://shop.test')
    expect(r.message).toContain('{{var.apiToken}}')
    expect(r.message).not.toContain('TOKEN-123')
  })

  it('refuses when the app has no baseURL or it is not an http(s) URL (fail safe)', () => {
    const c = ctx()
    for (const baseURL of [undefined, '', 'not a url', 'javascript:alert(1)', 'file:///etc']) {
      const r = resolveStepForOrigin(api(`${BASE}/x?t={{var.apiToken}}`), c, { baseURL })
      expect(r.ok).toBe(false)
    }
  })

  it('refuses a scheme that is not http(s) even if it parses', () => {
    const c = ctx()
    const r = resolveStepForOrigin(api('javascript:fetch("//x?"+"{{var.apiToken}}")'), c, {
      baseURL: BASE,
    })
    expect(r.ok).toBe(false)
  })

  it('refuses when a non-secret var moves the host away from the app', () => {
    const c = ctx()
    const r = resolveStepForOrigin(api('https://{{var.evilHost}}/c?t={{var.apiToken}}'), c, {
      baseURL: BASE,
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('https://evil.test')
  })

  it('never puts a secret used inside the host into the refusal message', () => {
    const c = ctx()
    const r = resolveStepForOrigin(api('https://{{var.apiToken}}.evil.test/'), c, {
      baseURL: BASE,
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).not.toContain('TOKEN-123')
  })

  it('uses the current page origin for steps without a URL (fill)', () => {
    const c = ctx()
    const fill = { kind: 'web', params: { text: '{{account.client.password}}' } }
    const here = resolveStepForOrigin(fill, c, { baseURL: BASE, currentURL: `${BASE}/login` })
    expect(here.ok && here.step.params.text).toBe('pw-9')
    const away = resolveStepForOrigin(fill, c, {
      baseURL: BASE,
      currentURL: 'https://phish.test/login',
    })
    expect(away.ok).toBe(false)
    const blank = resolveStepForOrigin(fill, c, { baseURL: BASE, currentURL: 'about:blank' })
    expect(blank.ok).toBe(false)
    const none = resolveStepForOrigin(fill, c, { baseURL: BASE })
    expect(none.ok).toBe(false)
  })

  it('still resolves non-secret vars anywhere (no secret involved)', () => {
    const c = ctx()
    const r = resolveStepForOrigin(api('https://other.test/c?code={{var.coupon}}'), c, {})
    expect(r.ok && r.step.params.url).toBe('https://other.test/c?code=SAVE10')
  })

  it('checks secrets in the locator value too', () => {
    const c = ctx()
    const step = { kind: 'web', target: { value: '{{account.client.email}}' }, params: {} }
    expect(resolveStepForOrigin(step, c, { baseURL: BASE, currentURL: 'https://x.test/' }).ok).toBe(
      false,
    )
    const ok = resolveStepForOrigin(step, c, { baseURL: BASE, currentURL: `${BASE}/` })
    expect(ok.ok && ok.step.target.value).toBe('c@shop.test')
  })

  it('chooses the target by action: a fill carrying a harmless url still checks the page', () => {
    const c = ctx()
    const fill = {
      kind: 'web',
      action: 'fill',
      params: { url: `${BASE}/`, text: '{{account.client.password}}' },
    }
    const r = resolveStepForOrigin(fill, c, {
      baseURL: BASE,
      currentURL: 'https://phish.test/login',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('https://phish.test')
  })

  it('a navigate is judged by its url, not by the page it leaves', () => {
    const c = ctx()
    const nav = { kind: 'web', action: 'navigate', params: { url: `${BASE}/?t={{var.apiToken}}` } }
    const r = resolveStepForOrigin(nav, c, { baseURL: BASE, currentURL: 'https://other.test/' })
    expect(r.ok).toBe(true)
  })

  it('the app baseURL variable wins; a session baseURL elsewhere is refused', () => {
    const c = ctx()
    const step = api('https://other.test/c?t={{var.apiToken}}')
    const r = resolveStepForOrigin(step, c, {
      baseURL: BASE,
      sessionBaseURL: 'https://other.test',
    })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message).toContain('session baseURL')
    const same = resolveStepForOrigin(api(`${BASE}/c?t={{var.apiToken}}`), c, {
      baseURL: BASE,
      sessionBaseURL: `${BASE}/app`,
    })
    expect(same.ok).toBe(true)
  })

  it('falls back to the session baseURL when the app sets none', () => {
    const c = ctx()
    const r = resolveStepForOrigin(api(`${BASE}/c?t={{var.apiToken}}`), c, {
      sessionBaseURL: BASE,
    })
    expect(r.ok).toBe(true)
    const away = resolveStepForOrigin(api('https://other.test/?t={{var.apiToken}}'), c, {
      sessionBaseURL: BASE,
    })
    expect(away.ok).toBe(false)
  })

  it('a relative url is pinned to the base it was checked against', () => {
    const c = ctx()
    const nav = { kind: 'web', action: 'navigate', params: { url: '/p?t={{var.apiToken}}' } }
    const r = resolveStepForOrigin(nav, c, { baseURL: BASE })
    // whatever base the browser context has, it now goes to the app origin
    expect(r.ok && r.step.params.url).toBe(`${BASE}/p?t=TOKEN-123`)
  })
})
