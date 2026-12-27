/**
 * The card's browser sign-in section: one resting button plus an inline dialog
 * that opens the Trae authorization page, waits for the loopback callback, and
 * reports the account that was added.
 *
 * Mirrors the sibling WorkBuddy card's OAuth sign-in interaction (one static
 * row, dialog with open/copy/wait/cancel steps), but the flow itself lives on
 * the Host: this component never sees a token, only the authorization URL and
 * the finished account's name/id.
 *
 * @module dsh-connect-trae/client/WebLogin
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { TraePanel } from '../region.ts'
import { TRAE_WEB_LOGIN_PATH, withTraeWebLoginAction } from '../status-paths.ts'
import { resolveRequestUrl } from './request-url.ts'
import type { TraeSettingsKey } from './locales.ts'

const POLL_INTERVAL_MS = 2_000

type Phase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'waiting'; loginId: string; url: string; expiresAtMs: number }
  | { kind: 'finishing' }
  | { kind: 'done'; accountName: string }
  | { kind: 'error'; message: string }

export interface WebLoginProps {
  t: (key: TraeSettingsKey, params?: Record<string, unknown>) => string
  region: TraePanel
  /** Re-read the card after an account was added and bound. */
  onLoggedIn(accountId: string, accountName?: string): void | Promise<unknown>
}

async function postAction(region: TraePanel, action: 'start' | 'poll' | 'cancel', body?: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> {
  const response = await fetch(resolveRequestUrl(withTraeWebLoginAction(TRAE_WEB_LOGIN_PATH, region, action)), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body ?? {}),
  })
  const data = await response.json().catch(() => ({})) as Record<string, unknown>
  return { ok: response.ok, status: response.status, data }
}

function errorText(data: Record<string, unknown>, status: number): string {
  const error = data['error']
  return typeof error === 'string' && error.trim() !== '' ? error : `HTTP ${status}`
}

export function WebLogin({ t, region, onLoggedIn }: WebLoginProps): ReactElement {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const [dialogOpen, setDialogOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())
  const mounted = useRef(true)
  const loginIdRef = useRef<string | undefined>(undefined)
  const onLoggedInRef = useRef(onLoggedIn)
  onLoggedInRef.current = onLoggedIn

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      const loginId = loginIdRef.current
      if (loginId !== undefined) void postAction(region, 'cancel', { loginId }).catch(() => undefined)
    }
  }, [region])

  const waiting = phase.kind === 'waiting'
  const loginId = phase.kind === 'waiting' ? phase.loginId : undefined

  useEffect(() => {
    if (!waiting || loginId === undefined) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      if (stopped) return
      setNowMs(Date.now())
      try {
        const { ok, status, data } = await postAction(region, 'poll', { loginId })
        if (stopped || !mounted.current) return
        if (!ok) {
          setPhase({ kind: 'error', message: errorText(data, status) })
          loginIdRef.current = undefined
          return
        }
        if (data['done'] === true) {
          loginIdRef.current = undefined
          const error = data['error']
          if (typeof error === 'string' && error !== '') {
            setPhase({ kind: 'error', message: error })
            return
          }
          const accountId = typeof data['accountId'] === 'string' ? data['accountId'] : ''
          const accountName = typeof data['accountName'] === 'string' && data['accountName'] !== '' ? data['accountName'] : t('row.accountUnnamed')
          setPhase({ kind: 'finishing' })
          try {
            await onLoggedInRef.current(accountId, accountName)
          } catch { /* the account is already stored; a refresh failure is not a sign-in failure */ }
          if (mounted.current) setPhase({ kind: 'done', accountName })
          return
        }
        timer = setTimeout(() => { void tick() }, POLL_INTERVAL_MS)
      } catch {
        if (!stopped && mounted.current) timer = setTimeout(() => { void tick() }, POLL_INTERVAL_MS)
      }
    }
    timer = setTimeout(() => { void tick() }, POLL_INTERVAL_MS)
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [waiting, loginId, region, t])

  const start = async (): Promise<void> => {
    // A second press while a session is still open must not leak the first
    // loopback listener: cancel it before opening the next one.
    const previous = loginIdRef.current
    if (previous !== undefined) {
      loginIdRef.current = undefined
      void postAction(region, 'cancel', { loginId: previous }).catch(() => undefined)
    }
    setDialogOpen(true)
    setCopied(false)
    setPhase({ kind: 'starting' })
    try {
      const { ok, status, data } = await postAction(region, 'start')
      if (!mounted.current) return
      if (!ok) {
        setPhase({ kind: 'error', message: errorText(data, status) })
        return
      }
      const url = typeof data['url'] === 'string' ? data['url'] : ''
      const id = typeof data['loginId'] === 'string' ? data['loginId'] : ''
      const expiresIn = typeof data['expiresIn'] === 'number' ? data['expiresIn'] : 600
      if (url === '' || id === '') {
        setPhase({ kind: 'error', message: t('row.webLoginUnavailable') })
        return
      }
      loginIdRef.current = id
      setPhase({ kind: 'waiting', loginId: id, url, expiresAtMs: Date.now() + expiresIn * 1000 })
      try { window.open(url, '_blank', 'noopener,noreferrer') } catch { /* link is still shown in the dialog */ }
    } catch (error: unknown) {
      if (mounted.current) setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  const cancel = (): void => {
    const id = loginIdRef.current
    loginIdRef.current = undefined
    if (id !== undefined) void postAction(region, 'cancel', { loginId: id }).catch(() => undefined)
    setPhase({ kind: 'idle' })
    setDialogOpen(false)
  }

  const copy = async (url: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(url)
      if (mounted.current) setCopied(true)
    } catch { /* clipboard may be unavailable; the link is selectable */ }
  }

  const close = (): void => {
    setDialogOpen(false)
    if (phase.kind === 'done' || phase.kind === 'error' || phase.kind === 'idle') setPhase({ kind: 'idle' })
  }

  return (
    <section className="dsm-trae-weblogin" aria-label={t('row.webLoginTitle')}>
      <div className="dsm-trae-weblogin-row">
        <div>
          <p className="dsm-trae-weblogin-title">{t('row.webLoginTitle')}</p>
          <p className="dsm-trae-weblogin-hint">{t('row.webLoginHint')}</p>
        </div>
        <button
          type="button"
          className="dsm-btn dsm-btn-outline"
          disabled={phase.kind === 'starting' || phase.kind === 'finishing'}
          onClick={() => { void start() }}
        >
          {phase.kind === 'starting' ? t('row.webLoginStarting') : t('row.webLoginStart')}
        </button>
      </div>
      {dialogOpen
        ? <div className="dsm-trae-weblogin-dialog" role="dialog" aria-label={t('row.webLoginTitle')}>
            {phase.kind === 'starting'
              ? <p>{t('row.webLoginStarting')}</p>
              : phase.kind === 'waiting'
                ? <>
                    <p>{t('row.webLoginOpenHint')}</p>
                    <p className="dsm-trae-weblogin-url">
                      <a href={phase.url} target="_blank" rel="noopener noreferrer">{t('row.webLoginOpen')}</a>
                    </p>
                    <p className="dsm-trae-weblogin-status" role="status">
                      {t('row.webLoginWaiting')}
                      {' · '}
                      {t('row.webLoginExpires', { minutes: String(Math.max(1, Math.round((phase.expiresAtMs - nowMs) / 60_000))) })}
                    </p>
                    <div className="dsm-trae-weblogin-actions">
                      <button type="button" className="dsm-btn dsm-btn-outline" onClick={() => { void copy(phase.url) }}>
                        {copied ? t('row.webLoginCopied') : t('row.webLoginCopy')}
                      </button>
                      <button type="button" className="dsm-btn dsm-btn-outline" onClick={cancel}>
                        {t('row.webLoginCancel')}
                      </button>
                    </div>
                  </>
                : phase.kind === 'finishing'
                  ? <p role="status">{t('row.webLoginFinishing')}</p>
                  : phase.kind === 'done'
                    ? <>
                        <p className="dsm-trae-weblogin-ok" role="status">{t('row.webLoginDone', { accountName: phase.accountName })}</p>
                        <div className="dsm-trae-weblogin-actions">
                          <button type="button" className="dsm-btn dsm-btn-outline" onClick={close}>{t('row.webLoginClose')}</button>
                        </div>
                      </>
                    : phase.kind === 'error'
                      ? <>
                          <p className="dsm-trae-weblogin-error" role="alert">{t('row.webLoginError', { message: phase.message })}</p>
                          <div className="dsm-trae-weblogin-actions">
                            <button type="button" className="dsm-btn dsm-btn-outline" onClick={() => { void start() }}>{t('row.webLoginRetry')}</button>
                            <button type="button" className="dsm-btn dsm-btn-outline" onClick={close}>{t('row.webLoginClose')}</button>
                          </div>
                        </>
                      : null}
          </div>
        : null}
    </section>
  )
}
