// What workbar draws, from plain models the hooks module builds. Nothing here reads state or calls the
// engine, so every drawing is the same on every surface for the same model.
import type { BoxProps, ButtonProps, ElementConstructor, ProgressProps, RenderChildren, RenderElement, TextProps } from 'claude-code'

import type { Plan } from '../types'
import { clip, fitRows, fmtDur, fmtK, fmtMin, hhmm, plural, wrappedRows } from './lib'

export type UI = {
  Box: ElementConstructor<BoxProps>
  Text: ElementConstructor<TextProps>
  Button: ElementConstructor<ButtonProps>
  Progress: ElementConstructor<ProgressProps>
}

export type Level = 'ok' | 'amber' | 'red' | 'cold'
export const levelColor = (lv: Level) => (lv === 'ok' ? 'success' : lv === 'amber' ? 'warning' : 'error')

// A gauge of a share, in two glyphs.
export const gauge = (share: number, width: number) => {
  const fill = Math.min(width, Math.max(1, Math.round(share * width)))
  return { on: '━'.repeat(fill), off: '─'.repeat(width - fill) }
}

// ---- the band above the prompt ----

export type Action = { key: string; label: string; hint: string; hotkey: string; isRec: boolean; onPress: () => unknown }

export type BandModel = {
  cols: number
  slim: boolean // a terminal: one thin line for the bar (its native bar is a full-width block)
  room: number
  isWorking: boolean
  plan: Plan | null
  timeLeft: string // "~4m left", "finishing up" or ""
  finishAt: string // "≈15:32" or ""
  reportAge: string // "report 4m old" or ""
  noPlan: string // why there is no bar, while working without one
  tools: number
  lastAction: string
  running: { label: string; elapsedMs: number; usualMs: number } | null
  slow: string // "this machine ×1.7 slower than usual" or ""
  stuck: { tool: string; count: number } | null
  compactingMs: number | null
  notice: { text: string; tone: 'info' | 'warning' } | null
  held: { reason: string } | null
  chrome: boolean
  alert: { tone: 'warning' | 'error'; text: string } | null
  actions: Action[]
  idleLine: { tokens: number; share: number; level: Level; cache: string; limits: { text: string; hot: boolean }[]; agents: number; compacted: string } | null
}

type Row = { prio: number; rows: number; el: RenderChildren }

export function drawBand(T: UI, m: BandModel): RenderElement | null {
  const { Box, Text, Button, Progress } = T
  const narrow = m.cols < 60
  // Two columns in, under Claude Code's own lines above the prompt ("  ⎿ …"), so the band reads as part of them.
  const INDENT = 2
  const width = Math.max(16, m.cols - INDENT)
  const rows: Row[] = []
  const add = (prio: number, el: RenderChildren, n = 1) => rows.push({ prio, rows: n, el })

  const plan = m.isWorking && m.plan && m.plan.steps.length > 0 ? m.plan : null
  let stepsAt = -1
  if (plan) {
    const n = plan.steps.length
    const cur = Math.min(plan.done + 1, n)
    const value = [`${Math.round((plan.done / n) * 100)}%`, m.timeLeft, narrow ? '' : m.finishAt, narrow ? '' : m.reportAge].filter(Boolean).join(' · ')
    const label = plan.done >= n ? `All ${n} steps done` : `Step ${cur} of ${n}${plan.carried && !narrow ? ' (plan from your last message)' : ''}`
    if (m.slim) {
      // One light line: the words, a thin bar, then the time left as the thing to read.
      const w = narrow ? 8 : 16
      const fill = Math.min(w, Math.round((plan.done / n) * w))
      const pct = `${Math.round((plan.done / n) * 100)}%`
      const rest = [narrow ? '' : m.finishAt, narrow ? '' : m.reportAge].filter(Boolean).join(' · ')
      add(
        6,
        <Text key="bar" wrap="truncate-end">
          {label}{' '}
          <Text color="claude">{'━'.repeat(fill)}</Text>
          <Text dimColor>{'─'.repeat(w - fill)} {pct}</Text>
          {m.timeLeft ? ` · ${m.timeLeft}` : ''}
          <Text dimColor>{rest ? ` · ${rest}` : ''}</Text>
        </Text>,
      )
    } else add(
      6,
      <Progress
        key="bar"
        label={label}
        value={plan.done}
        max={n}
        valueText={value}
        color="claude"
      />,
      2, // the terminal draws its words, then the bar under them
    )
    stepsAt = rows.length
    add(
      5,
      plan.done >= n ? (
        <Text key="steps" color="success" wrap="truncate-end">
          ✓ All {n} steps done <Text dimColor>· finishing up</Text>
        </Text>
      ) : (
        <Text key="steps" wrap="truncate-end">
          {plan.done > 0 ? <Text color="success">✓ {plan.done} done   </Text> : ''}
          <Text color="claude">▶ {plan.steps[plan.done] ?? ''}</Text>
          {plan.steps.slice(plan.done + 1).map((s, i) => (
            <Text key={`n${i}`} dimColor>
              {'   '}○ {s}
            </Text>
          ))}
        </Text>
      ),
    )
  } else if (m.isWorking) {
    add(
      6,
      <Text key="noplan" wrap="truncate-end">
        <Text color="claude">○ </Text>
        {m.noPlan}
        <Text dimColor>
          {m.tools > 0 ? `  ·  ${plural(m.tools, 'tool')}` : ''}
          {m.lastAction && !narrow ? `  ·  ${m.lastAction}` : ''}
        </Text>
      </Text>,
    )
  } else if (m.idleLine) {
    const g = gauge(m.idleLine.share, narrow ? 6 : 10)
    const c = levelColor(m.idleLine.level)
    add(
      6,
      m.idleLine.tokens > 0 ? (
        <Text key="chat" wrap="truncate-end">
          <Text dimColor>chat </Text>
          <Text color={c} bold>
            {fmtK(m.idleLine.tokens)}{' '}
          </Text>
          <Text color={c}>{g.on}</Text>
          <Text dimColor>{g.off}</Text>
          <Text dimColor>{m.idleLine.cache ? `  ${m.idleLine.cache}` : ''}</Text>
          {m.idleLine.limits.map((x, i) => (
            <Text key={`lim${i}`} color={x.hot ? 'warning' : undefined} dimColor={!x.hot}>
              {'  '}
              {x.text}
            </Text>
          ))}
          <Text dimColor>{m.idleLine.agents > 0 ? `  ${plural(m.idleLine.agents, 'agent')} running` : ''}</Text>
        </Text>
      ) : (
        <Text key="chat" dimColor wrap="truncate-end">
          {m.idleLine.compacted || (narrow ? 'New chat' : 'New chat · a progress bar shows when Claude works through several steps')}
        </Text>
      ),
    )
  }

  if (m.isWorking && m.running) {
    const r = m.running
    const usual = r.usualMs > 0 ? `usually ~${fmtDur(r.usualMs)}` : ''
    const over = r.usualMs > 0 && r.elapsedMs > r.usualMs * 1.5
    add(
      7,
      <Text key="running" wrap="truncate-end">
        <Text dimColor>⎿ </Text>
        <Text color="claude">{r.label}</Text>
        <Text dimColor> · {fmtDur(r.elapsedMs)}</Text>
        <Text color={over ? 'warning' : undefined} dimColor={!over}>
          {usual ? ` · ${usual}` : ''}
          {over && !narrow ? ' · running long' : ''}
        </Text>
      </Text>,
    )
  }
  if (m.isWorking && m.slow) {
    add(
      3,
      <Text key="slow" color="warning" wrap="truncate-end">
        ▲ {m.slow} <Text dimColor>· time left allows for it</Text>
      </Text>,
    )
  }
  if (m.stuck && m.isWorking) {
    add(
      7,
      <Text key="stuck" color="warning" wrap="truncate-end">
        ▲ {m.stuck.count} failed {m.stuck.tool} calls in a row. <Text dimColor>Claude may be going in circles: Esc stops it so you can steer.</Text>
      </Text>,
    )
  }
  if (m.compactingMs !== null) {
    add(
      8,
      <Text key="compacting" wrap="truncate-end">
        <Text color="claude">◐ </Text>
        Compacting the chat · {fmtDur(m.compactingMs)} so far
        <Text dimColor>{narrow ? '' : '. The size updates when it finishes.'}</Text>
      </Text>,
    )
  } else if (m.notice) {
    add(
      7,
      <Text key="notice" wrap="truncate-end" color={m.notice.tone === 'warning' ? 'warning' : undefined} dimColor={m.notice.tone === 'info'}>
        {m.notice.tone === 'warning' ? '▲ ' : '✓ '}
        {m.notice.text}
      </Text>,
    )
  }
  if (m.chrome) {
    add(
      8,
      <Text key="cx-msg" color="error" wrap="truncate-end">
        ▲ Chrome extension disconnected. <Text dimColor>Switched accounts? Sign the extension in to the same one (/status shows it).</Text>
      </Text>,
    )
  }
  if (m.held) {
    add(
      8,
      <Text key="hold-msg" color="warning" wrap="truncate-end">
        ‖ Held: {m.held.reason}. <Text dimColor>Enter again sends it here.</Text>
      </Text>,
    )
  } else if (m.alert) {
    add(
      8,
      <Text key="alert-msg" color={m.alert.tone} wrap="truncate-end">
        ▲ {m.alert.text}
      </Text>,
    )
  }
  if (m.actions.length > 0) {
    add(
      10,
      <Box key="choices" flexDirection="row" columnGap={narrow ? 1 : 3}>
        {m.actions.map(a => (
          <Box key={`ch-${a.key}`} flexDirection="row">
            <Button key={a.key} hotkey={a.hotkey} variant={a.isRec ? 'primary' : undefined} label={a.isRec ? `★ ${a.label}` : a.label} onPress={a.onPress} />
            {narrow ? '' : <Text dimColor> {a.hint}</Text>}
          </Box>
        ))}
      </Box>,
    )
  }
  if (rows.length === 0) return null

  // Every step by name when it fits, names shortened before the list folds to one line.
  let used = rows.reduce((s, r) => s + r.rows, 0)
  if (plan && stepsAt >= 0 && plan.done < plan.steps.length) {
    for (const width of [48, 28, 18]) {
      const chips = plan.steps.map(s => clip(s, width))
      const need = wrappedRows(chips.reduce((s, c) => s + c.length + 5, 0), width)
      if (need - 1 > m.room - used) continue
      rows[stepsAt] = {
        prio: 5,
        rows: need,
        el: (
          <Text key="steps" wrap="wrap">
            {chips.map((step, i) =>
              i < plan.done ? (
                <Text key={`c${i}`} color="success">
                  ✓ <Text dimColor>{step}</Text>
                  {'   '}
                </Text>
              ) : i === plan.done ? (
                <Text key={`c${i}`} color="claude">
                  ▶ {step}
                  {'   '}
                </Text>
              ) : (
                <Text key={`c${i}`} dimColor>
                  ○ {step}
                  {'   '}
                </Text>
              ),
            )}
          </Text>
        ),
      }
      used += need - 1
      break
    }
  }

  // Actions last, nearest the prompt.
  const kept = fitRows([...rows.filter(r => r.prio < 9), ...rows.filter(r => r.prio >= 9)], m.room)
  return (
    <Box flexDirection="column" width={m.cols} paddingLeft={INDENT}>
      {kept}
    </Box>
  )
}

// ---- the /workbar pane ----

export type PaneAgent = {
  id: string
  label: string
  type: string
  status: string
  elapsedMs: number
  tools: number
  actions: string[]
  step: string
  model: string
  effort: string
  tokens: number
  window: number
  costUsd: number
  trend: number[]
  summary: string
}

export type PaneModel = {
  isWorking: boolean
  noPlan: string
  plan: Plan | null
  now: number
  workMin: number
  timeLeft: string
  range: string
  reportAge: string
  estimate: string
  split: { modelMin: number; localMin: number; otherMin: number } | null
  speed: { machine: number; api: number }
  commands: { label: string; usualMs: number; runs: number }[]
  agents: PaneAgent[]
  session: { tokens: number; cache: string; costUsd: number; misses: string } | null
  limits: { text: string; warn: string }[]
  about: { version: string; issues: string[]; logPath: string }
}

const SPARK = '▁▂▃▄▅▆▇█'
export function sparkline(values: number[]): string {
  const v = values.filter(x => Number.isFinite(x))
  if (v.length < 2) return ''
  const lo = Math.min(...v)
  const hi = Math.max(...v)
  return v.map(x => SPARK[hi === lo ? 0 : Math.round(((x - lo) / (hi - lo)) * (SPARK.length - 1))]).join('')
}

const factorText = (f: number) => (f >= 1.15 ? `×${f.toFixed(1)} slower than usual` : f <= 0.87 ? `×${(1 / f).toFixed(1)} faster than usual` : 'usual speed')

export function drawPane(T: UI, m: PaneModel): RenderElement {
  const { Box, Text } = T
  const out: RenderChildren[] = []
  const head = (key: string, text: string) => (
    <Text key={key} bold>
      {out.length > 0 ? '\n' : ''}
      {text}
    </Text>
  )
  const line = (key: string, text: string, dim = true) => (
    <Text key={key} dimColor={dim} wrap="truncate-end">
      {text}
    </Text>
  )

  const p = m.plan
  if (!p || p.steps.length === 0) {
    out.push(line('noplan', m.isWorking ? `${m.noPlan}.` : 'No plan for the last task. One shows when Claude works through several steps.'))
  } else {
    out.push(head('plan-h', [`Plan ${p.done}/${p.steps.length}`, `${fmtMin(m.workMin)} of work`, m.timeLeft, m.range, m.reportAge].filter(Boolean).join('  ·  ')))
    p.steps.forEach((s, i) => {
      const began = i === 0 ? p.startedAt : p.doneAt[i - 1] ?? p.startedAt
      out.push(
        i < p.done ? (
          <Text key={`s${i}`} dimColor wrap="truncate-end">
            ✓ {s}  {i < (p.baseDone ?? 0) ? 'before the plan' : fmtDur((p.doneAt[i] ?? m.now) - began)}
          </Text>
        ) : i === p.done && m.isWorking ? (
          <Text key={`s${i}`} bold wrap="truncate-end">
            ▶ {s}  <Text dimColor>{fmtDur(m.now - began)} so far</Text>
          </Text>
        ) : (
          <Text key={`s${i}`} wrap="truncate-end">
            ○ {s}
          </Text>
        ),
      )
    })
    if (m.estimate) out.push(line('est', m.estimate))
  }

  out.push(head('t-h', 'Timing'))
  if (m.split) {
    out.push(line('t-split', `model ${fmtMin(m.split.modelMin)}  ·  local commands ${fmtMin(m.split.localMin)}  ·  other ${fmtMin(m.split.otherMin)}  (waiting on you left out)`))
  }
  out.push(line('t-speed', `this machine: ${factorText(m.speed.machine)}  ·  Claude's replies: ${factorText(m.speed.api)}`))
  for (const c of m.commands.slice(0, 6)) out.push(line(`cmd-${c.label}`, `${c.label}: usually ${fmtDur(c.usualMs)} here (${plural(c.runs, 'run')})`))

  if (m.agents.length > 0) {
    out.push(head('ag-h', `Agents  ·  ${m.agents.filter(a => a.status === 'running').length} running`))
    for (const a of m.agents) {
      const color = a.status === 'running' ? 'claude' : a.status === 'done' ? 'success' : 'error'
      const glyph = a.status === 'running' ? '● ' : a.status === 'done' ? '✓ ' : '✗ '
      const facts = [a.type, a.model && `${a.model}${a.effort ? ` ${a.effort}` : ''}`, fmtDur(a.elapsedMs), a.step, plural(a.tools, 'tool')]
      if (a.tokens > 0) facts.push(`${fmtK(a.tokens)} tokens${a.window > 0 ? ` (${Math.round((a.tokens / a.window) * 100)}%)` : ''}`)
      if (a.costUsd > 0) facts.push(`$${a.costUsd.toFixed(2)}`)
      out.push(
        <Text key={`ag-${a.id}`} wrap="truncate-end">
          <Text color={color}>{glyph}</Text>
          <Text bold>{a.label}</Text>
          <Text dimColor> {facts.filter(Boolean).join(' · ')}</Text>
          <Text color="claude">{a.trend.length > 1 ? ` ${sparkline(a.trend)}` : ''}</Text>
        </Text>,
      )
      if (a.summary && a.summary !== a.label) out.push(line(`ag-sum-${a.id}`, `   ${clip(a.summary, 200)}`))
      if (a.actions.length > 0) out.push(line(`ag-act-${a.id}`, `   ${a.actions.slice(-3).join('  →  ')}`))
    }
  }

  if (m.session) {
    out.push(head('h-h', 'Session'))
    out.push(line('h-chat', `chat ${fmtK(m.session.tokens)} tokens  ·  ${m.session.cache}${m.session.costUsd > 0 ? `  ·  $${m.session.costUsd.toFixed(2)} so far (list price)` : ''}`, false))
    if (m.session.misses) out.push(line('h-miss', `last cache miss: ${m.session.misses}`))
    for (const x of m.limits) {
      out.push(
        <Text key={`lim-${x.text}`} wrap="truncate-end">
          {x.text}
          {x.warn ? <Text color="warning">  ·  {x.warn}</Text> : ''}
        </Text>,
      )
    }
  }

  // What workbar had to switch off, and where its log is: only shown when there is something to say.
  const ab = m.about
  if (ab.issues.length > 0) {
    out.push(head('w-h', 'workbar'))
    for (const [i, text] of ab.issues.entries()) {
      out.push(
        <Text key={`w-i-${i}`} color="warning" wrap="wrap">
          {text}
        </Text>,
      )
    }
    if (ab.version) out.push(line('w-v', ab.version))
    if (ab.logPath) out.push(line('w-log', `log: ${ab.logPath}`))
  } else if (ab.version) {
    out.push(line('w-v', `${out.length > 0 ? '\n' : ''}${ab.version}${ab.logPath ? `  ·  log: ${ab.logPath}` : ''}`))
  }
  return <Box flexDirection="column">{out}</Box>
}

export const clockAt = (now: number, minutes: number | null) => (minutes && minutes > 0 ? `≈${hhmm(new Date(now + minutes * 60000))}` : '')
