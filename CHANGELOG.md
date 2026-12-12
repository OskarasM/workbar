# Changelog

## Unreleased

- Fix: a chat started with `/clear`, `/branch` or `/resume` while a background agent kept Claude busy was never marked busy in its activity file. workbar now checks every 5 seconds what Claude Code says the session is doing and which chat it is in, so the new chat is marked and renewed, and the old one is closed.

## 0.6.0 (2026-12-11)

Part of Claude Code itself, a bar that never gets stuck, and time left that knows how fast your machine is today. Needs Claude Code 2.1.341.

- Native look: no frame of its own, indented under Claude Code's own lines. In the terminal the plan is one light line (the step, a thin bar, % done, time left) with every step named below it; the desktop app draws Claude Code's own progress bar. The current step is in Claude's colour, not bold. The status line no longer repeats the plan while the band and spinner show it, the spinner line names the step Claude is on ("Step 3/7: Fix the band…"), each subagent's row in Claude Code's agent list gains its step and tool count, and the line that closes a turn ("Baked for 4m 12s") adds how the plan went. Between tasks the band shows only when there is something to do.
- Never stuck: whether Claude is working, waiting on you or idle now comes from Claude Code itself (`session.state` and the band's own `isWorking`), and agents are checked against Claude Code's agent list. A reload, an interrupted run or a missed event can no longer leave the band hidden behind an old question, a turn showing as running, or an agent "running" for ever.
- Fix: a changed plan sent without `done` kept the old plan's count (a new 7-step plan showed step 5). It now keeps only the finished steps the new list still names.
- Time left allows for speed: model time and local commands (tests, builds) are counted apart. A short benchmark at the start of a turn spots a machine running slower than usual (a battery-saver power plan reads about ×1.7), and Claude's reply pace is compared with its usual per model; the estimate stretches only the part each one affects, and the band says when either runs slow. No speed tests or network calls.
- Known commands: a test or build run of 10 s or more is remembered per project (`npm test`, `cargo build`), so while one runs the band says "usually ~2m 10s here" and the time left never undercuts it.
- Calibration now learns at usual speed (`calib3`, seeded from `calib2`), so a slow day doesn't skew later estimates. `/workbar` shows a likely range beside the time left.
- The prompt cache countdown and cold-cache hold use what Claude Code reports (`promptCache`), not a guess from your plan type. `/workbar` names the likely cause of the last cache miss.
- `/workbar` shows much more per agent: model and effort, tokens and share of its window, cost, last actions and a token trend, plus the run's split between model time, local commands and other work.
- Alerts: an approval alerts after 10 s unanswered (not at once), from Claude Code's own waiting state, which also works where an organization manages Claude Code. Activity markers follow that state too, so a background agent still running keeps the marker on busy.
- Fix: after a `/compact`, a message could still be held as if the chat were its old size (found after 35 manual compactions in past chats, sometimes on the very first message). Claude Code did not always report the compaction to workbar. Before holding a message workbar now checks the transcript itself (far fewer rows, or only a summary, means it was compacted), and between replies it notices a compaction from the transcript's newest row. When the transcript can't be read, nothing is held. Compactions are now logged, to find the cause.
- Stays safe as Claude Code changes: it reads Claude Code's version at start. On a newer one than tested everything runs; on one older than 2.1.341 it says so plainly and pauses only the message hold. Each part (band, spinner, agent rows, turn recap, pane, message hold, activity files, tracking) fails on its own: a part that fails 5 times within 10 minutes switches off for that session with one plain line, and the rest keeps running. A failing hook never blocks a message.
- A short problem log (`workbar.log` in the data folder Claude Code keeps for workbar; the path is in `/workbar`), also written to Claude Code's debug log.
- Activity markers: `waiting` while Claude needs you (so a sleep script need not wait for an approval nobody can give), the time renewed every minute while busy (so a file left by a killed session reads as stale), and a plain line when the activity folder is missing, rechecked every 5 minutes. The file format is in the README (Settings).
- CI also runs weekly against the newest Claude Code release.
- A compaction Claude Code makes by itself (including its idle compaction of big chats) is named as its own.
- Removed, now that Claude Code does it: the usage-limit Log in button, the shared limit file and the pause before each request (Claude Code has its own usage-limit menu and continues by itself after a reset); the todo and task-list fallback (current models no longer have those tools); the band's own subagent rows (they live in Claude Code's agent list now).
- Code split into `register.tsx` (hooks), `ui.tsx` (drawing), `timing.ts` (estimates and speed), `guard.ts` (version and switch-off rules) and `lib.ts` (formatting and layout), with 70 tests.

## 0.5.0 (2026-10-19)

A bar that keeps up, honest time left again, and one usage limit for every chat.

- Fix: time left ran short since 0.4.0. Plans that arrive a few tool calls in (as the 0.4.0 reminder makes common) came with steps already done, and those counted as finished in no time, so the pace looked several times faster than it was. They now count as done before the plan, for the time left and for calibration. Calibration starts afresh (`calib2`), as the old samples carry that error.
- A new estimate counts from when it is given, not from the start of the plan, and the estimate weighs as one finished step against the real pace (was half), since early steps are often the quick ones.
- A step that runs over now extends the time left instead of counting down to "under 1m" and staying there.
- The bar keeps up: when Claude has made 6 tool calls over 90 s since its last report, one ~30-token note reminds it to report finished steps (at most 3 per message), and the band marks an old report ("report 4m old"). The tool's instructions now say the last step needs no report, and a run that ends one step short counts as finished instead of carrying into your next message.
- Usage limit, every chat: the chat that hits the limit tells the others through a small file in your Claude config folder. Every open chat shows Log in within 5 s; a chat mid-task pauses before its next request with Continue, Log in here or Stop, and carries on by itself after a login. A login in any chat, or Continue, clears it for all. Pausing saves no tokens (the prompt cache belongs to the account); it saves a half-done step and typing "continue".
- Fix: Claude Code's "Context limit reached" no longer reads as a usage limit.
- Fix: the activity marker is named after the session, so a reload of the mod no longer leaves a file stuck on "busy" (which kept PowerSwitch-style sleep scripts waiting), and a session writes "idle" when it ends.
- `/clear` now resets all of workbar's per-chat state.
- Removed: the files-changed row and its tracking. Claude Code already shows each edit, and it saves a file check on every edit.
- Fix: the full-detail pane opens with `/workbar` (was `/tasks`). Claude Code ships its own `/tasks`, so workbar's never registered and the pane had no command.
- README rewritten: what workbar does for you, at a glance, with the details further down.

## 0.4.0 (2026-10-16)

The band never goes quiet without saying why, and compaction is told plainly.

- While Claude works the band always shows: the plan, or one line saying why there is none (thinking, a quick task that needs none, no plan from Claude yet, plans turned off, or the progress tool not loaded, with the fix). The status line says the same. A new chat in `always` mode shows the band from the start.
- Plan reminder: Claude skipped the plan on almost every task of 4-10 tool calls (1 in 38 over two days). A message that runs past 3 tool calls with no plan now gets one ~35-token note asking for one, at most once per message. Quick answers are untouched.
- Every step is named: the full step list now comes before finished agents, step names shorten before the list folds, and the one-line fallback names the current step and as many of the next ones as fit, instead of a row of marks.
- An unfinished plan carries into your next message ("continue", an answer to Claude's question), with the time between messages left out of its estimate. A different plan replaces it; one Claude leaves untouched is dropped after that message.
- Claude's newer task list (TaskCreate, TaskUpdate) drives the bar too, like its todo list.
- Fix: after a compaction the band kept the old chat size, held the next message as "chat is 360k" and offered Compact again, which then failed with "Not enough messages to compact". The compaction's result is now the size until the next reply.
- A running compaction (the button, `/compact` or automatic) shows in the band and status line with its time, its result stays in the band for a few minutes, and a compaction that is skipped or fails says why in plain words. Compact is not offered while one runs, or right after one with nothing new to compact.
- README: which Claude Code apps draw the band, and how a collapsed band comes back.

## 0.3.0 (2026-10-16)

Smaller, cheaper, and ready for the desktop app.

- Settings trimmed from 11 to 7. Phone alerts (ntfy), the cache-lifetime setting and the alert-time setting are gone; amber and red are one "warn at" size (red at twice it). The cache lifetime is detected.
- The new-task check runs a free local word check first and calls Haiku only for a message that shares almost no words with your recent ones, with a ~150-token note at low effort. Still off by default.
- Alerts use Claude Code's own notifications first; the Windows toast only stands in where Claude Code can only ring the bell. No double pop-ups in the desktop app.
- Time on permission prompts no longer counts towards estimates, like questions and plan approval already did.
- Fix: **Log in** now appears when you hit a usage limit. It used to wait for a usage window to read 100%, which a turn ending on a grace allowance never showed; it now follows Claude Code's own "Usage limit reached" notice (and a usage-limit API error), and clears once you log in or the next turn starts.
- The band is tested on the desktop surface as well as the terminal.
- README: why workbar exists and what it holds to.

## 0.2.0 (2026-10-16)

First public release.

- The band always fits on screen: a fixed row budget (a third of the terminal, 12 rows at most), one line per row, and the least important rows give way first. Fixes the band scrolling or breaking the terminal's redraw with several subagents or in plan mode.
- The band steps aside while Claude shows a question or a plan for approval.
- Many subagents collapse into a summary row.
- Estimates: calibration can now scale Claude's estimates down to 0.15x (was 0.5x), time waiting on your answers no longer counts, and the real pace of finished steps takes over sooner. The tool asks Claude for its own working time, not a person's.
- Lower token cost: the progress instructions live only in the tool description (no extra system-prompt section), and the mid-task note is shorter. The new-task check is off by default.
- Progress from Claude's own todo list when it reports no plan; a zero-token mode that relies on it.
- Loop warning after three failed tool calls in a row.
- Usage windows show when they would run out at the current pace.
- Settings in `/config`: band mode, thresholds, cache lifetime, alerts, phone alerts through ntfy, activity marker folder.
- Works beyond Windows: paths, home folder and alerts follow the platform.
- `/tasks` shows agents, files, session cost and limits, and how estimates are scaled.

## 0.1.0

Private version: progress bar, chat health, Compact and Hand off, message hold, subagent rows, files changed, Windows alerts, Chrome reconnect help.
