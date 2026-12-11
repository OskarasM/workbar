// Keeping workbar safe as Claude Code changes: pure checks, no engine calls.
//
// The rule: workbar keeps running on Claude Code versions it was never tested on, because most releases
// change nothing it uses. A part switches off only when it is actually failing, again and again, and
// then only that part, only for this session, with one plain line saying so.

export const NEEDS_VERSION = '2.1.341' // the oldest Claude Code with every event and field workbar reads
export const TESTED_VERSION = '2.1.341' // the newest it was tested on (keep in step with CI and the README)

export const BREAK_AFTER = 5 // failures of one part ...
export const BREAK_WINDOW_MS = 10 * 60_000 // ... within this long switch that part off for the session

// "2.1.341", "2.1.341-dev.20261211…" -> [2, 1, 341]; anything else -> null.
export function versionOf(v: unknown): [number, number, number] | null {
  if (typeof v !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

// -1, 0 or 1; null when either is not a version this can read (then nothing is decided from it).
export function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const x = versionOf(a)
  const y = versionOf(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1
  return 0
}

// The failures of one part still inside the window, with this one added. Isolated failures age out, so
// a part that fails now and then keeps running; one that fails every time is switched off quickly.
export function recentFailures(times: readonly number[], at: number): number[] {
  return [...times.filter(t => at - t < BREAK_WINDOW_MS), at].slice(-BREAK_AFTER)
}
export const isBroken = (times: readonly number[]) => times.length >= BREAK_AFTER

// Claude Code compacted the chat without this module hearing of it: the transcript is now far shorter
// than at the last reply, or only a summary is left. `before` 0 means no count was taken.
export function looksCompacted(before: number, now: number): boolean {
  if (now <= 4) return true
  return before >= 8 && now < before * 0.6
}

// A readable reason from whatever was thrown (an Error, the engine's HookFailure, a string).
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message || err.name
  if (err && typeof err === 'object') {
    const o = err as { message?: unknown; kind?: unknown }
    if (typeof o.message === 'string' && o.message) return o.message
    if (o.kind === 'timeout') return 'took too long'
  }
  return typeof err === 'string' && err ? err : 'unknown error'
}

// The log file with one line added, keeping the newest `keep` lines.
export function withLogLine(old: string, line: string, keep = 300): string {
  const lines = old.split(/\r?\n/).filter(Boolean)
  lines.push(line.replace(/[\r\n]+/g, ' '))
  return `${lines.slice(-keep).join('\n')}\n`
}
