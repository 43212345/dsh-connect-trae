/**
 * The dsh-go native surface must not depend on the Host's browser-session
 * cookie: reading the web status route over HTTP would fail with 401 on the
 * phone. It calls `traeWebUsage` directly instead, with the same options as
 * the settings card, and renders only safe display fields.
 *
 * The WorkBuddy-like native surface has ONE composer capsule (`trae-open`):
 * signed in it opens `trae-main`; signed out it starts browser sign-in. The
 * panel carries "即将过期" and "今日已用" plus the login/region actions.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { applyNative, type NativeDeps } from '../src/native.ts'
import { applyDailyConsumed, type DailyUsageResult } from '../src/daily-usage.ts'
import * as webStatus from '../src/web-status.ts'
import type { TraeUsageRouteOptions } from '../src/web-status.ts'
import type { TraeWebUsage } from '../src/status-paths.ts'

const signedIn: TraeWebUsage = {
  status: 'signed-in',
  accountId: 'demo-account-id',
  accountName: 'demo-web-user',
  tokenExpiresAtMs: Date.now() + 60_000,
  region: 'cn',
  accounts: [{ id: 'demo-account-id', accountName: 'demo-web-user', selected: true, enterprise: false, region: 'cn', edition: 'cn', source: 'dsh', tokenExpiresAtMs: Date.now() + 60_000 }],
  models: [{ id: 'demo-model', name: 'Demo Model', contextWindow: 8192, maxTokens: 2048, input: ['text'], creditMultiplier: 1, wireFunction: 'solo_agent', wireConfigName: 'demo-model', multimodal: false }],
  enabledModelIds: ['demo-model'],
  credits: {
    total: 100, consumed: 20, available: 80, workAvailable: 40, generalAvailable: 40, accounts: [],
    expiry: {
      within24h: { total: 0, packs: 0 },
      within3d: { total: 0, packs: 0 },
      within7d: { total: 12.5, packs: 2, earliestExpiresAtMs: Date.UTC(2026, 11, 30) },
      expired: { total: 0, packs: 0 },
    },
  },
}

const signedOut: TraeWebUsage = { status: 'signed-out', accounts: [] }

function harness(deps: NativeDeps): {
  strips: Map<string, (scope: unknown, emit: (v: Record<string, unknown>) => void, caps: { locale?: string }) => void>
  panels: Map<string, { view: (scope: unknown, caps: { locale?: string }) => Record<string, unknown>, data: (scope: unknown, emit: (v: Record<string, unknown>) => void, caps: { locale?: string }) => void, actions: Record<string, (scope: unknown, event: unknown) => unknown> }>
  handlers: Map<string, (scope: unknown, event: { locale?: string }) => unknown>
} {
  const strips = new Map<string, (scope: unknown, emit: (v: Record<string, unknown>) => void, caps: { locale?: string }) => void>()
  const panels = new Map<string, { view: (scope: unknown, caps: { locale?: string }) => Record<string, unknown>, data: (scope: unknown, emit: (v: Record<string, unknown>) => void, caps: { locale?: string }) => void, actions: Record<string, (scope: unknown, event: unknown) => unknown> }>()
  const handlers = new Map<string, (scope: unknown, event: { locale?: string }) => unknown>()
  // `ctx.inject(['dshGo'], fn)` passes a child Context whose `.dshGo` is the
  // bridge service — calling `strip()` directly on the child Context fails.
  const ctx = {
    inject(_inject: readonly string[], fn: (nativeCtx: unknown) => void) {
      fn({
        dshGo: {
          strip: (id: string, cb: (scope: unknown, emit: (v: Record<string, unknown>) => void, caps: { locale?: string }) => void) => { strips.set(id, cb) },
          panel: (id: string, spec: { view: (scope: unknown, caps: { locale?: string }) => Record<string, unknown>, data: (scope: unknown, emit: (v: Record<string, unknown>) => void, caps: { locale?: string }) => void, actions: Record<string, (scope: unknown, event: unknown) => unknown> }) => { panels.set(id, spec) },
          on: (id: string, cb: (scope: unknown, event: { locale?: string }) => unknown) => { handlers.set(id, cb) },
          refresh: () => {},
        },
      })
    },
  } as unknown as Context
  applyNative(ctx, deps)
  return { strips, panels, handlers }
}

describe('dsh-go native surface', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('calls traeWebUsage directly with the web card options and never over HTTP', async () => {
    const spy = vi.spyOn(webStatus, 'traeWebUsage').mockResolvedValue(signedIn)
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const options = {} as TraeUsageRouteOptions
    const deps: NativeDeps = { usage: () => options }
    const { strips } = harness(deps)
    const emitted: Record<string, unknown>[] = []
    strips.get('trae-state')?.(undefined, value => emitted.push(value), { locale: 'zh' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(spy).toHaveBeenCalledWith(options, 'cn', { detail: 'full' })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(emitted[0]).toMatchObject({ text: 'Trae 剩余 80 积分', tone: 'good' })
  })

  it('renders remaining, expiring and today-used in the WorkBuddy-like panel', async () => {
    vi.spyOn(webStatus, 'traeWebUsage').mockResolvedValue(signedIn)
    const options = {} as TraeUsageRouteOptions
    const { panels } = harness({ usage: () => options })
    const data: Record<string, unknown>[] = []
    panels.get('trae-main')?.data(undefined, value => data.push(value), { locale: 'zh' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(data[0]).toMatchObject({
      totalText: '80',
      totalCaption: 'demo-web-user',
      usageCreditText: '0 积分',
      consumedText: '20 积分',
    })
    const items = data[0]?.['headItems'] as [string, string][]
    expect(items).toContainEqual(['即将过期', '12.5 积分 · 2 个包'])
    expect(items).toContainEqual(['最早到期', '12/30'])
    expect(panels.get('trae-main')?.view(undefined, { locale: 'zh' }).type).toBe('stack')

    vi.spyOn(webStatus, 'traeWebUsage').mockResolvedValue({ ...signedIn, region: 'ai' })
    panels.get('trae-main')?.actions['region']?.(undefined, { locale: 'zh' })
    panels.get('trae-main')?.data(undefined, value => data.push(value), { locale: 'zh' })
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(webStatus.traeWebUsage).toHaveBeenCalledWith(options, 'ai', { detail: 'full' })
  })

  it('uses the single Trae capsule for panel open or browser sign-in', async () => {
    const start = vi.fn().mockResolvedValue({ loginId: 'demo-login', url: 'https://www.trae.cn/authorization?demo=1', expiresIn: 600 })
    const poll = vi.fn().mockReturnValue({ done: false, expiresIn: 300 })
    const cancel = vi.fn().mockReturnValue({ done: true })
    vi.spyOn(webStatus, 'traeWebUsage').mockResolvedValue(signedOut)
    const { handlers, panels } = harness({
      usage: () => ({} as TraeUsageRouteOptions),
      webLogin: { start, poll, cancel },
    })

    expect(handlers.has('open-trae-login')).toBe(false)
    expect(panels.has('trae-login')).toBe(false)
    await expect(handlers.get('trae-open')?.(undefined, { locale: 'zh' })).resolves.toMatchObject({
      link: 'https://www.trae.cn/authorization?demo=1',
    })
    expect(start).toHaveBeenCalledWith('cn')
    expect(panels.get('trae-main')?.actions['link']?.(undefined, { locale: 'zh' })).toMatchObject({
      link: 'https://www.trae.cn/authorization?demo=1',
    })
    cancel('cn', 'demo-login')
  })
})

describe('daily credit ledger', () => {
  it('uses yesterday baseline and survives a monthly reset', () => {
    const day1 = new Date(2026, 11, 25, 10).getTime()
    const day2 = new Date(2026, 11, 26, 10).getTime()
    expect(applyDailyConsumed({ days: {} }, 'demo', 100, day1).result).toEqual({ todayUsed: 0, source: 'first-read' })
    const afterDay1 = applyDailyConsumed({ days: {} }, 'demo', 120, day1).ledger
    expect(applyDailyConsumed(afterDay1, 'demo', 135, day1).result.todayUsed).toBe(15)
    expect(applyDailyConsumed(afterDay1, 'demo', 140, day2).result).toEqual({ todayUsed: 20, source: 'yesterday' })
    expect(applyDailyConsumed(afterDay1, 'demo', 5, day2).result).toEqual({ todayUsed: 5, source: 'reset' })
  })
})
