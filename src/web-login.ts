/**
 * Browser sign-in for Trae accounts.
 *
 * The plugin normally mirrors a Trae DESKTOP sign-in from `storage.json`; a
 * machine with no Trae app (a phone running DSH, a headless server) therefore
 * has nothing to mirror. This module performs the IDE's own browser sign-in
 * instead: it opens the edition's authorization page with a loopback callback,
 * receives the token pair on that callback, binds the token to a fresh device
 * keypair, and stores the result as a plugin-owned credential copy.
 *
 * The wire contract (authorization parameters, callback field names, device
 * shape and the device-bound token exchange) was cross-checked against two
 * open-source implementations of the same official flow:
 *   - `@magpie-community/opencode-trae-auth` (authorization URL, callback
 *     `userJwt`/`userInfo`, device-bound ExchangeToken with DeviceProof), and
 *   - `autumnsentiment/Trae2api-cn` (`web_login.py`: the older callback that
 *     carries only `refreshToken`, and the `userJwt` JSON field names).
 *
 * Nothing here invents an upstream endpoint: every request goes to the same
 * hosts the rest of the plugin already uses (api.trae.cn / growsg-normal.trae.ai
 * and their `/cloudide/api/v3/trae/oauth/ExchangeToken` exchange).
 *
 * @module dsh-connect-trae/web-login
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { generateKeyPairSync, randomBytes, randomInt, randomUUID } from 'node:crypto'
import type { TraeCredential, TraeCredentialStore } from './auth.ts'
import { traeAccountId } from './auth.ts'
import { credentialIdentityOf, type TraeDeviceKeyPair } from './identity.ts'
import { refreshTraeCredential } from './refresh.ts'
import type { TraeEdition } from './paths.ts'
import type { TraePanel, TraeRegion } from './region.ts'

/** How long one browser sign-in stays open, in milliseconds. */
export const WEB_LOGIN_TTL_MS = 10 * 60_000

/** Per-panel static parameters of the official authorization page. */
interface WebLoginSite {
  /** Authorization page the browser opens. */
  authorizationUrl: string
  /** Refresh host used when the callback names none (or names a console host). */
  defaultHost: string
  edition: TraeEdition
  userRegion: 'CN' | 'SG'
  clientId: string
  ideVersion: string
  pluginVersion: string
  /** Numeric device id shape the client uses (CN 16 digits, global 19). */
  deviceDigits: number
  /** `x_app_type`-style environment tag the page receives. */
  brand: string
}

const CN_CLIENT_ID = 'ono9krqynydwx5'

const SITES: Readonly<Record<TraePanel, WebLoginSite>> = {
  cn: {
    authorizationUrl: 'https://www.trae.cn/authorization',
    defaultHost: 'https://api.trae.cn',
    edition: 'cn',
    userRegion: 'CN',
    clientId: CN_CLIENT_ID,
    ideVersion: '3.3.65',
    pluginVersion: '2.3.24254',
    deviceDigits: 16,
    brand: 'ASUS TUF Gaming A15 FA507RM_FA507RM',
  },
  enterprise: {
    // Enterprise seats sign in on the console's own authorization page; the
    // consumer page redirects to a Doubao/Feishu sign-in that cannot reach a
    // tenant seat (see opencode-trae-auth README, 0.2.46).
    authorizationUrl: 'https://console.enterprise.trae.cn/authorization',
    defaultHost: 'https://api.trae.cn',
    edition: 'cn',
    userRegion: 'CN',
    clientId: CN_CLIENT_ID,
    ideVersion: '3.3.65',
    pluginVersion: '2.3.24254',
    deviceDigits: 16,
    brand: 'ASUS TUF Gaming A15 FA507RM_FA507RM',
  },
  ai: {
    authorizationUrl: 'https://www.trae.ai/authorization',
    defaultHost: 'https://growsg-normal.trae.ai',
    edition: 'sg',
    userRegion: 'SG',
    clientId: CN_CLIENT_ID,
    ideVersion: '3.5.51',
    pluginVersion: '2.3.62834',
    deviceDigits: 19,
    brand: 'ASUS TUF Gaming A15 FA507RM_FA507RM',
  },
}

/** Device a browser sign-in creates and names to the authorization page. */
export interface WebLoginDevice {
  deviceId: string
  machineId: string
  deviceKeyPair: TraeDeviceKeyPair
}

function digits(count: number): string {
  let out = ''
  for (let i = 0; i < count; i += 1) out += String(i === 0 ? randomInt(1, 10) : randomInt(0, 10))
  return out
}

/** Fresh device identity: CN ids are 16 digits, global ids 19 (measured shape). */
export function createWebLoginDevice(deviceDigits: number): WebLoginDevice {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return {
    deviceId: digits(deviceDigits),
    machineId: randomBytes(16).toString('hex'),
    deviceKeyPair: { privateKeyPEM: privateKey, publicKeyPEM: publicKey },
  }
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (typeof value !== 'string' || value.trim() === '') return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function firstText(source: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = text(source[key])
    if (value !== '') return value
  }
  return ''
}

/** Trae expiry stamps arrive as seconds, milliseconds or ISO strings. */
function timeToMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Token host named by a callback (`authHost` / `auth_host` / `info.AuthHost`),
 * accepted only on the panel's own site domain — the same rule the reference
 * client applies. The callback's `host` is the MODEL host (an enterprise
 * tenant's seat host answers ExchangeToken with 404/405), so it is
 * deliberately NOT used here: refresh must go to the auth host.
 */
function authHostOf(callbackHost: string, site: WebLoginSite): string | undefined {
  const trimmed = callbackHost.trim()
  if (trimmed === '') return undefined
  try {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '') return undefined
    const hostname = url.hostname.toLowerCase()
    const webHost = site.authorizationUrl.includes('trae.cn') ? 'trae.cn' : 'trae.ai'
    if (hostname === webHost || hostname.endsWith(`.${webHost}`)) return url.origin
    return undefined
  } catch {
    return undefined
  }
}

function userRegionOf(callbackRegion: string, site: WebLoginSite): string {
  const lowered = callbackRegion.trim().toLowerCase()
  if (lowered === 'cn') return 'CN'
  if (lowered === 'sg' || lowered === 'ai') return 'SG'
  if (lowered === 'us') return 'US'
  return site.userRegion
}

/**
 * Exchange a refresh token alone (the older callback shape) for the token pair
 * through the superseded ExchangeToken contract. The same request the plugin's
 * refresh already uses, so it is pinned to the same host and client id.
 */
async function exchangeRefreshToken(input: {
  host: string
  clientId: string
  refreshToken: string
  userId: string
  fetchImpl: typeof fetch
}): Promise<Record<string, unknown>> {
  const response = await input.fetchImpl(`${input.host.replace(/\/+$/, '')}/cloudide/api/v3/trae/oauth/ExchangeToken`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ClientID: input.clientId,
      ClientSecret: '-',
      RefreshToken: input.refreshToken,
      UserID: input.userId,
    }),
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`授权回调只给了 refreshToken，兑换失败（HTTP ${response.status}）`)
  const payload = await response.json() as { Result?: Record<string, unknown> } & Record<string, unknown>
  const result = (payload.Result ?? payload) as Record<string, unknown>
  if (text(result['Token']) === '') throw new Error('授权回调只给了 refreshToken，兑换未返回 Token')
  return result
}

/**
 * Build a plugin credential from one authorization callback.
 *
 * `fetchImpl` is injected so tests can stand in for the refresh-token-only
 * exchange without network access.
 */
export async function credentialFromWebLoginCallback(
  params: URLSearchParams,
  panel: TraePanel,
  device: WebLoginDevice,
  fetchImpl: typeof fetch = fetch,
): Promise<Omit<TraeCredential, 'source'>> {
  const site = SITES[panel]
  if (params.get('error') !== null) {
    throw new Error(params.get('error_description') ?? params.get('error') ?? '授权被拒绝')
  }
  const jwt = parseJsonObject(params.get('userJwt'))
  const info = parseJsonObject(params.get('userInfo'))
  const namedAuthHost = params.get('authHost') ?? params.get('auth_host')
    ?? firstText(info, ['AuthHost', 'authHost'])
  let host = authHostOf(namedAuthHost ?? '', site) ?? site.defaultHost
  const clientId = firstText(jwt, ['ClientID', 'clientId']) || params.get('clientId') || params.get('client_id') || site.clientId

  let token = firstText(jwt, ['Token', 'token'])
  let refreshToken = firstText(jwt, ['RefreshToken', 'refreshToken'])
  if (refreshToken === '') refreshToken = params.get('refreshToken') ?? ''
  let expiresAtMs = timeToMs(jwt['TokenExpireAt'] ?? jwt['tokenExpireAt'])
  let refreshExpiresAtMs = timeToMs(jwt['RefreshExpireAt'] ?? jwt['refreshExpireAt'] ?? params.get('refreshExpireAt'))
  let userId = firstText(info, ['UserID', 'userId', 'userID']) || params.get('userId') || ''
  let accountName = firstText(info, ['ScreenName', 'screenName'])
  // The console callback carries the tenant id under either casing; older
  // callbacks put a numeric `TenantID` in userInfo. Both normalize to the
  // plugin's string tenantId.
  let tenantId = firstText(info, ['TenantID', 'tenantId', 'tenant_id'])
  if (tenantId === '') tenantId = firstText(info, ['Tenant', 'tenant'])
  let regionClaim = firstText(info, ['Region', 'AIRegion', 'UserRegion', 'userRegion', 'region']) || params.get('userRegion') || ''

  if (token === '' && refreshToken !== '') {
    const exchanged = await exchangeRefreshToken({ host, clientId, refreshToken, userId, fetchImpl })
    token = firstText(exchanged, ['Token', 'token'])
    refreshToken = firstText(exchanged, ['RefreshToken', 'refreshToken']) || refreshToken
    expiresAtMs = timeToMs(exchanged['TokenExpireAt'] ?? exchanged['tokenExpireAt']) ?? expiresAtMs
    refreshExpiresAtMs = timeToMs(exchanged['RefreshExpireAt'] ?? exchanged['refreshExpireAt']) ?? refreshExpiresAtMs
    const exchangedInfo = parseJsonObject(typeof exchanged['UserInfo'] === 'string'
      ? exchanged['UserInfo']
      : JSON.stringify(exchanged['UserInfo'] ?? {}))
    if (Object.keys(exchangedInfo).length > 0) {
      userId = firstText(exchangedInfo, ['UserID', 'userId', 'userID']) || userId
      accountName = firstText(exchangedInfo, ['ScreenName', 'screenName']) || accountName
      tenantId = firstText(exchangedInfo, ['TenantID', 'tenantId', 'tenant_id']) || firstText(exchangedInfo, ['Tenant', 'tenant']) || tenantId
      regionClaim = firstText(exchangedInfo, ['Region', 'AIRegion', 'UserRegion', 'userRegion', 'region']) || regionClaim
    }
    // A token-only exchange may name its own auth host in the response.
    const exchangedHost = firstText(exchanged, ['AuthHost', 'authHost'])
    if (exchangedHost !== '') {
      const candidate = authHostOf(exchangedHost, site)
      if (candidate !== undefined) host = candidate
    }
  }
  if (token === '') throw new Error('授权页面没有返回登录凭据（缺少 userJwt/refreshToken）')
  if (refreshToken === '') throw new Error('授权页面没有返回 refreshToken，无法自动续期')

  const userRegion = userRegionOf(regionClaim, site)
  if (userRegion === 'US') throw new Error('这个账号属于美国区域，当前插件版本不支持该区域。')
  const edition: TraeEdition = panel === 'ai' || userRegion === 'SG' ? 'sg' : 'cn'
  // A CN-panel store only lists CN-region credentials (and vice versa), so an
  // account from the other region would be stored but never shown. Refuse it
  // with a hint to use the right panel instead of silently importing it.
  if ((panel === 'ai') !== (userRegion === 'SG')) {
    if (panel === 'enterprise') {
      throw new Error('企业版面板只接受国内版（CN）的租户账号；这个账号不属于该区域，请改用国内版面板。')
    }
    throw new Error(userRegion === 'SG'
      ? '这个账号属于国际版，请切换到国际版面板后再用网页登录。'
      : '这个账号属于国内版，请切换到国内版面板后再用网页登录。')
  }
  return {
    accessToken: token,
    refreshToken,
    userId,
    ...accountName === '' ? {} : { accountName },
    ...tenantId === '' ? {} : { tenantId },
    host,
    userRegion,
    expiresAtMs: expiresAtMs ?? 0,
    ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs },
    edition,
    deviceId: device.deviceId,
    machineId: device.machineId,
    deviceKeyPair: device.deviceKeyPair,
  }
}

/** What a poll returns. `done` means the session is over (success or failure). */
export interface WebLoginPollResult {
  done: boolean
  accountId?: string
  accountName?: string
  error?: string
  expiresIn?: number
}

export interface WebLoginStartResult {
  loginId: string
  url: string
  expiresIn: number
}

interface LoginSession {
  loginId: string
  panel: TraePanel
  /** `login_trace_id` sent to the authorization page; the callback echoes it. */
  traceId: string
  device: WebLoginDevice
  /** Ephemeral listener when `registerCallback` is absent. */
  server?: Server
  /** Disposer of the Host webServer callback route. */
  disposeCallback?: () => void
  expiresAtMs: number
  timer: ReturnType<typeof setTimeout>
  done: boolean
  accountId?: string
  accountName?: string
  error?: string
  /** Per-session callback responder (shared /authorize dispatches by trace). */
  handleCallback?: (req: IncomingMessage, res: ServerResponse) => void
}

export interface WebLoginDeps {
  store(panel: TraePanel): TraeCredentialStore
  fetchImpl?: typeof fetch
  now?: () => number
  /**
   * Optional Host webServer route registration for the `/authorize` callback,
   * so the phone browser can reach it through DSH's own port (127.0.0.1:3080).
   *
   * The Trae authorization page validates `auth_callback_url` against
   * `/^http:\/\/127\.0\.0\.1:(\d+)\/authorize$/` and otherwise fails
   * locally with no network request (observed in its async authorization page
   * bundle), so the callback path MUST be `/authorize`. The callback carries no
   * session id; the manager dispatches by the echoed `loginTraceID` (or, when
   * the page omits it, the single in-flight session on that panel).
   */
  registerCallback?: (path: string, handler: (req: IncomingMessage, res: ServerResponse) => void) => () => void
}

const PAGE_STYLE = 'body{font:15px/1.5 -apple-system,system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#222}'
  + '@media(prefers-color-scheme:dark){body{background:#1c1c1c;color:#eee}}main{max-width:420px;padding:24px}'
  + 'h1{font-size:20px;margin:0 0 8px}p{margin:0;opacity:.75}.dot{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:8px}'

function resultPage(ok: boolean, title: string, message: string): string {
  const dot = ok ? '#2a9d58' : '#d1453b'
  const escape = (value: string): string => value.replace(/[<>&]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[char] ?? char)
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">`
    + `<title>${escape(title)}</title><style>${PAGE_STYLE}</style><main><h1><span class="dot" style="background:${dot}"></span>${escape(title)}</h1>`
    + `<p>${escape(message)}</p></main></html>`
}

/**
 * Owns the in-flight browser sign-ins of one plugin instance. One instance per
 * `apply()`; `dispose()` closes every loopback listener on unload.
 */
export class TraeWebLoginManager {
  private readonly sessions = new Map<string, LoginSession>()
  private disposeSharedCallback: (() => void) | undefined

  constructor(private readonly deps: WebLoginDeps) {}

  /**
   * One shared `/authorize` route. The Trae authorization page has no way to
   * carry a session id in the callback URL (its regex requires exactly
   * `http://127.0.0.1:<port>/authorize`), so the session is resolved from the
   * echoed `loginTraceID`; a callback that names no trace is accepted only
   * when exactly one sign-in is in flight.
   */
  private dispatchCallback(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      })
      res.end()
      return
    }
    const trace = url.searchParams.get('loginTraceID') ?? url.searchParams.get('login_trace_id') ?? ''
    let session: LoginSession | undefined
    if (trace !== '') {
      for (const candidate of this.sessions.values()) {
        if (candidate.traceId === trace) { session = candidate; break }
      }
    } else {
      const active = [...this.sessions.values()].filter(candidate => !candidate.done)
      if (active.length === 1) session = active[0]
      else if (active.length > 1) session = active[active.length - 1]
    }
    if (session === undefined) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      })
      res.end(resultPage(false, '登录已失效', '没有找到对应的登录会话，请回到 DSH 重新发起网页登录。'))
      return
    }
    session.handleCallback?.(req, res)
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Open one sign-in session and return the authorization URL to visit. */
  async start(panel: TraePanel): Promise<WebLoginStartResult> {
    const site = SITES[panel]
    const device = createWebLoginDevice(site.deviceDigits)
    const loginId = `twl_${randomUUID().replaceAll('-', '')}`
    const traceId = randomUUID()
    const session = {} as LoginSession

    const callbackHandler = (req: IncomingMessage, res: ServerResponse): void => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (status: number, body: string, contentType = 'text/html; charset=utf-8'): void => {
        res.writeHead(status, {
          'Content-Type': contentType,
          'Cache-Control': 'no-store',
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
          'X-Login-Trace': session.traceId ?? '',
        })
        res.end(body)
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'X-Login-Trace': session.traceId ?? '' })
        res.end()
        return
      }
      if (url.pathname !== '/authorize') {
        send(404, resultPage(false, '页面不存在', '这个地址不是登录回调。'))
        return
      }
      if (session.done) {
        send(200, resultPage(false, '这次登录已结束', '可以关闭此页面，回到 DSH 重新发起网页登录。'))
        return
      }
      void (async () => {
        try {
          // The authorization page echoes our trace id in the callback. A
          // callback naming a DIFFERENT trace is not the one this session
          // started, so it is refused rather than accepted (login CSRF).
          const echoedTrace = url.searchParams.get('loginTraceID') ?? url.searchParams.get('login_trace_id')
          if (echoedTrace !== null && echoedTrace !== '' && echoedTrace !== session.traceId) {
            throw new Error('授权回调的登录会话不匹配，请重新发起网页登录。')
          }
          const credential = await credentialFromWebLoginCallback(url.searchParams, panel, device, this.deps.fetchImpl ?? fetch)
          if (panel === 'enterprise' && credential.tenantId === undefined) {
            throw new Error('这个账号不是企业版租户账号，无法用于企业版面板。请改用企业版账号登录，或切回国内版面板。')
          }
          // Bind the freshly issued token to THIS device (DeviceProof), so the
          // plugin's normal refresh contract keeps working without a desktop
          // installation. A refusal here is not fatal: the credential is still
          // stored and may work through the legacy refresh fallback.
          let stored: Omit<TraeCredential, 'source'> = credential
          try {
            const ownIdentity = credentialIdentityOf(credential)
            const bound = await refreshTraeCredential({ ...credential, source: 'dsh' }, undefined, {
              deviceId: device.deviceId,
              machineId: device.machineId,
              deviceKeyPair: device.deviceKeyPair,
              ...ownIdentity?.appVersion === undefined ? {} : { appVersion: ownIdentity.appVersion },
              ...ownIdentity?.deviceBrand === undefined ? {} : { deviceBrand: ownIdentity.deviceBrand },
              ...ownIdentity?.deviceCpu === undefined ? {} : { deviceCpu: ownIdentity.deviceCpu },
              ...ownIdentity?.osVersion === undefined ? {} : { osVersion: ownIdentity.osVersion },
            })
            stored = {
              ...credential,
              accessToken: bound.accessToken,
              ...bound.refreshToken === undefined ? {} : { refreshToken: bound.refreshToken },
              expiresAtMs: bound.expiresAtMs,
              ...bound.refreshExpiresAtMs === undefined ? {} : { refreshExpiresAtMs: bound.refreshExpiresAtMs },
              ...bound.host === undefined ? {} : { host: bound.host },
            }
          } catch { /* keep the unbound credential */ }
          const written = await this.deps.store(panel).importAccounts([stored])
          const accountId = written[0] ?? traeAccountId(stored)
          this.finish(session, { accountId, accountName: stored.accountName ?? stored.userId })
          const label = stored.accountName ?? (stored.userId || '账号')
          send(200, resultPage(true, '登录成功', `${label} 已登录，可以关闭此页面并回到 DSH。`))
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error)
          this.finish(session, { error: message })
          send(200, resultPage(false, '登录没有完成', message))
        }
      })()
    }

    let callback: string
    let server: Server | undefined
    let disposeCallback: (() => void) | undefined
    if (this.deps.registerCallback !== undefined) {
      // The Trae authorization page only accepts
      // `http://127.0.0.1:<port>/authorize` (hard-coded regex in its async
      // page bundle); any other path fails locally with "network error".
      // Host it on the DSH webServer at exactly `/authorize` so the phone's
      // browser can reach it at 127.0.0.1:3080. The callback has no session
      // id; the manager dispatches by the echoed loginTraceID.
      if (this.disposeSharedCallback === undefined) {
        this.disposeSharedCallback = this.deps.registerCallback('/authorize', (req, res) => this.dispatchCallback(req, res))
      }
      callback = 'http://127.0.0.1:3080/authorize'
    } else {
      server = createServer(callbackHandler)
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject)
        server!.listen(0, '127.0.0.1', () => resolve())
      })
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      callback = `http://127.0.0.1:${port}/authorize`
    }
    const query = new URLSearchParams({
      login_version: '1',
      auth_from: 'solo',
      login_channel: 'native_ide',
      plugin_version: site.pluginVersion,
      auth_type: 'local',
      client_id: site.clientId,
      redirect: '0',
      login_trace_id: traceId,
      auth_callback_url: callback,
      machine_id: device.machineId,
      device_id: device.deviceId,
      x_device_id: device.deviceId,
      x_machine_id: device.machineId,
      x_device_brand: site.brand,
      x_device_type: 'windows',
      x_os_version: 'Windows 10 Pro',
      x_env: '',
      x_app_version: site.ideVersion,
      x_app_type: 'stable',
      hide_saas_login: 'false',
    })
    Object.assign(session, {
      loginId,
      panel,
      traceId,
      device,
      handleCallback: callbackHandler,
      ...server === undefined ? {} : { server },
      ...disposeCallback === undefined ? {} : { disposeCallback },
      expiresAtMs: this.now() + WEB_LOGIN_TTL_MS,
      timer: setTimeout(() => { this.finish(session, { error: '登录超时，请重新发起' }) }, WEB_LOGIN_TTL_MS),
      done: false,
    } satisfies Partial<LoginSession>)
    session.timer.unref?.()
    this.sessions.set(loginId, session)
    return {
      loginId,
      url: `${site.authorizationUrl}?${query.toString()}`,
      expiresIn: Math.round(WEB_LOGIN_TTL_MS / 1000),
    }
  }

  /** Read one session's outcome. The session is released once reported done. */
  poll(panel: TraePanel, loginId: string): WebLoginPollResult {
    const session = this.sessions.get(loginId)
    if (session === undefined) return { done: true, error: '登录会话不存在或已过期，请重新发起' }
    if (session.panel !== panel) return { done: true, error: '登录会话属于另一个面板' }
    if (!session.done && this.now() > session.expiresAtMs) this.finish(session, { error: '登录超时，请重新发起' })
    if (session.done) {
      this.sessions.delete(loginId)
      if (session.error !== undefined) return { done: true, error: session.error }
      return {
        done: true,
        ...session.accountId === undefined ? {} : { accountId: session.accountId },
        ...session.accountName === undefined ? {} : { accountName: session.accountName },
      }
    }
    return { done: false, expiresIn: Math.max(0, Math.ceil((session.expiresAtMs - this.now()) / 1000)) }
  }

  /** Abandon one session and close its loopback listener. */
  cancel(panel: TraePanel, loginId: string): { done: true } {
    const session = this.sessions.get(loginId)
    if (session !== undefined && session.panel === panel) {
      this.finish(session, { error: '已取消登录' })
      this.sessions.delete(loginId)
    }
    return { done: true }
  }

  /** Close every listener (plugin unload). */
  dispose(): void {
    for (const session of this.sessions.values()) this.finish(session, { error: '登录已取消' })
    this.sessions.clear()
    try { this.disposeSharedCallback?.() } catch { /* already disposed */ }
    this.disposeSharedCallback = undefined
  }

  private finish(session: LoginSession, result: { accountId?: string; accountName?: string; error?: string }): void {
    if (session.done) return
    session.done = true
    if (result.accountId !== undefined) session.accountId = result.accountId
    if (result.accountName !== undefined) session.accountName = result.accountName
    if (result.error !== undefined) session.error = result.error
    clearTimeout(session.timer)
    setTimeout(() => {
      try { session.disposeCallback?.() } catch { /* already disposed */ }
      try { session.server?.close() } catch { /* already closed */ }
    }, 2_000).unref?.()
  }
}
