# Trophilot

Trophilot is an experimental [OpenCode](https://opencode.ai) V2 plugin for
quota-, time- and policy-aware model and agent selection, with explicit
session handoff.

## Status

Experimental and not production-ready. The default server plugin selects a
**named Slim preset for future children of one session**. It never switches
the current session or a running child, starts a handoff, compresses context,
or changes peer configuration. It does not discover, convert or remove any
previous plugin's files, controls or state. No GUI is included.

## Preset policy

Setup reads `$XDG_CONFIG_HOME/trophilot/trophilot.jsonc` (default
`~/.config/trophilot/trophilot.jsonc`) once, not from the project or plugin
options. Use an absolute config root. Both directories and the regular,
single-link file must be user-owned, not symlinks and not group/world writable.
This trusts the host environment, ancestors and same-user processes. The file
must be UTF-8, at most 64 KiB. Missing, unreadable or invalid policy disables
all writes; there is no repair, watch or last-good cache.

```jsonc
{
  "version": 1,
  "auto": false, // default; an explicit per-session override takes precedence
  "allowedPresets": ["fast", "base"],
  "maxAgeMs": 300000,
  "rules": [
    {
      "preset": "fast",
      "time": { "timeZone": "UTC", "days": [1, 2, 3, 4, 5], "start": 540, "end": 1020 },
      "quota": { "providerId": "openai", "rowId": "openai.week", "minPercentRemaining": 20 }
    }
  ],
  "fallback": "base"
}
```

Use IDs and preset names from your peers, not model references. The example
selects `fast` on weekdays from 09:00 inclusive to 17:00 exclusive UTC with
at least 20% remaining. Windows use local minutes and optional ISO start days
(Monday = 1); an overnight window belongs to its starting day. Each rule
requires time, quota or both; conditions within it are ANDed. First matching
rule wins. `fallback` is optional and applies **only** to known nonmatches.
Every target must be allowed. Unknown fields, duplicate keys and unsupported
versions invalidate the whole file.

JSONC allows comments and trailing commas. Numbers must be unsigned integer
literals. `allowedPresets` (unique) and `rules` each contain 1–64 entries.
Names and IDs use 1–128 ASCII letters, digits, `.`, `_`, `:` or `-`, start
with a letter or digit and exclude prototype keys. `rowId` must start with
`providerId` followed by `.` and a nonempty suffix. `minPercentRemaining`
is inclusive (0–100); `maxAgeMs` is 1–86,400,000. `timeZone` names a zone
understood by the runtime. `start` is 0–1439, `end` is 0–1440 and they must
differ. A supplied `days` list is nonempty and contains no duplicates.

If any rule references quota, every referenced row must be usable, even for
fallback. `maxAgeMs` defaults to five minutes. Unknown, stale, ambiguous or
failed observations hold the current binding. The Quota 6.6.0 adapter calls
`slkiser.opencode-quota.snapshot` only, not refresh. This may trigger the
peer's own polling. There is no atomic snapshot across peers. Slim 3.0.9
(`oh-my-opencode-slim.session-preset.v1`) is read before applying and again
independently to confirm a write. A failed or mismatched readback is not
success; a timed-out write may still have reached the peer. No rollback is
attempted.

The prompt hook and `task`/`subagent` before-execution hook use the event's
session ID, never prompt text or task arguments. Enabled sessions are checked
at minute boundaries, so time windows need no prompt to advance and quota
changes are observed by polling rather than a nonexistent change event.
Timers are best effort, not real-time deadlines. A transient polling failure
holds writes and retries at the next boundary. Up to 64 session entries
are tracked per runtime; eviction stops polling until new activity. Loading
the plugin does not enumerate or resume sessions. Concurrent triggers for
one session share a single evaluation opportunity. A decision is checked
again against the clock and freshness before apply. Coordination is local
to this plugin instance, not a distributed lock across hosts or reloads.

## Controls and trust

The package exports `trophilotRpc` (`trophilot.v1`) for trusted host clients:
`status`, `preview` and `applyOnce` take `{sessionID}`, and `auto` takes
`{sessionID, enabled}`. Session IDs are limited to 256 characters. These are
plugin RPC methods, not native SDK methods.
Treat access to write RPCs and command execution as authority to change a
future-child binding. The host must restrict that access; a session ID is
not proof of caller identity.

- `trophilot_control` exposes only status and preview in the invoking session.
  Preview evaluates policy without persisting anything or applying a preset.
- `/trophilot-auto-on` and `/trophilot-auto-off` persist the session override
  in plugin storage. Disabling stops polling and cancels pending evaluation;
  it cannot retract a dispatched write or undo a binding. Off during an
  outstanding setting change queues a disable behind it and reports a hold,
  not durable success. Check status and retry if persistence failed.
- `/trophilot-apply-once` evaluates the same policy even when automatic mode
  is off, without changing the override. No control accepts a target preset.
  The command callback has no result channel. It rejects on failure or hold;
  consult status for outcomes.

`enabled` describes effective automatic mode. `decision` reports the current
operation; `recent` contains up to ten in-memory outcomes, newest first,
with timestamps, result, reason and optional preset. No raw quota, prompt,
credential, host error or session content is recorded. Only the boolean
override persists, under `trophilot.v1.auto.<sessionID>`. Policy validity
and the current allowlist still gate writes after a reload.

## Explicit child handoff

`trophilot/handoff` is a separate, opt-in backend for a **direct child**.
It never changes a preset, starts a new child, interrupts a session or
automatically resumes work on startup. The default plugin does not install it.

1. Assign one stable private directory and a unique UUIDv4 `storeID` to the
   host. Keep the ID independently of the directory. With all earlier writers
   stopped and confirmed exited, pass `{ directory, storeID, handover:
   { previousWriterExited: true, previousWriterPid } }` as `store`. Omit the
   PID only when unknown. Run `await provisionHandoffStore(store)` **once**
   in the new, empty, owner-only directory. Never provision during recovery.
2. On each load after verified writer handover, call
   `await setupHandoff(ctx, { store, resolveCaller, observation, correlatedSwitch })`.
   Keep the returned handle and `await handle.dispose()` on unload. Disposal
   fences old callbacks but cannot retract dispatched writes or prove a
   process has exited. Use exactly one installation and store for the host.
3. The `trophilot_handoff` tool uses the invoking session. The
   `trophilot-handoff.v1` RPC requires a trusted **per-call** `resolveCaller`.
   An SDK signal alone proves no identity. `observation` must independently
   establish activity, pending inbox, fixed message receipts and correlated
   assistant execution. Do not install without these capabilities. OpenCode
   plugin 2.6.6 does not supply all of them.

Call `begin` with a fresh opaque `operationID`, `childID`, exact `model`
(`providerID`, `id`, optional `variant`) and `pause: true` to coordinate a
busy child. Use nonblank identifiers of at most 256 characters, without
control characters or private content. Keep the operation ID across restarts;
every other action takes just that ID. Repeating the same begin reads state.
Only one open operation per child is allowed.

- A busy child receives one cooperative pause. `verify` checks for idle and
  empty inbox. `commit` checks again, switches and reads back the exact model.
  Only a paused child gets a fixed-ID continuation; an idle child switches
  silently (`adopted`). A resumed child gets no new subagent job.
- On failure, cancellation or restart, read `status` first. `confirm` only
  reconciles: a matching enqueue receipt advances a pending notice; it is
  **not** execution. `confirmed` requires a later assistant execution bound
  to this operation, child, exact target and, for a continuation, message ID.
  Never replace an uncertain intent with a new operation or resend a notice.
- A pending SDK switch stays locked even if the target model matches.
  Optional `correlatedSwitch` must dispatch the actual switch with its unique
  attempt ID, resolve only on terminal application and provide independently
  durable `applied` receipts for that exact attempt, operation, child and
  target. Only such proof plus fresh parent and model readback lets `confirm`
  recover a lost switch acknowledgment. From `switched`, an explicit
  `commit` can then continue without repeating the switch.
- `abandon` does not undo a switch or recall messages. It cannot release a
  pending write or an accepted continuation awaiting execution. If the child
  was paused it may still be waiting. Missing proof can require manual
  intervention; there is no automatic rollback or repair.

The journal records identifiers, target, phases and execution boundaries,
not prompt bodies, quota or raw errors. Preserve its tombstones. Stop on
loss, corruption, residue, backup uncertainty or the 1 MiB storage limit;
never restore stale state over a possibly executed operation. This assumes
a stable trusted filesystem and host, no external rollback or concurrent
session controller, and trustworthy observations. Journal compare-and-swap
elects one sender; it cannot make host checks and writes atomic, guarantee
power-loss recovery or prove exactly-once model execution.

## Planned architecture

One package, written in TypeScript on
[`@opencode/plugin`](https://opencode.ai/docs/build/plugins/):

- **Backend**: the server-side plugin (hooks, scheduling, model switching and
  session handoff) plus typed RPC definitions.
- **Optional Rune Desktop GUI**: a `gui/plugin.toml` manifest and TS/TSX
  components built from `ui.*` nodes with `@opencode/ui`. It is not a React or
  Electron app. Rune Desktop strips TypeScript types and lowers JSX itself and
  loads the `gui` folder directly, so no separate compile step is needed, and
  the legacy Electron `.cjs` entry from `@opencode/plugin/gui` no longer loads.
- **Tooling**: Bun is the project's choice for development, tests and backend
  builds. OpenCode supports JavaScript and TypeScript plugins; the Rune GUI
  does not require Bun.

The GUI API is experimental. The current official contract is version `1.22`
([GUI docs](https://opencode.ai/docs/build/plugins/gui/)).

## Development configuration

The tracked `.opencode` configuration standardizes the location of
OpenCode-native worktrees and grants named optional implementation skills
through the Slim plugin. A grant installs nothing and confers no commit
authority: a missing skill is reported and must not be auto-installed.
Dependency installation and builds happen in dedicated development
worktrees, not in the main checkout.

## Verification and live behavior

Offline checks are intended to cover deterministic logic, regressions and
dangerous failure paths. They do not establish live compatibility. Real-host
and Rune Desktop behavior remain unverified and require a separately reviewed
and explicitly approved plan with recovery and privacy controls.

With the locked dependencies installed, run `bun test`, `bun run typecheck`,
`bun run build`, then `bun run verify:pack` for a synthetic consumer check.
The integration contract is `@opencode/plugin` 2.6.6, not the installed CLI.

## License

[MIT](LICENSE)
