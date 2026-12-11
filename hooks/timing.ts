// Time estimates: the plan's clock, calibration from your history, and how fast this machine and the
// API are running right now. Pure functions only, so tests call them directly.
import type { Plan } from '../types'

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

export function median(values: number[]): number {
  const s = values.filter(x => Number.isFinite(x) && x > 0).sort((a, b) => a - b)
  if (s.length === 0) return NaN
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2
}

// The value below which a share `q` (0..1) of the sorted values fall, interpolated.
export function quantile(values: number[], q: number): number {
  const s = values.filter(x => Number.isFinite(x) && x > 0).sort((a, b) => a - b)
  if (s.length === 0) return NaN
  const pos = clamp(q, 0, 1) * (s.length - 1)
  const lo = Math.floor(pos)
  const hi = Math.min(s.length - 1, lo + 1)
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo)
}

// ---- calibration ----
// Models estimate how long a person would take, not how long they take themselves, so first estimates
// run long. Each finished plan stores actual/estimated; the median of the last 20 scales the next.
export const CALIB_MIN = 0.15
export const CALIB_MAX = 3
export const DEFAULT_CALIB = 0.5 // until 3 plans have finished
export const CALIB_KEEP = 20

const usable = (ratios: number[] | undefined) => (Array.isArray(ratios) ? ratios : []).filter(x => typeof x === 'number' && Number.isFinite(x) && x > 0)

export function calibrationFrom(ratios: number[] | undefined): number {
  const r = usable(ratios)
  if (r.length < 3) return DEFAULT_CALIB
  return clamp(median(r), CALIB_MIN, CALIB_MAX)
}

// A likely range around a time left, from how far past plans strayed from the median (middle half).
export function likelyRange(minutes: number, ratios: number[] | undefined): [number, number] | null {
  const r = usable(ratios)
  if (r.length < 5 || !(minutes > 0)) return null
  const mid = median(r)
  return [minutes * (quantile(r, 0.25) / mid), minutes * (quantile(r, 0.75) / mid)]
}

// Minutes of work since the plan started, leaving out time spent waiting on you (questions, approvals).
export function activeMinutes(p: Plan, now: number, waitingSince: number): number {
  const waiting = waitingSince > 0 && waitingSince >= p.startedAt ? now - waitingSince : 0
  return Math.max(0, now - p.startedAt - p.waitMs - waiting) / 60000
}

// How many of a new step list are already done, when Claude resends a changed plan without `done`:
// the earlier plan's finished steps that the new list still names, counted from its start.
export function carriedDone(prev: Plan | null, steps: string[]): number {
  if (!prev || prev.done <= 0) return 0
  const finished = new Set(prev.steps.slice(0, prev.done).map(s => s.trim().toLowerCase()))
  let n = 0
  while (n < steps.length && finished.has(steps[n]!.trim().toLowerCase())) n++
  return n
}

// A plan from Claude's report, or the next state of one. Steps already finished when a plan first
// arrives (it often comes a few tool calls in) are its `baseDone`: they took no time on this plan's
// clock, so they never count towards its pace. An estimate is minutes from when it was given.
export function advancePlan(prev: Plan | null, steps: string[], estimateMin: number, done: number, at: number): Plan {
  const startedAt = prev?.startedAt ?? at
  const waitMs = prev?.waitMs ?? 0
  const keep = Math.min(done, prev?.done ?? 0)
  const doneAt = (prev?.doneAt ?? []).slice(0, keep)
  const doneActive = (prev?.doneActive ?? []).slice(0, keep)
  const activeNow = Math.max(0, at - startedAt - waitMs) / 60000
  while (doneAt.length < done) doneAt.push(at)
  while (doneActive.length < done) doneActive.push(activeNow)
  const isNewEstimate = estimateMin > 0
  return {
    steps,
    estimateMin: isNewEstimate ? estimateMin : prev?.estimateMin ?? 0,
    firstEstimateMin: prev?.firstEstimateMin || estimateMin,
    done,
    startedAt,
    doneAt,
    doneActive,
    waitMs,
    sampled: prev?.sampled,
    carried: false,
    baseDone: Math.min(done, prev ? prev.baseDone ?? 0 : done),
    estActive: isNewEstimate ? activeNow : prev?.estActive ?? 0,
    estDone: isNewEstimate ? done : prev?.estDone ?? 0,
    modelMs: prev?.modelMs ?? 0,
    localMs: prev?.localMs ?? 0,
  }
}

// Time left on something expected to take `expected` minutes, `spent` minutes in. Once past it, expect a
// third as much again as has gone already: a step that runs over usually has more to go.
const OVERRUN_SHARE = 1 / 3
const remainingOf = (expected: number, spent: number) => Math.max(expected - spent, spent * OVERRUN_SHARE, 0)

// Before a step is finished on this plan's clock, the calibrated estimate counts down from when it was
// given. After that, the pace of those steps takes over, weighed against the estimate's per-step share
// as if it were one finished step. `scale` is calibration times today's speed (see speedScale).
const PRIOR_WEIGHT = 1
export function minutesLeft(p: Plan, now: number, scale: number, waitingSince = 0): number | null {
  const n = Math.max(1, p.steps.length)
  if (p.done >= n) return 0
  const active = activeMinutes(p, now, waitingSince)
  const base = clamp(p.baseDone ?? 0, 0, p.done)
  const estDone = clamp(p.estDone ?? 0, 0, n - 1)
  const prior = p.estimateMin > 0 ? p.estimateMin * scale : 0
  const sinceEstimate = Math.max(0, active - (p.estActive ?? 0))
  const ran = p.done - base
  if (ran <= 0) return prior > 0 ? remainingOf(prior, sinceEstimate) : null
  const firstAt = base > 0 ? p.doneActive[base - 1] ?? 0 : 0
  const lastAt = clamp(p.doneActive[p.done - 1] ?? active, firstAt, Math.max(firstAt, active))
  const observed = Math.max(0.05, (lastAt - firstAt) / ran)
  const priorPerStep = prior / (n - estDone)
  const perStep = prior > 0 ? (PRIOR_WEIGHT * priorPerStep + ran * observed) / (PRIOR_WEIGHT + ran) : observed
  return remainingOf(perStep, Math.max(0, active - lastAt)) + perStep * (n - p.done - 1)
}

// actual/estimated for a finished (or mostly finished) plan, or null when it says nothing reliable.
// Only the work this plan's clock saw counts: the steps left when it arrived, against its first
// estimate. `activeMin` should already be normalised to usual speed (normalisedMinutes).
export function calibrationSample(p: Plan, activeMin: number): number | null {
  const base = clamp(p.baseDone ?? 0, 0, p.done)
  const todo = p.steps.length - base
  const ran = p.done - base
  if (p.firstEstimateMin <= 0 || todo <= 0 || ran < Math.ceil(todo / 2) || activeMin < 0.5) return null
  const projected = activeMin * (todo / ran)
  return clamp(projected / p.firstEstimateMin, 0.03, 20)
}

// ---- speed: this machine and the API, against their usual ----
// The work splits into model time (waiting on the API), local commands (tests, builds: this machine)
// and the rest. A factor of 1.7 means that part runs 1.7 times slower than usual right now.
export type Speed = { machine: number; api: number }
export const USUAL: Speed = { machine: 1, api: 1 }
export const FACTOR_MIN = 0.5
export const FACTOR_MAX = 4

// Until a plan has a minute of its own, assume most of the work is the model's.
const DEFAULT_MIX = { model: 0.75, local: 0.25 }

export function mixOf(p: Pick<Plan, 'modelMs' | 'localMs'>, activeMin: number): { model: number; local: number; other: number } {
  const total = activeMin * 60000
  if (total < 60000) return { ...DEFAULT_MIX, other: 0 }
  const model = clamp((p.modelMs ?? 0) / total, 0, 1)
  const local = clamp((p.localMs ?? 0) / total, 0, 1 - model)
  return { model, local, other: 1 - model - local }
}

// How much longer than usual the work should take now, given its mix.
export function speedScale(mix: { model: number; local: number; other: number }, s: Speed): number {
  return mix.model * s.api + mix.local * s.machine + mix.other
}

// Active minutes as they would have been at usual speed: what calibration should learn from.
export function normalisedMinutes(p: Pick<Plan, 'modelMs' | 'localMs'>, activeMin: number, s: Speed): number {
  const total = activeMin * 60000
  const model = Math.min(total, p.modelMs ?? 0)
  const local = Math.min(total - model, p.localMs ?? 0)
  const other = total - model - local
  return (model / s.api + local / s.machine + other) / 60000
}

// A factor from a reading against the readings that make "usual", or 1 until there are enough.
export function factorOf(current: number, history: number[], higherIsSlower: boolean): number {
  const h = usable(history)
  if (h.length < 5 || !(current > 0)) return 1
  const usual = median(h)
  return clamp(higherIsSlower ? current / usual : usual / current, FACTOR_MIN, FACTOR_MAX)
}

// The machine benchmark: a fixed piece of integer work, run in batches until enough time has passed to
// measure. Returns work done per millisecond (higher is faster), or 0 when the clock gave nothing usable.
export function benchmark(clock: () => number, minMs = 20, maxMs = 60): number {
  const start = clock()
  let batches = 0
  let x = 1
  let elapsed = 0
  do {
    for (let i = 0; i < 50_000; i++) x = (x * 31 + i) % 1_000_003
    batches++
    elapsed = clock() - start
  } while (elapsed < minMs && elapsed < maxMs && batches < 400) // 400 batches: well under 100 ms even on a slow machine
  return elapsed >= 2 && x >= 0 ? batches / elapsed : 0
}

// A model request's pace: milliseconds per output token, with a fixed allowance for the time to first
// token. Comparable across requests of one model; null for one too small to say anything.
export function requestPace(ms: number, outputTokens: number): number | null {
  if (!(ms > 0) || !(outputTokens >= 20)) return null
  return ms / (outputTokens + 150)
}

// ---- local commands: how long the usual ones take here ----
// A command is known by its project and its first words: `npm test`, `npx vitest run`, `cargo build`.
const SKIP_HEAD = /^(cd|pushd|set|export|source|\.|sudo|time|env)$/i
export function commandKey(command: string, project: string): string | null {
  const first = command.split(/&&|\|\||[;|\n]/).map(s => s.trim()).find(s => s && !/^cd\s/i.test(s) && !/^(pushd|set-location|sl)\s/i.test(s))
  if (!first) return null
  const words: string[] = []
  for (const raw of first.split(/\s+/)) {
    const w = raw.replace(/^["']|["']$/g, '')
    if (!w) continue
    if (words.length === 0 && (/^\w+=/.test(w) || SKIP_HEAD.test(w))) continue
    if (words.length > 0 && (w.startsWith('-') || /[\\/]|\.\w+$/.test(w) || /^\d/.test(w))) break
    words.push(w.replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase())
    if (words.length === 3) break
  }
  if (words.length === 0) return null
  return `${project || '-'}|${words.join(' ')}`
}
export const commandLabel = (key: string) => key.slice(key.indexOf('|') + 1)

export type CommandHistory = { key: string; ms: number[]; at: number }[]
export const COMMAND_MIN_MS = 10_000 // shorter ones are not worth remembering
const COMMAND_KEYS = 100
const COMMAND_RUNS = 10

// History after one more run (its time already normalised to usual machine speed).
export function recordCommand(history: CommandHistory | undefined, key: string, ms: number, at: number): CommandHistory {
  const list = Array.isArray(history) ? history.filter(h => h && typeof h.key === 'string' && Array.isArray(h.ms)) : []
  const old = list.find(h => h.key === key)
  const entry = { key, ms: [...(old?.ms ?? []), ms].slice(-COMMAND_RUNS), at }
  return [...list.filter(h => h.key !== key), entry].sort((a, b) => b.at - a.at).slice(0, COMMAND_KEYS)
}

export function usualCommandMs(history: CommandHistory | undefined, key: string): number | null {
  const h = (Array.isArray(history) ? history : []).find(x => x && x.key === key)
  const m = h ? median(h.ms) : NaN
  return Number.isFinite(m) ? m : null
}
