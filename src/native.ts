/**
 * dsh-go native surface for Trae (mirrors `dsh-go-workbuddy`'s native strip and
 * panel). The host's `ctx.dshGo` service is optional: when the bridge is absent
 * (CLI, desktop-only, tests) the injection simply never activates and the web
 * settings card remains the only surface.
 *
 * Data comes from the SAME `traeWebUsage()` builder as the web card — called
 * directly in-process, never over HTTP. An HTTP read through the webServer
 * would be blocked by the Host's browser-session authentication (401) because
 * the native bridge has no DSH cookie, so the direct call is the only path that
 * works on the phone.
 *
 * The single composer capsule (`trae-open`) mirrors WorkBuddy's `login` button:
 * when signed in it opens the usage panel; when signed out it starts (or opens)
 * the browser sign-in directly. The panel itself carries the login action too,
 * so signing in never needs a second capsule.
 */
import type { Context } from '@deepseek-ai/cordis'
import { traeWebUsage, type TraeUsageRouteOptions } from './web-status.ts'
import { recordDailyConsumed } from './daily-usage.ts'
import type { WebLoginPollResult, WebLoginStartResult } from './web-login.ts'
import type { TraePanel } from './region.ts'

type UsagePayload = Awaited<ReturnType<typeof traeWebUsage>>

export interface NativeDeps {
  /** The same route options that back the web settings card. */
  usage(): TraeUsageRouteOptions
  /** Poll the same in-process web-login manager that backs the web card. */
  webLogin?: {
    start(panel: TraePanel): Promise<WebLoginStartResult>
    poll(panel: TraePanel, loginId: string): WebLoginPollResult
    cancel(panel: TraePanel, loginId: string): { done: true }
  }
}

async function readUsage(deps: NativeDeps, panel: TraePanel): Promise<UsagePayload> {
  // `detail=fast` is local-state only and omits `credits`; the strip and panel
  // both show live credit figures, so ask for the full document.
  return await traeWebUsage(deps.usage(), panel, { detail: 'full' })
}

function isZh(caps: { locale?: string } | undefined): boolean {
  return !String(caps?.locale ?? 'zh').startsWith('en')
}

function fmt(value: number): string {
  const rounded = Math.round(value * 100) / 100
  return String(rounded)
}

function shortDate(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

export function applyNative(ctx: Context, deps: NativeDeps): void {
  ctx.inject(['dshGo'], (nativeCtx) => {
    // `inject` hands a child Context, not the service itself: other native
    // plugins read `ctx.dshGo.*`. Treating the Context as the service makes
    // `strip()` throw and leaves every contribution `ready: false`.
    const dshGo = (nativeCtx as unknown as { dshGo: unknown }).dshGo as {
      strip(id: string, fn: (scope: unknown, emit: (value: Record<string, unknown>) => void, caps: { locale?: string }) => (() => void) | void): void
      panel(id: string, spec: {
        view: (scope: unknown, caps: { locale?: string }) => Record<string, unknown>
        data: (scope: unknown, emit: (value: Record<string, unknown>) => void, caps: { locale?: string }) => (() => void) | void
        actions?: Record<string, (scope: unknown, event: { locale?: string }) => unknown>
      }): void
      on(id: string, fn: (scope: unknown, event: { locale?: string }) => unknown): void
      refresh(id: string, scope?: unknown): void
    }

    let panel: TraePanel = 'cn'
    let login: { loginId: string; url: string } | undefined
    let loginMessage = ''
    let loginPollTimer: ReturnType<typeof setInterval> | undefined

    const cancelLogin = (): void => {
      if (loginPollTimer !== undefined) {
        clearInterval(loginPollTimer)
        loginPollTimer = undefined
      }
      if (login !== undefined) {
        try { deps.webLogin?.cancel(panel, login.loginId) } catch { /* ignore */ }
        login = undefined
      }
      loginMessage = ''
    }

    const startLogin = async (zh: boolean, force = false): Promise<{ link?: string; toast?: string; open?: string }> => {
      const webLogin = deps.webLogin
      if (webLogin === undefined) {
        return { toast: zh ? '当前宿主不支持网页登录' : 'Web sign-in is unavailable' }
      }
      if (!force) {
        try {
          const usage = await readUsage(deps, panel)
          if (usage.status === 'signed-in') {
            return { open: 'panel:trae-main', toast: zh ? `已登录 ${usage.accountName}` : `Signed in as ${usage.accountName}` }
          }
        } catch { /* fall through to sign-in */ }
      }
      cancelLogin()
      try {
        const started = await webLogin.start(panel)
        login = { loginId: started.loginId, url: started.url }
        loginMessage = ''
        // Poll in the background like WorkBuddy: when the browser callback
        // lands, refresh the strip and the main panel automatically.
        if (loginPollTimer !== undefined) clearInterval(loginPollTimer)
        loginPollTimer = setInterval(() => {
          const current = login
          if (current === undefined) return
          try {
            const answer = webLogin.poll(panel, current.loginId)
            if (answer.done !== true) return
            cancelLogin()
            if (answer.error === undefined) {
              try { dshGo.refresh('trae-state', {}) } catch { /* ignore */ }
              try { dshGo.refresh('trae-main', {}) } catch { /* ignore */ }
            }
          } catch { /* ignore */ }
        }, 3_000)
        return {
          link: started.url,
          toast: clip(zh ? '浏览器里登录 Trae，回来就生效' : 'Finish sign-in in the browser', 40),
        }
      } catch {
        return { toast: zh ? '发起登录失败，请重试' : 'Could not start sign-in' }
      }
    }

    const pollLogin = (zh: boolean): void => {
      const webLogin = deps.webLogin
      if (login === undefined || webLogin === undefined) return
      const current = login
      try {
        const result = webLogin.poll(panel, current.loginId)
        if (!result.done) {
          loginMessage = zh ? '等待网页登录完成…' : 'Waiting for sign-in…'
          return
        }
        if (login?.loginId === current.loginId) cancelLogin()
        loginMessage = result.error !== undefined ? result.error : (result.accountName ?? (zh ? '登录成功' : 'Signed in'))
        if (result.error === undefined) {
          try { dshGo.refresh('trae-state', {}) } catch { /* ignore */ }
          try { dshGo.refresh('trae-main', {}) } catch { /* ignore */ }
        }
      } catch {
        loginMessage = zh ? '登录状态读取失败' : 'Could not read sign-in status'
      }
    }

    const strip = (usage: UsagePayload | undefined, zh: boolean): Record<string, unknown> => {
      if (usage === undefined) return { text: zh ? 'Trae 未连接' : 'Trae offline', tone: 'warn' }
      if (usage.status !== 'signed-in') return { text: zh ? 'Trae 未登录' : 'Trae signed out', tone: 'warn' }
      const credits = usage.credits?.available
      return {
        text: credits === undefined
          ? (zh ? 'Trae 已登录' : 'Trae signed in')
          : (zh ? `Trae 剩余 ${fmt(credits)} 积分` : `Trae ${fmt(credits)} left`),
        icon: 'coin',
        tone: 'good',
      }
    }

    // One capsule, like WorkBuddy: signed in -> panel; signed out -> browser
    // login on the same region.
    dshGo.on('trae-open', async (_scope, event) => {
      const zh = isZh(event)
      const usage = await readUsage(deps, panel).catch(() => undefined)
      if (usage?.status === 'signed-in') return { open: 'panel:trae-main' }
      return await startLogin(zh, true)
    })

    dshGo.strip('trae-state', (scope, emit, caps) => {
      let stopped = false
      const zh = isZh(caps)
      const tick = async (): Promise<void> => {
        if (stopped) return
        try {
          const usage = await readUsage(deps, panel)
          if (stopped) return
          if (usage.status === 'signed-in' && usage.credits !== undefined) {
            recordDailyConsumed(usage.accountId, usage.credits.consumed)
          }
          emit(strip(usage, zh))
        } catch { emit(strip(undefined, zh)) }
      }
      void tick()
      const timer = setInterval(() => { void tick() }, 60_000)
      return () => { stopped = true; clearInterval(timer) }
    })

    dshGo.panel('trae-main', {
      view: (_scope, caps) => {
        const zh = isZh(caps)
        return {
          type: 'stack',
          title: zh ? 'Trae 积分' : 'Trae credits',
          children: [
            { type: 'actions', items: [
              { label: { $: 'data.loginLabel' }, action: 'login', icon: 'account' },
            ] },
            { type: 'metric', label: zh ? '剩余积分' : 'Credits left', value: { $: 'data.totalText' }, tone: { $: 'data.totalTone' }, caption: { $: 'data.totalCaption' } },
            { type: 'keyValue', items: { $: 'data.headItems' } },
            { type: 'keyValue', items: [
              [zh ? '今日已用' : 'Spent today', { $: 'data.usageCreditText' }],
              [zh ? '累计消耗' : 'Total consumed', { $: 'data.consumedText' }],
            ] },
            { type: 'list', items: { $: 'data.packages' } },
            { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
            { type: 'actions', items: [
              { label: zh ? '刷新' : 'Refresh', action: 'refresh', icon: 'refresh' },
              { label: { $: 'data.switchLabel' }, action: 'region' },
              { label: zh ? '打开授权页' : 'Open auth page', action: 'link', style: 'plain' },
            ] },
            { type: 'callout', text: zh
              ? '详细设置请打开网页版「我的 → 设置 → Trae」。'
              : 'Detailed settings are in the web app under Me → Settings → Trae.',
              tone: 'info' },
          ],
        }
      },
      data: (_scope, emit, caps) => {
        let stopped = false
        const zh = isZh(caps)
        const tick = async (): Promise<void> => {
          if (stopped) return
          try {
            const usage = await readUsage(deps, panel)
            if (stopped) return
            const signedIn = usage.status === 'signed-in'
            const credits = signedIn ? usage.credits : undefined
            const todayUsed = signedIn && credits !== undefined
              ? recordDailyConsumed(usage.accountId, credits.consumed).todayUsed
              : undefined
            const expiring = credits?.expiry
            const expiringText = expiring === undefined
              ? '—'
              : `${fmt(expiring.within7d.total)} ${zh ? '积分' : 'credits'}${expiring.within7d.packs > 0 ? ` · ${expiring.within7d.packs} ${zh ? '个包' : 'packs'}` : ''}`
            const cap = credits?.available
            const packs = (credits?.accounts ?? [])
              .filter(pack => pack.remain > 0)
              .sort((a, b) => (a.expiresAtMs ?? Number.POSITIVE_INFINITY) - (b.expiresAtMs ?? Number.POSITIVE_INFINITY))
              .slice(0, 8)
              .map(pack => ({
                title: clip(pack.displayDesc || (zh ? '积分包' : 'Package'), 20),
                subtitle: pack.expiresAtMs === undefined
                  ? (zh ? '无到期时间' : 'No expiry')
                  : `${shortDate(pack.expiresAtMs)} ${zh ? '到期' : 'expires'}`,
                trailing: fmt(pack.remain),
                tone: pack.remain <= 0 ? 'muted' : 'good',
              }))
            emit({
              totalText: cap === undefined ? '—' : fmt(cap),
              totalTone: cap === undefined ? 'warn' : cap <= 0 ? 'bad' : 'good',
              totalCaption: signedIn ? clip(usage.accountName, 18) : '',
              headItems: [
                [zh ? '区域' : 'Region', panel === 'cn' ? (zh ? '国内版' : 'CN') : (zh ? '国际版' : 'AI')],
                [zh ? '账号' : 'Account', signedIn ? clip(usage.accountName, 18) : '—'],
                [zh ? '即将过期' : 'Expiring', expiringText],
                [zh ? '最早到期' : 'Earliest', expiring === undefined ? '—' : shortDate(expiring.within7d.earliestExpiresAtMs)],
                [zh ? '账号数' : 'Accounts', String('accounts' in usage ? usage.accounts.length : 0)],
              ],
              usageCreditText: todayUsed === undefined ? '—' : `${fmt(todayUsed)} ${zh ? '积分' : 'credits'}`,
              consumedText: credits === undefined ? '—' : `${fmt(credits.consumed)} ${zh ? '积分' : 'credits'}`,
              packages: packs,
              note: signedIn
                ? (zh ? `数据来自本机 Trae 登录态 · 当前 ${panel === 'cn' ? '国内版' : '国际版'}` : `Trae ${panel} · live credits`)
                : (zh ? '尚未登录，点上方「网页登录」授权。' : 'Signed out — tap "Sign in" above.'),
              noteTone: signedIn ? 'info' : 'warn',
              loginLabel: signedIn ? (zh ? '网页登录 / 加账号' : 'Sign in / add account') : (zh ? '网页登录' : 'Sign in'),
              switchLabel: panel === 'cn' ? (zh ? '切到国际版' : 'Switch to AI') : (zh ? '切到国内版' : 'Switch to CN'),
            })
            if (login !== undefined) pollLogin(zh)
          } catch {
            emit({
              totalText: '—', totalTone: 'bad', totalCaption: '',
              headItems: [[zh ? '区域' : 'Region', panel === 'cn' ? (zh ? '国内版' : 'CN') : (zh ? '国际版' : 'AI')]],
              usageCreditText: '—', consumedText: '—', packages: [],
              note: zh ? '用量读取失败，请稍后刷新。' : 'Could not read usage.',
              noteTone: 'bad',
              loginLabel: zh ? '网页登录' : 'Sign in',
              switchLabel: panel === 'cn' ? (zh ? '切到国际版' : 'Switch to AI') : (zh ? '切到国内版' : 'Switch to CN'),
            })
          }
        }
        void tick()
        const timer = setInterval(() => { void tick() }, 3_000)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        login: async (_scope, event) => await startLogin(isZh(event), true),
        link: (_scope, event) => {
          if (login === undefined) return { toast: isZh(event) ? '请先点「网页登录」发起授权' : 'Start sign-in first' }
          return { link: login.url }
        },
        refresh: async (_scope, event) => {
          const zh = isZh(event)
          try { dshGo.refresh('trae-state', {}) } catch { /* ignore */ }
          return { refresh: true, toast: clip(zh ? '已刷新' : 'Refreshed', 40) }
        },
        region: () => {
          cancelLogin()
          panel = panel === 'cn' ? 'ai' : 'cn'
          return { refresh: true }
        },
      },
    })
  })
}
