// Pure helpers: formatting, compaction wording, the topic check, usage pace and the band's row budget.
// Nothing here touches the engine, so tests can call it directly.
import { clamp } from './timing'

export const fmtK = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`)
export const fmtDur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}
export const fmtMin = (min: number) => (min < 1 ? 'under 1m' : min < 90 ? `${Math.round(min)}m` : `${(min / 60).toFixed(1)}h`)
export const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
export const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, Math.max(1, n - 1)) + '…' : one
}
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

// ---- after a compaction ----
// Claude Code's context figure comes from the last reply, so until the next one it can still read the
// size from before a compaction. A reading close to that old size is stale; the first lower one ends the guard.
export function freshTokens(reading: number, current: number, compactedFrom: number): { tokens: number; isStale: boolean } {
  if (compactedFrom > 0 && reading >= compactedFrom * 0.9) return { tokens: current, isStale: true }
  return { tokens: reading, isStale: false }
}

// Why a compaction did not run, in words that say what to do next.
export function compactSkipText(reason: string, justCompacted: boolean): string {
  if (/not enough|too few|nothing to compact/i.test(reason)) {
    return justCompacted
      ? 'Nothing new to compact: this chat was just compacted. Compact again once it has grown.'
      : 'Too few messages to compact yet: there is nothing to save.'
  }
  return `Compact did not run: ${clip(reason, 120)}`
}

// Two plans are the same piece of work when they share a step.
export const sharesStep = (a: string[], b: string[]) => {
  const seen = new Set(a.map(s => s.toLowerCase()))
  return b.some(s => seen.has(s.toLowerCase()))
}

// ---- topic check, the free part ----
const STOP = new Set(
  'that this with from have what when then them they your about into also just like make sure want need please could would should there their here will more some only than very each which while still after before because does done being been were these those other really thing things okay yeah'.split(' '),
)
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9_.\-/]{4,}/g) ?? []).filter(w => !STOP.has(w)))

// True when a message shares (almost) no words with the earlier requests: the only case worth a model call.
export function looksUnrelated(text: string, earlier: string[]): boolean {
  const mine = words(text)
  if (mine.size < 4) return false // too short to judge; follow-ups are usually short
  const seen = words(earlier.join(' '))
  let shared = 0
  for (const w of mine) if (seen.has(w)) shared++
  return shared / mine.size < 0.15
}

// ---- usage pace: when the current rate would use up a limit window ----
export type PaceBase = { kind: string; resetsAt: string; pct: number; at: number }

export function nextPaceBases(bases: PaceBase[], limits: { kind: string; pct: number; resetsAt: string }[], now: number): PaceBase[] {
  return limits.map(x => {
    const b = bases.find(y => y.kind === x.kind)
    return b && b.resetsAt === x.resetsAt && x.pct >= b.pct ? b : { kind: x.kind, resetsAt: x.resetsAt, pct: x.pct, at: now }
  })
}

// When the window would hit 100% at the rate since it was first seen, if that is before it resets.
export function paceFullAt(base: PaceBase | undefined, pct: number, resetsAt: string, now: number): number | null {
  if (!base || now - base.at < 10 * 60000 || pct <= base.pct) return null
  const rate = (pct - base.pct) / (now - base.at)
  const at = now + (100 - pct) / rate
  const reset = Date.parse(resetsAt)
  return Number.isFinite(reset) && at >= reset ? null : at
}

export const limitLabel = (kind: string) => (kind === 'five_hour' ? '5h' : kind === 'seven_day' ? 'week' : kind.replace(/_/g, ' '))

// ---- the band's height ----
// The band shares the bottom of the screen with the prompt and with Claude Code's own dialogs. A tree
// taller than its room scrolls in a small window, and on the main screen a tall bottom area pushes past
// the terminal and breaks the redraw. So the band always fits a fixed budget.
export const BAND_MAX_ROWS = 12

export function bandBudget(maxRows: number | undefined, viewportRows: number | undefined, isFullscreen: boolean | undefined): number {
  const room = maxRows ?? 20
  const screen = viewportRows && viewportRows > 0 ? viewportRows : 40
  const share = isFullscreen === true ? room : Math.min(room, Math.max(5, Math.floor(screen / 3)))
  return clamp(share, 3, BAND_MAX_ROWS)
}

// Rows a wrapping line takes at a width (a little pessimistic, as word wrap leaves gaps).
export const wrappedRows = (chars: number, width: number) => Math.max(1, Math.ceil((chars * 1.1) / Math.max(10, width)))

// Keep the most important rows that fit, shown in their original order.
export function fitRows<T>(items: { prio: number; rows: number; el: T }[], room: number): T[] {
  const ranked = items.map((it, i) => ({ ...it, i })).sort((a, b) => b.prio - a.prio || a.i - b.i)
  const kept: typeof ranked = []
  let used = 0
  for (const it of ranked) {
    if (used + it.rows > room) continue
    kept.push(it)
    used += it.rows
  }
  return kept.sort((a, b) => a.i - b.i).map(it => it.el)
}
