# Trophilot

Trophilot is an experimental [OpenCode](https://opencode.ai) V2 plugin for
quota-, time- and policy-aware model and agent selection, with explicit
session handoff.

## Status

Experimental and not production-ready. The legacy controls select a
**named Slim preset for future children of one session** from a version 2
policy or an [opt-in version 3 team policy](#version-3-team-policy).
The [additional backend controls](#tree-controls-and-configuration) can
edit configuration, launch sessions, switch models and steer running sessions.
The [Rune panel](#optional-rune-panel) is optional; server controls work
without it.

## Preset policy

Legacy setup reads `$XDG_CONFIG_HOME/trophilot/trophilot.jsonc` (default
`~/.config/trophilot/trophilot.jsonc`) once, not from the project or plugin
options. Use an absolute config root. Both directories and the regular,
single-link file must be user-owned, not symlinks and not group/world writable.
This trusts the host environment, ancestors and same-user processes. The file
must be UTF-8, at most 64 KiB. Missing, unreadable or invalid policy disables
all writes; there is no repair, watch or last-good cache.

### Version 2 policy

```jsonc
{
  "version": 2,
  "auto": false, // default; an explicit per-session override takes precedence
  "presets": {
    // Always defined. deep is pinned; its Slim preset and other roles are yours.
    "default": {
      "slim": "base",
      "roles": { "deep": { "model": "zhipuai-coding-plan/glm-5.4", "variant": "max" } }
    },
    // Optional. Selected only by a rule that matches, never as the fallback.
    "gpt-led": {
      "slim": "fast",
      "roles": {
        "deep": { "model": "openai/gpt-5.2", "variant": "high" },
        "coordinator": { "model": "openai/gpt-5.2", "variant": "high" }
      }
    }
  },
  "maxAgeMs": 300000,
  "rules": [
    {
      "preset": "gpt-led",
      "time": { "timeZone": "Asia/Shanghai", "days": [1, 2, 3, 4, 5], "start": 540, "end": 1020 },
      "quota": { "providerId": "openai", "rowId": "openai.week", "minPercentRemaining": 20 }
    }
  ],
  "fallback": "default" // the only allowed value; may be omitted
}
```

Version 1 is invalid and is not migrated. Version 2 names the **logical
preset** `default` and,
optionally, `gpt-led`. Each defined preset maps to one Slim preset by name
and declares the exact critical team it must produce.

- `default` must exist. Its `deep` role must be exactly
  `zhipuai-coding-plan/glm-5.4` at variant `max`. Its Slim preset and its
  other roles are configurable. It is the only fallback.
- `gpt-led` is optional. Its `deep` model ID must start with `gpt-`, and its
  Slim preset must differ from `default`'s. A rule may target it only when
  it is defined, and only a rule that matches ever selects it.

`slim` values are Slim preset names from your peer, not model references.
`roles` maps role names to `{model, variant}`, with `provider/model`
references, and must include `deep`; a preset has at most 16 roles. A rule
needs `time`, `quota` or both; conditions within it are ANDed and the first
matching rule wins. The example selects `gpt-led` on weekdays from 09:00
inclusive to 17:00 exclusive in Asia/Shanghai with at least 20% remaining.
A known nonmatch uses `default`; unknown quota still holds, as below.
`fallback` must be `default`
and applies **only** to known nonmatches. Unknown fields, duplicate keys and
unsupported versions invalidate the whole file.

JSONC allows comments and trailing commas. Numbers must be unsigned integer
literals. `rules` holds 0–64 entries. Names and IDs use 1–128 ASCII letters,
digits, `.`, `_`, `:` or `-`, start with a letter or digit and exclude
prototype keys. `rowId` must start with `providerId` followed by `.` and a
nonempty suffix. `minPercentRemaining` is inclusive (0–100); `maxAgeMs` is
1–86,400,000 and defaults to five minutes.

#### Time windows

`timeZone` names an IANA zone such as `Asia/Shanghai` or `UTC`. `start`
(0–1439) and `end` (0–1440, and not equal to `start`) are local minutes in
that zone; a window is
inclusive at `start` and exclusive at `end`. A supplied `days` list is
nonempty, has no duplicates and uses ISO numbers (Monday = 1). An overnight
window belongs to its starting day. Minutes that daylight saving time skips
never match; minutes it repeats match at both instants. A zone the runtime
cannot recognize invalidates the whole file, so a misspelled zone disables
writes instead of silently using another clock.

If any rule references quota, every referenced row must be usable, even for
fallback. `maxAgeMs` defaults to five minutes. Unknown, stale, ambiguous or
failed observations hold the current binding. The Quota 6.6.0 adapter calls
`slkiser.opencode-quota.snapshot` only, not refresh. This may trigger the
peer's own polling. There is no atomic snapshot across peers. Slim 3.0.9
(`oh-my-opencode-slim.session-preset.v1`) is read before applying and again
independently to confirm a write. A failed or mismatched readback is not
success; a timed-out write may still have reached the peer. No rollback is
attempted.

### Version 3 team policy

This is an opt-in alternative, not an upgrade performed at startup.
The Rune panel supports both versions; the version 2 host verifier does not
verify a version 3 deployment.
No control accepts policy edits or writes the file. Reverting to a reviewed
version 2 file requires reloading the plugin and does not undo existing Slim
bindings or clear session Auto overrides.

The [offline example](tests/team.test.ts) uses `version: 3`, `auto: false`,
`timeZone: "Asia/Shanghai"` and `maxAgeMs: 300000`. Auto is off by default,
not imported from another plugin or version 2. Only a version 3 session
override takes precedence. Each of `default`, `opencode-go` and `zhipu` maps to the
same-named Slim preset and specifies exact primary `{model, variant}` pairs
for `deep`, `designer` and `fixer`. Fallback models are not proof. The
session's native model (including Astra) is unchanged.

Up to 16 ordered rules have distinct `id`s, an `enabled` flag, a `when`
condition and a `then` action (`select` with a preset, or `observe`).
Conditions have IDs unique within the rule and nest at most four levels
using `all`, `any` (one to eight children) and `not`. The example uses:

1. `r2`: select `default` if OpenAI `week` **and** `five_hour` each have
   at least 15 percentage points more remaining than an even spend would leave.
2. `r1`: select `opencode-go` if Zhipu `five_hour` has at most 20% left.
3. `midday-no-normal-task`: observe on weekdays from 12:00 to 14:00
   with no triggering ordinary task.
4. `peak-alternate`: select `opencode-go` on weekdays from 14:00 to 18:00
   if the Zhipu five-hour window is confirmed inactive, active but not
   resetting by 19:00 today, or in an unknown state with 100% remaining.

Ranges exclude the end. A reset through 19:00:59 on the same Shanghai date
counts as on time; a later date does not. Manual controls and timers carry
no ordinary task. Prompt and task hooks leave that fact unknown rather than
reading content. Confirmed inactivity can be supplied only to the pure
evaluator; the adapter never infers it. A fresh row without a reset can
establish an unknown window state. Missing or expired rows cannot.

Quota conditions use the exact provider and period in a fresh, validated
snapshot. Duplicate providers, provider-level failures, ambiguous exclusions
or mixed labelled and unlabelled candidates make the provider unknown.
Unlabelled rows otherwise form one account. In `@slkiser/opencode-quota@6.6.0`,
windows for which upstream reports no quota have no row. A reported zero
usage can still produce a row. Only accounts reporting a period count for it.
Structured row exclusions distinguish dropped or expired candidates from
missing rows: a drop, invalid percentage or loss of freshness makes that
account unknown for that period, even if another candidate survives.

Within each account and period, use the whole row with least remaining
percentage, breaking ties by row ID. Pacing requires agreement on window
dates within that account and uses the provider start or, when absent,
the reset minus exactly five hours or seven days. Accounts can have
staggered windows. `remaining` and `pacing-surplus` each use the maximum
known account value. With no known value the result is unknown; if some
reporting accounts lack a usable value, a comparison must agree at both
ends of `[best, 100]` to be definite. `window-state` and `reset-by` require
unanimous true or unanimous false across reporting accounts. Each leaf is
independent: `all(week >= X, five_hour >= Y)` can use different accounts
for the two periods.

Disabled rules are skipped. A definite false settles `all`, a definite true
settles `any`, and `not` preserves unknown. The first true rule wins;
`observe` stops without writing. Correlated status includes `evidence.team`
with the winner, unknown rule and node IDs, task state and policy authorization.
An earlier unknown allows a later recommendation in this proof but **never**
a write, even after a delay. Only if every enabled rule is false can
`fallback: {type: "select", preset: "zhipu"}` in the example apply.
Authorization alone is not eligibility: snapshot failures, session and Slim
checks still gate writes. Status and apply recheck the rule identity and
authorization, not just the target name.

### Automatic evaluation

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
plugin RPC methods, not native SDK methods. Supplying an optional `requestID`
(1–64 ASCII letters, digits or hyphens) asks for `sessionID` and `requestID`
in the reply. Only correlated `status` also returns the parsed `policy`
(`null` for invalid configuration) and an `evidence` snapshot. This exposes
preset names, role requirements and configured provider/row IDs to trusted
clients, not to the model-facing tool. Correlation does not authenticate
callers or deduplicate requests.
The host must restrict write RPCs and commands. A session ID, request ID,
operation UUID or revision is not proof of caller identity.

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
override persists, under `trophilot.v1.auto.<sessionID>` for version 2 and
`trophilot.v3.auto.<sessionID>` for version 3. Neither reads or changes the
other's override. Reverting restores the version 2 setting, which may be on.
Policy validity still gates writes after a reload.

### What counts as proof

Every control here selects a **named Slim preset for future children of one
session**. Nothing switches the current session's own model or a running
child.

- **The current model and the future-child team are separate facts.**
  `evidence.model` is the session's own model as the host reports it.
  `evidence.slim` and `evidence.roles` concern only what future children
  would inherit. Neither implies the other, and no control here changes the
  first.
- **A name alone proves nothing.** A binding proves a target only when Slim
  reports the mapped preset name **and** every critical role of that preset
  with its exact model and variant. The role list is the target's whole team.
- **An apply is confirmed twice.** Slim is read before applying, the write
  receipt must itself prove the team, and an independent read must prove it
  again.
- **No unbound child is ever written.** A child session with no Slim binding
  holds with `child unbound`. A child bound to a preset the policy does not
  map holds with `child bound`. A child bound to any mapped name without
  that preset's exact team — or any session bound to the target's mapped
  name without its exact team — fails with `evidence mismatch`. A session
  whose parent ID is unusable holds with `invalid session`. In each case
  `preview`, `applyOnce` and automatic evaluation send no write. A child
  bound to the other mapped preset *with* its exact team is proved, so it
  may switch to the target.
- **Slim reports; the host dispatches.** A verified result is what Slim
  reports for future children. Trophilot cannot guarantee which model the
  host actually starts them with.

`evidence.apply` says whether apply is offered for the session: `eligible`,
or blocked as `invalid`, `unbound child`, `child bound`,
`evidence mismatch`, `no target`, `stale` or `unavailable`. `stale` means the
decision could have moved between reads. While a setting change is pending,
no binding or target is reported and apply is blocked as `stale`.

## Optional Rune panel

On an approved Rune host with both the window plugin and matching server
plugin enabled, open a session and choose **Trophilot** from the **+** panel
launcher or the narrow window's **More** menu.

1. Focus the panel or choose **Refresh** to read effective auto mode, recent
   decisions, the read-only policy and its evidence. This is a snapshot, not
   a live feed.
2. **Preview** evaluates the policy without changing the binding. **Apply
   once** evaluates again, even with auto off, so its choice may differ.
   Only future children of the routed session are affected.
3. **Auto on** and **Auto off** save a session override, not a policy edit.
   Off does not restore an earlier binding. There is no handoff control.

The panel adds no authority. It declares only the `server-rpc` capability and
calls only the existing `trophilot.v1` methods `status`, `preview`,
`applyOnce` and `auto`, each with a fresh `requestID`, for the routed session
only. It stores nothing of its own and reaches no handoff, storage or peer
API. Every reply passes the shipped validator before any of it is shown: an
exact field set, matching session and request IDs, a version 2 or 3 policy
on status, and evidence and decisions consistent with that policy. Version 2
rule zones are checked with the window's own `Intl`. Version 3 status must
carry `evidence.team` (null only when no proof was produced). The panel
checks the rule, ordered unknowns, manual task state, authorization and
target or hold together. It does not read quota or run the server clock.
A recommendation after an unknown rule is not an Apply target.

The panel checks the active session, directory and server against the
window route. Navigation and closing discard panel state, not dispatched
writes. It offers exactly the gestures a verified status permits: apply is
withheld whenever evidence says it is not eligible, and nothing but refresh
is offered until a status is verified. A stale version 3 reading also
withholds both Auto settings. A team write requires a matching latest
decision in the reply and fresh status under the same policy. Apply also
requires the fresh target, binding and all three critical roles to agree;
the server can choose differently from the earlier preview. If a write
could not be confirmed, the panel says **unconfirmed**; refresh and check
the outcome before retrying. Missing services, unsupported contracts and
unverifiable replies do not authorize writes. Trust the exact window code
and target server before granting `server-rpc`: this capability is not a
per-method sandbox.

## Tree controls and configuration

The same `trophilot.v1` registration also serves the following backend
methods. These are not extra model tools or additional Rune permissions.

- `capabilities`, `indicator`, `panelSnapshot`, `sessionTree`, `editorRead`,
  `modelCatalog`, `dryRun`, `history`, `turnEvents`, `backupSnapshot` and
  `launchOptions` are reads. Dry runs do not save drafts or apply decisions.
- `rootAuto`, `sessionPolicySet`, `rootApplyOnce`, `presetApply`,
  `presetSave` (apply now unless `applyNow: false`), `presetDuplicate`,
  `presetDelete`, `rulesSave`, `orchestratorSave`, `settingsSave`,
  `backupRestore` and `launchPreset` change settings, files or sessions.
- `handoffStart`, `quickHandoff`, `operationStatus`, `operationCancel` and
  `operationReconcile` manage model changes. Quick handoff targets the
  routed child only. Select other nodes with current server-issued keys.

Stock OpenCode 2.6.6 provides no authenticated RPC caller. Access to the
local plugin/server-rpc channel grants **configuration, launch, switch and
steer authority**. Do not expose it to untrusted callers. An embedding host
can inject `authorizeMutation` to narrow access; refusal or failure denies
the request. Scope checks walk parents and verify membership, project and
directory; they do not authenticate the user. Use the returned revisions
and a UUIDv4 operation ID for writes. Reuse the ID only for the same request.
Check reconciliation outcomes separately from persistence: a successful
save need not mean a peer reloaded or a running session migrated.

### Dual-file updates

Version 2 remains readable but requires explicit migration before new
writes. Saving version 3 backs it up and upgrades to version 4, containing
`presets`, `team`, `orchestrator` and `settings`. Legacy controls retain
their setup snapshot; reload after changes to refresh a representable
legacy policy. JSONC edits preserve unrelated fields and comments outside
replaced values. The editor resolves Slim 3.0.9 flat presets and inherited
`extends`/`agents` overrides, checking pinned primaries against Slim. A role's
`model` is a string with optional sibling `variant` or an ordered array of
up to eight `{ id, variant? }` entries. Slim's binding is for future children
only. Its readback reports runtime primaries, not fallback chains or the
configuration-only `observer`. Existing chains do not block primary checks.
A save that changes a fallback tail or leaves a removed role in readback
holds migration with `SLIM_RELOAD_UNCONFIRMED`. During this plugin lifetime,
refreshing or reapplying cannot clear an unattested fallback edit: a later
primary change must be confirmed. A child migration also requires positive
readback of that specific role, even for a configured `observer`.

Both files must already exist. The Slim path is
`$XDG_CONFIG_HOME/opencode/oh-my-opencode-slim.json` (default config
root `~/.config`). A final Slim symlink must resolve inside the approved
roots (default home), to a user-owned, single-link, non-world-writable
regular file up to 512 KiB. The writer checks ancestors, rejects duplicate
and unsafe keys, locks targets in deterministic order and rechecks bytes,
link and file identity. Owner-only backup files under `trophilot/.backups`
contain **both full configurations**; protect them like the originals.
RPC lists metadata only. Restore verifies integrity, target and current
revisions, and creates another backup.

The writer syncs private same-directory staging files, renames the resolved
Slim target first when changed (retaining the symlink and mode), then
Trophilot, syncs directories and reads back. These are two atomic renames,
not a single atomic transaction. If the second rename fails, compensation
requires the exact committed Slim revision. On `RECOVERY_REQUIRED`, stop
writes and independently verify both files and the backup identified by
`trophilot/.dual-recovery` before manual recovery. Do not blindly remove
markers or stale locks. Cooperating locks do not exclude unrelated editors,
hostile same-user changes or filesystem rollback.

### Cooperative step handoff (Option B)

An enabled orchestrator evaluates rules on observed root creation, activity
and idle. `new-only` requires observed pre-execution creation;
`idle-and-new` also allows idle switches; `active-handoff` additionally
arms busy sessions. A locked session holds migration. An earlier unknown
condition makes a later winner advisory only. Child migration requires a
verified parent and matching agent/role without conflicting observed
metadata, never the child's own Slim binding.

This is **not a kernel pause or compare-and-swap**. Events and tool hooks
track execution, inbox identifiers and in-flight calls without retaining
prompt text or tool data. Cold or lost inbox evidence, pending input,
multiple tools and ambiguous execution block active handoff. One tracked
tool must settle before `experimental.step`. The adapter rechecks the
boundary, switches with readback, and sends one fixed `steer` continuation
(optionally asking for a short summary, not invoking a compactor). Only a
matching observed execution confirms adoption. Idle switches never wake
the session. Host state can still change between observation and dispatch.

The session fence is shared with the legacy coordinator in one process.
Plugin storage journals intent and results but provides no distributed
CAS. Cancel before dispatch only. Reconciliation after restart does not
resend a switch or continuation. Treat uncertain effects as requiring
independent inspection, not permission to retry with a fresh ID.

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

## Package and compatibility

The package exports the Bun-built server plugin and the separate
`./gui-experimental` manifest (`gui/plugin.toml`). Rune loads `gui/init.ts`
and its local TypeScript modules directly. Rune provides `@opencode/plugin`
and `@opencode/ui` in the window; no npm UI dependency, GUI build or legacy
Electron entry is needed.

The [experimental GUI](https://opencode.ai/docs/build/plugins/gui/) targets
contract `1.22` from locked `@opencode/plugin` 2.6.6, whose manifest schema
the window is checked against. The window also accepts a host that reports
`1.23`, without relying on APIs beyond `1.22`; that pairing is unverified
here. This is not a live compatibility claim.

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
and Rune Desktop behavior remain unverified. Start with a read-only plan
identifying the exact host, reviewed artifact, permissions, privacy limits
and recovery path. Require separate approval for rollout, restart and
rollback. Stop on other active sessions or unknown state. A server check
does not authorize or verify Rune.

With the locked dependencies installed, run `bun test`, `bun run typecheck`,
`bun run build`, then `bun run verify:pack` for a synthetic consumer check.
The pack check compares exact archive entries and GUI source checksums, then
runs the packed server plugin against a synthetic host and Slim peer with a
version 2 policy. It never starts or reaches a real host.
`bun test tests/rune.test.ts` drives the shipped window, controller and
validator over a copied JSON wire to the registered server handlers, with a
synthetic Slim peer: both policy versions, team holds and changed readbacks,
the version 2 default's pinned GLM
team bound to an arbitrary Slim name, zero writes for unbound, unmapped or
incompletely proved children and for invalid policies, decisions that move
before or during an apply, replies altered in transit, and time rules read
in their own zone, daylight saving time included. It does not test Rune's
loader, rendering, permissions or transport.
`bun check -p gui` checks the window against the locked declarations, not
the installed CLI.

## License

[MIT](LICENSE)
