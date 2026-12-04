/**
 * Per-app config: named test accounts + variables.
 *
 * So credentials are not hardcoded into steps and one flow can run against
 * different accounts. A step value may contain placeholders:
 *   {{account.<name>.<field>}}   e.g. {{account.client.email}}
 *   {{var.<name>}}               e.g. {{var.baseURL}}
 * The engine layer resolves these at run time against the session's appKey,
 * while the stored step keeps the placeholder (so artifacts stay secret-free
 * and re-runnable against a different account).
 *
 * Pure helpers (take a db) so the dashboard and the MCP server share them.
 */
import { and, desc, eq } from 'drizzle-orm'
import type { ProbaDb } from './client'
import { appConfig as appConfigT, knowledge as knowledgeT } from './schema'

export interface AccountEntry {
  name: string
  fields: Record<string, string>
  secret: boolean
}
export interface VarEntry {
  name: string
  value: string
  secret: boolean
}
export interface AppConfigView {
  accounts: AccountEntry[]
  vars: VarEntry[]
}

/** Upsert a test account (name unique per app). `fields` is arbitrary (email, password, role…). */
export function setAccount(
  db: ProbaDb,
  appKey: string,
  name: string,
  fields: Record<string, string>,
  secret = true,
): void {
  upsert(db, appKey, 'account', name, { fields }, secret)
}

/** Upsert a named variable (e.g. baseURL, a coupon code). */
export function setVar(
  db: ProbaDb,
  appKey: string,
  name: string,
  value: string,
  secret = false,
): void {
  upsert(db, appKey, 'var', name, { value }, secret)
}

function upsert(
  db: ProbaDb,
  appKey: string,
  type: 'account' | 'var',
  name: string,
  data: Record<string, unknown>,
  secret: boolean,
): void {
  db.insert(appConfigT)
    .values({ appKey, type, name, data, secret })
    .onConflictDoUpdate({
      target: [appConfigT.appKey, appConfigT.type, appConfigT.name],
      set: { data, secret, updatedAt: new Date() },
    })
    .run()
}

/** Remove a config entry. */
export function deleteAppConfig(
  db: ProbaDb,
  appKey: string,
  type: 'account' | 'var',
  name: string,
): void {
  db.delete(appConfigT)
    .where(and(eq(appConfigT.appKey, appKey), eq(appConfigT.type, type), eq(appConfigT.name, name)))
    .run()
}

/** All accounts + vars for an app. */
export function listAppConfig(db: ProbaDb, appKey: string): AppConfigView {
  const rows = db.select().from(appConfigT).where(eq(appConfigT.appKey, appKey)).all()
  const accounts: AccountEntry[] = []
  const vars: VarEntry[] = []
  for (const r of rows) {
    if (r.type === 'account') {
      accounts.push({
        name: r.name,
        fields: (r.data.fields as Record<string, string>) ?? {},
        secret: r.secret,
      })
    } else {
      vars.push({ name: r.name, value: String(r.data.value ?? ''), secret: r.secret })
    }
  }
  accounts.sort((a, b) => a.name.localeCompare(b.name))
  vars.sort((a, b) => a.name.localeCompare(b.name))
  return { accounts, vars }
}

/**
 * Flat lookup map: `account.client.email` / `var.baseURL` → value.
 *
 * When `activeAccount` is given (a variation run), that account's fields are also
 * exposed UNqualified as `account.<field>` — so a flow written with the generic
 * `{{account.email}}` runs against whichever account the matrix currently binds.
 */
export function buildResolver(
  db: ProbaDb,
  appKey: string,
  activeAccount?: string,
): Record<string, string> {
  const { accounts, vars } = listAppConfig(db, appKey)
  const map: Record<string, string> = {}
  for (const a of accounts)
    for (const [k, v] of Object.entries(a.fields)) map[`account.${a.name}.${k}`] = v
  for (const v of vars) map[`var.${v.name}`] = v.value
  if (activeAccount) {
    const active = accounts.find((a) => a.name === activeAccount)
    if (active) for (const [k, v] of Object.entries(active.fields)) map[`account.${k}`] = v
  }
  return map
}

// ── captured auth (Playwright storageState) — the moat: log in once, reuse ────
// Stored as a knowledge entry (kind 'auth') scoped to the app, keyed by a name
// (default 'default', or an account name). Replay/sessions inject it so gated
// routes work without re-login steps.

/** Save the current session's storageState for an app (one per name; upserts). */
export function saveAuthState(
  db: ProbaDb,
  appKey: string,
  storageState: unknown,
  name = 'default',
): void {
  db.delete(knowledgeT)
    .where(
      and(eq(knowledgeT.appKey, appKey), eq(knowledgeT.kind, 'auth'), eq(knowledgeT.key, name)),
    )
    .run()
  db.insert(knowledgeT)
    .values({ appKey, kind: 'auth', key: name, value: { storageState }, confidence: 1 })
    .run()
}

/** The most recent saved storageState for an app (optionally a specific name), or undefined. */
export function getAuthState(db: ProbaDb, appKey: string, name?: string): unknown | undefined {
  const where = name
    ? and(eq(knowledgeT.appKey, appKey), eq(knowledgeT.kind, 'auth'), eq(knowledgeT.key, name))
    : and(eq(knowledgeT.appKey, appKey), eq(knowledgeT.kind, 'auth'))
  const row = db
    .select()
    .from(knowledgeT)
    .where(where)
    .orderBy(desc(knowledgeT.observedAt))
    .limit(1)
    .all()[0]
  const ss = (row?.value as { storageState?: unknown } | undefined)?.storageState
  return ss ?? undefined
}

/** Names of saved auth states for an app (for UI). */
export function listAuthNames(db: ProbaDb, appKey: string): string[] {
  return db
    .select()
    .from(knowledgeT)
    .where(and(eq(knowledgeT.appKey, appKey), eq(knowledgeT.kind, 'auth')))
    .all()
    .map((r) => r.key)
}

/** Forget a saved auth state. */
export function clearAuthState(db: ProbaDb, appKey: string, name = 'default'): void {
  db.delete(knowledgeT)
    .where(
      and(eq(knowledgeT.appKey, appKey), eq(knowledgeT.kind, 'auth'), eq(knowledgeT.key, name)),
    )
    .run()
}

const TEMPLATE = /\{\{\s*([\w.-]+)\s*\}\}/g

/** Replace {{…}} placeholders in a string against the resolver map (unknown keys are left as-is). */
export function resolveTemplate(s: string, vars: Record<string, string>): string {
  return s.replace(TEMPLATE, (m, key) => vars[key] ?? m)
}

/** Does a value contain any {{…}} placeholder? */
export function hasTemplate(s: string | undefined | null): boolean {
  return typeof s === 'string' && TEMPLATE.test(s)
}

/**
 * Resolve all {{…}} placeholders inside a step's target value and string params,
 * returning a NEW step for execution (the original, with placeholders, is what gets stored).
 */
export function resolveStepValues<
  T extends { target?: { value?: string } | null; params?: Record<string, unknown> | null },
>(step: T, vars: Record<string, string>): T {
  if (Object.keys(vars).length === 0) return step
  const next: T = { ...step }
  if (step.target?.value && hasTemplate(step.target.value)) {
    next.target = { ...step.target, value: resolveTemplate(step.target.value, vars) }
  }
  if (step.params) {
    let touched = false
    const p: Record<string, unknown> = { ...step.params }
    for (const [k, v] of Object.entries(p)) {
      if (typeof v === 'string' && hasTemplate(v)) {
        p[k] = resolveTemplate(v, vars)
        touched = true
      }
    }
    if (touched) next.params = p
  }
  return next
}

// ── secrets are bound to the app's origin ────────────────────────────────────
// A secret placeholder ({{var.x}} stored with secret=true, or any {{account.*}} field of a
// secret account) is substituted ONLY when the step goes to the app's own origin. Otherwise
// an agent steered by text in a response (prompt injection) could send the real value to any
// address it is told to. Fail safe: no valid http(s) baseURL, no known target, a different
// origin or a non-http(s) scheme all refuse, the step stays unresolved and nothing is sent.

/** The resolver map plus which of its keys hold secret values. */
export interface ResolveContext {
  vars: Record<string, string>
  secretKeys: Set<string>
}

/** Like buildResolver, but also records which keys are secret (for the origin guard). */
export function buildResolveContext(
  db: ProbaDb,
  appKey: string,
  activeAccount?: string,
): ResolveContext {
  const vars = buildResolver(db, appKey, activeAccount)
  const secretKeys = new Set<string>()
  const { accounts, vars: varRows } = listAppConfig(db, appKey)
  for (const a of accounts) {
    if (!a.secret) continue
    for (const k of Object.keys(a.fields)) {
      secretKeys.add(`account.${a.name}.${k}`)
      if (a.name === activeAccount) secretKeys.add(`account.${k}`)
    }
  }
  for (const v of varRows) if (v.secret) secretKeys.add(`var.${v.name}`)
  return { vars, secretKeys }
}

/** http(s) origin of a URL (relative URLs resolve against `base`), or undefined. */
export function httpOrigin(url: string | undefined, base?: string): string | undefined {
  if (!url) return undefined
  try {
    const u = base ? new URL(url, base) : new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : undefined
  } catch {
    return undefined
  }
}

/** The strings resolveStepValues substitutes in: the locator value and top-level string params. */
function templatedStrings(step: {
  target?: { value?: string } | null
  params?: Record<string, unknown> | null
}): string[] {
  const out: string[] = []
  if (typeof step.target?.value === 'string') out.push(step.target.value)
  for (const v of Object.values(step.params ?? {})) if (typeof v === 'string') out.push(v)
  return out
}

export type GuardedResolve<T> = { ok: true; step: T } | { ok: false; message: string }

/** Where secrets may go: the app origin and, for steps acting on a page, that page. */
export interface OriginBinding {
  /** the app's own baseURL (its `baseURL` variable); wins over the session one */
  baseURL?: string
  /** the open session's baseURL; used only when the app sets none, and must match it if it does */
  sessionBaseURL?: string
  /** URL of the page a web step acts on (fill, click, expect…) */
  currentURL?: string
}

/**
 * Resolve a step's placeholders for execution, binding secrets to the app's origin.
 *
 * Steps without secret placeholders resolve as before. With secrets, every place the step can
 * deliver a value must be the app origin: `params.url` for an API request or a navigate
 * (relative URLs resolve against the baseURL), and for any other web action the current page
 * (plus `params.url` if one is present anyway). The app origin comes from the app's `baseURL`
 * variable, else from the session baseURL; if both exist they must agree. Anything else is a
 * refusal whose message names the placeholders and origins but never a secret value.
 */
export function resolveStepForOrigin<
  T extends {
    kind?: string
    action?: string
    target?: { value?: string } | null
    params?: Record<string, unknown> | null
  },
>(step: T, ctx: ResolveContext, opts: OriginBinding): GuardedResolve<T> {
  const used = new Set<string>()
  for (const s of templatedStrings(step)) {
    for (const m of s.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) {
      const key = m[1]!
      if (ctx.secretKeys.has(key) && key in ctx.vars) used.add(`{{${key}}}`)
    }
  }
  if (used.size === 0) return { ok: true, step: resolveStepValues(step, ctx.vars) }

  const refs = [...used].join(', ')
  const refuse = (why: string): GuardedResolve<T> => ({
    ok: false,
    message: `refused: secret ${refs} not substituted and nothing was sent. ${why}`,
  })

  const appOrigin = httpOrigin(opts.baseURL)
  const sessionOrigin = httpOrigin(opts.sessionBaseURL)
  if (opts.baseURL && !appOrigin)
    return refuse('The app variable baseURL is not a valid http(s) URL.')
  if (appOrigin && opts.sessionBaseURL && sessionOrigin !== appOrigin)
    return refuse(
      `The session baseURL (${sessionOrigin ?? 'not http(s)'}) is not the app baseURL origin ${appOrigin}.`,
    )
  const origin = appOrigin ?? sessionOrigin
  if (!origin)
    return refuse(
      'The app has no valid http(s) baseURL to bind secrets to (set the app variable baseURL, or open the session with baseURL).',
    )
  const relativeTo = opts.sessionBaseURL ?? opts.baseURL

  // where the step delivers values, chosen by what it does (not by which params it happens to carry)
  const targetsOf = (s: T): (string | undefined)[] => {
    const url = typeof s.params?.url === 'string' ? s.params.url : undefined
    if (s.kind === 'api' || (s.kind === 'web' && s.action === 'navigate')) return [url]
    return url === undefined ? [opts.currentURL] : [opts.currentURL, url]
  }
  // computed twice: with only the public values (safe to name in a message) and fully resolved
  // (what would really be sent). Every target must be the app origin in both.
  const publicVars: Record<string, string> = {}
  for (const [k, v] of Object.entries(ctx.vars))
    if (!ctx.secretKeys.has(k) || k === 'var.baseURL') publicVars[k] = v
  const publicOrigins = targetsOf(resolveStepValues(step, publicVars)).map((u) =>
    httpOrigin(u, relativeTo),
  )
  const resolved = resolveStepValues(step, ctx.vars)
  const realOrigins = targetsOf(resolved).map((u) => httpOrigin(u, relativeTo))
  const away = publicOrigins.find((o) => o !== origin)
  if (
    away !== undefined ||
    publicOrigins.includes(undefined) ||
    realOrigins.some((o) => o !== origin)
  )
    return refuse(
      `Secrets are only sent to the app origin ${origin}; this step targets ${away ?? 'an unknown or non-http(s) target'}.`,
    )
  // run exactly what was checked: a relative url becomes absolute against the same base, so an
  // executor with a different base (another app's session, a fresh browser) cannot re-target it
  if (typeof resolved.params?.url === 'string')
    return {
      ok: true,
      step: {
        ...resolved,
        params: { ...resolved.params, url: new URL(resolved.params.url, relativeTo).href },
      },
    }
  return { ok: true, step: resolved }
}
