import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { BREAK_AFTER, compareVersions, errorText, isBroken, looksCompacted, recentFailures, withLogLine } from './guard'
import { bandBudget, fitRows } from './lib'
import {
  advancePlan,
  benchmark,
  calibrationFrom,
  calibrationSample,
  carriedDone,
  commandKey,
  factorOf,
  likelyRange,
  minutesLeft,
  mixOf,
  normalisedMinutes,
  recordCommand,
  requestPace,
  speedScale,
  usualCommandMs,
} from './timing'
import type { Plan } from '../types'

const BAND = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: true,
  maxRows: 12,
  bodyColumns: 100,
  scroll: { offset: 0, bodyRows: 6 },
  view: {},
} as never
const idle = (extra: object = {}) => ({ ...(BAND as object), isWorking: false, ...extra }) as never

let now = 1_000_000
let store: Record<string, unknown> = {}
let status: (string | undefined)[] = []
let logs: string[] = []
let toasts: string[] = []
const engine = (on: On, seed: Record<string, unknown> = {}) => {
  store = { ...seed }
  status = []
  logs = []
  toasts = []
  on('ui.log', (_$, e) => {
    logs.push(String((e as { text?: string }).text))
    return { value: undefined } as never
  })
  on('clock.now', () => ({ value: now }))
  on('store.get', (_$, e) => ({ value: store[(e as { key: string }).key] }) as never)
  on('store.set', (_$, e) => {
    store[(e as { key: string }).key] = (e as { value: unknown }).value
    return { value: undefined } as never
  })
  on('ui.status', (_$, e) => {
    status.push((e as { text?: string }).text)
    return { value: undefined } as never
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
}
const lastStatus = (): string | undefined => status[status.length - 1]
// A plugin that starts its session: what session.start needs beneath it.
const starts = (on: On, info: object = {}, version: string | null = '2.1.341') => {
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data/workbar' } }) as never)
  on('session.version', () => {
    if (version === null) throw new Error('no session.version here')
    return { value: { version } } as never
  })
  on('session.start', (_$, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  on('session.info', () => ({ value: info }) as never)
  on('agent.list', () => ({ value: [] }) as never)
  on('clock.every', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('env.get', () => ({ value: undefined }) as never)
}
// The chat's transcript as Claude Code would give it: `rows` rows, the newest with id `r<rows>`.
let rows = 300
const transcript = () => Array.from({ length: rows }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `row ${i + 1}`, toolUses: [], uuid: `r${i + 1}` }))
const bigChat = (on: On, tokens = 320_000, promptCache?: object, withTranscript = true) => {
  rows = 300
  if (withTranscript)
    on('session.messages', (_$, e) => {
      const all = transcript()
      const last = (e as { last?: number }).last
      return { value: last ? all.slice(-last) : all } as never
    })
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('ui.toast', (_$, e) => {
    toasts.push(String((e as { text?: string }).text))
    return { value: undefined } as never
  })
  on('session.usage', () => ({ value: { context: { tokens, window: 1_000_000, percent: 32 }, rateLimits: [], promptCache } }) as never)
}
const band = ($: { ui: { mount: (a: never) => Promise<unknown> } }, props: unknown = BAND, surface = 'terminal') =>
  $.ui.mount({ plugin: 'workbar', surface, component: 'AbovePrompt', props } as never) as Promise<{
    find: (q: object) => Promise<{ text: string; props: Record<string, unknown> } | undefined>
  }>
// All the band says, as one string (the terminal draws the progress bar's words as text).
const said = async (ui: { find: (q: object) => Promise<{ text: string } | undefined> }) => (await ui.find({ type: 'Box' }))?.text ?? ''

// ---- pure helpers ----

test('calibration takes the median of past plans, within 0.15 and 3', async () => {
  // a real history: Claude's estimates ran about 3x long
  const history = [0.25, 0.4, 0.86, 0.27, 0.11, 0.12, 3.3, 0.1, 12, 1.68, 1.15, 0.29, 0.3, 0.34, 0.3, 0.22, 0.23, 2.71, 0.54, 0.26]
  const c = calibrationFrom(history)
  expect(c > 0.25 && c < 0.35).toBe(true)
  expect(calibrationFrom([0.01, 0.02, 0.03])).toBe(0.15)
  expect(calibrationFrom([0.9])).toBe(0.5) // too few: the default
  const range = likelyRange(10, history)!
  expect(range[0]).toBeLessThan(10)
  expect(range[1]).toBeGreaterThan(10)
})

test('time left follows the pace of finished steps, not only the first estimate', async () => {
  const p: Plan = {
    steps: ['a', 'b', 'c', 'd'],
    estimateMin: 40,
    firstEstimateMin: 40,
    done: 2,
    startedAt: 0,
    doneAt: [60_000, 120_000],
    doneActive: [1, 2],
    waitMs: 0,
  }
  // two steps in 2 minutes against an estimate of 10 a step, which counts as one more finished step:
  // about 4 minutes a step for the last two, far under the estimate's 20
  const left = minutesLeft(p, 120_000, 1, 0)!
  expect(left).toBeGreaterThan(6)
  expect(left).toBeLessThan(10)
})

test('the band never asks for more rows than a third of the screen, or 12', async () => {
  expect(bandBudget(40, 30, false)).toBe(10)
  expect(bandBudget(40, 100, false)).toBe(12)
  expect(bandBudget(6, 60, true)).toBe(6)
  expect(bandBudget(2, 10, false)).toBe(3)
  expect(fitRows([{ prio: 1, rows: 1, el: 'a' }, { prio: 9, rows: 1, el: 'b' }, { prio: 5, rows: 2, el: 'c' }], 3)).toEqual(['b', 'c'])
})

test('a plan sent a few tool calls in, with steps already done, keeps a sensible time left', async () => {
  // Claude reports 2 of 4 steps done as the plan arrives, then finishes the third 3 minutes later
  const p = advancePlan(null, ['Read', 'Fix', 'Test', 'Docs'], 10, 2, 0)
  const later = advancePlan(p, p.steps, 0, 3, 3 * 60_000)
  const left = minutesLeft(later, 3 * 60_000, 1)!
  expect(left).toBeGreaterThan(3)
  expect(left).toBeLessThan(6)
  // calibration compares only the work this plan saw: the last 2 steps took 6 minutes of the 10 estimated
  expect(Math.abs(calibrationSample({ ...later, done: 4, doneActive: [0, 0, 3, 6] }, 6)! - 0.6)).toBeLessThan(0.001)
})

test('a new estimate counts from when it is given, and an overrun never shows under a minute', async () => {
  const first = advancePlan(null, ['A', 'B', 'C'], 10, 0, 0)
  const replanned = advancePlan(first, ['A', 'B', 'C', 'D'], 6, 0, 8 * 60_000)
  expect(Math.abs(minutesLeft(replanned, 8 * 60_000, 1)! - 6)).toBeLessThan(0.001)
  const slow = advancePlan(null, ['A', 'B'], 4, 0, 0)
  expect(minutesLeft(slow, 10 * 60_000, 1)!).toBeGreaterThan(3)
})

test('a slow machine stretches only the local part of the work, and calibration learns at usual speed', async () => {
  // 10 minutes of work: 4 of model time, 5 of tests, 1 other
  const p = { modelMs: 4 * 60_000, localMs: 5 * 60_000 }
  const mix = mixOf(p, 10)
  expect(Math.abs(mix.model - 0.4) + Math.abs(mix.local - 0.5)).toBeLessThan(0.001)
  // on battery saver the machine runs 1.7x slower: only the local half stretches
  expect(Math.abs(speedScale(mix, { machine: 1.7, api: 1 }) - 1.35)).toBeLessThan(0.001)
  // the 5 minutes of tests would have taken about 2.9 at usual speed
  expect(Math.abs(normalisedMinutes(p, 10, { machine: 1.7, api: 1 }) - (4 + 5 / 1.7 + 1))).toBeLessThan(0.001)
  // a plan with under a minute of its own assumes most of the work is the model's
  expect(mixOf({}, 0.5).model).toBe(0.75)
})

test('speed factors compare a reading with the usual, and stay at 1 until there is a usual', async () => {
  expect(factorOf(50, [100, 100, 100, 100], false)).toBe(1) // too few readings yet
  expect(factorOf(50, [100, 100, 100, 100, 100], false)).toBe(2) // half the work per ms: twice as slow
  expect(factorOf(300, [100, 100, 100, 100, 100], true)).toBe(3) // three times the ms per token
  expect(factorOf(10_000, [100, 100, 100, 100, 100], true)).toBe(4) // clamped
  expect(requestPace(5000, 5)).toBeNull() // too small to say anything
  expect(requestPace(5000, 350)).toBe(10)
  let t = 0
  expect(benchmark(() => t++)).toBeGreaterThan(0)
  expect(benchmark(() => 0)).toBe(0) // a clock that never moves gives no reading
})

test('a command is known by its project and first words, and its usual time is remembered', async () => {
  expect(commandKey('npm test', 'site')).toBe('site|npm test')
  expect(commandKey('cd C:/x/site && npm run build -- --prod', 'site')).toBe('site|npm run build')
  expect(commandKey('NODE_ENV=test npx vitest run src/a.test.ts', 'site')).toBe('site|npx vitest run')
  expect(commandKey('pytest -q tests/test_api.py', 'api')).toBe('api|pytest')
  expect(commandKey('dotnet.exe build Foo.sln', 'app')).toBe('app|dotnet build')
  expect(commandKey('   ', 'x')).toBeNull()
  let h = recordCommand(undefined, 'site|npm test', 60_000, 1)
  h = recordCommand(h, 'site|npm test', 80_000, 2)
  h = recordCommand(h, 'site|npm test', 70_000, 3)
  expect(usualCommandMs(h, 'site|npm test')).toBe(70_000)
  for (let i = 0; i < 120; i++) h = recordCommand(h, `p|cmd${i}`, 20_000, 10 + i)
  expect(h).toHaveLength(100)
  expect(usualCommandMs(h, 'site|npm test')).toBeNull() // the oldest went first
})

test('a changed plan sent without `done` keeps only the finished steps it still names', async () => {
  const prev = advancePlan(null, ['Read', 'Check API', 'Run tests', 'Design', 'Write'], 10, 4, 0)
  expect(carriedDone(prev, ['Read', 'Check API', 'Write code', 'Test'])).toBe(2)
  expect(carriedDone(prev, ['Branch', 'Read'])).toBe(0)
  expect(carriedDone(null, ['A'])).toBe(0)
})

// ---- the band ----

test('a progress plan shows the current step, count and time left in one light line on the terminal', async ($, on) => {
  engine(on)
  await $.turn.start({ text: 'build the switch', turnId: 't1' })
  now += 3 * 60_000
  const r = await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read code', 'Write mode', 'Test'], estimate_minutes: 10, done: 1 } as never)
  expect(r).toMatchObject({ result: 'ok' })
  const ui = await band($)
  expect(await ui.find({ text: /▶ Write mode/ })).toBeDefined()
  expect(await said(ui)).toMatch(/^Step 2 of 3 ━+─+ 33% · ~\d+m left · ≈\d\d:\d\d/)
  // no frame of its own, and two columns in, under Claude Code's own lines
  const box = await ui.find({ type: 'Box' })
  expect(box?.props.borderStyle).toBeUndefined()
  expect(box?.props.paddingLeft).toBe(2)
  // the desktop keeps its own native bar
  const desk = await band($, BAND, 'desktop')
  expect(await said(desk)).toMatch(/Step 2 of 3/)
  expect(await said(desk)).not.toMatch(/━/)
})

test('in a short band the steps fold into one line that names the current step and the ones after it', async ($, on) => {
  engine(on)
  await $.turn.start({ text: 'build', turnId: 't1b' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read the code', 'Write the mode', 'Test it on Windows', 'Update the docs', 'Ship the release', 'Tell the owner'], estimate_minutes: 10, done: 1 } as never)
  const ui = await band($, { ...(BAND as object), maxRows: 2, bodyColumns: 50 })
  expect(await ui.find({ text: /✓ 1 done/ })).toBeDefined()
  expect(await ui.find({ text: /▶ Write the mode/ })).toBeDefined()
  expect(await ui.find({ text: /○ Tell the owner/ })).toBeDefined()
})

test('without a plan the band says why there is no bar, and asks Claude for a plan once the task grows', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: 'done' }) as never)
  await $.turn.start({ text: 'look around', turnId: 't2' })
  const ui = await band($)
  expect(await ui.find({ text: /Thinking\. A progress bar appears if this takes several steps/ })).toBeDefined()
  const first = await $.tool.call({ tool: 'Read', file_path: 'C:/x/Settings.cs' } as never)
  expect((first as { context?: string[] }).context).toBeUndefined()
  expect(await ui.find({ text: /Quick task: no progress bar needed/ })).toBeDefined()
  expect(await ui.find({ text: /Settings\.cs/ })).toBeDefined()
  await $.tool.call({ tool: 'Read', file_path: 'C:/x/a.cs' } as never)
  await $.tool.call({ tool: 'Read', file_path: 'C:/x/b.cs' } as never)
  const fourth = await $.tool.call({ tool: 'Read', file_path: 'C:/x/c.cs' } as never)
  expect(String((fourth as { context?: string[] }).context ?? '')).toMatch(/mcp__workbar__progress/)
  expect(await ui.find({ text: /No plan from Claude yet: asked it for one/ })).toBeDefined()
  const fifth = await $.tool.call({ tool: 'Read', file_path: 'C:/x/d.cs' } as never)
  expect((fifth as { context?: string[] }).context).toBeUndefined() // once per message
})

test('with plans turned off the band says so, and Claude is never asked for one', { options: { progressTool: false } }, async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: 'done' }) as never)
  await $.turn.start({ text: 'look around', turnId: 't2o' })
  let context: unknown
  for (let i = 0; i < 6; i++) context ??= ((await $.tool.call({ tool: 'Read', file_path: `C:/x/${i}.cs` } as never)) as { context?: string[] }).context
  expect(context).toBeUndefined()
  const ui = await band($)
  expect(await ui.find({ text: /plans are off in \/config/ })).toBeDefined()
})

test('when the progress tool is not loaded in the chat, the band says how to fix it', async ($, on) => {
  engine(on)
  on('prompt.compose', () => ({ sections: [] }) as never)
  on('tool.call', () => ({ result: 'done' }) as never)
  await $.prompt.compose({ model: 'm', promptModel: 'm', surfaces: ['terminal'], tools: ['Agent', 'Read', 'Bash'], outputStyle: null, traits: [] } as never)
  await $.turn.start({ text: 'look around', turnId: 't2m' })
  const ui = await band($)
  expect(await ui.find({ text: /progress tool is not loaded in this chat\. Run \/reload-plugins/ })).toBeDefined()
})

test('an unfinished plan carries into your next message, and a different plan starts afresh', async ($, on) => {
  engine(on)
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('tool.call', () => ({ result: 'done' }) as never)
  await $.turn.start({ text: 'build it', turnId: 'c1' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Write', 'Test'], estimate_minutes: 9, done: 1 } as never)
  await $.turn.complete({ answer: 'Which colour?', durationMs: 1000, isAborted: false, turnId: 'c1', reason: 'answer' } as never)
  await $.turn.start({ text: 'blue', turnId: 'c2' })
  const ui = await band($)
  expect(await ui.find({ text: /▶ Write/ })).toBeDefined()
  expect(await said(ui)).toMatch(/Step 2 of 3 \(plan from your last message\)/)
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Read', file_path: `C:/x/${i}.cs` } as never)
  const ask = await $.tool.call({ tool: 'Read', file_path: 'C:/x/3.cs' } as never)
  expect(String((ask as { context?: string[] }).context ?? '')).toMatch(/still shows your plan/)
  await $.tool.call({ tool: 'mcp__workbar__progress', done: 2 } as never)
  expect(await ui.find({ text: /▶ Test/ })).toBeDefined()
  expect(await said(ui)).toMatch(/^Step 3 of 3 /)
  await $.turn.complete({ answer: 'ok', durationMs: 1000, isAborted: false, turnId: 'c2', reason: 'answer' } as never)
  await $.turn.start({ text: 'now the footer', turnId: 'c3' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Find footer', 'Restyle'], estimate_minutes: 4 } as never)
  expect(await ui.find({ text: /▶ Find footer/ })).toBeDefined()
  expect(await ui.find({ text: /Test/ })).toBeUndefined()
})

test('a plan Claude did not touch in the next message is not carried again', async ($, on) => {
  engine(on)
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  await $.turn.start({ text: 'build it', turnId: 'd1' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Write', 'Test'], estimate_minutes: 9, done: 1 } as never)
  await $.turn.complete({ answer: 'stopped', durationMs: 1000, isAborted: false, turnId: 'd1', reason: 'answer' } as never)
  await $.turn.start({ text: 'what time is it?', turnId: 'd2' })
  await $.turn.complete({ answer: 'noon', durationMs: 1000, isAborted: false, turnId: 'd2', reason: 'answer' } as never)
  await $.turn.start({ text: 'thanks', turnId: 'd3' })
  const ui = await band($)
  expect(await ui.find({ text: /▶ Write/ })).toBeUndefined()
  expect(await ui.find({ text: /Thinking/ })).toBeDefined()
})

test('a changed plan without `done` does not keep the old count (the 0.5 bar showed step 5 of a new 7-step plan)', async ($, on) => {
  engine(on)
  await $.turn.start({ text: 'review the mod', turnId: 'rp' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Check API', 'Run checks', 'Design', 'Write plan'], estimate_minutes: 20, done: 4 } as never)
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Branch', 'Write timing', 'Types', 'Rewrite', 'Tests', 'Validate', 'Docs'], estimate_minutes: 60 } as never)
  const ui = await band($)
  expect(await said(ui)).toMatch(/^Step 1 of 7 /)
  expect(await ui.find({ text: /▶ Branch/ })).toBeDefined()
})

test('while Claude shows a plan for approval the band gives up its room', async (t$, on) => {
  const $ = t$
  engine(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return (<Text>engine band</Text>) as never
  })
  on('clock.after', () => ({ value: undefined }) as never)
  let duringDialog: unknown
  on('tool.call', async (_$, e) => {
    if ((e as { tool: string }).tool === 'ExitPlanMode') duringDialog = await (await band(t$)).find({ text: /engine band/ })
    return { result: 'ok' } as never
  })
  await $.turn.start({ text: 'plan it', turnId: 't2b' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Explore', 'Plan'], estimate_minutes: 5, done: 1 } as never)
  await $.tool.call({ tool: 'ExitPlanMode', plan: 'x' } as never)
  expect(duringDialog).toBeDefined()
})

test('time spent waiting on your answer does not eat into the estimate', { options: { band: 'off' } }, async ($, on) => {
  engine(on)
  on('clock.after', () => ({ value: undefined }) as never)
  on('tool.call', e => {
    if ((e as unknown as { tool: string }).tool === 'AskUserQuestion') now += 10 * 60_000 // you take 10 minutes to answer
    return { result: 'ok' } as never
  })
  await $.turn.start({ text: 'build', turnId: 't2c' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B', 'C'], estimate_minutes: 10 } as never)
  await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)
  // default calibration 0.5: 10 minutes shows as 5, and the 10 minutes of waiting are not counted
  expect(lastStatus()).toMatch(/^▶ 0\/3 · ~5m left$/)
})

test('time Claude Code reports as waiting on you (any dialog) is kept out of the estimate', { options: { band: 'off' } }, async ($, on) => {
  engine(on)
  on('session.state', (_$, e) => ({ status: (e as { status: string }).status }) as never)
  on('clock.after', () => ({ value: undefined }) as never)
  on('tool.call', () => ({ result: 'ok' }) as never)
  await $.turn.start({ text: 'build', turnId: 'pw' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B', 'C'], estimate_minutes: 10 } as never)
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' } as never)
  now += 10 * 60_000 // you come back ten minutes later and approve
  await $.session.state({ status: 'busy' } as never)
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  expect(lastStatus()).toMatch(/^▶ 0\/3 · ~5m left$/)
})

test('a turn whose end was never heard does not leave the band stuck: Claude Code says it is idle', async ($, on) => {
  engine(on)
  on('session.state', (_$, e) => ({ status: (e as { status: string }).status }) as never)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return (<Text>engine band</Text>) as never
  })
  await $.turn.start({ text: 'build', turnId: 'lost' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B'], estimate_minutes: 4 } as never)
  // the band follows Claude Code's own isWorking, whatever workbar last heard
  expect(await (await band($, idle())).find({ text: /engine band/ })).toBeDefined()
  // and the status line recovers once the session says it is idle
  await $.session.state({ status: 'idle' } as never)
  expect(lastStatus() ?? '').not.toMatch(/^▶/)
})

test('a reload mid-question never leaves the band hidden', async ($, on) => {
  engine(on)
  on('state.get', (_$, e) =>
    ({ value: (e as { key: string }).key === 'asking' ? { value: 'Claude has a question for you', version: 1 } : undefined }) as never,
  )
  starts(on, { state: { status: 'idle' } })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  const ui = await band($, idle(), 'terminal')
  // the stale question was cleared; with nothing else to show the band steps aside rather than vanish behind a dialog
  expect(await ui.find({ text: /./ })).toBeUndefined()
})

test('a message into a 350k chat is held once, and a second Enter sends it', async ($, on) => {
  engine(on)
  bigChat(on, 350_000)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.turn.start({ text: 'first task', turnId: 't3' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't3', reason: 'answer' } as never)
  const first = await $.prompt.submit({ text: 'now a different job on the website header' } as never)
  expect(first.drop).toBeDefined()
  const again = await $.prompt.submit({ text: 'now a different job on the website header' } as never)
  expect(again.drop).toBeUndefined()
  expect(again.text).toBe('now a different job on the website header')
})

test('a cold cache, as Claude Code reports it, holds a message into a 120k chat', async ($, on) => {
  engine(on)
  bigChat(on, 120_000, { isWarm: true, expiresAt: now + 5 * 60_000, ttl: '5m', recacheTokens: 120_000 })
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.turn.start({ text: 'first task', turnId: 'cc' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'cc', reason: 'answer' } as never)
  const warm = await band($, idle({ isWorking: false }))
  expect(await warm.find({ key: 'compact' })).toBeUndefined() // 120k and warm: nothing to do
  now += 6 * 60_000
  const r = await $.prompt.submit({ text: 'carry on' } as never)
  expect(String(r.drop)).toMatch(/cache expired/)
})

test('with holding turned off, a big chat still lets every message through', { options: { holdMessages: false } }, async ($, on) => {
  engine(on)
  bigChat(on, 350_000)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.turn.start({ text: 'first task', turnId: 't3b' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't3b', reason: 'answer' } as never)
  const r = await $.prompt.submit({ text: 'keep going' } as never)
  expect(r.drop).toBeUndefined()
})

test('a resent plan with a new step updates the band', async ($, on) => {
  engine(on)
  on('prompt.submit', (_$, e) => ({ text: e.text, context: e.context }))
  await $.turn.start({ text: 'build it', turnId: 't4' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Write', 'Test'], estimate_minutes: 9, done: 1 } as never)
  const mid = await $.prompt.submit({ text: 'also add a dark mode toggle', turnId: 't4' } as never)
  expect(String(mid.context ?? '')).toMatch(/updated `steps`/)
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Write', 'Dark mode toggle', 'Test'], estimate_minutes: 12 } as never)
  const ui = await band($)
  expect(await ui.find({ text: /▶ Write/ })).toBeDefined()
  expect(await ui.find({ text: /✓ Read/ })).toBeDefined()
  expect(await ui.find({ text: /○ Dark mode toggle/ })).toBeDefined()
})

test('three failed calls in a row raise a warning, and a success clears it', async ($, on) => {
  engine(on)
  let fail = true
  on('tool.call', () => (fail ? { result: null, isError: true, text: 'exit 1' } : { result: 'ok' }) as never)
  await $.turn.start({ text: 'run tests', turnId: 't4c' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Test'], estimate_minutes: 2 } as never)
  for (let i = 0; i < 3; i++) await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  const ui = await band($)
  expect(await ui.find({ text: /3 failed Bash calls in a row/ })).toBeDefined()
  fail = false
  await $.tool.call({ tool: 'Bash', command: 'npm test' } as never)
  expect(await ui.find({ text: /failed Bash calls/ })).toBeUndefined()
})

test('a test run that is known here shows how long it usually takes, and holds up the time left', async (t$, on) => {
  const $ = t$
  // no session folder yet: commands are kept under "-"
  engine(on, { cmds: [{ key: '-|npm test', ms: [120_000, 120_000, 120_000], at: 1 }] })
  let seen: { text?: string; left?: string } = {}
  on('tool.call', async (_$, e) => {
    if ((e as { tool: string }).tool !== 'Bash') return { result: 'ok' } as never
    now += 30_000
    const ui = await band(t$)
    seen = { text: (await ui.find({ text: /npm test/ }))?.text, left: await said(ui) }
    now += 60_000
    return { result: 'ok' } as never
  })
  await $.turn.start({ text: 'test it', turnId: 'cmd' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Run the tests', 'Fix'], estimate_minutes: 1 } as never)
  await $.tool.call({ tool: 'Bash', command: 'npm test -- --watch=false' } as never)
  expect(seen.text).toMatch(/npm test · 30s · usually ~2m 00s/)
  expect(seen.left).toMatch(/~2m left/) // a 1-minute estimate, but the tests alone usually need 1.5 more
  // and the run was remembered, at usual speed
  expect((store.cmds as { key: string; ms: number[] }[])[0]!.ms).toEqual([120_000, 120_000, 120_000, 90_000])
})

test('a disconnected Chrome extension shows reconnect help and tells Claude to wait', async ($, on) => {
  engine(on)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.notify', () => ({ value: { isSent: true, channel: 'test' } }) as never)
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
  on('tool.call', () => ({ result: null, isError: true, text: 'Browser extension is not connected. Please ensure the Claude browser extension is installed and running' }) as never)
  await $.turn.start({ text: 'check the site', turnId: 't5' })
  const r = await $.tool.call({ tool: 'mcp__claude-in-chrome__navigate', url: 'https://example.com' } as never)
  expect(String((r as { context?: string[] }).context ?? '')).toMatch(/wait for the user/)
  const ui = await band($)
  expect(await ui.find({ text: /Chrome extension disconnected/ })).toBeDefined()
})

test('a large chat offers Compact for the same task and Hand off for a new one', async ($, on) => {
  engine(on)
  bigChat(on)
  await $.turn.start({ text: 'task', turnId: 't6' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't6', reason: 'answer' } as never)
  const ui = await band($, idle())
  expect(await ui.find({ key: 'compact' })).toBeDefined()
  expect(await ui.find({ key: 'handoff' })).toBeDefined()
  expect(await ui.find({ text: /★ Compact/ })).toBeDefined()
  expect(await ui.find({ text: /Long chat/ })).toBeDefined()
})

test('in a narrow tab the actions stay on one line and the recommended one is starred', async ($, on) => {
  engine(on)
  bigChat(on)
  await $.turn.start({ text: 'task', turnId: 't7' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B'], estimate_minutes: 5, done: 2 } as never)
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 't7', reason: 'answer' } as never)
  const ui = await band($, idle({ bodyColumns: 44 }))
  expect(await ui.find({ text: /★ Hand off/ })).toBeDefined()
  expect(await ui.find({ text: /same task|new task/ })).toBeUndefined() // hints drop first
})

test('with the main turn over but an agent still running, no Compact is offered', async ($, on) => {
  engine(on)
  bigChat(on)
  on('agent.spawn', () => ({ model: 'sonnet', agentId: 'ag2' }) as never)
  await $.turn.start({ text: 'research', turnId: 't9' })
  await $.agent.spawn({ prompt: 'dig', description: 'Background research', subagentType: 'general-purpose', background: true } as never)
  await $.turn.complete({ answer: 'started', durationMs: 1000, isAborted: false, turnId: 't9', reason: 'answer' } as never)
  const ui = await band($, idle())
  expect(await ui.find({ key: 'compact' })).toBeUndefined()
})

// ---- inside Claude Code's own parts ----

const agentRow = (id: string, label: string, description = 'Audit the panel design') =>
  ({
    plugin: 'workbar',
    surface: 'terminal',
    component: 'AgentRow',
    requestId: id,
    props: { id, description, type: 'Explore', status: 'running', kind: 'local_agent', taskStatus: 'running', label, startTime: 0, cwd: '/', tokenCount: 0, tokenSamples: [], hasRow: true, rowIds: [id], isHidden: false },
  }) as never

test('each subagent row in Claude Code’s agent list shows its step and tools, and keeps its own columns', async ($, on) => {
  engine(on)
  on('agent.spawn', () => ({ model: 'sonnet', agentId: 'ag1' }) as never)
  on('tool.call', () => ({ result: 'done' }) as never)
  let drawn: { label?: unknown } = {}
  on('ui.render', ($, e) => {
    drawn = { label: (e.props as { label?: unknown }).label }
    const { Text } = $.ui.resolve(e)
    return (<Text>engine row</Text>) as never
  })
  await $.turn.start({ text: 'audit the design', turnId: 't8' })
  await $.agent.spawn({ prompt: 'review it', description: 'Audit the panel design', subagentType: 'code-reviewer' } as never)
  await $.tool.call({ tool: 'Read', file_path: 'C:/x/Flyout.xaml', agentId: 'ag1' } as never)
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Judge', 'Report'], done: 1, agentId: 'ag1' } as never)
  const ui = (await $.ui.mount(agentRow('ag1', 'Audit the panel design'))) as { find: (q: object) => Promise<unknown>; unmount: () => Promise<void> }
  expect(await ui.find({ text: /engine row/ })).toBeDefined()
  expect(drawn.label).toBe('step 2/3 · 1 tool · Read Flyout.xaml')
  await ui.unmount()
  // a progress summary of the agent's own wins over workbar's last action
  await $.ui.mount(agentRow('ag1', 'Checking contrast on the flyout'))
  expect(drawn.label).toBe('step 2/3 · 1 tool · Checking contrast on the flyout')
})

test('Claude Code’s agent list is the record: an agent it no longer runs is not shown as running', async ($, on) => {
  engine(on)
  on('agent.spawn', () => ({ model: 'sonnet', agentId: 'gone' }) as never)
  starts(on, { state: { status: 'busy' } })
  await $.agent.spawn({ prompt: 'dig', description: 'Dig', subagentType: 'Explore' } as never)
  expect(lastStatus()).toBe('● 1 agent running')
  // the module reloads; the agent's end was never heard, and Claude Code lists it no more
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  await $.turn.start({ text: 'go', turnId: 'r1' })
  expect(lastStatus()).not.toMatch(/agent/)
})

test('the spinner names the step Claude is on, and never covers Claude Code’s own message', async ($, on) => {
  engine(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    const p = e.props as { word: string; message: string | null }
    return (<Text>{p.message ?? p.word}</Text>) as never
  })
  await $.turn.start({ text: 'build', turnId: 'sp' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Fix the band', 'Test'], estimate_minutes: 6, done: 1 } as never)
  const spin = (message: string | null, surface = 'terminal') =>
    $.ui.mount({ plugin: 'workbar', surface, component: 'Spinner', requestId: 'main', props: { word: 'Sauteing', message, suffix: '…', mode: 'tool-use' } } as never)
  const sees = async (message: string | null, text: string, surface = 'terminal') => {
    const ui = (await spin(message, surface)) as { find: (q: object) => Promise<unknown>; unmount: () => Promise<void> }
    const found = await ui.find({ text })
    await ui.unmount()
    return found
  }
  expect(await sees(null, 'Step 2/3: Fix the band')).toBeDefined()
  expect(await sees('Compacting', 'Compacting')).toBeDefined()
  expect(await sees(null, 'Sauteing', 'desktop')).toBeDefined()
})

test('the line that closes a turn says how the plan went', async ($, on) => {
  engine(on)
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return (<Text>{`Baked for ${(e.props as { durationMs: number }).durationMs / 1000}s`}</Text>) as never
  })
  await $.turn.start({ text: 'build', turnId: 'td' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B', 'C'], estimate_minutes: 10, done: 1 } as never)
  now += 4 * 60_000
  await $.turn.complete({ answer: 'done', durationMs: 240_000, isAborted: false, turnId: 'td', reason: 'answer' } as never)
  const line = (durationMs: number) => $.ui.mount({ plugin: 'workbar', surface: 'terminal', component: 'TurnDuration', requestId: `m${durationMs}`, props: { word: 'Baked', durationMs } } as never)
  const mine = await line(240_000)
  expect(await mine.find({ text: /Baked for 240s/ })).toBeDefined()
  expect(await mine.find({ text: /1\/3 steps · estimated 5m/ })).toBeDefined()
  // an older turn's line is left as it was
  expect(await (await line(3000)).find({ text: /steps/ })).toBeUndefined()
})

test('with the band on, the status line stays quiet while Claude works and says when Claude is asking you something', async ($, on) => {
  engine(on)
  on('clock.after', () => ({ value: undefined }) as never)
  let seenWhileAsking: string | undefined
  on('tool.call', (_$, e) => {
    if ((e as { tool: string }).tool === 'AskUserQuestion') seenWhileAsking = lastStatus()
    return { result: 'ok' } as never
  })
  await $.turn.start({ text: 'build', turnId: 't12' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B', 'C', 'D'], estimate_minutes: 8, done: 1 } as never)
  expect(lastStatus()).toBeUndefined() // the band and the spinner line already show the plan
  await $.tool.call({ tool: 'AskUserQuestion', questions: [] } as never)
  expect(seenWhileAsking).toBe('◆ Claude has a question for you')
  expect(lastStatus()).toBeUndefined()
})

test('with the band off only the status line reports', { options: { band: 'off' } }, async ($, on) => {
  engine(on)
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return (<Text>engine band</Text>) as never
  })
  await $.turn.start({ text: 'build', turnId: 't13' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B'], estimate_minutes: 4 } as never)
  expect(await (await band($)).find({ text: /engine band/ })).toBeDefined()
})

for (const surface of ['terminal', 'desktop'] as const) {
  for (const bodyColumns of [50, 80, 160]) {
    test(`on the ${surface} at ${bodyColumns} columns the band and pane draw without being refused`, async ($, on) => {
      engine(on)
      bigChat(on)
      on('agent.spawn', () => ({ model: 'sonnet', agentId: 'ag-s' }) as never)
      on('agent.list', () => ({ value: [] }) as never)
      await $.turn.start({ text: 'build', turnId: `s-${surface}-${bodyColumns}` })
      await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read the code', 'Write the fix', 'Run the tests', 'Update the docs'], estimate_minutes: 6, done: 1 } as never)
      await $.agent.spawn({ prompt: 'dig', description: 'Look into the API', subagentType: 'Explore' } as never)
      const working = await band($, { ...(BAND as object), bodyColumns }, surface)
      expect(await working.find({ text: /▶ Write the fix/ })).toBeDefined()
      const pane = await $.ui.mount({ plugin: 'workbar', surface, component: 'Pane', requestId: 'workbar-tasks', props: { title: 'Workbar', isFocused: false, bodyColumns, placement: 'dock', scroll: { offset: 0, bodyRows: 20 }, view: {} } } as never)
      expect(await pane.find({ text: /Look into the API/ })).toBeDefined()
      expect(await pane.find({ text: /this machine: usual speed/ })).toBeDefined()
      await $.turn.complete({ answer: 'ok', durationMs: 1000, isAborted: false, turnId: 'a-s', reason: 'answer', agentId: 'ag-s' } as never)
      await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: `s-${surface}-${bodyColumns}`, reason: 'answer' } as never)
      const idleBand = await band($, idle({ bodyColumns }), surface)
      expect(await idleBand.find({ key: 'compact' })).toBeDefined()
    })
  }
}

test('the topic check never calls Haiku for a message about the same work', { options: { topicCheck: true } }, async ($, on) => {
  engine(on)
  bigChat(on, 80_000)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('clock.after', () => ({ value: undefined }) as never)
  let calls = 0
  on('model.complete', () => {
    calls++
    return { value: { isAnswered: true, text: 'NEW', usage: {} } } as never
  })
  await $.prompt.submit({ text: 'build the login form validation for the signup page with clear error messages' } as never)
  await $.turn.start({ text: 'x', turnId: 'tc1' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'tc1', reason: 'answer' } as never)
  const same = await $.prompt.submit({ text: 'now show the signup form validation errors under each field instead of a banner' } as never)
  expect(same.drop).toBeUndefined()
  expect(calls).toBe(0)
  await $.turn.start({ text: 'x', turnId: 'tc2' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'tc2', reason: 'answer' } as never)
  const other = await $.prompt.submit({ text: 'write a python script that renames holiday photos in downloads by date taken' } as never)
  expect(calls).toBe(1)
  expect(other.drop).toBeDefined()
})

test('alerts use Claude Code’s own notification, and on Windows a bell-only one becomes a toast', async ($, on) => {
  engine(on)
  on('env.get', (_$, e) => ({ value: (e as { name: string }).name === 'OS' ? 'Windows_NT' : undefined }) as never)
  on('session.start', (_$, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  on('session.info', () => ({ value: {} }) as never)
  on('agent.list', () => ({ value: [] }) as never)
  on('clock.every', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  bigChat(on, 1_000)
  let channel = 'terminal_bell'
  let toasts = 0
  on('ui.notify', () => ({ value: { isSent: true, channel } }) as never)
  on('process.run', () => {
    toasts++
    return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
  })
  await $.session.start({ cwd: 'C:/proj', surface: 'terminal', isInteractive: true } as never)
  await $.turn.start({ text: 'long one', turnId: 'n1' })
  now += 3 * 60_000
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'n1', reason: 'answer' } as never)
  channel = 'desktop'
  now += 60_000
  await $.turn.start({ text: 'another', turnId: 'n2' })
  now += 3 * 60_000
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'n2', reason: 'answer' } as never)
  // Windows Terminal rang the bell only, so that one became a Windows toast; the app showed the second itself
  expect(toasts).toBe(1)
})

test('an approval you answer within 10 s sends no alert; one left waiting does', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  on('store.get', () => ({ value: undefined }))
  on('store.set', () => ({ value: undefined }) as never)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('session.state', (_$, e) => ({ status: (e as { status: string }).status }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  let alerts = 0
  on('ui.notify', () => {
    alerts++
    return { value: { isSent: true, channel: 'desktop' } } as never
  })
  await $.turn.start({ text: 'go', turnId: 'ap' })
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' } as never)
  await clock.advance(4000)
  await $.session.state({ status: 'busy' } as never)
  await clock.advance(20_000)
  expect(alerts).toBe(0)
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' } as never)
  await clock.advance(11_000)
  expect(alerts).toBe(1)
})

// ---- compaction told plainly ----

const SUMMARY = [{ role: 'user', text: 'Summary of the chat so far', toolUses: [] }]

test('after a compaction the stale pre-compaction size never holds a message (the Arise case)', async ($, on) => {
  engine(on)
  bigChat(on, 360_000) // Claude Code keeps reporting the last reply's 360k until the next reply
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('session.compact', () => ({ messages: SUMMARY, tokensBefore: 360_000, tokensAfter: 25_000 }) as never)
  await $.turn.start({ text: 'long task', turnId: 'k1' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'k1', reason: 'answer' } as never)
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
  await $.turn.start({ text: 'x', turnId: 'k2' })
  await $.turn.complete({ answer: '', durationMs: 10, isAborted: false, turnId: 'k2', reason: 'answer' } as never)
  const ui = await band($, idle())
  expect(await ui.find({ text: /Compacted 360k → 25k/ })).toBeDefined()
  expect(await ui.find({ key: 'compact' })).toBeUndefined()
  const r = await $.prompt.submit({ text: 'carry on with the same task please' } as never)
  expect(r.drop).toBeUndefined()
})

test('a compaction Claude Code makes by itself is told as its own', async ($, on) => {
  engine(on)
  bigChat(on, 220_000)
  on('session.compact', () => ({ messages: SUMMARY, tokensBefore: 220_000, tokensAfter: 30_000 }) as never)
  await $.session.compact({ trigger: 'auto', messages: SUMMARY } as never)
  expect(await (await band($, idle())).find({ text: /Claude Code compacted the chat 220k → 30k/ })).toBeDefined()
})

test('a compaction that is skipped says why in the band', async ($, on) => {
  engine(on)
  bigChat(on)
  on('session.compact', () => ({ skip: 'Not enough messages to compact.' }) as never)
  await $.turn.start({ text: 'task', turnId: 'k3' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'k3', reason: 'answer' } as never)
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
  expect(await (await band($, idle())).find({ text: /Too few messages to compact yet/ })).toBeDefined()
})

test('while a compaction runs the band says so and offers no Compact', async (t$, on) => {
  const $ = t$
  engine(on)
  bigChat(on)
  let during: { text?: unknown; button?: unknown; status?: string } = {}
  on('session.compact', async () => {
    now += 90_000
    const ui = await band(t$, idle())
    during = { text: await ui.find({ text: /Compacting the chat · 1m 30s so far/ }), button: await ui.find({ key: 'compact' }), status: lastStatus() }
    return { messages: SUMMARY, tokensBefore: 320_000, tokensAfter: 30_000 } as never
  })
  await $.turn.start({ text: 'task', turnId: 'k4' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'k4', reason: 'answer' } as never)
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
  expect(during.text).toBeDefined()
  expect(during.button).toBeUndefined()
  expect(during.status).toMatch(/^◐ compacting/)
})

test('a new chat in always mode shows the band from the start and says what it is for', { options: { band: 'always' } }, async ($, on) => {
  engine(on)
  const ui = await band($, idle())
  expect(await ui.find({ text: /New chat · a progress bar shows when Claude works through several steps/ })).toBeDefined()
})

// ---- the bar keeps up, and estimates learn ----

test('a plan the work has run ahead of gets a short reminder to report finished steps', async ($, on) => {
  engine(on)
  on('tool.call', () => ({ result: 'done' }) as never)
  await $.turn.start({ text: 'build', turnId: 'st1' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Fix', 'Test'], estimate_minutes: 10 } as never)
  const notes: string[] = []
  const work = async (n: number) => {
    for (let i = 0; i < n; i++) {
      now += 20_000
      const r = await $.tool.call({ tool: 'Read', file_path: `C:/x/${notes.length}.cs` } as never)
      notes.push(String((r as { context?: string[] }).context ?? ''))
    }
  }
  await work(6) // 6 calls and 2 minutes with no report
  expect(notes.slice(0, 5).join('')).toBe('')
  expect(notes[5]).toMatch(/step 1\/3 "Read".*`done`/)
  await work(5)
  expect(notes.slice(6).join('')).toBe('') // one reminder, then quiet for a while
  const ui = await band($)
  expect(await said(ui)).toMatch(/report 3m old/)
  await $.tool.call({ tool: 'mcp__workbar__progress', done: 1 } as never)
  expect(await said(ui)).not.toMatch(/report \d+m old/)
  await work(18)
  expect(notes.filter(Boolean)).toHaveLength(3) // at most 3 per message
})

test('a run that ends one step short has finished its plan: not carried, and counted for calibration', async ($, on) => {
  engine(on)
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  await $.turn.start({ text: 'build', turnId: 'f1' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B', 'C'], estimate_minutes: 6 } as never)
  now += 2 * 60_000
  await $.tool.call({ tool: 'mcp__workbar__progress', done: 2 } as never)
  now += 60_000
  await $.turn.complete({ answer: 'All done.', durationMs: 1000, isAborted: false, turnId: 'f1', reason: 'answer' } as never)
  expect(store.calib3).toEqual([0.5])
  await $.turn.start({ text: 'thanks', turnId: 'f2' })
  const ui = await band($)
  expect(await ui.find({ text: /Thinking/ })).toBeDefined()
})

test('calibration from 0.5 carries over until three new plans have finished', { options: { band: 'off' } }, async ($, on) => {
  engine(on, { calib2: [0.3, 0.3, 0.3, 0.3] })
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  await $.turn.start({ text: 'build', turnId: 'cal' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['A', 'B', 'C'], estimate_minutes: 10 } as never)
  expect(lastStatus()).toMatch(/~3m left/) // 10 × 0.3 from the old history
  now += 3 * 60_000
  await $.tool.call({ tool: 'mcp__workbar__progress', done: 2 } as never)
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'cal', reason: 'answer' } as never)
  expect((store.calib3 as number[]).length).toBe(5) // the old history plus this plan
})

test('the activity marker follows what Claude Code says the session is doing', { options: { activityDir: '/act' } }, async ($, on) => {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  const unix = (p: string) => p.split(String.fromCharCode(92)).join('/').replace(/^[A-Za-z]:/, '')
  on('session.start', (_$, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  on('session.info', () => ({ value: {} }) as never)
  on('session.state', (_$, e) => ({ status: (e as { status: string }).status }) as never)
  on('session.end', (_$, e) => ({ sessionId: (e as { sessionId: string }).sessionId }) as never)
  on('session.id', () => ({ value: 'sess-a' }) as never)
  on('agent.list', () => ({ value: [] }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('fs.stat', (_$, e) => ({ value: { kind: unix((e as { path: string }).path) === '/act' ? 'dir' : 'file', size: 0, isLink: false } }) as never)
  const writes: { path: string; text: string }[] = []
  on('fs.write', (_$, e) => {
    writes.push({ path: unix((e as { path: string }).path), text: (e as { text: string }).text })
    return { value: undefined } as never
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  await $.session.state({ status: 'busy' } as never)
  await $.session.state({ status: 'waiting', waitingFor: 'permission prompt' } as never) // still mid-task
  await $.session.state({ status: 'busy' } as never)
  await $.session.state({ status: 'idle' } as never)
  await $.session.end({ reason: 'other', sessionId: 'sess-a', resume: {} } as never)
  expect(writes.every(w => w.path === '/act/sess-a.txt')).toBe(true)
  // waiting on you is written as such: PowerSwitch may let the laptop sleep rather than wait in a bag
  expect(writes.map(w => w.text.split(' ')[0])).toEqual(['busy', 'waiting', 'busy', 'idle'])
})

// ---- staying safe as Claude Code changes ----

test('versions compare by number, and what cannot be read decides nothing', async () => {
  expect(compareVersions('2.1.341', '2.1.341')).toBe(0)
  expect(compareVersions('2.1.300', '2.1.341')).toBe(-1)
  expect(compareVersions('2.1.1000', '2.1.341')).toBe(1)
  expect(compareVersions('2.2.0-dev.20261211.t101500.sha1a2b3c4', '2.1.341')).toBe(1)
  expect(compareVersions('', '2.1.341')).toBeNull()
  expect(compareVersions(undefined, '2.1.341')).toBeNull()
})

test('a part is switched off only when it keeps failing, and old failures age out', async () => {
  let t: number[] = []
  for (let i = 0; i < BREAK_AFTER - 1; i++) t = recentFailures(t, i * 1000)
  expect(isBroken(t)).toBe(false)
  expect(isBroken(recentFailures(t, 5000))).toBe(true)
  // the same number spread over more than the window never trips
  let slow: number[] = []
  for (let i = 0; i < 20; i++) slow = recentFailures(slow, i * 3 * 60_000)
  expect(isBroken(slow)).toBe(false)
  expect(errorText({ kind: 'timeout', budget: 5 })).toBe('took too long')
  expect(errorText(new Error('boom'))).toBe('boom')
  expect(withLogLine('a\nb\n', 'c', 2)).toBe('b\nc\n')
})

test('a compaction shows in the transcript as far fewer rows', async () => {
  expect(looksCompacted(300, 3)).toBe(true)
  expect(looksCompacted(300, 120)).toBe(true)
  expect(looksCompacted(300, 290)).toBe(false)
  expect(looksCompacted(0, 250)).toBe(false) // no count to compare: a long transcript is a big chat
  expect(looksCompacted(0, 2)).toBe(true) // only a summary left
})

test('a /compact Claude Code never reports does not hold the next message (35 past chats)', { options: { band: 'always' } }, async ($, on) => {
  engine(on)
  bigChat(on, 464_000)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.turn.start({ text: 'long task', turnId: 'mc1' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'mc1', reason: 'answer' } as never)
  expect(await (await band($, idle())).find({ key: 'compact' })).toBeDefined() // 464k: Compact offered
  rows = 3 // you ran /compact; nothing told workbar, and Claude Code still reports 464k
  const r = await $.prompt.submit({ text: 'are we done for today then, self review please' } as never)
  expect(r.drop).toBeUndefined()
  const after = await band($, idle())
  expect(await after.find({ key: 'compact' })).toBeUndefined()
  expect(await after.find({ text: /Compacted at \d\d:\d\d · the size shows after the next reply/ })).toBeDefined()
})

test('a big chat that was not compacted is still held', async ($, on) => {
  engine(on)
  bigChat(on, 464_000)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.turn.start({ text: 'long task', turnId: 'mc2' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'mc2', reason: 'answer' } as never)
  rows = 302 // one more exchange, nothing compacted
  const r = await $.prompt.submit({ text: 'next thing on the same page' } as never)
  expect(String(r.drop)).toMatch(/chat is 464k/)
})

test('when the transcript cannot be read, nothing is held on a guess', async ($, on) => {
  engine(on)
  bigChat(on, 464_000, undefined, false)
  on('session.messages', () => {
    throw new Error('transcript unavailable')
  })
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.turn.start({ text: 'long task', turnId: 'mc3' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'mc3', reason: 'answer' } as never)
  const r = await $.prompt.submit({ text: 'next thing on the same page' } as never)
  expect(r.drop).toBeUndefined()
  expect(logs.some(l => /could not read the transcript/.test(l))).toBe(true)
})

test('between replies, a compaction clears the warning before you type', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  rows = 300
  on('session.start', (_$, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  on('session.info', () => ({ value: {} }) as never)
  on('session.version', () => ({ value: { version: '2.1.341' } }) as never)
  on('process.hookEnv', () => ({ value: {} }) as never)
  on('agent.list', () => ({ value: [] }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('session.usage', () => ({ value: { context: { tokens: 464_000, window: 1_000_000, percent: 46 }, rateLimits: [] } }) as never)
  on('session.messages', (_$, e) => {
    const all = transcript()
    const last = (e as { last?: number }).last
    return { value: last ? all.slice(-last) : all } as never
  })
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  await $.turn.start({ text: 'long task', turnId: 'mc4' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'mc4', reason: 'answer' } as never)
  expect(await (await band($, idle())).find({ key: 'compact' })).toBeDefined()
  rows = 3
  await clock.advance(6000)
  const ui = await band($, idle())
  expect(await ui.find({ key: 'compact' })).toBeUndefined()
  expect(await ui.find({ text: /This chat was compacted/ })).toBeDefined()
})

test('on a Claude Code older than workbar needs, only holding pauses, and it says so plainly', async ($, on) => {
  engine(on)
  starts(on, {}, '2.1.300')
  bigChat(on, 350_000)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  expect(toasts.some(t => /this Claude Code is 2\.1\.300; workbar needs 2\.1\.341 or newer.*Run claude update/.test(t))).toBe(true)
  await $.turn.start({ text: 'first task', turnId: 'v1' })
  await $.tool.call({ tool: 'mcp__workbar__progress', steps: ['Read', 'Fix'], estimate_minutes: 4 } as never)
  expect(await said(await band($))).toMatch(/Read/) // the progress bar still runs
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'v1', reason: 'answer' } as never)
  const r = await $.prompt.submit({ text: 'now a different job on the website header' } as never)
  expect(r.drop).toBeUndefined()
})

test('on a newer Claude Code than tested, or one that gives no version, everything runs and nothing is said', async ($, on) => {
  engine(on)
  starts(on, {}, '2.1.399')
  bigChat(on, 350_000)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  expect(toasts).toEqual([])
  await $.turn.start({ text: 'first task', turnId: 'v2' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'v2', reason: 'answer' } as never)
  const r = await $.prompt.submit({ text: 'now a different job on the website header' } as never)
  expect(r.drop).toBeDefined() // holding still works
})

test('with no version to read, workbar runs as normal', async ($, on) => {
  engine(on)
  starts(on, {}, null)
  bigChat(on, 350_000)
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  expect(toasts).toEqual([])
  await $.turn.start({ text: 'first task', turnId: 'v3' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'v3', reason: 'answer' } as never)
  expect((await $.prompt.submit({ text: 'now a different job on the website header' } as never)).drop).toBeDefined()
})

test('a part that keeps failing switches off alone, says so once, and never blocks a message', async ($, on) => {
  let boom = false
  let t = 1_000_000
  on('clock.now', () => {
    if (boom) throw new Error('clock unavailable')
    return { value: t }
  })
  const kept: Record<string, unknown> = {}
  on('store.get', (_$, e) => ({ value: kept[(e as { key: string }).key] }) as never)
  on('store.set', (_$, e) => {
    kept[(e as { key: string }).key] = (e as { value: unknown }).value
    return { value: undefined } as never
  })
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  const shown: string[] = []
  on('ui.toast', (_$, e) => {
    shown.push(String((e as { text?: string }).text))
    return { value: undefined } as never
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('clock.after', () => ({ value: undefined }) as never)
  on('prompt.submit', (_$, e) => ({ text: e.text }))
  on('session.usage', () => ({ value: { context: { tokens: 350_000, window: 1_000_000, percent: 35 }, rateLimits: [] } }) as never)
  rows = 300
  on('session.messages', (_$, e) => {
    const all = transcript()
    const last = (e as { last?: number }).last
    return { value: last ? all.slice(-last) : all } as never
  })
  await $.turn.start({ text: 'first task', turnId: 'b1' })
  await $.turn.complete({ answer: 'done', durationMs: 1000, isAborted: false, turnId: 'b1', reason: 'answer' } as never)
  const send = async (text: string, broken: boolean) => {
    boom = broken
    t += 1000
    const r = await $.prompt.submit({ text } as never)
    boom = false
    return r
  }
  for (let i = 0; i < 4; i++) expect((await send(`failing ${i}`, true)).drop).toBeUndefined() // a failure lets the message through
  expect((await send('a message for the big chat', false)).drop).toBeDefined() // 4 failures: still on
  expect(shown.filter(s => /kept failing/.test(s))).toEqual([])
  expect((await send('fifth failure', true)).drop).toBeUndefined()
  expect(shown.filter(s => /Holding messages for a big or cold chat kept failing/.test(s))).toHaveLength(1)
  expect(shown.find(s => /kept failing/.test(s))).toMatch(/the rest of workbar still runs.*\/reload-plugins/)
  expect((await send('another message for the big chat', false)).drop).toBeUndefined() // off for this session
  const pane = await $.ui.mount({ plugin: 'workbar', surface: 'terminal', component: 'Pane', requestId: 'workbar-tasks', props: { title: 'Workbar', isFocused: false, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} } } as never)
  expect(await (pane as { find: (q: object) => Promise<unknown> }).find({ text: /Holding messages for a big or cold chat kept failing/ })).toBeDefined()
})

// The activity file PowerSwitch reads, with a session started on a clock the test moves.
const activitySession = (on: On) => {
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  const unix = (p: string) => p.split(String.fromCharCode(92)).join('/').replace(/^[A-Za-z]:/, '')
  const s = { clock, dirThere: true, writesFail: false, idFails: false, id: 'sess-b', doing: undefined as string | undefined, writes: [] as { path: string; text: string }[], shown: [] as string[] }
  on('session.start', (_$, e) => ({ cwd: (e as { cwd: string }).cwd }) as never)
  on('session.info', () => ({ value: s.doing ? { state: { status: s.doing } } : {} }) as never)
  on('session.version', () => ({ value: { version: '2.1.341' } }) as never)
  on('process.hookEnv', () => ({ value: {} }) as never)
  on('session.state', (_$, e) => ({ status: (e as { status: string }).status }) as never)
  on('session.id', () => {
    if (s.idFails) throw new Error('session id unavailable')
    return { value: s.id } as never
  })
  on('session.end', (_$, e) => ({ sessionId: (e as { sessionId: string }).sessionId }) as never)
  on('agent.list', () => ({ value: [] }) as never)
  on('env.get', () => ({ value: undefined }) as never)
  on('tool.register', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: undefined }) as never)
  on('ui.status', () => ({ value: undefined }) as never)
  on('ui.log', () => ({ value: undefined }) as never)
  on('ui.toast', (_$, e) => {
    s.shown.push(String((e as { text?: string }).text))
    return { value: undefined } as never
  })
  on('fs.stat', (_$, e) => {
    if (!s.dirThere || unix((e as { path: string }).path) !== '/act') throw new Error('ENOENT: no such file or directory')
    return { value: { kind: 'dir', size: 0, isLink: false } } as never
  })
  on('fs.write', (_$, e) => {
    if (s.writesFail) throw new Error('EACCES: permission denied')
    s.writes.push({ path: unix((e as { path: string }).path), text: (e as { text: string }).text })
    return { value: undefined } as never
  })
  return s
}

test('while Claude works the activity file is renewed every minute, so a crashed session reads as stale', { options: { activityDir: '/act' } }, async ($, on) => {
  const s = activitySession(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  await $.session.state({ status: 'busy' } as never)
  await s.clock.advance(30_000)
  expect(s.writes).toHaveLength(1)
  await s.clock.advance(31_000)
  expect(s.writes.map(w => w.text.split(' ')[0])).toEqual(['busy', 'busy'])
  expect(Number(s.writes[1]!.text.split(' ')[1])).toBeGreaterThan(Number(s.writes[0]!.text.split(' ')[1]))
  await $.session.state({ status: 'idle' } as never)
  await s.clock.advance(120_000)
  expect(s.writes.map(w => w.text.split(' ')[0])).toEqual(['busy', 'busy', 'idle']) // idle is not renewed
})

// /clear and /branch end the conversation and go on under a new id, with no session.start.
type Activity = ReturnType<typeof activitySession>
const marks = (s: Activity, id: string) => s.writes.filter(w => w.path === `/act/${id}.txt`).map(w => w.text.split(' ')[0])

for (const [command, reason] of [['/clear', 'clear'], ['/branch', 'resume']] as const) {
  test(`after ${command} the new chat is marked busy and renewed every minute`, { options: { activityDir: '/act' } }, async ($, on) => {
    const s = activitySession(on)
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
    await $.session.state({ status: 'busy' } as never)
    await $.session.state({ status: 'idle' } as never)
    await $.session.end({ reason, sessionId: s.id, resume: {} } as never)
    s.id = 'sess-c'
    await $.session.state({ status: 'busy' } as never)
    await s.clock.advance(125_000)
    expect(marks(s, 'sess-c')).toEqual(['busy', 'busy', 'busy'])
    const times = s.writes.slice(-3).map(w => Number(w.text.split(' ')[1]))
    for (const gap of [times[1]! - times[0]!, times[2]! - times[1]!]) {
      expect(gap).toBeGreaterThanOrEqual(59_000) // the window PowerSwitch counts as a renewal
      expect(gap).toBeLessThanOrEqual(70_000)
    }
    expect(marks(s, 'sess-b').at(-1)).toBe('idle')
  })

  test(`${command} while a background agent keeps Claude busy still marks the new chat busy`, { options: { activityDir: '/act' } }, async ($, on) => {
    const s = activitySession(on)
    await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
    s.doing = 'busy'
    await $.session.state({ status: 'busy' } as never)
    await $.session.end({ reason, sessionId: s.id, resume: {} } as never)
    s.id = 'sess-c' // busy before and after, so Claude Code reports no change
    await s.clock.advance(130_000)
    expect(marks(s, 'sess-b')).toEqual(['busy', 'idle'])
    expect(marks(s, 'sess-c')).toEqual(['busy', 'busy', 'busy'])
  })
}

test('a chat swapped with no end reported closes its old file and renews the new one', { options: { activityDir: '/act' } }, async ($, on) => {
  const s = activitySession(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  s.doing = 'busy'
  await $.session.state({ status: 'busy' } as never)
  s.id = 'sess-c'
  await s.clock.advance(70_000)
  expect(marks(s, 'sess-b')).toEqual(['busy', 'idle'])
  expect(marks(s, 'sess-c')).toEqual(['busy', 'busy'])
})

test('a session that has ended is never marked busy again', { options: { activityDir: '/act' } }, async ($, on) => {
  const s = activitySession(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  s.doing = 'busy'
  await $.session.state({ status: 'busy' } as never)
  await $.session.end({ reason: 'prompt_input_exit', sessionId: s.id, resume: {} } as never)
  await s.clock.advance(125_000)
  expect(marks(s, 'sess-b')).toEqual(['busy', 'idle'])
})

test('a missing activity folder is said plainly, and found again once it is there', { options: { activityDir: '/act' } }, async ($, on) => {
  const s = activitySession(on)
  s.dirThere = false
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  expect(s.shown.filter(t => /activity folder \/act is not there, so PowerSwitch cannot see when Claude is working/.test(t))).toHaveLength(1)
  await $.session.state({ status: 'busy' } as never)
  expect(s.writes).toHaveLength(0)
  s.dirThere = true
  await s.clock.advance(5 * 60_000 + 2000)
  await $.session.state({ status: 'idle' } as never)
  expect(s.writes.map(w => w.text.split(' ')[0])).toEqual(['idle'])
  expect(s.shown).toHaveLength(1) // said once
})

test('activity files that cannot be written switch off with a plain line; workbar runs on', { options: { activityDir: '/act' } }, async ($, on) => {
  const s = activitySession(on)
  await $.session.start({ cwd: '/proj', surface: 'terminal', isInteractive: true } as never)
  s.idFails = true // a write that cannot happen (the test kit keeps its own files beneath fs.write)
  for (let i = 0; i < 6; i++) {
    await $.session.state({ status: 'busy' } as never)
    await $.session.state({ status: 'idle' } as never)
  }
  expect(s.shown.filter(t => /Activity files for your scripts \(PowerSwitch\) kept failing/.test(t))).toHaveLength(1)
  s.idFails = false
  await $.session.state({ status: 'busy' } as never)
  expect(s.writes).toHaveLength(0) // off for this session
})
