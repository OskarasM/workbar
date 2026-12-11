<div align="center">

# workbar

**See how far along Claude Code is, when it will really be done, and what it needs from you.**

A small mod for Claude Code that draws inside Claude Code's own spinner, agent list and progress bar. It costs close to zero tokens.

[![checks](https://github.com/OskarasM/workbar/actions/workflows/ci.yml/badge.svg)](https://github.com/OskarasM/workbar/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/OskarasM/workbar)](https://github.com/OskarasM/workbar/releases)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Claude Code 2.1.341+](https://img.shields.io/badge/Claude%20Code-2.1.341%2B-d97757)

</div>

```
✻ Step 3/5: Fix the band… (2m 10s · ↓ 4.1k tokens)

  Step 3 of 5 ━━━━━━────────── 40% · ~4m left · ≈15:32
  ✓ Read code   ✓ Find cause   ▶ Fix the band   ○ Tests   ○ Publish
  ⎿ npm test · 45s · usually ~2m 10s
```

```
/plugin install workbar --marketplace OskarasM/workbar
```

## Why you'd want it

Claude Code does the work well, but it tells you little about the session around the work. You end up guessing:

- **"Is it nearly done, or should I go make coffee?"** workbar shows the plan, each step as it finishes, and a time left that learns how fast Claude really works, not how long a person would take. It knows when your machine is running slow today (a battery-saver power plan), how long your test run usually takes, and when Claude's replies are slower than usual.
- **"Why has it gone quiet?"** The status line says what it is waiting on: an agent, a question, your approval. Each subagent's row in Claude Code's agent list shows its step and tools. You get a desktop alert when Claude needs you, or when a long run finishes, so you can step away.
- **"Why is this chat getting slow and expensive?"** A gauge shows how big the chat is and when the prompt cache goes cold. When it is worth acting, one button compacts the chat or hands the work to a fresh one.

It does all this from what Claude Code already knows, so your bill barely notices it.

## What it looks like

**While Claude works:** Claude Code's spinner names the current step, and above the prompt, indented under Claude Code's own lines, sits one light progress line (the desktop app draws its own progress bar) with time left and a finish time, every step by name, and the command running now with how long it usually takes. Subagents get their step and tool count in Claude Code's agent list. The turn's closing line adds how the plan went (`Baked for 4m 12s · 5/5 steps · estimated 6m · commands 2m 10s`).

**Between tasks:** nothing, unless an action is worth taking.

```
chat 312k ━━━━━━━━━━  cache ✓ 41m  5h 72% full ≈16:10
▲ Long chat: every message re-reads all 312k, and focus drops.
[ ★ Hand off ] new task   [ Compact ] same task
```

★ marks the action that fits. Hand off writes a summary, starts a fresh chat and puts the summary in the prompt box. Compact shrinks the chat in place.

## Features

| | What you get |
|---|---|
| **Progress bar** | A light one-line bar in the terminal (Claude Code's own bar in the desktop app) with steps, % done, time left and a finish time for any task of more than a few steps, and the current step in the spinner. When Claude's last report is a few minutes old, the bar says so ("report 4m old") rather than pretending. An unfinished plan carries into your next message. |
| **Honest estimates** | Models guess how long a *person* would take, about 3x too long in the author's own history. workbar learns from your finished tasks how long Claude really takes (median of the last 20), leaves out time spent waiting on you, and blends in the real pace as steps finish. |
| **Speed-aware** | Model time and local commands are counted apart. A short benchmark spots a machine running slower than usual, Claude's reply pace is compared with its usual, and only the part each affects is stretched. Test and build runs are remembered per project, so the bar knows `npm test` usually takes 2 minutes here. |
| **Never stuck, never blank** | Whether Claude is working, waiting or idle comes from Claude Code itself, so a reload or an interrupted run never leaves the bar stuck. With no progress bar showing, the band says why: thinking, a quick task, no plan yet, or the progress tool not loaded (with the fix). |
| **Subagents** | Each agent's row in Claude Code's agent list shows its step and tools. `/workbar` adds model, effort, tokens, cost, recent actions and a token trend for each. |
| **Chat health** | Chat size, the prompt cache as Claude Code reports it (with the cause of the last miss), and usage windows past 50% with the time they fill at this pace. |
| **Compact or Hand off** | One press, when the chat is big or the cache has gone cold. A running compaction shows its time, and one that cannot run says why. |
| **Message hold** | A message into a huge or cold chat is held once with those two options. Press Enter again to send it anyway. Before holding, workbar checks the chat itself, so a compaction Claude Code did not report never blocks you. |
| **Alerts** | A pop-up when an approval has waited 10 s, a question has waited 15 s, or a run of 2 minutes or more finishes. |
| **Loop warning** | Three failed tool calls in a row warn you that Claude may be going in circles. |
| **Chrome reconnect** | When the Claude in Chrome extension drops, workbar shows how to reconnect and tells Claude to wait instead of giving up on the browser step. |
| **Status line** | What needs you right now (a question, a held message, a big or cold chat) in Claude Code's status line. Progress shows there too when the band is off. |
| **Stays safe as Claude Code changes** | Runs on Claude Code versions newer than tested. A part that keeps failing switches itself off for that session, alone, with one plain line saying so; the rest keeps running. Problems go to a short log (path in `/workbar`). |

Two commands: `/workbar` opens a pane with everything in full (every step with its time, a likely range, where the time went, machine and API speed, known commands, every agent in detail, the session's cost, cache and limits). `/handoff` writes a handoff and starts a fresh chat with it.

## Costs almost nothing

workbar reads what Claude Code already reports. It never calls a model on its own, unless you press a button or turn on the optional new-task check.

| Part | Cost |
|---|---|
| The `progress` tool | About 180 tokens of description and schema. They sit in the cached tool list, so after the first request they're read at a tenth of the price. |
| Progress reports | A few dozen output tokens each, sent alongside a tool call Claude was making anyway, so no extra round trips. Roughly 200 tokens for a typical task, and none for a quick answer. |
| Plan reminder | Once a message has taken more than 3 tool calls with no plan, one note of about 40 tokens asks for one. At most once per message. |
| Progress reminder | When the plan falls behind (6 tool calls and 90 s with no report), one note of about 40 tokens. At most 3 per message. |
| A message typed mid-task | About 30 tokens asking Claude to update the plan. |
| Everything else | Drawn locally. No model calls. |
| New-task check (off by default) | A free local word check first. Only a message that shares almost no words with your recent ones goes to Haiku, as a note of about 150 tokens. |
| Hand off (only when you press it) | One question over the transcript, at the cached price while the cache is warm. |

**Want zero?** Turn off **Ask Claude for a progress plan**. Nothing at all is added to your requests; there is then no progress bar, and everything else still works.

## Install

Needs Claude Code 2.1.341 or newer. Tested on 2.1.341.

| Where | How |
|---|---|
| In a Claude Code session | `/plugin install workbar --marketplace OskarasM/workbar` |
| From a shell | `claude plugin install workbar --marketplace OskarasM/workbar` |
| Desktop app | Click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `OskarasM/workbar`, then **Add plugin**. |

To update: `claude plugin marketplace update workbar`, then `claude plugin update workbar`. To remove: `claude plugin uninstall workbar`.

## Settings

All in `/config` under **workbar**.

| Setting | Default | |
|---|---|---|
| Band above the prompt | `auto` | `auto` shows the plan while Claude works, and between tasks only when there is something to do; the chat size lives in the status line. `always` also keeps a one-line chat summary up between tasks. `off` uses the status line only, and leaves the spinner as Claude Code draws it. |
| Ask Claude for a progress plan | on | Off: zero tokens, and no progress bar. |
| Hold a message into an oversized or cold chat | on | |
| Spot a new task in a long chat | off | See [Costs almost nothing](#costs-almost-nothing). |
| Chat size: warn at | 150k | Amber from here, red at twice this. |
| Desktop alerts | on | Claude Code's own notifications where it has them. On Windows Terminal, a Windows toast instead. |
| Activity marker folder | empty | Each session writes `busy <ms>`, `waiting <ms>` (Claude needs you) or `idle <ms>` to `<folder>/<session id>.txt` as Claude Code reports the session, for your own scripts: sleep the machine when Claude is done, light a lamp, and so on. Busy includes a background agent still running, and its time is renewed every minute, so a file not renewed for a few minutes belongs to a session that has gone. If the folder is missing, workbar says so. |

The prompt cache figures come from Claude Code itself. Machine speed, reply pace and command times are kept in workbar's own store on this computer.

## Known limitations

- workbar needs Claude Code 2.1.341 or newer. On an older one it says so, pauses only the message hold, and runs the rest as far as that version allows.
- Only one mod can draw above the prompt at a time. In `auto` mode workbar steps aside when it has nothing to show, so other mods get their turn.
- The progress bar needs Claude to report a plan. Quick answers get none on purpose, and the band says so.
- The band shows in the terminal and the desktop app, and the spinner step in the terminal and VS Code. Elsewhere, `/workbar` and the status line still work.
- The machine factor comes from a short CPU benchmark: it tracks power plans and thermal throttling, not disk or network speed. Until about 5 readings exist it counts the machine as usual.
- Claude Code's `[-]` (or ctrl+x ctrl+a) collapses the band, and a mod can't tell. If the band seems gone, press `[-]` again.
- Used daily on Windows 11 with Windows Terminal, and tested on all three operating systems in CI. The `/workbar` pane in the desktop app, and day-to-day use on macOS and Linux, have had less real-world testing. Issues are welcome.

<details>
<summary><b>How the band stays on screen</b></summary>

<br>

The band shares the bottom of the terminal with the prompt and Claude Code's own dialogs. Anything taller than its room scrolls in a small window, and on the main (non-fullscreen) screen a tall bottom area breaks the redraw. So workbar fits a fixed budget: at most a third of the terminal's height and never more than 12 rows. Every line truncates rather than wraps.

The step list comes first, every step by name, with names shortened before anything folds. When room runs short, the actions stay and the details give way; last of all the step list folds into one line naming the current step and as many of the next ones as fit. While Claude shows a question or a plan for approval, the band steps aside completely and the status line says what is waiting.

</details>

## Compared with

| | workbar | [claude-hud](https://github.com/jarrodwatts/claude-hud) | [cache-tax](https://github.com/karanb192/cache-tax) |
|---|---|---|---|
| Plan progress and time left | yes, speed-aware | todos only | no |
| Subagent detail | in Claude Code's agent list | yes | no |
| Context and usage limits | yes, with pace | yes, very configurable | cache only |
| Acts for you (compact, hand off, hold) | yes | no | holds a cold send, keeps the cache warm |
| Alerts | yes | no | no |

They overlap. If you already use claude-hud's status line, set workbar's band to `auto` and they sit fine together. If you use cache-tax, turn off workbar's message hold so a cold send isn't held twice.

## Privacy

No network calls and no telemetry. The Haiku check runs only if you turn it on, and then on your own account.

## Development

```
claude plugin validate .
claude plugin test .
claude --plugin-dir .
```

CI runs the checks on Claude Code 2.1.341 on all three operating systems, and once a week against the newest Claude Code release, so a change that breaks workbar shows up as a failed run first.

The hooks module is `hooks/register.tsx`; what it draws is in `hooks/ui.tsx`, the estimates and speed factors in `hooks/timing.ts`, version checks and the switch-off rules in `hooks/guard.ts`, and formatting, layout and the topic check in `hooks/lib.ts`, with tests beside them. See [CHANGELOG.md](CHANGELOG.md) for what changed in each release.

## License

[MIT](LICENSE)
