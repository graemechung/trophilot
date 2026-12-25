# Trophilot

Build an OpenCode plugin for quota-, time- and policy-aware model and agent
selection, with explicit session handoff.

## Knowledge

- Establish the intended behavior, constraints and acceptance checks before
  substantive work. Conversation or private notes are enough. No task document
  or routine review ceremony is required.
- Keep plans, review notes, raw evidence and acceptance reports private. Verify
  repository scratch paths are untracked and ignored before use. Never commit
  temporary records.
- Capture reusable lessons in safeguards and regression tests. Keep enduring
  contracts and acceptance limits beside the relevant public API,
  implementation or verification script. Explain consequential choices and
  rollback implications in commit messages when needed.

## Implementation and verification

- The task lead owns delegation, integration and final verification. Give
  specialists explicit file ownership and focused checks. Reconcile all writers
  and run final checks once on the settled tree.
- Implementers own focused tests and regressions for their changes. The same
  agent may write the implementation and its tests.
- Security, permission, trust, recovery, concurrency, migration and similarly
  high-risk changes require independent code review and independent adversarial
  acceptance derived from requirements and failure modes. Both must be performed
  by non-implementers; the same non-implementer may perform both. Rerunning the
  implementer's tests alone is insufficient.
- Independently review high-risk slices before committing. Defer only acceptance
  that requires the assembled candidate. Stop on failed checks, unresolved
  material findings or unavailable required review.
- Use independent technical advice for consequential design trade-offs or
  persistent failures, not as a routine gate.

## Git

- Only a task lead or implementer explicitly authorized to commit for the task may
  commit. Neither role nor Git access alone grants commit authority.
- Serialize index and commit operations. During concurrent work only the task
  lead may commit, and every implementation dispatch must explicitly instruct
  implementers not to commit. In a single-writer task, an authorized
  implementer may commit verified, independently explainable changes during
  implementation.
- Before every commit, reconcile current writers, review and verify the exact
  candidate and preserve unrelated changes. Stop on failed checks or when the
  ownership of a change is uncertain. Record the actual primary author, the
  actual committer and other substantive contributors; never invent identities
  or certifications. A checkpoint is not final acceptance.
- Integration and worktree removal require separate prior approval. Rewriting
  published or shared history requires explicit authorization.
- The main checkout is for coordination; implementation, dependency
  installation and builds take place in dedicated OpenCode-native worktrees.
- For snapshot migrations, review privacy and licensing. Keep commit messages
  focused on the resulting behavior; historical source inventories, provenance
  and authorship surveys are not required. Git identities describe the actual
  migration work only.

## Development and live safety

- Verify SDK contracts against package metadata and locked declarations, not the
  installed CLI. Verify Slim, Quota and DCP separately against their documented
  adapter baselines. Keep scheduling host-independent, explainable and
  reversible.
- Keep automated fixtures offline. Retain them for deterministic logic,
  regression and dangerous failures, and never call them live evidence.
- Never inspect credentials or unrelated session contents. Do not retain prompts
  or raw quota. Report unverified behavior separately.
- For host, config, plugin, session and model behavior, prefer bounded
  real-host acceptance through reviewed, reusable tooling when the safety
  gates in this section can be met. A separate sandbox is optional when an
  approved real-host plan satisfies the rollout, recovery and privacy gates.
- Before debugging a live OpenCode host, reviewing or authorizing a plugin,
  restarting or recovering a session, identify the exact target and artifact,
  verify the reviewed files and capabilities, and prepare a read-only plan
  first. Where `scripts/restart-core.ts` and `scripts/verify-host.ts` are
  present, follow their stricter gates; their absence never authorizes live
  execution.
- For Trophilot debugging on the approved local OpenCode desktop and service,
  the user's standing authorization covers necessary restarts and resuming
  the same session. Do not ask again within that scope. Verify the exact
  target, reviewed artifact, idle peers and independent recovery before each
  restart. Verify the session and plugin behavior afterwards. A failed or
  ambiguous attempt is not permission to retry automatically.
- Keep rollout and rollback approvals separate. Restart authority does not
  authorize configuration changes, new trust grants or interrupting others.
  Stop if the target identity, review evidence or recovery guarantees are
  unavailable, another session is active or state is unknown. No activity
  override. Where present, `scripts/restart.ts` is offline preview only.
