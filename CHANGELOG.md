# Changelog

## [0.8.1](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.8.0...v0.8.1) (2026-12-29)


### Bug Fixes

* respect the main UI's hidden-thinking label in the inspector ([#19](https://github.com/rbajaj1997/pi-session-subagents/issues/19)) ([e98f425](https://github.com/rbajaj1997/pi-session-subagents/commit/e98f425e66535fdff6287050feaf836820169272))

## [0.8.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.7.0...v0.8.0) (2026-12-27)


### Features

* stay off inside Orca and T3 Code ([#17](https://github.com/rbajaj1997/pi-session-subagents/issues/17)) ([3560fae](https://github.com/rbajaj1997/pi-session-subagents/commit/3560faea975ce645e26b4020cdb5668b19ec73ea))

## [0.7.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.6.0...v0.7.0) (2026-12-10)


### Features

* keep root OSC 7501 status working while subagents run ([#15](https://github.com/rbajaj1997/pi-session-subagents/issues/15)) ([4b55789](https://github.com/rbajaj1997/pi-session-subagents/commit/4b557895d2cd80fe5c6593e417faf561dfa30300))

## [0.6.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.5.0...v0.6.0) (2026-12-07)


### ⚠ BREAKING CHANGES

* OSC 7501 no longer keeps Pi’s root program status or progress in working while workers run; per-worker child records remain. The inspector no longer honors custom keybindings for scroll, close, or expand; fixed keys are Esc/q, t, arrows/jk, PgUp/PgDn, and Home/End. Worker extension slash commands are rejected when sent as steering to a running worker. Model queries now match all words in any order, with exact ID first and then shortest ID.

### Code Refactoring

* simplify extension internals ([b7598e6](https://github.com/rbajaj1997/pi-session-subagents/commit/b7598e68db390773ea3f0066223ebcaad4d79491))

## [0.5.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.4.0...v0.5.0) (2026-12-05)


### Features

* report running subagents via OSC 7501 program status and progress ([#10](https://github.com/rbajaj1997/pi-session-subagents/issues/10)) ([2fa8908](https://github.com/rbajaj1997/pi-session-subagents/commit/2fa8908583cd360bce577e3fde5314458662afad))

## [0.4.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.3.0...v0.4.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* Replaced list_subagents, inspect_subagent, message_subagent, await_subagents, and stop_subagent with manage_subagents. Both spawn_subagent and manage_subagents are now active by default.

### Features

* expose spawn_subagent and manage_subagents by default with bundled skill ([6a2432b](https://github.com/rbajaj1997/pi-session-subagents/commit/6a2432bf0599dee4b6649d7a77ede978dfae3f45))

## [0.3.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.2.0...v0.3.0) (2026-11-28)


### Features

* show cumulative cost in the subagent inspector ([#6](https://github.com/rbajaj1997/pi-session-subagents/issues/6)) ([40f46ab](https://github.com/rbajaj1997/pi-session-subagents/commit/40f46abfb96218cd51caf50d53f2064a19b08c78))

## [0.2.0](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.1.1...v0.2.0) (2026-11-16)


### Features

* dismiss subagent inspector on outside click ([#4](https://github.com/rbajaj1997/pi-session-subagents/issues/4)) ([c917e49](https://github.com/rbajaj1997/pi-session-subagents/commit/c917e49180cd190ead3f0e7b39fa37e3f7f8a6cc))

## [0.1.1](https://github.com/rbajaj1997/pi-session-subagents/compare/v0.1.0...v0.1.1) (2026-11-15)


### Bug Fixes

* require Node.js 24 ([#2](https://github.com/rbajaj1997/pi-session-subagents/issues/2)) ([b2d8749](https://github.com/rbajaj1997/pi-session-subagents/commit/b2d8749eeadafac621834c0fc18b1ce05fca744a))

## [0.1.0] - 2026-11-15

Initial release.

- Create session-scoped workers with their own conversations. A worker can start idle without a model call, run a task, and take follow-up tasks in the same context.
- Start, steer, inspect, wait for, and stop workers through six tools: `spawn_subagent`, `list_subagents`, `inspect_subagent`, `message_subagent`, `await_subagents`, and `stop_subagent`.
- Choose each worker's name, model, thinking level, tools, and working directory. The model and thinking level default to the parent's. Tools must be a subset of the parent's active tools. A model query that matches nothing fails the spawn. A working directory other than the parent's loads project resources only with a saved trust decision.
- Set an optional deadline per task with `timeoutMs`. `await_subagents` can wait for named workers and stop waiting after a timeout.
- Turn the tools on and off with `/subagents on|off`. `/subagents <request>` turns them on and sends the request.
- Deliver success and failure reports to the parent with the first 12,000 characters of the result. Read longer results in pages with `inspect_subagent`. A report cleared by Escape in the TUI is sent once with the parent's next turn, without starting one.
- Save each worker's conversation under `~/.pi/agent/subagent-sessions/`. Reports and `inspect_subagent` show the path for `pi --session <path>`.
- Show a live worker widget and a read-only inspector built from Pi's own message and tool components. In fullscreen mode, clicking a worker in the widget opens its inspector.
- Give each worker its own model runtime, so its extension providers are registered before its model is chosen and do not affect other workers. Workers load configured extensions, plus Pi's codemode, tool search, and MCP extensions when their tools need them. Worker extensions receive `session_shutdown` when the worker is removed.
- Keep the parent's system prompt unchanged as workers start and finish, so the prompt cache stays valid.
