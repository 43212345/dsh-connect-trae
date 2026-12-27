/**
 * The browser sign-in route: action routing, loopback-origin gate, and that
 * only the authorization URL / account identity — never token material —
 * crosses to the browser.
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { TRAE_WEB_LOGIN_PATH } from '../src/status-paths.ts'
import type { TraeUsageRouteOptions } from '../src/web-status.ts'
import type { WebLoginPollResult, WebLoginStartResult } from '../src/web-login.ts'

function request(method: string, url: string, value?: unknown, headers: Record<string, string> = {}): {
  method: string
  url: string
  headers: Record<string, string>
  [Symbol.asyncIterator]: () => AsyncIterator<Buffer>
} {
  const chunks = value === undefined ? [] : [Buffer.from(JSON.stringify(value), 'utf8')]
  let index = 0
  return {
    method,
    url,
    headers,
    [Symbol.asyncIterator]: (): AsyncIterator<Buffer> => ({
      async next(): Promise<IteratorResult<Buffer>> {
        return index < chunks.length ? { done: false, value: chunks[index++] as Buffer } : { done: true, value: undefined }
      },
    }),
  }
}

function response(): {
  res: { writeHead: (status: number, headers?: Record<string, string>) => void, end: (payload?: string) => void }
  status: () => number
  body: () => unknown
} {
  let statusCode = 0
  let payload = ''
  return {
    res: {
      writeHead: (status: number) => { statusCode = status },
      end: (body?: string) => { payload = body ?? '' },
    },
    status: () => statusCode,
    body: () => JSON.parse(payload),
  }
}

interface Harness {
  handler: (req: unknown, res: unknown) => Promise<void>
  calls: string[]
}

async function mount(withLogin = true): Promise<Harness> {
  const calls: string[] = []
  const login = {
    async start(_panel: string): Promise<WebLoginStartResult> {
      calls.push('start')
      return { loginId: 'twl_demo', url: 'https://www.trae.cn/authorization?demo=1', expiresIn: 600 }
    },
    poll(_panel: string, loginId: string): WebLoginPollResult {
      calls.push(`poll:${loginId}`)
      return { done: true, accountId: 'account-1', accountName: 'demo-web-user' }
    },
    cancel(_panel: string, loginId: string): { done: true } {
      calls.push(`cancel:${loginId}`)
      return { done: true }
    },
  }
  const deps = {
    store: () => ({}),
    client: () => ({}),
    displayModels: () => [],
    enabledModelIds: () => [],
    regionEnabled: () => true,
    ...withLogin ? { webLogin: login } : {},
  } as unknown as TraeUsageRouteOptions

  let captured: { path: string, handler: (req: unknown, res: unknown) => Promise<void> } | undefined
  const FakeWebServer = {
    name: 'webServer',
    inject: [] as const,
    apply(ctx: Context) {
      ctx.provide('webServer', {
        register: (entry: { path: string, handler: (req: unknown, res: unknown) => Promise<void> }) => {
          if (entry.path === TRAE_WEB_LOGIN_PATH) captured = entry
          return () => {}
        },
      })
    },
  }
  const ctx = new Context()
  await ctx.plugin(FakeWebServer)
  const { registerTraeUsageRoute } = await import('../src/web-status.ts')
  registerTraeUsageRoute(ctx, deps)
  await ctx.fiber.dispose()
  if (captured === undefined) throw new Error('web login route was not registered')
  return { handler: captured.handler, calls }
}

describe('web login route', () => {
  it('starts a session and returns only the authorization URL', async () => {
    const harness = await mount()
    const { res, status, body } = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=cn&action=start`), res)
    expect(status()).toBe(200)
    expect(body()).toMatchObject({ loginId: 'twl_demo', url: 'https://www.trae.cn/authorization?demo=1', expiresIn: 600 })
    expect(JSON.stringify(body())).not.toContain('accessToken')
    expect(harness.calls).toEqual(['start'])
  })

  it('polls and cancels by loginId, and refuses a missing loginId', async () => {
    const harness = await mount()
    const polled = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=ai&action=poll`, { loginId: 'twl_demo' }), polled.res)
    expect(polled.status()).toBe(200)
    expect(polled.body()).toMatchObject({ done: true, accountId: 'account-1', accountName: 'demo-web-user' })

    const cancelled = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=cn&action=cancel`, { loginId: 'twl_demo' }), cancelled.res)
    expect(cancelled.status()).toBe(200)

    const missing = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=cn&action=poll`, {}), missing.res)
    expect(missing.status()).toBe(400)
    expect(harness.calls).toEqual(['poll:twl_demo', 'cancel:twl_demo'])
  })

  it('refuses a cross-origin POST and an unknown region/action', async () => {
    const harness = await mount()
    const foreign = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=cn&action=start`, undefined, { origin: 'https://evil.example' }), foreign.res)
    expect(foreign.status()).toBe(403)

    const badRegion = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=us&action=start`), badRegion.res)
    expect(badRegion.status()).toBe(400)

    const badAction = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=cn&action=explode`), badAction.res)
    expect(badAction.status()).toBe(400)
  })

  it('accepts an external-origin callback before webServer admission (trae.cn / doubao.com)', async () => {
    const { TraeWebLoginManager } = await import('../src/web-login.ts')
    const { mkdtemp } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { TraeCredentialStore } = await import('../src/auth.ts')
    const dir = await mkdtemp(join(tmpdir(), 'trae-web-login-origin-'))
    const store = new TraeCredentialStore({
      storagePath: join(dir, 'none.json'), edition: 'cn', ownPath: join(dir, 'own.json'),
      refresh: async () => { throw new Error('unused') },
    })
    const handlers = new Map<string, (req: unknown, res: unknown) => void>()
    const manager = new TraeWebLoginManager({
      store: () => store,
      registerCallback: (path, handler) => {
        handlers.set(path, handler as (req: unknown, res: unknown) => void)
        return () => { handlers.delete(path) }
      },
    })
    const started = await manager.start('cn')
    const id = started.loginId
    // The Trae authorization page only accepts http://127.0.0.1:<port>/authorize.
    expect(new URL(started.url).searchParams.get('auth_callback_url')).toBe('http://127.0.0.1:3080/authorize')
    const handler = handlers.get('/authorize')
    expect(handler).toBeDefined()
    const trace = new URL(started.url).searchParams.get('login_trace_id') ?? ''
    const req = {
      method: 'GET',
      url: `/authorize?loginTraceID=${encodeURIComponent(trace)}&error=access_denied&error_description=simulated`,
      headers: { origin: 'https://accounts.doubao.com' },
    }
    const body: string[] = []
    const res = {
      writeHead: () => {},
      end: (value?: string) => { body.push(value ?? '') },
    }
    handler?.(req, res)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(body.join('')).toContain('登录没有完成')
    expect(manager.poll('cn', id)).toMatchObject({ done: true, error: 'simulated' })
    manager.dispose()
  })

  it('answers 503 when the Host does not offer browser sign-in', async () => {
    const harness = await mount(false)
    const { res, status } = response()
    await harness.handler(request('POST', `${TRAE_WEB_LOGIN_PATH}?region=cn&action=start`), res)
    expect(status()).toBe(503)
  })
})
