---
name: subagents
description: Read when the user asks to delegate work using subagents; simple follow-ups do not require it.
---

# Session subagents

Use `spawn_subagent` to create a worker in the current Pi session and `manage_subagents` to list, inspect, message, wait on, or stop existing workers. Workers have their own isolated context windows and cannot spawn nested subagents.

Only spawn workers when the user asks to delegate work or create workers. Do not use `spawn_subagent` as a probe or test; use `manage_subagents` to interact with existing workers.

## Write self-contained assignments

Subagents do not share conversation history or hidden reasoning with the parent or with each other. Include the goal, relevant file paths, constraints, and expected output format in the task.

```json
{
  "name": "auth-scout",
  "task": "Inspect src/auth/ and summarize how access tokens are issued and refreshed. List key file paths and functions.",
  "model": "haiku",
  "thinking": "low",
  "tools": ["read", "grep", "find", "ls"],
  "timeoutMs": 300000
}
```

### Worker options

- `name`: Brief label (defaults to `worker`, `worker-2`, ...). Set this when the user asks for a specific role or name.
- `task`: Initial prompt. Omit or leave blank to create an idle worker without making a model call.
- `model`: Fuzzy name or `provider/id`. Defaults to the parent's model.
- `thinking`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Defaults to the parent's level.
- `tools`: Subset of the parent's active tools. Use `["read", "grep", "find", "ls"]` for read-only exploration.
- `cwd`: Working directory, absolute or relative to the parent's `cwd`.
- `timeoutMs`: Deadline in milliseconds for the initial task. On expiry the run aborts and reports an error, while the worker stays available for follow-ups.

Workers discover configured credentials, providers, and extensions independently. Check `Enabled tools`, `Missing requested tools`, and `Warning` lines in the spawn result before relying on a capability or project resource in another directory.

## Create idle workers

When the user asks to keep workers ready or on standby, omit `task`. Do not assign a readiness-acknowledgment task.

```json
{
  "name": "reviewer",
  "model": "haiku"
}
```

Start an idle worker later using `manage_subagents` with `action: "message"`.

## Follow up and steer

`manage_subagents` takes a `request` object whose `action` selects the operation.

```json
{
  "request": {
    "action": "message",
    "name": "auth-scout",
    "message": "Examine the token-refresh error handling in more detail.",
    "timeoutMs": 180000
  }
}
```

- On an idle or completed worker, `message` starts a new turn in that worker's existing conversation.
- On a running worker, `message` steers the current run (`timeoutMs` is ignored when steering).
- For unrelated work that needs a clean context, spawn a separate worker instead of reusing an existing one.

## Automatic reports vs waiting

Completion reports arrive on their own and wake you when you are idle. While workers run, end your turn instead of waiting so the user can keep talking to you.

Use `action: "wait"` only when you cannot answer without the workers' results now, or when the user asks you to wait. User messages are held until `wait` returns.

```json
{
  "request": {
    "action": "wait",
    "names": ["auth-scout", "reviewer"],
    "timeoutMs": 60000
  }
}
```

Omit `names` to wait for all running workers. If `timeoutMs` expires, `wait` returns the workers still running and leaves them running.

## Inspect and page long results

Completion reports include the first 12,000 characters of the result. When a report sets `truncated: true`, read the next page with `action: "inspect"`, passing `includeResult: true`, the report's `runId`, and `resultOffset: nextResultOffset`.

```json
{
  "request": {
    "action": "inspect",
    "name": "auth-scout",
    "includeResult": true,
    "runId": 7,
    "resultOffset": 11999
  }
}
```

Always pass the exact `nextResultOffset` value from the report or previous page.

Pass `runId` so you never accidentally read output from a later assignment. To inspect recent conversation lines instead, pass `tailLines` (up to 50KB). Omit both to read status, capabilities, and the session file path.

## List and stop workers

List all active workers in the session:

```json
{
  "request": {
    "action": "list"
  }
}
```

Stop a worker and remove it from the roster when it is no longer needed:

```json
{
  "request": {
    "action": "stop",
    "name": "auth-scout"
  }
}
```
