/**
 * Browser sign-in: callback parsing, loopback session lifecycle, and the
 * credential that is stored for a machine with no Trae desktop install.
 */
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TraeCredentialStore } from '../src/auth.ts'
import {
  createWebLoginDevice,
  credentialFromWebLoginCallback,
  TraeWebLoginManager,
  WEB_LOGIN_TTL_MS,
} from '../src/web-login.ts'

const temp = (): Promise<string> => mkdtemp(join(tmpdir(), 'trae-web-login-'))
/** Captured before any `vi.stubGlobal('fetch')` so loopback requests stay real. */
const realFetch = globalThis.fetch

function callbackParams(over: Record<string, string> = {}): URLSearchParams {
  return new URLSearchParams({
    userJwt: JSON.stringify({
      Token: 'access-fixture',
      RefreshToken: 'refresh-fixture',
      TokenExpireAt: Date.now() + 3_600_000,
      ClientID: 'ono9krqynydwx5',
    }),
    userInfo: JSON.stringify({
      UserID: '100000000000000001',
      ScreenName: 'demo-web-user',
      Region: 'CN',
      Host: 'https://api.trae.cn',
    }),
    ...over,
  })
}

afterEach(() => { vi.unstubAllGlobals() })

describe('credentialFromWebLoginCallback', () => {
  it('parses the userJwt + userInfo callback into a CN credential with its device', async () => {
    const device = createWebLoginDevice(16)
    const credential = await credentialFromWebLoginCallback(callbackParams(), 'cn', device)
    expect(credential.accessToken).toBe('access-fixture')
    expect(credential.refreshToken).toBe('refresh-fixture')
    expect(credential.userId).toBe('100000000000000001')
    expect(credential.accountName).toBe('demo-web-user')
    expect(credential.edition).toBe('cn')
    expect(credential.userRegion).toBe('CN')
    expect(credential.host).toBe('https://api.trae.cn')
    expect(credential.deviceId).toBe(device.deviceId)
    expect(credential.machineId).toBe(device.machineId)
    expect(credential.deviceKeyPair?.publicKeyPEM).toBe(device.deviceKeyPair.publicKeyPEM)
    expect(credential.expiresAtMs).toBeGreaterThan(Date.now())
  })

  it('marks an enterprise tenant from userInfo and a console host falls back to the API host', async () => {
    const device = createWebLoginDevice(16)
    const credential = await credentialFromWebLoginCallback(
      callbackParams({
        userInfo: JSON.stringify({
          UserID: '100000000000000002',
          ScreenName: 'demo-team-user',
          TenantID: '200000000000000001',
          Host: 'https://console.enterprise.trae.cn',
          Region: 'CN',
        }),
      }),
      'enterprise',
      device,
    )
    expect(credential.tenantId).toBe('200000000000000001')
    // console.enterprise answers ExchangeToken with 404, so refresh must use api.trae.cn.
    expect(credential.host).toBe('https://api.trae.cn')
  })

  it('exchanges a refresh-token-only callback for the token pair', async () => {
    const urls: string[] = []
    const fetchImpl = vi.fn(async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify({
        Result: {
          Token: 'exchanged-access',
          RefreshToken: 'exchanged-refresh',
          TokenExpireAt: Date.now() + 3_600_000,
          UserInfo: JSON.stringify({ UserID: '100000000000000003', ScreenName: 'demo-old-flow', Region: 'CN' }),
        },
      }), { status: 200 })
    }) as unknown as typeof fetch
    const device = createWebLoginDevice(16)
    const credential = await credentialFromWebLoginCallback(
      new URLSearchParams({ refreshToken: 'only-refresh', userId: '100000000000000003' }),
      'cn',
      device,
      fetchImpl,
    )
    expect(urls[0]).toContain('/cloudide/api/v3/trae/oauth/ExchangeToken')
    expect(credential.accessToken).toBe('exchanged-access')
    expect(credential.refreshToken).toBe('exchanged-refresh')
    expect(credential.accountName).toBe('demo-old-flow')
  })

  it('refuses a callback with neither a token nor a refresh token', async () => {
    await expect(credentialFromWebLoginCallback(new URLSearchParams({ userInfo: '{}' }), 'cn', createWebLoginDevice(16)))
      .rejects.toThrow(/没有返回登录凭据/)
  })

  it('surfaces an authorization error', async () => {
    await expect(credentialFromWebLoginCallback(new URLSearchParams({ error: 'access_denied', error_description: '用户拒绝' }), 'cn', createWebLoginDevice(16)))
      .rejects.toThrow('用户拒绝')
  })

  it('maps a global callback to the sg edition and grows the device id shape', async () => {
    const device = createWebLoginDevice(19)
    expect(device.deviceId).toHaveLength(19)
    const credential = await credentialFromWebLoginCallback(
      callbackParams({
        userInfo: JSON.stringify({ UserID: '100000000000000004', ScreenName: 'demo-global', Region: 'SG' }),
      }),
      'ai',
      device,
    )
    expect(credential.edition).toBe('sg')
    expect(credential.userRegion).toBe('SG')
    expect(credential.deviceId).toHaveLength(19)
  })

  it('accepts a callback authHost on the site domain and ignores the model host', async () => {
    const device = createWebLoginDevice(16)
    const credential = await credentialFromWebLoginCallback(
      callbackParams({
        authHost: 'https://api.trae.cn',
        host: 'https://trae-api-cn.mchost.guru',
        userInfo: JSON.stringify({
          UserID: '100000000000000005',
          ScreenName: 'demo-host-user',
          Region: 'CN',
          Host: 'https://console.enterprise.trae.cn',
        }),
      }),
      'cn',
      device,
    )
    expect(credential.host).toBe('https://api.trae.cn')

    // A foreign authHost must not be accepted; the panel default wins.
    const foreign = await credentialFromWebLoginCallback(
      callbackParams({ authHost: 'https://evil.example/collect' }),
      'cn',
      device,
    )
    expect(foreign.host).toBe('https://api.trae.cn')
  })

  it('refuses a CN account on the global panel and a US account everywhere', async () => {
    const device = createWebLoginDevice(19)
    await expect(credentialFromWebLoginCallback(callbackParams(), 'ai', device))
      .rejects.toThrow(/请切换到国内版面板/)
    const us = callbackParams({
      userInfo: JSON.stringify({ UserID: '100000000000000006', ScreenName: 'demo-us', Region: 'US' }),
    })
    await expect(credentialFromWebLoginCallback(us, 'ai', device)).rejects.toThrow(/美国区域/)
  })

  it('reads a tenant from either TenantID or Tenant in userInfo', async () => {
    const device = createWebLoginDevice(16)
    const credential = await credentialFromWebLoginCallback(
      callbackParams({
        userInfo: JSON.stringify({
          UserID: '100000000000000007',
          ScreenName: 'demo-tenant-lower',
          Tenant: '200000000000000002',
          Region: 'CN',
        }),
      }),
      'enterprise',
      device,
    )
    expect(credential.tenantId).toBe('200000000000000002')
  })
})

describe('TraeWebLoginManager', () => {
  async function managerWithStore(ownPath: string): Promise<{ manager: TraeWebLoginManager; store: TraeCredentialStore }> {
    const store = new TraeCredentialStore({
      storagePath: join(ownPath, '..', 'none.json'),
      edition: 'cn',
      ownPath,
      refresh: async () => { throw new Error('unused') },
    })
    return { manager: new TraeWebLoginManager({ store: () => store, fetchImpl: vi.fn() as unknown as typeof fetch }), store }
  }

  it('opens a loopback callback URL carrying a device and expires a stale session', async () => {
    const dir = await temp()
    const { manager } = await managerWithStore(join(dir, 'own.json'))
    const started = await manager.start('cn')
    const url = new URL(started.url)
    expect(url.origin).toBe('https://www.trae.cn')
    expect(url.pathname).toBe('/authorization')
    expect(url.searchParams.get('client_id')).toBe('ono9krqynydwx5')
    expect(url.searchParams.get('device_id')).toMatch(/^\d{16}$/)
    expect(url.searchParams.get('auth_callback_url')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/authorize$/)
    expect(started.expiresIn).toBe(Math.round(WEB_LOGIN_TTL_MS / 1000))
    expect(manager.poll('cn', started.loginId).done).toBe(false)
    manager.cancel('cn', started.loginId)
    expect(manager.poll('cn', started.loginId).done).toBe(true)
    manager.dispose()
  })

  it('rejects polling a session from another panel and unknown ids', async () => {
    const dir = await temp()
    const { manager } = await managerWithStore(join(dir, 'own.json'))
    const started = await manager.start('cn')
    expect(manager.poll('ai', started.loginId)).toMatchObject({ done: true, error: expect.stringContaining('另一个面板') })
    expect(manager.poll('cn', 'twl_missing')).toMatchObject({ done: true, error: expect.stringContaining('不存在') })
    manager.cancel('cn', started.loginId)
    manager.dispose()
  })

  it('stores a browser-signed-in account as a plugin-owned copy with its device', async () => {
    const dir = await temp()
    const own = join(dir, 'own.json')
    const store = new TraeCredentialStore({
      storagePath: join(dir, 'none.json'),
      edition: 'cn',
      ownPath: own,
      // Device-bound refresh succeeds in this test, so the stored credential
      // is the bound one. Real transport is stubbed below via fetch.
      refresh: async credential => ({
        accessToken: 'bound-access',
        refreshToken: 'bound-refresh',
        expiresAtMs: Date.now() + 3_600_000,
      }),
    })
    const manager = new TraeWebLoginManager({
      store: () => store,
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        Result: {
          Token: 'bound-access',
          RefreshToken: 'bound-refresh',
          TokenExpireAt: Date.now() + 3_600_000,
        },
      }), { status: 200 })) as unknown as typeof fetch,
    })
    // The device-bound exchange inside the manager uses the global fetch (the
    // same function the plugin's normal refresh uses), so stub that too.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      Result: {
        Token: 'bound-access',
        RefreshToken: 'bound-refresh',
        TokenExpireAt: Date.now() + 3_600_000,
      },
    }), { status: 200 })))
    const started = await manager.start('cn')
    const callback = new URL(started.url).searchParams.get('auth_callback_url')!
    const response = await realFetch(`${callback}?${callbackParams().toString()}`)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('登录成功')

    const doc = JSON.parse(await readFile(own, 'utf8'))
    expect(doc.credentials).toHaveLength(1)
    expect(doc.credentials[0]).toMatchObject({
      accessToken: 'bound-access',
      refreshToken: 'bound-refresh',
      userId: '100000000000000001',
      deviceId: expect.stringMatching(/^\d{16}$/),
      machineId: expect.stringMatching(/^[0-9a-f]{32}$/),
    })
    expect(doc.credentials[0].deviceKeyPair.publicKeyPEM).toContain('BEGIN PUBLIC KEY')
    expect(doc.credentials[0].deviceKeyPair.privateKeyPEM).toContain('BEGIN PRIVATE KEY')

    let polled = manager.poll('cn', started.loginId)
    if (!polled.done) polled = manager.poll('cn', started.loginId)
    expect(polled).toMatchObject({ done: true, accountName: 'demo-web-user' })
    manager.dispose()
  })
})
