import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionPromptCache } from 'claude-code'

import type { AgentRun, Cache, ChromeIssue, Guard, Health, Hold, LastRun, Live, Notice, Plan, Speed, Stuck } from '../types'
import { NEEDS_VERSION, TESTED_VERSION, compareVersions, errorText, isBroken, looksCompacted, recentFailures, withLogLine } from './guard'
import { bandBudget, clip, compactSkipText, fmtDur, fmtK, fmtMin, freshTokens, hhmm, limitLabel, looksUnrelated, nextPaceBases, paceFullAt, plural, sharesStep } from './lib'
import {
  COMMAND_MIN_MS,
  CALIB_KEEP,
  activeMinutes,
  advancePlan,
  benchmark,
  calibrationFrom,
  calibrationSample,
  carriedDone,
  commandKey,
  commandLabel,
  factorOf,
  likelyRange,
  median,
  minutesLeft,
  mixOf,
  normalisedMinutes,
  recordCommand,
  requestPace,
  speedScale,
  usualCommandMs,
} from './timing'
import type { CommandHistory } from './timing'
import { clockAt, drawBand, drawPane } from './ui'
import type { Action, BandModel, Level, PaneAgent, UI } from './ui'

// ---- options (Claude Code's /config, under workbar) ----
type Opts = {
  band: 'auto' | 'always' | 'off'
  progressTool: boolean
  holdMessages: boolean
  topicCheck: boolean
  amberTokens: number // "warn at": amber from here, red at twice this
  redTokens: number
  notify: boolean
  activityDir: string
}
function readOpts(raw: unknown): Opts {
  const o = (raw ?? {}) as Record<string, unknown>
  const warn = typeof o.warnTokens === 'number' && Number.isFinite(o.warnTokens) && o.warnTokens >= 10_000 ? o.warnTokens : 150_000
  return {
    band: o.band === 'always' || o.band === 'off' ? o.band : 'auto',
    progressTool: o.progressTool !== false,
    holdMessages: o.holdMessages !== false,
    topicCheck: o.topicCheck === true,
    amberTokens: warn,
    redTokens: warn * 2,
    notify: o.notify !== false,
    activityDir: typeof o.activityDir === 'string' ? o.activityDir.trim() : '',
  }
}
let opts = readOpts(undefined)

const COLD_HOLD_TOKENS = 100_000 // with the cache expired, hold messages above this size
const TOPIC_CHECK_TOKENS = 60_000
const NOTIFY_AFTER_S = 120 // alert when a run takes longer than this
const ASK_ALERT_MS = 15_000 // alert when a question from Claude waits this long
const APPROVAL_ALERT_MS = 10_000 // alert when an approval waits this long (you may be at the keyboard)
const STUCK_AFTER = 3 // failed tool calls in a row
const SLOW_SHOWN = 1.3 // a speed factor from which the band says the work is running slow
const BENCH_EVERY_MS = 2 * 60_000
const LOCAL_TOOLS = new Set(['Bash', 'PowerShell'])

// One description, read by Claude with the tool list; nothing goes into the project instructions or the system prompt.
// Keep it word for word: a change re-sends the tool list once in every chat.
const PROGRESS_TOOL = 'mcp__workbar__progress'
const PROGRESS_DESCRIPTION =
  "Live progress bar for the user. For a task needing more than ~3 tool calls, call it first with `steps` (3-10 short labels for the whole task; count any already finished in `done`) and `estimate_minutes`: your own wall-clock minutes from now to finish, not the hours a person would take. Each time a step finishes, put `done` (steps finished) in the same response as your next tool call, never alone; the last step needs no call. If the plan changes, resend the full `steps`, `done` and a new estimate. Skip it for quick answers."
const MIDRUN_NOTE = 'If this changes the work, resend mcp__workbar__progress with the full updated `steps` and estimate alongside your next tool call.'
// Claude often skips the tool on work of 4-10 tool calls. One reminder per message, only once a task has
// proved longer than a quick answer, so short replies cost nothing.
const QUICK_TOOLS = 3 // up to this many tool calls with no plan reads as a quick task
const NUDGE_NOTE =
  'This task is taking several steps: send mcp__workbar__progress (`steps`, `estimate_minutes`) alongside your next tool call so the user can see progress.'
const NUDGE_CARRIED_NOTE =
  "The progress bar still shows your plan from the user's last message: alongside your next tool call send mcp__workbar__progress with `done`, or new `steps` and `estimate_minutes` if this is different work."
// A plan left behind the work: after this many tool calls and this long with no report, one short note
// (about 30 tokens) reminds Claude to send `done`, at most a few times per message.
const STALE_TOOLS = 6
const STALE_MS = 90_000
const STALE_NUDGES = 3
const staleNote = (p: Plan) =>
  `The progress bar shows step ${p.done + 1}/${p.steps.length} "${p.steps[p.done] ?? ''}". If steps have finished since, send mcp__workbar__progress with \`done\` alongside your next tool call.`
// A report older than this, with tool calls since, is marked so a lagging bar is not taken at its word.
const REPORT_OLD_MS = 3 * 60_000
const NOTICE_MS = 3 * 60_000 // how long a notice stays in the band
const TASKS_PANE = 'workbar-tasks'
const CHROME_PREFIX = 'mcp__claude-in-chrome__'
const CHROME_DOWN = /not connected|receiving end does not exist|not detected|no browser (is )?connected/i
const CHROME_NOTE =
  'The user has been shown how to reconnect the Chrome extension (/chrome, then Reconnect extension). Do not switch approach or drop the browser step: say in one line what you need the browser for, then wait for the user to say it is reconnected, and retry.'

const EMPTY_LIVE: Live = {
  isWorking: false,
  startedAt: 0,
  tools: 0,
  lastAction: '',
  plan: null,
  waitingSince: 0,
  lastRun: null,
  carryPlan: false,
  endedAt: 0,
  nudged: false,
  running: null,
}
const EMPTY_HEALTH: Health = {
  tokens: 0,
  prompts: 0,
  lastResponseAt: 0,
  firstPrompt: '',
  recentPrompts: [],
  allowedUntilTokens: 0,
  isHandingOff: false,
  isCompacting: false,
  limits: [],
  paceBases: [],
  costUsd: 0,
  cache: null,
  compactStartedAt: 0,
  compactedAt: 0,
  compactedFrom: 0,
  compactedTo: 0,
  promptsAtCompact: 0,
}
const USUAL_SPEED: Speed = { machine: 1, api: 1, machineAt: 0 }

const live = atom({ plugin: 'workbar', key: 'live' } as const, EMPTY_LIVE)
const health = atom({ plugin: 'workbar', key: 'health' } as const, EMPTY_HEALTH)
const hold = atom({ plugin: 'workbar', key: 'hold' } as const, null as Hold)
const tick = atom({ plugin: 'workbar', key: 'tick' } as const, 0)
const chrome = atom({ plugin: 'workbar', key: 'chrome' } as const, null as ChromeIssue)
const stuck = atom({ plugin: 'workbar', key: 'stuck' } as const, null as Stuck)
const agents = atom({ plugin: 'workbar', key: 'agents' } as const, [] as AgentRun[])
const asking = atom({ plugin: 'workbar', key: 'asking' } as const, null as string | null)
const notice = atom({ plugin: 'workbar', key: 'notice' } as const, null as Notice)
const offered = atom({ plugin: 'workbar', key: 'offered' } as const, null as boolean | null)
const speed = atom({ plugin: 'workbar', key: 'speed' } as const, USUAL_SPEED)
const EMPTY_GUARD: Guard = { version: '', isTooOld: false, issues: [], logPath: '' }
const guard = atom({ plugin: 'workbar', key: 'guard' } as const, EMPTY_GUARD)

// State written by an older version may lack newer fields: read it through these.
const liveOf = (l: Live): Live => ({ ...EMPTY_LIVE, ...l })
const healthOf = (h: Health): Health => ({ ...EMPTY_HEALTH, ...h, limits: Array.isArray(h.limits) ? h.limits : [], paceBases: Array.isArray(h.paceBases) ? h.paceBases : [] })
const speedOf = (s: Speed | undefined): Speed => ({ ...USUAL_SPEED, ...(s ?? {}) })
const guardOf = (g: Guard | undefined): Guard => ({ ...EMPTY_GUARD, ...(g ?? {}), issues: Array.isArray(g?.issues) ? g.issues : [] })

// ---- staying safe as Claude Code changes ----
// Each part of workbar fails on its own. A part that keeps failing (BREAK_AFTER times in BREAK_WINDOW_MS)
// is switched off for this session with one plain line; everything else keeps running, and Claude Code
// draws its own parts as if workbar were not there. A reload or a new session tries the part again.
type Part = 'band' | 'spinner' | 'agentRows' | 'turnLine' | 'pane' | 'hold' | 'activity' | 'tracking'
const PART_NAMES: Record<Part, string> = {
  band: 'The band above the prompt',
  spinner: 'The step in the spinner line',
  agentRows: 'The extra detail in agent rows',
  turnLine: 'The recap after each reply',
  pane: 'The /workbar pane',
  hold: 'Holding messages for a big or cold chat',
  activity: 'Activity files for your scripts (PowerSwitch)',
  tracking: 'Progress and timing tracking',
}
let logPath = ''
const logged = new Map<string, number>() // each line at most once per 10 minutes
const failures = new Map<Part, number[]>()
const partsOff = new Set<Part>()
const isOff = (part: Part) => partsOff.has(part)

// workbar's own log: problems and the few events worth a record (compactions). Short and capped; it also
// goes to Claude Code's debug log. Never throws.
async function writeLog($: EngineInterface, kind: 'problem' | 'info', text: string) {
  try {
    const at = await $.clock.now().catch(() => Date.now())
    if ((logged.get(text) ?? -Infinity) > at - 10 * 60_000) return
    logged.set(text, at)
    if (kind === 'problem') $.ui.log(`workbar: ${text}`)
    if (!logPath) return
    const old = await $.fs.read(logPath).catch(() => '')
    await $.fs.write(logPath, withLogLine(typeof old === 'string' ? old : '', `${new Date(at).toISOString()}  ${kind}  ${text}`))
  } catch {
    // a log that cannot be written must not take anything else down
  }
}

// Something workbar needs is missing or has stopped working: say so once, plainly, and keep it in /workbar.
async function report($: EngineInterface, part: Part | 'version', text: string) {
  try {
    const at = await $.clock.now().catch(() => Date.now())
    await update($, guard, g => {
      const x = guardOf(g)
      return { ...x, issues: [...x.issues.filter(i => i.part !== part), { part, text, at }].slice(-10) }
    })
    await say($, text, 'warning')
    $.ui.toast(text)
  } catch {
    // the log below still has it
  }
  await writeLog($, 'problem', text)
}
const clearIssue = ($: EngineInterface, part: Part | 'version') =>
  update($, guard, g => {
    const x = guardOf(g)
    return x.issues.some(i => i.part === part) ? { ...x, issues: x.issues.filter(i => i.part !== part) } : x
  })

// A part failed: logged every time, switched off once it keeps failing.
async function failed($: EngineInterface, part: Part, err: unknown) {
  const at = await $.clock.now().catch(() => Date.now())
  const times = recentFailures(failures.get(part) ?? [], at)
  failures.set(part, times)
  const why = clip(errorText(err), 100)
  await writeLog($, 'problem', `${part} failed: ${why}`)
  if (!isBroken(times) || partsOff.has(part)) return
  partsOff.add(part)
  const v = guardOf(await read($, guard).catch(() => EMPTY_GUARD)).version
  await report(
    $,
    part,
    `workbar: ${PART_NAMES[part]} kept failing (${why}), so it is off for this session; the rest of workbar still runs. ` +
      `Run /reload-plugins to try it again. If it keeps happening, workbar needs an update${v ? ` for Claude Code ${v}` : ''}.`,
  )
}

async function say($: EngineInterface, text: string, tone: 'info' | 'warning' = 'info') {
  const at = await $.clock.now().catch(() => Date.now())
  await update($, notice, () => ({ text, tone, until: at + NOTICE_MS }))
}

// Why there is no progress bar while Claude works: a full line for the band, a short one for the status line.
function noPlanReason(l: Live, isOffered: boolean | null): { long: string; short: string } {
  if (!opts.progressTool) return { long: 'No progress bar: plans are off in /config (workbar)', short: 'no plan (plans off)' }
  if (isOffered === false) return { long: 'No progress bar: the progress tool is not loaded in this chat. Run /reload-plugins', short: 'no plan: /reload-plugins' }
  if (l.tools === 0) return { long: 'Thinking. A progress bar appears if this takes several steps', short: 'thinking' }
  if (l.tools <= QUICK_TOOLS) return { long: 'Quick task: no progress bar needed', short: `quick task · ${plural(l.tools, 'tool')}` }
  return { long: l.nudged ? 'No plan from Claude yet: asked it for one' : 'No plan from Claude yet', short: `no plan yet · ${plural(l.tools, 'tool')}` }
}

// Facts about this machine and session, read once at session start.
let isWindows = false
let hasActivityDir = false
let project = '' // the session folder's name: commands are remembered per project
let errStreak = { tool: '', count: 0 }
let lastMark: Mark | '' = ''
let lastMarkAt = 0
let markedId = '' // the session whose file lastMark describes
let endedId = '' // a session that has ended: its file stays idle
let activityCheckedAt = 0
let waitSeq = 0 // which wait an alert timer belongs to
// Model request paces this session, per model, saved into the store when a turn ends.
const pacesNow = new Map<string, number[]>()

// ---- activity markers for your own scripts ----
// Named after the session, which outlives a reload of this module, so a reload never leaves a "busy" file behind.
// The format, which other programs rely on (keep it stable; README, Settings): one file per session,
// "busy|waiting|idle <ms>"; while busy the time is renewed every HEARTBEAT_MS, so a file that stops being
// renewed (Claude Code killed mid-task) reads as stale instead of busy for ever.
type Mark = 'busy' | 'waiting' | 'idle'
const HEARTBEAT_MS = 60_000
async function markActivity($: EngineInterface, state: Mark, sessionId?: string) {
  if (!hasActivityDir || isOff('activity')) return
  const at = await $.clock.now()
  if (state === lastMark && !(state === 'busy' && at - lastMarkAt >= HEARTBEAT_MS)) return
  try {
    const id = sessionId ?? (await $.session.id())
    await $.fs.write(`${opts.activityDir.replace(/[\\/]+$/, '')}/${id.replace(/[^\w.-]/g, '_')}.txt`, `${state} ${at}`)
    lastMark = state
    lastMarkAt = at
    markedId = id
  } catch (err) {
    await failed($, 'activity', err)
  }
}

// Run every few seconds: the file says what Claude Code says it is doing, under the id it has now.
// /clear, /branch and /resume go on under a new id, and session.state stays quiet when the session is
// busy on both sides of that (a background agent), so events alone would leave the new chat unmarked.
async function keepActivity($: EngineInterface) {
  if (!hasActivityDir || isOff('activity')) return
  const id = await $.session.id().catch(() => '')
  if (!id || id === endedId) return
  if (markedId && id !== markedId) {
    if (lastMark !== 'idle') await markActivity($, 'idle', markedId)
    lastMark = ''
    markedId = id
  }
  const doing = (await $.session.info().catch(() => null))?.state?.status ?? lastMark
  if (doing && !(doing === 'idle' && !lastMark)) await markActivity($, doing)
}

// Is the activity folder there? Checked at start and, while it is missing, every few minutes after.
async function checkActivityDir($: EngineInterface) {
  if (!opts.activityDir) return
  activityCheckedAt = await $.clock.now()
  const was = hasActivityDir
  hasActivityDir = await $.fs
    .stat(opts.activityDir)
    .then(st => st.kind === 'dir')
    .catch(() => false)
  if (hasActivityDir && !was) {
    await clearIssue($, 'activity')
    lastMark = ''
  } else if (!hasActivityDir) {
    const known = guardOf(await read($, guard)).issues.some(i => i.part === 'activity')
    if (!known)
      await report(
        $,
        'activity',
        `workbar: the activity folder ${opts.activityDir} is not there, so PowerSwitch cannot see when Claude is working (Closed working falls back to its time limit). Start PowerSwitch, or fix the folder in /config → workbar.`,
      )
  }
}

// ---- alerts: Claude Code's own notification first (the desktop app, terminals with a channel) ----
// Windows Terminal has none ($.ui.notify only rings the bell there), so on Windows a bell-only or
// failed notification becomes a Windows toast. Title and text travel in the environment, not the script.
const TOAST_PS = `$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$n = $t.GetElementsByTagName('text')
$n.Item(0).AppendChild($t.CreateTextNode($env:WB_TITLE)) > $null
$n.Item(1).AppendChild($t.CreateTextNode($env:WB_TEXT)) > $null
$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($t))`
let lastAlertAt = 0

async function alert($: EngineInterface, text: string) {
  if (!opts.notify) return
  const at = await $.clock.now()
  if (at - lastAlertAt < 5000) return // one alert for one moment
  lastAlertAt = at
  try {
    const r = await $.ui.notify(text, { title: 'Claude Code' }).catch(() => ({ isSent: false as const, reason: 'error' }))
    const shown = r.isSent && r.channel !== 'terminal_bell'
    if (shown || !isWindows || (!r.isSent && r.reason === 'disabled')) return
    void $.process
      .run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', TOAST_PS], {
        env: { WB_TITLE: 'Claude Code', WB_TEXT: text },
        timeoutMs: 15000,
      })
      .catch(() => undefined)
  } catch {
    // a missed alert is not worth failing anything for
  }
}

// Claude asking you something: the dialog stays open exactly as long as the tool call does.
const QUESTION_TOOLS: Record<string, string> = { AskUserQuestion: 'Claude has a question for you', ExitPlanMode: 'Claude has a plan for you to approve' }

const HANDOFF_PROMPT = `Write a handoff prompt that I will paste as the first message of a brand-new Claude Code chat in this same project, so a fresh session continues with no loss of quality.
Output only the prompt itself, no preamble or closing remarks. Cover, concisely:
1. Goal and what "done" means.
2. Current state: what is finished and verified, what is in progress (exact file paths, functions, commands).
3. Decisions made and approaches rejected, each with a one-line reason.
4. Open problems, errors seen, and anything still unverified.
5. The next steps, in order.
6. Files to read first (paths only; if the project has docs/STATE.md, list it first).
Point to files rather than pasting their contents. Stay under 350 words unless more is truly needed.`

// ---- what the store keeps across sessions ----
// calib3: each finished plan's actual/estimated, at usual speed. calib2 (0.5.x) was measured at
// whatever speed the day had; it seeds calib3 until enough new samples arrive.
const CALIB_KEY = 'calib3'
const CALIB_OLD = 'calib2'
const BENCH_KEY = 'bench' // machine benchmark readings (work per ms), the last 30
const PACE_KEY = 'pace' // model request paces per model (ms per token), the last 40 each
const COMMANDS_KEY = 'cmds' // CommandHistory

const numbers = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)) : [])
async function ratios($: EngineInterface): Promise<number[]> {
  try {
    const now = numbers(await $.store.get(CALIB_KEY))
    if (now.length >= 3) return now
    return [...numbers(await $.store.get(CALIB_OLD)), ...now].slice(-CALIB_KEEP)
  } catch {
    return []
  }
}
async function commands($: EngineInterface): Promise<CommandHistory> {
  try {
    const v = await $.store.get(COMMANDS_KEY)
    return Array.isArray(v) ? (v as CommandHistory) : []
  } catch {
    return []
  }
}

// The scale on Claude's estimate now: calibration from your history, times how much slower than usual
// the work's mix of model time and local commands runs today.
function scaleFor(p: Plan, now: number, calib: number, s: Speed, waitingSince: number) {
  return calib * speedScale(mixOf(p, activeMinutes(p, now, waitingSince)), s)
}

// Minutes left, never less than what a long command running now usually still needs.
function leftMinutes(l: Live, now: number, calib: number, s: Speed): number | null {
  const p = l.plan
  if (!p) return null
  const mins = minutesLeft(p, now, scaleFor(p, now, calib, s, l.waitingSince), l.waitingSince)
  const r = l.running
  const cmd = r && r.usualMs > 0 ? Math.max(0, r.usualMs - (now - r.startedAt)) / 60000 : 0
  return mins === null ? (cmd > 0 ? cmd : null) : Math.max(mins, cmd)
}

function timeLeftText(l: Live, now: number, calib: number, s: Speed): string {
  const p = l.plan
  if (!p) return ''
  if (p.done >= p.steps.length) return 'finishing up'
  const mins = leftMinutes(l, now, calib, s)
  return mins === null ? '' : `~${fmtMin(mins)} left`
}

// "report 4m old" once Claude's last progress report is old and work has gone on since: the bar may lag.
function reportAge(l: Live, now: number): string {
  const p = l.plan
  if (!p || p.carried || !l.reportedAt || p.done >= p.steps.length) return ''
  const age = now - l.reportedAt
  return age >= REPORT_OLD_MS && l.tools > (l.staleFrom ?? 0) ? `report ${Math.floor(age / 60000)}m old` : ''
}

function slowText(s: Speed): string {
  const parts: string[] = []
  if (s.machine >= SLOW_SHOWN) parts.push(`this machine ×${s.machine.toFixed(1)} slower than usual`)
  if (s.api >= SLOW_SHOWN + 0.2) parts.push(`Claude's replies ×${s.api.toFixed(1)} slower`)
  return parts.join(' · ')
}

// ---- the prompt cache, as Claude Code reports it ----
function cacheFrom(pc: SessionPromptCache | undefined): Cache {
  if (!pc) return null
  return {
    isWarm: pc.isWarm === true,
    expiresAt: typeof pc.expiresAt === 'number' ? pc.expiresAt : 0,
    ttl: pc.ttl === '1h' ? '1h' : '5m',
    recacheTokens: typeof pc.recacheTokens === 'number' ? pc.recacheTokens : 0,
    missCauses: Array.isArray(pc.lastMissCauses) ? pc.lastMissCauses.map(String) : [],
  }
}
// Milliseconds the cache stays warm, 0 once cold, null when Claude Code has not said.
function cacheLeft(h: Health, now: number): number | null {
  const c = h.cache
  if (!c) return null
  if (c.expiresAt > 0) return Math.max(0, c.expiresAt - now)
  return c.isWarm ? null : 0
}
const cacheText = (h: Health, now: number) => {
  const left = cacheLeft(h, now)
  return left === null ? '' : left > 0 ? `cache ✓ ${Math.ceil(left / 60000)}m` : 'cache ✗'
}

function level(h: Health, now: number): Level {
  const isCold = cacheLeft(h, now) === 0
  if (isCold && h.tokens >= Math.min(COLD_HOLD_TOKENS, opts.amberTokens)) return 'cold'
  if (h.tokens >= opts.redTokens) return 'red'
  if (h.tokens >= opts.amberTokens) return 'amber'
  return 'ok'
}

// Unfinished plan or a same-task message: Compact. Finished plan or a new-task message: Hand off.
function recommendsHandoff(l: Live, held: Hold): boolean {
  if (held) return held.isNewTask
  const r = l.lastRun
  return !!r && r.steps > 0 && r.done >= r.steps
}

// Claude Code's own status line slot for this mod: what needs you (a question, a held message, a big
// chat). Progress shows there only with the band off: otherwise the band and spinner line already show it.
let lastStatus: string | undefined = '\u0000'
async function syncStatus($: EngineInterface) {
  try {
    const l = liveOf(await read($, live))
    const h = healthOf(await read($, health))
    const ags = await read($, agents)
    const held = await read($, hold)
    const ask = await read($, asking)
    const st = await read($, stuck)
    const isOffered = await read($, offered)
    const now = await $.clock.now()
    const running = ags.filter(a => a.status === 'running').length
    const agentsTxt = running ? ` · ${plural(running, 'agent')}` : ''
    let text: string | undefined
    if (ask) text = `◆ ${ask}`
    else if (h.compactStartedAt) text = `◐ compacting · ${fmtDur(now - h.compactStartedAt)}`
    else if (l.isWorking && st) text = `▲ ${st.count} failed ${st.tool} calls in a row${agentsTxt}`
    else if (l.isWorking && opts.band !== 'off') text = undefined // the band and the spinner line already show the plan
    else if (l.isWorking && l.plan && l.plan.steps.length > 0) {
      const p = l.plan
      const left = timeLeftText(l, now, calibrationFrom(await ratios($)), speedOf(await read($, speed)))
      const age = reportAge(l, now)
      text = `▶ ${p.done}/${p.steps.length}${left ? ` · ${left}` : ''}${age ? ` · ${age}` : ''}${agentsTxt}`
    } else if (l.isWorking) text = `○ ${noPlanReason(l, isOffered).short}${agentsTxt}`
    else if (running > 0) text = `● ${plural(running, 'agent')} running`
    else if (held) text = `‖ message held · ${held.isNewTask ? 'Hand off' : 'Compact'} ★`
    else if (h.tokens > 0) {
      const lv = level(h, now)
      if (lv === 'red' || lv === 'cold') text = `★ ${recommendsHandoff(l, held) ? 'Hand off' : 'Compact'} · chat ${fmtK(h.tokens)}`
      else if (opts.band !== 'always') {
        const cache = cacheText(h, now)
        text = `chat ${fmtK(h.tokens)}${lv === 'amber' ? ' (big)' : ''}${cache ? ` · ${cache.replace('✓ ', '').replace('✗', 'cold')}` : ''}`
      }
    }
    if (text !== lastStatus) {
      lastStatus = text
      $.ui.status(text)
    }
  } catch {
    // the status line is a mirror; the band still shows everything
  }
}

// A chat-size reading, unless it is the pre-compaction size Claude Code still reports until the next reply.
function withReading(h: Health, reading: number): Health {
  const r = freshTokens(reading, h.tokens, h.compactedFrom ?? 0)
  return r.isStale ? h : { ...h, tokens: r.tokens, compactedFrom: 0 }
}

const limitsFrom = (rl: { kind: string; percentUsed: number; resetsAt?: string }[]) => rl.map(r => ({ kind: r.kind, pct: r.percentUsed, resetsAt: r.resetsAt ?? '' }))

async function refreshTokens($: EngineInterface) {
  try {
    const usage = await $.session.usage()
    const tokens = usage.context.tokens ?? 0
    const at = await $.clock.now()
    const limits = limitsFrom(usage.rateLimits ?? [])
    await update($, health, x => {
      const h = healthOf(x)
      return {
        ...withReading(h, tokens),
        lastResponseAt: at,
        limits,
        paceBases: nextPaceBases(h.paceBases, limits, at),
        costUsd: usage.cost?.usd ?? h.costUsd,
        cache: cacheFrom(usage.promptCache),
      }
    })
  } catch {
    // usage is best effort; the band keeps its last reading
  }
}

// Is a new message a different task? A free local check first: a message that shares words with the
// recent requests is the same work, and most are. Only one that shares almost none goes to Haiku, as a
// note of about 150 tokens (never the chat), at low effort with a tiny reply.
async function isNewTopic($: EngineInterface, h: Health, text: string): Promise<boolean> {
  if (!looksUnrelated(text, [h.firstPrompt, ...h.recentPrompts])) return false
  const prompt = `Requests so far in one coding chat:\n- ${clip(h.firstPrompt, 200)}\n${h.recentPrompts.map(p => `- ${clip(p, 150)}`).join('\n')}\nNew request: ${clip(text, 300)}\nSame piece of work, or a new task better started fresh? Reply SAME or NEW.`
  const r = await $.model.complete({ model: 'haiku', prompt, maxTokens: 16, effort: 'low', timeoutMs: 4000 })
  return r.isAnswered === true && /\bNEW\b/i.test(r.text)
}

const COMPACT_FOCUS =
  'Keep the goal, decisions with their reasons, exact file paths and commands, the current state, anything unverified, errors seen, and the next steps. Drop exploration that led nowhere.'

const LEVEL_RANK: Record<Level, number> = { ok: 0, amber: 1, cold: 2, red: 2 }
let lastAdvised: Level = 'ok'

// Compacted since your last message: there is nothing new to summarise yet.
const justCompacted = (h: Health) => (h.compactedAt ?? 0) > 0 && h.prompts === (h.promptsAtCompact ?? -1)
const compactedLine = (h: Health) =>
  `Compacted at ${hhmm(new Date(h.compactedAt ?? 0))}${(h.compactedTo ?? 0) > 0 ? `: now ${fmtK(h.compactedTo ?? 0)}` : ''}`

// ---- compactions Claude Code does not report ----
// Past chats show many manual /compacts that never reached this module: the old size stayed, and the next
// message was held for a chat that was already small. So the transcript itself is the check: while the
// chat is big, its row count and last row are noted at each reply; far fewer rows, or a new last row
// between replies, mean it was compacted.
// The id of the transcript's newest row ('' when Claude Code does not give one).
async function lastRowId($: EngineInterface): Promise<string> {
  const last = await $.session.messages({ last: 1 })
  return Array.isArray(last) ? (last[last.length - 1]?.uuid ?? '') : ''
}

async function noteRowsAtReply($: EngineInterface) {
  try {
    const h = healthOf(await read($, health))
    if (level(h, await $.clock.now()) === 'ok') {
      if (h.messagesAtReply || h.lastRowAtReply) await update($, health, x => ({ ...x, messagesAtReply: 0, lastRowAtReply: '' }))
      return
    }
    const rows = (await $.session.messages()).length
    const id = await lastRowId($)
    await update($, health, x => ({ ...x, messagesAtReply: rows, lastRowAtReply: id }))
  } catch (err) {
    await writeLog($, 'problem', `could not count the transcript rows: ${clip(errorText(err), 80)}`)
  }
}

async function noteMissedCompaction($: EngineInterface, before: number, rows: number) {
  const at = await $.clock.now()
  await update($, health, x => {
    const y = healthOf(x)
    return {
      ...y,
      tokens: 0, // not known until the next reply; the band says so
      compactedAt: at,
      compactedFrom: y.tokens,
      compactedTo: 0,
      promptsAtCompact: y.prompts,
      allowedUntilTokens: 0,
      cache: null, // the old cache reading says nothing about the compacted chat
      messagesAtReply: 0,
      lastRowAtReply: '',
    }
  })
  await update($, hold, () => null)
  lastAdvised = 'ok'
  await say($, 'This chat was compacted. Its new size shows after the next reply.')
  await writeLog($, 'info', `compaction found in the transcript (${before || '?'} → ${rows} rows); Claude Code did not report it to workbar`)
  await syncStatus($)
}

// Before a message is held for the chat's size: is the chat really still that big? A compaction found
// here is recorded. When the transcript cannot be read nothing is held: a stale guess never blocks you.
async function sizeStillHolds($: EngineInterface, h: Health): Promise<boolean> {
  let rows: number
  try {
    rows = (await $.session.messages()).length
  } catch (err) {
    await writeLog($, 'problem', `could not read the transcript to confirm the chat size (${clip(errorText(err), 80)}), so nothing was held`)
    return false
  }
  if (!looksCompacted(h.messagesAtReply ?? 0, rows)) return true
  await noteMissedCompaction($, h.messagesAtReply ?? 0, rows)
  return false
}

// Between replies, while the band warns about the chat's size: a new last row means something rewrote
// the transcript. Cheap (one row) until then.
async function watchForCompaction($: EngineInterface) {
  try {
    const h = healthOf(await read($, health))
    if (!h.lastRowAtReply || (h.compactStartedAt ?? 0) > 0 || justCompacted(h)) return
    const id = await lastRowId($)
    if (!id || id === h.lastRowAtReply) return
    const rows = (await $.session.messages()).length
    if (looksCompacted(h.messagesAtReply ?? 0, rows)) await noteMissedCompaction($, h.messagesAtReply ?? 0, rows)
    else await update($, health, x => ({ ...x, messagesAtReply: rows, lastRowAtReply: id }))
  } catch {
    // the check before holding a message still runs
  }
}

// Same task, big chat: compact in place (keeps this session: approvals, background tasks, browser tabs).
async function compactNow($: EngineInterface, thenSend?: string) {
  const h = healthOf(await read($, health))
  if (h.compactStartedAt) {
    await say($, `Already compacting (${fmtDur((await $.clock.now()) - h.compactStartedAt)} so far). The size updates when it finishes.`, 'warning')
    return
  }
  if (h.isCompacting || h.isHandingOff) return
  if (justCompacted(h) && !thenSend) {
    await say($, `Nothing new to compact. ${compactedLine(h)}, and no message has been sent since.`, 'warning')
    return
  }
  const at = await $.clock.now()
  await update($, health, x => ({ ...x, isCompacting: true, compactStartedAt: x.compactStartedAt || at }))
  await syncStatus($)
  $.ui.toast('Compacting this chat…')
  $.clock.after(50, async () => {
    try {
      const r = await $.session.compact({ instructions: COMPACT_FOCUS })
      if ('skip' in r && r.skip) return // the session.compact hook has said why
      await update($, hold, () => null)
      if (thenSend) await $.prompt.submit({ text: thenSend, asUser: true })
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      await say($, /not enough|too few/i.test(why) ? compactSkipText(why, justCompacted(healthOf(await read($, health)))) : `Compact failed: ${clip(why, 100)}. Try /compact, or Hand off.`, 'warning')
    } finally {
      await update($, health, x => ({ ...x, isCompacting: false, compactStartedAt: 0 }))
      await syncStatus($)
    }
  })
}

async function handOff($: EngineInterface, nextTask?: string) {
  const h = healthOf(await read($, health))
  if (h.isHandingOff) return
  await update($, health, x => ({ ...x, isHandingOff: true }))
  $.ui.toast('Writing the handoff from this chat…')
  try {
    const prompt = nextTask
      ? `${HANDOFF_PROMPT}\n\nEnd with a section "Next task" that hands over this request, which the user wants done in the new chat:\n"""${nextTask}"""`
      : HANDOFF_PROMPT
    const r = await $.model.fork({ prompt })
    if (!r.isAnswered || !('text' in r) || !r.text.trim()) {
      $.ui.toast(`Handoff failed (${'reason' in r ? r.reason : 'no text'}). Nothing was cleared.`)
      return
    }
    const text = r.text.trim()
    await $.ui.copy({ text })
    await update($, hold, () => null)
    $.clock.after(50, async () => {
      try {
        await $.command.run({ command: 'clear' })
        await $.prompt.fill({ text })
        $.ui.toast('Fresh chat ready: the handoff is in the prompt box and on the clipboard. Check it, then press Enter.')
      } catch {
        $.ui.toast('The handoff is on your clipboard. Run /clear and paste it.')
      }
    })
  } finally {
    await update($, health, x => ({ ...x, isHandingOff: false }))
  }
}

// Time spent waiting on you (a question, plan approval, a permission prompt, any dialog) is not
// Claude's working time: it is kept out of the estimates and out of calibration.
async function beginWait($: EngineInterface, at: number) {
  await update($, live, l => (l.waitingSince ? l : { ...l, waitingSince: at }))
}
async function endWait($: EngineInterface) {
  const at = await $.clock.now()
  await update($, live, l => {
    if (!l.waitingSince) return l
    const waited = Math.max(0, at - l.waitingSince)
    const plan = l.plan && l.plan.startedAt <= l.waitingSince ? { ...l.plan, waitMs: l.plan.waitMs + waited } : l.plan
    return { ...l, waitingSince: 0, plan }
  })
}

// ---- subagents: Claude Code's own list says which still run ----
const ENDED = new Set(['completed', 'failed', 'killed'])
async function reconcileAgents($: EngineInterface) {
  let list: Awaited<ReturnType<EngineInterface['agent']['list']>>
  try {
    list = await $.agent.list()
  } catch {
    return
  }
  if (!Array.isArray(list)) return
  const at = await $.clock.now()
  const byId = new Map(list.map(a => [a.id, a]))
  await update($, agents, mine => {
    let changed = false
    const next = mine.map((a): AgentRun => {
      if (a.status !== 'running') return a
      const info = byId.get(a.id)
      if (info && !ENDED.has(info.taskStatus) && info.status !== 'completed' && info.status !== 'failed' && info.status !== 'killed') return a
      changed = true
      const failed = info?.taskStatus === 'failed' || info?.taskStatus === 'killed'
      return { ...a, status: failed ? 'stopped' : 'done', endedAt: at }
    })
    // Agents that started before this module loaded (a reload mid-run) join the list.
    for (const info of list) {
      if (next.some(a => a.id === info.id) || ENDED.has(info.taskStatus) || info.kind !== 'local_agent') continue
      changed = true
      next.push({ id: info.id, label: clip(info.description || info.type, 48), type: info.type, startedAt: info.startTime, endedAt: 0, tools: 0, lastAction: '', actions: [], status: 'running', plan: null })
    }
    return changed ? next.slice(-24) : mine
  })
}

// ---- speed ----
// The machine: a short fixed workload at the start of a turn, at most every 2 minutes, against the
// readings that make "usual" for this machine.
async function measureMachine($: EngineInterface) {
  try {
    const at = await $.clock.now()
    const s = speedOf(await read($, speed))
    if (s.machineAt && at - s.machineAt < BENCH_EVERY_MS) return
    const rate = benchmark(() => Date.now())
    if (!(rate > 0)) {
      await update($, speed, x => ({ ...speedOf(x), machineAt: at })) // no usable clock: try again later, not every turn
      return
    }
    const history = numbers(await $.store.get(BENCH_KEY))
    const machine = factorOf(rate, history, false)
    await update($, speed, x => ({ ...speedOf(x), machine, machineAt: at }))
    await $.store.set(BENCH_KEY, [...history, rate].slice(-30))
  } catch {
    // without a reading the machine counts as usual
  }
}

// The API: each request's pace against this model's usual, from the last few requests.
async function notePace($: EngineInterface, model: string, pace: number) {
  const recent = [...(pacesNow.get(model) ?? []), pace].slice(-40)
  pacesNow.set(model, recent)
  try {
    const stored = ((await $.store.get(PACE_KEY)) ?? {}) as Record<string, unknown>
    const api = factorOf(median(recent.slice(-5)), numbers(stored[model]), true)
    await update($, speed, x => (Math.abs(speedOf(x).api - api) < 0.05 ? x : { ...speedOf(x), api }))
  } catch {
    // the API counts as usual
  }
}
async function savePaces($: EngineInterface) {
  if (pacesNow.size === 0) return
  try {
    const stored = { ...(((await $.store.get(PACE_KEY)) ?? {}) as Record<string, unknown>) }
    for (const [model, paces] of pacesNow) stored[model] = [...numbers(stored[model]), ...paces].slice(-40)
    pacesNow.clear()
    await $.store.set(PACE_KEY, stored)
  } catch {
    // a lost reading only slows learning
  }
}

const actionOf = (tool: string, any: Record<string, unknown>) => {
  const target = String(any.file_path ?? any.path ?? any.command ?? any.pattern ?? any.url ?? '')
  const name = tool.replace(/^mcp__([^_]+)__/, '$1:')
  const file = target.split(/[\\/]/).pop() ?? ''
  return clip(`${name} ${any.file_path || any.path ? file : target}`, 60)
}

export const register: Register = (on, options) => {
  opts = readOpts(options)
  // A (re)load tries every part again.
  failures.clear()
  partsOff.clear()
  logged.clear()

  on('session.start', async ($, e, next) => {
    // Each setup step on its own: one that fails is reported and never takes the others down with it.
    const setupFailed: string[] = []
    const step = async (name: string, run: () => Promise<unknown>) => {
      try {
        await run()
      } catch (err) {
        setupFailed.push(`${name} (${err instanceof Error ? err.message : String(err)})`)
      }
    }
    await step('machine', async () => {
      isWindows = (await $.env.get('OS')) === 'Windows_NT' || /^[a-zA-Z]:[\\/]/.test(e.cwd)
      project = e.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
    })
    if (opts.progressTool) {
      await step('progress tool', () =>
        $.tool.register({
          name: 'progress',
          description: PROGRESS_DESCRIPTION,
          inputSchema: {
            type: 'object',
            properties: {
              steps: { type: 'array', items: { type: 'string' } },
              estimate_minutes: { type: 'number' },
              done: { type: 'integer' },
            },
          },
          isDeferred: false,
        }),
      )
    }
    await step('/handoff', () =>
      $.command.register({ name: 'handoff', description: 'Write a handoff from this chat, start a fresh chat and put the handoff in the prompt box' }),
    )
    await step('/workbar', () => $.command.register({ name: 'workbar', description: 'Workbar: the plan, timing, agents and session health in full' }))
    // workbar's own log, in the data folder Claude Code keeps for it across updates.
    await step('log', async () => {
      const dir = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
      if (typeof dir === 'string' && dir) {
        logPath = `${dir.replace(/[\\/]+$/, '')}/workbar.log`
        await update($, guard, g => ({ ...guardOf(g), logPath }))
      }
    })
    // Which Claude Code this is. Newer than tested: everything runs (most releases change nothing workbar
    // uses; a part that does break switches itself off). Older than needed: only holding messages pauses,
    // as it could block a message on readings that version does not give.
    await step('version', async () => {
      const v = (await $.session.version()).version
      const isTooOld = compareVersions(v, NEEDS_VERSION) === -1
      await update($, guard, g => ({ ...guardOf(g), version: v, isTooOld }))
      if (isTooOld) {
        await report(
          $,
          'version',
          `workbar: this Claude Code is ${v}; workbar needs ${NEEDS_VERSION} or newer. Holding messages is paused and the rest runs as far as ${v} allows. Run claude update.`,
        )
      } else await clearIssue($, 'version')
      if (compareVersions(v, TESTED_VERSION) === 1) await writeLog($, 'info', `running on Claude Code ${v}; last tested on ${TESTED_VERSION}`)
    })
    if (opts.activityDir) await step('activity folder', () => checkActivityDir($))
    // This also runs on a reload: what was saved before it may be out of date. The engine says what the
    // session is doing now, so nothing is left showing a turn, a question or an agent that has ended.
    await step('state', async () => {
      const info = await $.session.info().catch(() => null)
      if (info?.state?.status !== 'busy' && info?.state?.status !== 'waiting') {
        await update($, live, l => (l.isWorking || l.running ? { ...liveOf(l), isWorking: false, running: null, waitingSince: 0 } : l))
        await update($, asking, () => null)
      }
      await reconcileAgents($)
    })
    await step('refresh timer', async () => {
      // Every second while Claude works (elapsed time and time left move smoothly), every 5 s otherwise.
      let n = 0
      const onTick = async () => {
        n = (n + 1) % 1_000_000
        // Every 5 s, and on the second a busy file is due: PowerSwitch counts renewals 59-70 s apart.
        if (n % 5 === 0 || (lastMark === 'busy' && (await $.clock.now()) - lastMarkAt >= HEARTBEAT_MS)) await keepActivity($)
        const l = await read($, live)
        const busy = l.isWorking || ((await read($, health)).compactStartedAt ?? 0) > 0
        if (!busy && n % 5 !== 0) return
        await update($, tick, x => (x + 1) % 1_000_000)
        if (n % 5 === 0 && (await read($, agents)).some(a => a.status === 'running')) await reconcileAgents($)
        if (!busy) await watchForCompaction($)
        if (opts.activityDir && !hasActivityDir && (await $.clock.now()) - activityCheckedAt >= 5 * 60_000) await checkActivityDir($)
        await syncStatus($)
      }
      $.clock.every(1000, () => onTick().catch(err => failed($, 'tracking', err)))
    })
    if (setupFailed.length > 0) await writeLog($, 'problem', `could not set up ${setupFailed.join('; ')}`)
    return next(e)
  })

  // The progress bar only exists when Claude can report a plan; the band says so when the tool is missing.
  // Only the main conversation's prompt counts (a subagent's has no Agent tool).
  on('prompt.compose', async ($, e, next) => {
    const r = await next(e)
    if (e.tools.includes('Agent')) {
      const has = e.tools.includes(PROGRESS_TOOL)
      if ((await read($, offered)) !== has) await update($, offered, () => has)
    }
    return r
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  // What the session is doing, from Claude Code itself: waits on you, the activity marker, and a
  // safety net for a turn whose end this module never heard (a reload, an interrupted run).
  on('session.state', async ($, e, next) => {
    if (isOff('tracking')) return next(e)
    const r = await next(e)
    const at = await $.clock.now()
    if (e.status === 'waiting') {
      if ((await read($, live)).isWorking) await beginWait($, at)
      if (e.waitingFor === 'permission prompt') {
        const seq = ++waitSeq
        $.clock.after(APPROVAL_ALERT_MS, async () => {
          if (seq === waitSeq) await alert($, 'Claude needs your approval')
        })
      }
    } else {
      waitSeq++
      await endWait($)
      if (e.status === 'idle') {
        await update($, live, l => (l.isWorking || l.running ? { ...liveOf(l), isWorking: false, running: null } : l))
        await update($, asking, () => null)
      }
    }
    endedId = '' // whatever session this is, it is running (a resume can come back to one that ended)
    // Waiting on you is not working: PowerSwitch may let the laptop sleep rather than wait in a bag.
    await markActivity($, e.status === 'idle' ? 'idle' : e.status === 'waiting' ? 'waiting' : 'busy')
    await syncStatus($)
    return r
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  on('session.end', async ($, e, next) => {
    lastMark = lastMark === 'idle' ? lastMark : '' // always leave this session's file saying idle
    await markActivity($, 'idle', e.sessionId)
    endedId = e.sessionId
    await savePaces($)
    if (e.reason === 'clear') {
      await update($, health, () => EMPTY_HEALTH)
      await update($, live, () => EMPTY_LIVE)
      await update($, hold, () => null)
      await update($, agents, () => [])
      await update($, asking, () => null)
      await update($, stuck, () => null)
      await update($, notice, () => null)
      await update($, chrome, () => null)
      lastAdvised = 'ok'
      errStreak = { tool: '', count: 0 }
    }
    return next(e)
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  on('command.run', { command: 'workbar' }, async $ => {
    await $.ui.open({ id: TASKS_PANE, title: 'Workbar' })
    return { text: 'Opened.' }
  })

  on('command.run', { command: 'handoff' }, async $ => {
    void handOff($)
    return { text: 'Writing a handoff, then starting a fresh chat with it in the prompt box.' }
  })

  // ---- the pane: everything in full, where height is no problem ----
  on('ui.render', { component: 'Pane', requestId: TASKS_PANE }, async ($, e) => {
    await read($, tick)
    const g = guardOf(await read($, guard))
    const l = liveOf(await read($, live))
    const h = healthOf(await read($, health))
    const ags = await read($, agents)
    const s = speedOf(await read($, speed))
    const isOffered = await read($, offered)
    const now = await $.clock.now()
    const history = await ratios($)
    const calib = calibrationFrom(history)
    const p = l.plan
    const workMin = p ? activeMinutes(p, now, l.waitingSince) : 0
    const mins = l.isWorking ? leftMinutes(l, now, calib, s) : null
    const range = mins ? likelyRange(mins, history) : null
    const infos = await $.agent.list().catch(() => [])
    const byId = new Map((Array.isArray(infos) ? infos : []).map(a => [a.id, a]))
    const paneAgents: PaneAgent[] = ags.map(a => {
      const info = byId.get(a.id)
      return {
        id: a.id,
        label: a.label,
        type: a.type,
        status: a.status,
        elapsedMs: (a.status === 'running' ? now : a.endedAt) - a.startedAt,
        tools: a.tools,
        actions: a.actions ?? (a.lastAction ? [a.lastAction] : []),
        step: a.plan ? `step ${Math.min(a.plan.done + 1, a.plan.steps)}/${a.plan.steps}${a.plan.current ? ` ${a.plan.current}` : ''}` : '',
        model: info?.model ?? '',
        effort: info?.effort !== undefined ? String(info.effort) : '',
        tokens: info?.tokenCount ?? 0,
        window: info?.contextWindowSize ?? 0,
        costUsd: info?.cost?.usd ?? 0,
        trend: info?.tokenSamples ?? [],
        summary: info?.label ?? '',
      }
    })
    const cmds = await commands($)
    const left = cacheLeft(h, now)
    const T = $.ui.resolve(e) as unknown as UI
    return drawPane(T, {
      isWorking: l.isWorking,
      noPlan: noPlanReason(l, isOffered).long,
      plan: p && p.steps.length > 0 ? p : null,
      now,
      workMin,
      timeLeft: l.isWorking ? timeLeftText(l, now, calib, s) : '',
      range: range ? `likely ${fmtMin(range[0])}–${fmtMin(range[1])}` : '',
      reportAge: reportAge(l, now),
      estimate:
        p && p.firstEstimateMin > 0
          ? `Claude's estimate ${fmtMin(p.firstEstimateMin)}, scaled ×${calib.toFixed(2)} (${history.length >= 3 ? `median of your last ${history.length} plans` : 'default until 3 plans finish'})`
          : '',
      split: p && workMin > 0 ? { modelMin: (p.modelMs ?? 0) / 60000, localMin: (p.localMs ?? 0) / 60000, otherMin: Math.max(0, workMin - ((p.modelMs ?? 0) + (p.localMs ?? 0)) / 60000) } : null,
      speed: s,
      commands: cmds
        .filter(c => c.key.startsWith(`${project || '-'}|`))
        .map(c => ({ label: commandLabel(c.key), usualMs: (median(c.ms) || 0) * s.machine, runs: c.ms.length }))
        .filter(c => c.usualMs > 0),
      agents: paneAgents,
      session:
        h.tokens > 0
          ? {
              tokens: h.tokens,
              cache:
                left === null
                  ? 'cache: not reported yet'
                  : `${left > 0 ? `cache warm for ${Math.ceil(left / 60000)}m` : 'cache expired'} (${h.cache?.ttl ?? '?'} lifetime${h.cache?.recacheTokens ? `, ${fmtK(h.cache.recacheTokens)} to re-cache` : ''})`,
              costUsd: h.costUsd,
              misses: (h.cache?.missCauses ?? []).map(c => c.replace(/_/g, ' ')).join(', '),
            }
          : null,
      limits: h.limits.map(x => {
        const full = paceFullAt(h.paceBases.find(b => b.kind === x.kind), x.pct, x.resetsAt, now)
        const reset = x.resetsAt ? new Date(x.resetsAt) : null
        return {
          text: `${limitLabel(x.kind)} limit ${Math.round(x.pct)}%${reset && !isNaN(reset.getTime()) ? `  ·  resets ${hhmm(reset)}` : ''}`,
          warn: full ? `at this pace full ≈${hhmm(new Date(full))}` : '',
        }
      }),
      about: {
        version: g.version
          ? `Claude Code ${g.version}${compareVersions(g.version, TESTED_VERSION) === 1 ? ` (workbar last tested on ${TESTED_VERSION})` : ''}`
          : '',
        issues: g.issues.map(i => i.text.replace(/^workbar: /, '')),
        logPath: g.logPath,
      },
    })
  }).catch(async ($, e, next) => {
    await failed($, 'pane', next.error)
    const { Text } = $.ui.resolve(e)
    return <Text>workbar could not draw this pane. The problem is in its log; run /reload-plugins to try again.</Text>
  })

  // Keep the chat size, the usage windows and the cache current between turns too.
  on('session.measure', async ($, e, next) => {
    const reading = e.context?.tokens
    if (e.changed.includes('context') && typeof reading === 'number' && reading > 0) await update($, health, h => withReading(healthOf(h), reading))
    if (e.changed.includes('rateLimits')) {
      const at = await $.clock.now()
      const limits = limitsFrom(e.rateLimits ?? [])
      await update($, health, h => ({ ...h, limits, paceBases: nextPaceBases(healthOf(h).paceBases, limits, at) }))
    }
    if (e.changed.includes('promptCache')) await update($, health, h => ({ ...h, cache: cacheFrom(e.promptCache) }))
    return next(e)
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  // Any compaction of the main chat (the band's button, /compact, Claude Code's own): shown while it
  // runs, and its result is the chat size until the next reply (Claude Code's own figure lags until then).
  on('session.compact', async ($, e, next) => {
    const isMain = e.trigger !== 'precompute' && e.agentId === undefined
    if (e.trigger !== 'precompute') await writeLog($, 'info', `compaction event: ${e.trigger}${e.agentId === undefined ? '' : ` (agent ${e.agentId})`}`)
    if (isMain) {
      const start = await $.clock.now()
      await update($, health, x => ({ ...x, compactStartedAt: x.compactStartedAt || start }))
      await syncStatus($)
    }
    let r: Awaited<ReturnType<typeof next>>
    try {
      r = await next(e)
    } finally {
      if (isMain) await update($, health, x => ({ ...x, compactStartedAt: 0 }))
    }
    if (!isMain) return r
    try {
      const h = healthOf(await read($, health))
      if ('skip' in r && r.skip) {
        await say($, compactSkipText(r.skip, justCompacted(h)), 'warning')
      } else {
        const at = await $.clock.now()
        const after = 'tokensAfter' in r && typeof r.tokensAfter === 'number' ? r.tokensAfter : 0
        const before = 'tokensBefore' in r && typeof r.tokensBefore === 'number' && r.tokensBefore > 0 ? r.tokensBefore : h.tokens
        await update($, health, x => ({
          ...x,
          tokens: after,
          allowedUntilTokens: 0,
          lastResponseAt: at,
          compactedAt: at,
          compactedFrom: before,
          compactedTo: after,
          promptsAtCompact: x.prompts,
          cache: null, // the old reading says nothing about the compacted chat
          messagesAtReply: 0,
          lastRowAtReply: '',
        }))
        await update($, hold, () => null)
        lastAdvised = 'ok'
        await writeLog($, 'info', `compacted (${e.trigger}): ${before > 0 ? fmtK(before) : '?'} → ${after ? fmtK(after) : '?'}`)
        const who = e.trigger === 'auto' ? 'Claude Code compacted the chat' : 'Compacted'
        const text = `${who} ${before > 0 ? fmtK(before) : ''} → ${after ? fmtK(after) : 'small'}`.replace('  ', ' ')
        await say($, `${text}. Compact again once the chat has grown.`)
        if (opts.band === 'off') $.ui.toast(text)
      }
      await syncStatus($)
    } catch {
      // the compaction itself is done; only the band's account of it is missing
    }
    return r
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  // Hold a message before it goes into a chat that is too big, cold, or about something else.
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)
    if (e.turnId) {
      // Typed while a run is going: ask Claude to fold it into the visible plan.
      const l = await read($, live)
      return l.plan && !l.plan.carried ? next({ ...e, context: [...(e.context ?? []), MIDRUN_NOTE] }) : next(e)
    }
    const text = e.text
    const h = healthOf(await read($, health))
    const held = await read($, hold)
    const now = await $.clock.now()

    // Second Enter on the same text sends it here anyway.
    const isRepeat = held !== null && held.text.trim() === text.trim()
    let reason = ''
    let isNewTask = false
    const agentsBusy = (await read($, agents)).some(a => a.status === 'running')
    const isFresh = justCompacted(h) || (h.compactStartedAt ?? 0) > 0 // nothing to gain from compacting again
    const canHold = opts.holdMessages && !isOff('hold') && !guardOf(await read($, guard)).isTooOld
    if (canHold && !isRepeat && !agentsBusy && !isFresh && h.tokens > h.allowedUntilTokens) {
      const lv = level(h, now)
      if (lv === 'cold') {
        reason = `cache expired, this would re-send all ${fmtK(h.tokens)} at full price`
      } else if (lv === 'red') {
        reason = `chat is ${fmtK(h.tokens)}, every message re-reads all of it`
      } else if (opts.topicCheck && h.tokens >= TOPIC_CHECK_TOKENS && text.length >= 60 && h.firstPrompt) {
        try {
          if (await isNewTopic($, h, text)) {
            reason = 'looks like a new task'
            isNewTask = true
          }
        } catch {
          // a failed check never blocks a message
        }
      }
    }

    // Held for the chat's size or a cold cache: first make sure the chat was not compacted meanwhile.
    if (reason && !isNewTask && !(await sizeStillHolds($, h))) reason = ''

    if (reason) {
      await update($, hold, () => ({ text, reason, isNewTask }))
      void $.clock.after(30, () => {
        void $.prompt.fill({ text }).catch(() => undefined)
      })
      return { drop: `Held: ${reason}. ${isNewTask ? 'New task: Hand off.' : 'Same task: Compact and send.'} Or press Enter again to send it here anyway.` }
    }

    if (isRepeat) {
      await update($, health, x => ({ ...x, allowedUntilTokens: x.tokens + 100_000 }))
    }
    await update($, hold, () => null)
    const result = await next(e)
    if (!result.drop) {
      await update($, agents, list => (list.some(a => a.status !== 'running') ? list.filter(a => a.status === 'running') : list))
      await update($, notice, () => null)
      await update($, health, x => ({
        ...x,
        prompts: x.prompts + 1,
        firstPrompt: x.firstPrompt || text,
        recentPrompts: [...(x.recentPrompts ?? []), text].slice(-2),
      }))
    }
    return result
  }).catch(async ($, e, next) => {
    // Never blocks a message on its own failure: the message goes through as typed.
    await failed($, 'hold', next.error)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (isOff('tracking')) return next(e)
    if (e.agentId === undefined) {
      const at = await $.clock.now()
      errStreak = { tool: '', count: 0 }
      await update($, stuck, () => null)
      // An unfinished plan carries into this message ("continue", an answer to Claude's question), with
      // the time between the two messages left out of its working time. It goes if Claude does not update it.
      await update($, live, x => {
        const l = liveOf(x)
        const p = l.carryPlan && l.plan ? l.plan : null
        const gap = p && l.endedAt && l.endedAt >= p.startedAt ? Math.max(0, at - l.endedAt) : 0
        const plan = p ? { ...p, carried: true, waitMs: p.waitMs + gap } : null
        return { ...l, isWorking: true, startedAt: at, tools: 0, lastAction: '', plan, waitingSince: 0, carryPlan: false, nudged: false, reportedAt: 0, staleFrom: 0, staleNudges: 0, running: null }
      })
      await syncStatus($)
      await measureMachine($)
    }
    return next(e)
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  // Every model request, main or subagent: how long it took, for the time split and the API's pace.
  on('turn.step', async function* ($, e, next) {
    const sentAt = await $.clock.now()
    const r = yield* next(e)
    try {
      const ms = (await $.clock.now()) - sentAt
      if (e.agentId === undefined && ms > 0) {
        await update($, live, l => (l.plan && l.plan.startedAt <= sentAt ? { ...l, plan: { ...l.plan, modelMs: (l.plan.modelMs ?? 0) + ms } } : l))
      }
      const pace = r.stopReason !== null && r.usage ? requestPace(ms, r.usage.output_tokens) : null
      if (pace !== null) await notePace($, r.usage?.model || e.model, pace)
    } catch {
      // timing is best effort
    }
    return r
  })

  on('tool.call', { tool: PROGRESS_TOOL }, async ($, e) => {
    const args = e as unknown as { steps?: unknown; estimate_minutes?: unknown; done?: unknown; agentId?: string }
    const newSteps = Array.isArray(args.steps) ? args.steps.map(s => clip(String(s), 80)).filter(Boolean).slice(0, 20) : null
    const hasDone = typeof args.done === 'number' && Number.isFinite(args.done)
    if (args.agentId !== undefined) {
      const id = args.agentId
      await update($, agents, list =>
        list.map(a => {
          if (a.id !== id) return a
          const steps = newSteps?.length ?? a.plan?.steps ?? 0
          const done = hasDone ? Math.max(0, Math.min(steps, Math.floor(args.done as number))) : newSteps ? 0 : a.plan?.done ?? 0
          const current = newSteps ? newSteps[Math.min(done, newSteps.length - 1)] : a.plan?.current
          return steps > 0 ? { ...a, plan: { steps, done, current: done < steps ? current : undefined } } : a
        }),
      )
      return { result: 'ok' }
    }
    const at = await $.clock.now()
    await update($, live, x => {
      const l = liveOf(x)
      // A plan carried from your last message continues only if this one is the same work.
      const isNewWork = !!l.plan?.carried && !!newSteps && !sharesStep(l.plan.steps, newSteps)
      const prev = l.plan && !isNewWork ? l.plan : null
      const steps = newSteps ?? prev?.steps ?? []
      const est = typeof args.estimate_minutes === 'number' && args.estimate_minutes > 0 ? args.estimate_minutes : 0
      // A changed list without `done` keeps only the finished steps it still names.
      const sameList = !newSteps || (prev !== null && newSteps.length === prev.steps.length && newSteps.every((s, i) => s === prev.steps[i]))
      const done = hasDone
        ? Math.max(0, Math.min(steps.length, Math.floor(args.done as number)))
        : sameList
          ? Math.min(steps.length, prev?.done ?? 0)
          : carriedDone(prev, steps)
      return { ...l, plan: advancePlan(prev, steps, est, done, at), reportedAt: at, staleFrom: l.tools }
    })
    await syncStatus($)
    return { result: 'ok' }
  }).catch(() => ({ result: 'ok' }))

  on('tool.call', async ($, e, next) => {
    if (isOff('tracking')) return next(e)
    const tool = String(e.tool)
    const any = e as unknown as Record<string, unknown>
    const agentId = (e as { agentId?: string }).agentId
    const startedAt = await $.clock.now()
    if (tool !== PROGRESS_TOOL) {
      const action = actionOf(tool, any)
      if (agentId === undefined) await update($, live, l => ({ ...l, tools: l.tools + 1, lastAction: action }))
      else
        await update($, agents, list =>
          list.map(a => (a.id === agentId ? { ...a, tools: a.tools + 1, lastAction: action, actions: [...(a.actions ?? []), action].slice(-5) } : a)),
        )
    }

    // A local command: this machine's time, not the model's. Known ones say how long they usually take.
    const command = LOCAL_TOOLS.has(tool) && typeof any.command === 'string' && any.run_in_background !== true ? any.command : ''
    const key = command ? commandKey(command, project) : null
    if (key && agentId === undefined) {
      const usual = usualCommandMs(await commands($), key)
      const s = speedOf(await read($, speed))
      await update($, live, l => ({ ...l, running: { label: commandLabel(key), startedAt, usualMs: usual ? usual * s.machine : 0 } }))
    }

    const question = agentId === undefined ? QUESTION_TOOLS[tool] : undefined
    if (question) {
      await update($, asking, () => question)
      await beginWait($, startedAt)
      await syncStatus($)
      $.clock.after(ASK_ALERT_MS, async () => {
        if ((await read($, asking)) === question) await alert($, question)
      })
    }
    let ran: Awaited<ReturnType<typeof next>>
    try {
      ran = await next(e)
    } finally {
      if (question) {
        await endWait($)
        await update($, asking, () => null)
        await syncStatus($)
      }
      if (command) {
        const ms = (await $.clock.now()) - startedAt
        if (agentId === undefined) {
          await update($, live, l => ({
            ...l,
            running: l.running?.startedAt === startedAt ? null : l.running,
            plan: l.plan && l.plan.startedAt <= startedAt ? { ...l.plan, localMs: (l.plan.localMs ?? 0) + ms } : l.plan,
          }))
        }
        if (key && ms >= COMMAND_MIN_MS) {
          try {
            const s = speedOf(await read($, speed))
            await $.store.set(COMMANDS_KEY, recordCommand(await commands($), key, ms / s.machine, await $.clock.now()))
          } catch {
            // a lost run only slows learning
          }
        }
      }
    }

    if (agentId === undefined && tool !== PROGRESS_TOOL) {
      // Several failures in a row: worth a look before more go the same way. A refusal by you is not one.
      if (ran.isError && ran.deny === undefined) {
        errStreak = errStreak.tool === tool ? { tool, count: errStreak.count + 1 } : { tool, count: 1 }
        if (errStreak.count >= STUCK_AFTER) {
          await update($, stuck, () => ({ tool: tool.replace(/^mcp__([^_]+)__/, '$1:'), count: errStreak.count }))
          await syncStatus($)
        }
      } else if (!ran.isError && errStreak.count > 0) {
        errStreak = { tool: '', count: 0 }
        if (await read($, stuck)) {
          await update($, stuck, () => null)
          await syncStatus($)
        }
      }
    }

    if (ran.deny !== undefined) return ran
    let out = ran
    // A task past a quick answer with no plan on screen: ask Claude for one, once per message.
    if (agentId === undefined && tool !== PROGRESS_TOOL && !question && opts.progressTool && (await read($, offered)) !== false) {
      const l = liveOf(await read($, live))
      const p = l.plan
      const now = await $.clock.now()
      if (l.isWorking && !l.nudged && l.tools > QUICK_TOOLS && (!p || p.carried)) {
        await update($, live, x => ({ ...x, nudged: true }))
        out = { ...ran, context: [...(ran.context ?? []), p ? NUDGE_CARRIED_NOTE : NUDGE_NOTE] }
      } else if (
        // A plan the work has run ahead of: remind Claude to report the steps it has finished.
        l.isWorking &&
        p &&
        !p.carried &&
        p.done < p.steps.length &&
        (l.staleNudges ?? 0) < STALE_NUDGES &&
        l.tools - (l.staleFrom ?? 0) >= STALE_TOOLS &&
        now - (l.reportedAt ?? now) >= STALE_MS
      ) {
        await update($, live, x => ({ ...x, staleFrom: x.tools, staleNudges: (x.staleNudges ?? 0) + 1 }))
        out = { ...ran, context: [...(ran.context ?? []), staleNote(p)] }
      }
    }

    // Browser extension dropped: show how to reconnect, and keep Claude from giving up on the browser step.
    if (!tool.startsWith(CHROME_PREFIX)) return out
    const text = typeof ran.text === 'string' ? ran.text : ''
    if (ran.isError && CHROME_DOWN.test(text)) {
      const was = await read($, chrome)
      await update($, chrome, () => ({ message: clip(text, 160) }))
      if (!was) {
        $.ui.toast('Chrome extension not connected: run /chrome and pick Reconnect extension.')
        void alert($, 'Chrome extension disconnected. In Claude Code run /chrome, then Reconnect extension.')
      }
      return { ...out, context: [...(out.context ?? []), CHROME_NOTE] }
    }
    if (!ran.isError) await update($, chrome, () => null)
    return out
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  // Subagents: tracked from spawn to finish, for their rows in Claude Code's own agent list.
  on('agent.spawn', async ($, e, next) => {
    if (isOff('tracking')) return next(e)
    const r = await next(e)
    const id = 'agentId' in r ? r.agentId : undefined
    if (id) {
      try {
        const at = await $.clock.now()
        const run: AgentRun = {
          id,
          label: clip(e.description || e.name || e.subagentType, 48),
          type: e.fork ? 'fork' : e.subagentType,
          startedAt: at,
          endedAt: 0,
          tools: 0,
          lastAction: '',
          actions: [],
          status: 'running',
          plan: null,
        }
        await update($, agents, list => [...list.filter(a => a.id !== id), run].slice(-24))
        await syncStatus($)
      } catch {
        // tracking is best effort; the spawn already happened
      }
    }
    return r
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (isOff('tracking')) return next(e)
    const at = await $.clock.now()
    if (e.agentId !== undefined) {
      const id = e.agentId
      await update($, agents, list => list.map((a): AgentRun => (a.id === id ? { ...a, status: e.isAborted ? 'stopped' : 'done', endedAt: at } : a)))
      await syncStatus($)
      return next(e)
    }
    await endWait($)
    const l = liveOf(await read($, live))
    const seconds = Math.round((at - l.startedAt) / 1000)
    const s = speedOf(await read($, speed))
    // Claude is told the last step needs no report, so a run that ends one step short has finished it.
    const isLastOpen = !!l.plan && !e.isAborted && !l.plan.carried && l.plan.done === l.plan.steps.length - 1
    const plan = l.plan && isLastOpen ? advancePlan(l.plan, l.plan.steps, 0, l.plan.steps.length, at) : l.plan
    let sampled = plan?.sampled ?? false
    if (plan && !e.isAborted && !plan.sampled && !plan.carried) {
      // Learn from the time it would have taken at usual speed, so a slow day doesn't skew the next.
      const sample = calibrationSample(plan, normalisedMinutes(plan, activeMinutes(plan, at, 0), s))
      if (sample !== null) {
        try {
          await $.store.set(CALIB_KEY, [...(await ratios($)), sample].slice(-CALIB_KEEP))
          sampled = true
        } catch {
          // calibration learns from the next plan instead
        }
      }
    }
    const calib = calibrationFrom(await ratios($))
    // Unfinished and updated in this message: your next message continues it.
    const carry = !!plan && plan.done < plan.steps.length && !plan.carried
    const lastRun: LastRun = {
      seconds,
      estimateMin: plan?.firstEstimateMin ? plan.firstEstimateMin * calib : null,
      steps: plan?.steps.length ?? 0,
      done: plan?.done ?? 0,
      tools: l.tools,
      localMs: plan?.localMs ?? 0,
      durationMs: e.durationMs,
    }
    await update($, live, x => ({
      ...x,
      isWorking: false,
      waitingSince: 0,
      running: null,
      plan: plan ? { ...plan, sampled } : plan,
      carryPlan: carry,
      endedAt: at,
      lastRun,
    }))
    await refreshTokens($)
    await noteRowsAtReply($)
    await savePaces($)
    const hNow = healthOf(await read($, health))
    const lvNow = level(hNow, at)
    if (LEVEL_RANK[lvNow] > LEVEL_RANK[lastAdvised]) {
      $.ui.toast(
        lvNow === 'amber'
          ? `This chat is ${fmtK(hNow.tokens)}. Finish this task here; for the next one press Compact (same task) or Hand off (new task).`
          : `This chat is ${fmtK(hNow.tokens)}. Before your next message: Compact if it continues this task, Hand off if it is a new one.`,
      )
    }
    lastAdvised = lvNow
    await syncStatus($)
    if (seconds >= NOTIFY_AFTER_S && !e.isAborted) await alert($, `Finished in ${fmtDur(seconds * 1000)}`)
    return next(e)
  }).catch(async ($, e, next) => {
    await failed($, 'tracking', next.error)
    return next(e)
  })

  // ---- drawn inside Claude Code's own parts ----

  // The spinner line names the step Claude is on: "Step 3/7: Fix the band… (1m 12s · ↓ 3k tokens)".
  // Only where it shows words of its own (the desktop words its row already), and never over a message
  // Claude Code itself is showing (Compacting…).
  on('ui.render', { component: 'Spinner' }, async ($, e, next) => {
    if (isOff('spinner') || isOff('tracking')) return next(e)
    if ((e.surface !== 'terminal' && e.surface !== 'vscode') || e.props.message !== null || opts.band === 'off') return next(e)
    const ags = await read($, agents)
    const agent = ags.find(a => a.id === e.requestId)
    if (agent) {
      const ap = agent.plan
      return ap && ap.current ? next({ ...e, props: { ...e.props, message: `Step ${Math.min(ap.done + 1, ap.steps)}/${ap.steps}: ${ap.current}` } }) : next(e)
    }
    const l = await read($, live)
    const p = l.isWorking ? l.plan : null
    if (!p || p.done >= p.steps.length || !p.steps[p.done]) return next(e)
    return next({ ...e, props: { ...e.props, message: `Step ${p.done + 1}/${p.steps.length}: ${clip(p.steps[p.done]!, 60)}` } })
  }).catch(async ($, e, next) => {
    await failed($, 'spinner', next.error)
    return next(e)
  })

  // Each subagent's row in Claude Code's agent list gains its step and tools.
  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    if (isOff('agentRows') || isOff('tracking')) return next(e)
    await read($, tick)
    const a = (await read($, agents)).find(x => x.id === e.props.id)
    if (!a || a.status !== 'running') return next(e)
    const bits = [a.plan ? `step ${Math.min(a.plan.done + 1, a.plan.steps)}/${a.plan.steps}` : '', a.tools > 0 ? plural(a.tools, 'tool') : '']
    const own = e.props.label && e.props.label !== e.props.description ? e.props.label : a.lastAction || e.props.label
    const extra = bits.filter(Boolean).join(' · ')
    if (!extra) return next(e)
    return next({ ...e, props: { ...e.props, label: `${extra} · ${own}` } })
  }).catch(async ($, e, next) => {
    await failed($, 'agentRows', next.error)
    return next(e)
  })

  // The line that closes a turn ("Baked for 4m 12s") adds how the plan went.
  on('ui.render', { component: 'TurnDuration' }, async ($, e, next) => {
    if (isOff('turnLine') || isOff('tracking')) return next(e)
    const r = (await read($, live)).lastRun
    if (!r || r.durationMs !== e.props.durationMs || e.props.waitingFor) return next(e)
    const bits = [r.steps > 0 ? `${r.done}/${r.steps} steps` : '', r.estimateMin ? `estimated ${fmtMin(r.estimateMin)}` : '', (r.localMs ?? 0) >= 10_000 ? `commands ${fmtDur(r.localMs ?? 0)}` : '']
    const recap = bits.filter(Boolean).join(' · ')
    if (!recap) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="row">
        {await next(e)}
        <Text dimColor> · {recap}</Text>
      </Box>
    )
  }).catch(async ($, e, next) => {
    await failed($, 'turnLine', next.error)
    return next(e)
  })

  // ---- the band above the prompt: what Claude Code doesn't show, with no frame of its own ----
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (isOff('band') || isOff('tracking')) return next(e)
    if (e.props.hasSurvey || opts.band === 'off') return next(e)
    await read($, tick)
    // A question or plan dialog needs the room more; the status line says Claude is asking.
    if (await read($, asking)) return next(e)
    const l = liveOf(await read($, live))
    const hs = healthOf(await read($, health))
    const held = await read($, hold)
    const cx = await read($, chrome)
    const st = await read($, stuck)
    const ags = await read($, agents)
    const nt = await read($, notice)
    const s = speedOf(await read($, speed))
    const isOffered = await read($, offered)
    const now = await $.clock.now()
    // Claude Code says whether a turn runs: a turn whose end this module missed never sticks.
    const isWorking = e.props.isWorking

    const running = ags.filter(a => a.status === 'running').length
    const lv: Level = hs.tokens > 0 ? level(hs, now) : 'ok'
    const compacting = (hs.compactStartedAt ?? 0) > 0
    const note = nt && now < nt.until ? nt : null
    // While subagents run, the chat is not free: compacting or handing off now would lose their results.
    const isFree = !isWorking && running === 0
    const chatAlert = lv !== 'ok' && isFree && !compacting
    const isRed = lv === 'red' || lv === 'cold'
    if (!isWorking && !(held || cx || chatAlert || compacting || note) && opts.band !== 'always') return next(e)

    const cols = Math.max(20, e.props.bodyColumns ?? 80)
    const room = bandBudget(e.props.maxRows, e.viewport?.rows, e.viewport?.isFullscreen)
    const calib = calibrationFrom(await ratios($))
    const mins = isWorking ? leftMinutes(l, now, calib, s) : null

    const lr = l.lastRun
    const taskOpen = lr ? lr.steps > 0 && lr.done < lr.steps : false
    const recommendHandoff = recommendsHandoff(l, held) && !taskOpen
    const actions: Action[] = []
    if (held) {
      const compactA: Action = { key: 'compact-send', label: 'Compact & send', hint: 'same task', hotkey: 'c', isRec: !held.isNewTask, onPress: () => compactNow($, held.text) }
      const handoffA: Action = { key: 'handoff-task', label: 'Hand off', hint: 'new task', hotkey: 'h', isRec: held.isNewTask, onPress: () => handOff($, held.text) }
      actions.push(...(held.isNewTask ? [handoffA, compactA] : [compactA, handoffA]))
    } else if (chatAlert) {
      const compactA: Action = { key: 'compact', label: hs.isCompacting ? 'Compacting…' : 'Compact', hint: 'same task', hotkey: 'c', isRec: !recommendHandoff, onPress: () => compactNow($) }
      const handoffA: Action = { key: 'handoff', label: hs.isHandingOff ? 'Writing…' : 'Hand off', hint: 'new task', hotkey: 'h', isRec: recommendHandoff, onPress: () => handOff($) }
      actions.push(...(recommendHandoff ? [handoffA, compactA] : [compactA, handoffA]))
    }
    if (cx && !isWorking) actions.push({ key: 'chrome', label: 'Reconnect', hint: '/chrome', hotkey: 'r', isRec: actions.length === 0, onPress: () => void $.command.run({ command: 'chrome' }).catch(() => undefined) })

    const model: BandModel = {
      cols,
      slim: e.surface === 'terminal' || e.surface === 'vscode',
      room,
      isWorking,
      plan: isWorking ? l.plan : null,
      timeLeft: isWorking ? timeLeftText(l, now, calib, s) : '',
      finishAt: clockAt(now, mins),
      reportAge: reportAge(l, now),
      noPlan: noPlanReason(l, isOffered).long,
      tools: l.tools,
      lastAction: l.lastAction,
      running: isWorking && l.running && (l.running.usualMs > 0 || now - l.running.startedAt >= 3000) ? { label: l.running.label, elapsedMs: now - l.running.startedAt, usualMs: l.running.usualMs } : null,
      slow: slowText(s),
      stuck: st,
      compactingMs: compacting ? now - (hs.compactStartedAt ?? now) : null,
      notice: note,
      held,
      chrome: !!cx,
      alert:
        chatAlert && isRed && !held
          ? {
              tone: 'error',
              text:
                lv === 'cold'
                  ? `Cache expired: your next message re-sends all ${fmtK(hs.tokens)} at full price.`
                  : `Long chat: every message re-reads all ${fmtK(hs.tokens)}, and focus drops.`,
            }
          : null,
      actions,
      idleLine: isWorking
        ? null
        : {
            tokens: hs.tokens,
            share: hs.tokens / opts.redTokens,
            level: lv,
            cache: cacheText(hs, now),
            limits: hs.limits
              .filter(x => x.pct >= 50 && x.pct < 100)
              .map(x => {
                const full = paceFullAt(hs.paceBases.find(b => b.kind === x.kind), x.pct, x.resetsAt, now)
                const at = x.resetsAt ? new Date(x.resetsAt) : null
                const when = full ? ` full ≈${hhmm(new Date(full))}` : at && !isNaN(at.getTime()) && x.pct >= 80 ? ` → ${hhmm(at)}` : ''
                return { text: `${limitLabel(x.kind)} ${Math.round(x.pct)}%${when}`, hot: x.pct >= 80 || !!full }
              }),
            agents: running,
            compacted: hs.compactedAt ? `${compactedLine(hs)} · the size shows after the next reply` : '',
          },
    }
    const tree = drawBand($.ui.resolve(e) as unknown as UI, model)
    return tree ?? next(e)
  }).catch(async ($, e, next) => {
    await failed($, 'band', next.error)
    return next(e)
  })
}

