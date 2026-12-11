export type Plan = {
  steps: string[]
  estimateMin: number // latest estimate for the whole task
  firstEstimateMin: number // the first one, which calibration compares against
  done: number
  startedAt: number
  doneAt: number[] // wall-clock time each step finished
  doneActive: number[] // minutes of work (waiting on you left out) when each step finished
  waitMs: number // time spent waiting on you since the plan started
  carried?: boolean // brought over from your previous message and not updated by Claude since
  sampled?: boolean // already counted towards calibration
  baseDone?: number // steps already finished when the plan arrived: no time on its clock
  estActive?: number // minutes of work when the latest estimate was given (it counts from then)
  estDone?: number // steps done when the latest estimate was given
  modelMs?: number // time spent on model requests since the plan started
  localMs?: number // time spent running local commands (Bash, PowerShell) since the plan started
}

// A local command running now, with how long it usually takes here (0: not known yet).
export type Running = { label: string; startedAt: number; usualMs: number } | null

export type LastRun = {
  seconds: number
  estimateMin: number | null
  steps: number
  done: number
  tools: number
  localMs?: number // local commands in that run
  durationMs?: number // the turn's duration as Claude Code reported it, to find its line
}

export type Live = {
  isWorking: boolean
  startedAt: number
  tools: number
  lastAction: string
  plan: Plan | null
  waitingSince: number // waiting on you since then (a question, an approval, a dialog); 0 when not
  lastRun: LastRun | null
  carryPlan?: boolean // the plan was unfinished when the last turn ended: the next message continues it
  endedAt?: number // when the last turn ended
  nudged?: boolean // Claude was asked for a plan in this turn
  reportedAt?: number // when Claude last reported progress
  staleFrom?: number // tool calls counted at that report, or at the last reminder to send one
  staleNudges?: number // reminders to report progress in this turn
  running?: Running
}

// A short line the band keeps for a while: what just happened, or why an action did not run.
export type Notice = { text: string; tone: 'info' | 'warning'; until: number } | null

// The main conversation's prompt cache, as Claude Code reports it.
export type Cache = {
  isWarm: boolean
  expiresAt: number // 0: nothing cached
  ttl: '5m' | '1h'
  recacheTokens: number // what the next request caches again if it is cold (0: not known)
  missCauses: string[] // the likely causes of the latest miss
} | null

export type Health = {
  tokens: number
  prompts: number
  lastResponseAt: number
  firstPrompt: string
  recentPrompts: string[]
  allowedUntilTokens: number
  isHandingOff: boolean
  isCompacting: boolean
  limits: { kind: string; pct: number; resetsAt: string }[]
  paceBases: { kind: string; resetsAt: string; pct: number; at: number }[]
  costUsd: number
  cache?: Cache
  compactStartedAt?: number // a compaction is running since then
  compactedAt?: number // when this chat was last compacted
  compactedFrom?: number // its size just before; readings near it until the next reply are stale
  compactedTo?: number // its size just after (0: not reported)
  promptsAtCompact?: number // messages sent before that compaction
  messagesAtReply?: number // transcript rows after the last reply, counted while the chat is big (0: not counted)
  lastRowAtReply?: string // id of the last transcript row then, to notice a compaction between replies
}

// A part of workbar that has switched itself off, or something it needs that is missing, in plain words.
export type Issue = { part: string; text: string; at: number }

// What workbar knows about the Claude Code it runs in, and what it had to switch off.
export type Guard = {
  version: string // Claude Code's version ('' until read)
  isTooOld: boolean // older than workbar needs: holding messages is paused
  issues: Issue[]
  logPath: string // workbar's own problem log ('' when Claude Code gave no data folder)
}

export type Hold = { text: string; reason: string; isNewTask: boolean } | null

export type ChromeIssue = { message: string } | null

// Several failed tool calls in a row in the main conversation: Claude may be going in circles.
export type Stuck = { tool: string; count: number } | null

// A subagent, from spawn to its last answer. Claude Code's own agent list is the record of which are
// still running; this adds what workbar sees of each: tools used, the latest action, its plan.
export type AgentRun = {
  id: string
  label: string
  type: string
  startedAt: number
  endedAt: number
  tools: number
  lastAction: string
  actions?: string[] // the last few actions, newest last
  status: 'running' | 'done' | 'stopped'
  plan: { steps: number; done: number; current?: string } | null
}

// How fast this machine and the API run now against their usual (1: usual; 1.7: 1.7 times slower).
export type Speed = { machine: number; api: number; machineAt: number }

declare module 'claude-code' {
  interface PluginState {
    workbar: {
      live: Live
      health: Health
      hold: Hold
      tick: number
      chrome: ChromeIssue
      stuck: Stuck
      agents: AgentRun[]
      asking: string | null
      notice: Notice
      offered: boolean | null // whether Claude is offered the progress tool in this chat (null: not known yet)
      speed: Speed
      guard: Guard
    }
  }
}
