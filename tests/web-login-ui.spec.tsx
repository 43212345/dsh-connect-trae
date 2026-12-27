// @vitest-environment jsdom
/**
 * The card's browser sign-in UI: start → authorization URL → poll → success,
 * and that the finished account is reported to the card for binding.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebLogin } from '../src/client/WebLogin.tsx'
import { TRAE_WEB_LOGIN_PATH } from '../src/status-paths.ts'
import type { TraeSettingsKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const t = ((key: TraeSettingsKey, params?: Record<string, unknown>) =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`) as never

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('WebLogin component', () => {
  it('starts a browser sign-in, opens the authorization URL, and reports the signed-in account', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      const url = new URL(input, 'http://localhost')
      expect(url.pathname).toBe(TRAE_WEB_LOGIN_PATH)
      if (url.searchParams.get('action') === 'start') {
        return jsonResponse({ loginId: 'twl_1', url: 'https://www.trae.cn/authorization?demo=1', expiresIn: 600 })
      }
      return jsonResponse({ done: true, accountId: 'account-1', accountName: 'demo-web-user' })
    }))
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const onLoggedIn = vi.fn()

    render(<WebLogin t={t} region="cn" onLoggedIn={onLoggedIn} />)
    fireEvent.click(screen.getByRole('button', { name: 'row.webLoginStart' }))

    await waitFor(() => {
      expect(open).toHaveBeenCalledWith('https://www.trae.cn/authorization?demo=1', '_blank', 'noopener,noreferrer')
    })
    expect(await screen.findByRole('link', { name: 'row.webLoginOpen' })).toBeTruthy()
    await waitFor(() => {
      expect(onLoggedIn).toHaveBeenCalledWith('account-1', 'demo-web-user')
    }, { timeout: 5_000 })
    expect(calls.some(url => url.includes('action=start'))).toBe(true)
    expect(calls.some(url => url.includes('action=poll'))).toBe(true)
    expect(await screen.findByText(/row\.webLoginDone/)).toBeTruthy()
  }, 10_000)

  it('shows the Host error when start fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: '登录服务不可用' }), { status: 500 })))
    render(<WebLogin t={t} region="cn" onLoggedIn={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'row.webLoginStart' }))
    expect(await screen.findByText(/登录服务不可用/)).toBeTruthy()
  })

  it('cancels an in-flight session on dialog cancel', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      calls.push(input)
      const url = new URL(input, 'http://localhost')
      if (url.searchParams.get('action') === 'start') {
        return jsonResponse({ loginId: 'twl_2', url: 'https://www.trae.cn/authorization?demo=2', expiresIn: 600 })
      }
      if (url.searchParams.get('action') === 'poll') return jsonResponse({ done: false, expiresIn: 500 })
      return jsonResponse({ done: true })
    }))
    vi.spyOn(window, 'open').mockReturnValue(null)
    render(<WebLogin t={t} region="cn" onLoggedIn={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'row.webLoginStart' }))
    const cancelButton = await screen.findByRole('button', { name: 'row.webLoginCancel' })
    fireEvent.click(cancelButton)
    await waitFor(() => {
      expect(calls.some(url => url.includes('action=cancel'))).toBe(true)
    })
  })
})
