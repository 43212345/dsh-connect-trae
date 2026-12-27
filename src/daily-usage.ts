/**
 * Local daily credit-consumption ledger for the dsh-go native surface.
 *
 * Trae's `usage_summary.consumed_amount` is a CUMULATIVE counter, not a daily
 * one, and the upstream has no "spent today" endpoint (see `src/usage.ts`).
 * WorkBuddy answers "今日已用" from its own local usage ledger; Trae needs the
 * same treatment so the native panel can show an honest figure.
 *
 * The baseline is yesterday's last observed cumulative counter whenever one
 * exists, so a plugin that starts midday can still report the full day's spend.
 * If the counter drops below the baseline (a monthly entitlement pack reset),
 * the baseline resets to zero instead of producing a negative number.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export interface DailyUsageResult {
  /** Credits consumed since the day's baseline, rounded to 4 decimals. */
  todayUsed: number
  /** How the baseline was chosen, for diagnostics and tests. */
  source: 'yesterday' | 'first-read' | 'reset'
}

interface DayEntry {
  baseline: number
  last: number
  credit: number
  atMs: number
}

interface Ledger {
  days: Record<string, Record<string, DayEntry>>
}

const RETAIN_DAYS = 32

function dayKey(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function previousDayKey(date: Date): string {
  return dayKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1))
}

export function dailyUsagePath(): string {
  return join(process.env['DSH_HOME'] || join(homedir(), '.dsh'), '.trae-usage.json')
}

function readLedger(path: string): Ledger {
  try {
    if (!existsSync(path)) return { days: {} }
    const doc = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return { days: {} }
    const days = (doc as Record<string, unknown>)['days']
    if (typeof days !== 'object' || days === null || Array.isArray(days)) return { days: {} }
    return { days: days as Ledger['days'] }
  } catch {
    return { days: {} }
  }
}

function writeLedger(path: string, ledger: Ledger): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(ledger), 'utf8')
    renameSync(tmp, path)
  } catch {
    // A telemetry ledger must never break the chat or the native panel.
  }
}

function finite(value: number): number | undefined {
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Record one cumulative `consumed` reading for `accountId` and return today's
 * consumption. Pure over the passed-in ledger so tests can exercise the day
 * boundary and pack-reset rules without touching the filesystem.
 */
export function applyDailyConsumed(
  ledger: Ledger,
  accountId: string,
  consumed: number,
  nowMs: number = Date.now(),
): { result: DailyUsageResult; ledger: Ledger } {
  const value = finite(consumed)
  if (value === undefined) return { result: { todayUsed: 0, source: 'first-read' }, ledger }
  const now = new Date(nowMs)
  const today = dayKey(now)
  const yesterday = previousDayKey(now)
  const days: Ledger['days'] = { ...ledger.days }
  const todayRows = { ...(days[today] ?? {}) }
  const existing = todayRows[accountId]
  const yesterdayLast = days[yesterday]?.[accountId]?.last

  let baseline: number
  let source: DailyUsageResult['source']
  if (existing !== undefined) {
    baseline = existing.baseline
    source = 'first-read'
  } else if (yesterdayLast !== undefined && yesterdayLast > value) {
    // A monthly pack reset dropped the cumulative counter below yesterday's
    // observation: from here on the new cycle starts at zero.
    baseline = 0
    source = 'reset'
  } else if (yesterdayLast !== undefined) {
    baseline = yesterdayLast
    source = 'yesterday'
  } else {
    baseline = value
    source = 'first-read'
  }
  const todayUsed = Math.round((value - baseline) * 10_000) / 10_000
  todayRows[accountId] = { baseline, last: value, credit: todayUsed, atMs: nowMs }
  days[today] = todayRows

  // Only keep the last RETAIN_DAYS keys so the ledger stays small.
  const keys = Object.keys(days).sort()
  while (keys.length > RETAIN_DAYS) {
    delete days[keys.shift()!]
  }
  return { result: { todayUsed, source }, ledger: { days } }
}

export function recordDailyConsumed(
  accountId: string,
  consumed: number,
  nowMs: number = Date.now(),
  path: string = dailyUsagePath(),
): DailyUsageResult {
  const { result, ledger } = applyDailyConsumed(readLedger(path), accountId, consumed, nowMs)
  writeLedger(path, ledger)
  return result
}
