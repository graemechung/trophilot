import type { Plugin } from "@opencode/plugin";
import { type createActivity } from "./activity";
import { cooperativeBoundary, type BoundaryPort } from "./boundary";
import { ReadFailure, readCatalog, revision } from "./catalog";
import { configStore, type ConfigPaths } from "./config-transaction";
import { editDocument, type Change } from "./config-document";
import { exclusive } from "./execution-fence";
import type { createHistory } from "./history";
import { fingerprint, operationJournal, type JournalRow } from "./operation-journal";
import { capabilities } from "./panel";
import type { EditorDocument, ModelRef, MutationResult, Phase6RpcMethods, PresetDefinition, Reason,
  Revisions, SessionPolicy, TreeNode, Trigger } from "./phase6-contract";
import { childTarget, dryRun, modelHold, requiresQuota } from "./routing";
import { bounded, reviewedTreeRevision, sessionTree } from "./session-tree";
import { applySlimPresetAndConfirm, createReloadTracker, loadedPreset, readSlimPreset, type SlimPresetState } from "./slim";
import { createHandoff } from "./step-handoff";
import { readQuotaSnapshot } from "./quota";

type Name = keyof Phase6RpcMethods;
type Input = Extract<Phase6RpcMethods[Name]["input"], { operationID: string }>;
type Resolved = Awaited<ReturnType<typeof sessionTree>>;
type Disk = ReturnType<ReturnType<typeof configStore>["read"]>;
export interface MutationAuthContext {
  method: Name | "applyOnce" | "auto"; sessionID?: string; operationID: string; requestID: string; signal: AbortSignal;
}
export interface Phase6Options {
  config?: ConfigPaths;
  boundary?: BoundaryPort;
  authorizeMutation?: (call: MutationAuthContext) => Promise<boolean> | boolean;
}
const policyKey = (id: string) => `trophilot.policy.${id}`;
const autoKey = (id: string) => `trophilot.v3.auto.${id}`;
const fail = (reason: Reason): never => { throw new ReadFailure(reason); };
const reason = (e: unknown): Reason => e instanceof ReadFailure ? e.code : "INTERNAL";
const models = (p: PresetDefinition) => Object.values(p.roles).flatMap(role => role.models);
export function proveRoles(resolved: Resolved, preset: PresetDefinition | undefined, index: ReturnType<typeof createActivity>) {
  for (const node of resolved.tree.nodes) {
    if (node.root) continue;
    const evidence = index.evidence(resolved.ids.get(node.nodeKey)!);
    node.role ??= evidence.agent ?? null;
    node.roleProven = !!(node.role && preset && Object.hasOwn(preset.roles, node.role) &&
      !evidence.toolConflict && [evidence.launchAgent, evidence.agent, evidence.toolAgent, evidence.stepAgent]
        .every(agent => !agent || agent === node.role));
  }
}
export function createReconciler(ctx: Plugin.Context, options: Phase6Options, index: ReturnType<typeof createActivity>,
  history: ReturnType<typeof createHistory>, now: () => number, lifetime: AbortSignal) {
  const store = options.config && configStore(options.config);
  const reload = createReloadTracker();
  const journal = operationJournal(ctx.storage);
  const handoff = createHandoff(options.boundary ?? cooperativeBoundary(ctx, index), journal);
  let creating = 0;
  const resolve = (id: string, signal: AbortSignal) => sessionTree(ctx, id, index.read, signal);
  function disk(revisions: Revisions) {
    if (!store) return;
    const value = store.read();
    revisions.trophilot = value.a.revision;
    revisions.slim = value.b.revision;
    revisions.generation = parseInt(value.a.revision.slice(0,12),16);
    return value;
  }
  function gates(value?: Disk) {
    const result = capabilities(ctx);
    if (!value || !ctx.storage?.get || !ctx.storage.set) return result;
    const yes = { available: true } as const;
    if (value.recovery || value.editor.migrationRequired) {
      result.configurationWrite = result.globalSettingsWrite = { available: false,
        reason: value.recovery ? "RECOVERY_REQUIRED" : "MIGRATION_REQUIRED" };
      return result;
    }
    result.globalSettingsWrite = yes;
    if (result.catalogRead.available) result.backups = yes;
    if (result.catalogRead.available) result.configurationWrite = yes;
    if (!result.treeRead.available || !result.catalogRead.available) return result;
    if (typeof ctx.rpc === "function") {
      result.presetBind = yes;
      if (typeof ctx.session.create === "function") result.launcher = yes;
    }
    if (options.boundary || !index.disconnected() && [ctx.event?.subscribe, ctx.session.switchModel, ctx.session.hook, ctx.tool?.hook]
        .every(fn => typeof fn === "function")) {
      result.idleSwitch = result.automaticRouting = yes;
      if (options.boundary || typeof ctx.session.prompt === "function") {
        result.stepHandoff = result.childHandoff = result.orchestratorHandoff = yes;
      }
    }
    return result;
  }
  async function policy(id: string): Promise<SessionPolicy> {
    const value = await ctx.storage.get(policyKey(id));
    if (value === undefined || value === "inherit") return "inherit";
    if (value === "locked") return value;
    return fail("CONFIG_INVALID");
  }
  async function unlocked(root: string, id: string) {
    if (await policy(root) === "locked" || (root !== id && await policy(id) === "locked")) fail("SESSION_LOCKED");
  }
  async function verified(id: string, root: string, signal: AbortSignal) {
    const tree = await resolve(id, signal);
    if (!tree.tree.complete) fail("TREE_INCOMPLETE");
    if (tree.tree.rootSessionID !== root) fail("TREE_CHANGED");
    return tree;
  }
  function checkDisk(snapshot: { a: { revision: string }; b: { revision: string } }) {
    const latest = store!.read();
    if (latest.recovery || latest.a.revision !== snapshot.a.revision || latest.b.revision !== snapshot.b.revision)
      fail("REVISION_CONFLICT");
  }
  async function bind(root: string, preset: PresetDefinition, snapshot: Disk, signal: AbortSignal, routed = root,
    checkBinding?: (before: SlimPresetState) => void, previous?: PresetDefinition) {
    const receipt = await applySlimPresetAndConfirm(ctx, { sessionID: root, presetName: preset.slim, signal },
      (step, send, before) => exclusive(root, "policy", async () => {
        await bounded(unlocked(root, routed), step);
        step.throwIfAborted();
        checkBinding?.(before);
        return bounded(send(), step);
      }));
    if (!receipt.ok) fail("SLIM_UNAVAILABLE");
    checkDisk(snapshot);
    if (!receipt.observed || !loadedPreset(receipt.observed, preset, { previous }) ||
        !reload.observe(preset, snapshot.b.revision, receipt.observed)) return fail("SLIM_RELOAD_UNCONFIRMED");
    return receipt.observed;
  }
  async function switchNode(tree: Resolved, node: TreeNode, snapshot: Disk, target: ModelRef, id: string,
    digest: string, trigger: Trigger, preset?: PresetDefinition, signal?: AbortSignal) {
    const session = tree.ids.get(node.nodeKey)!;
    const root = tree.tree.rootSessionID;
    const settings = snapshot.editor.settings;
    const gate = gates(snapshot);
    const revisions = { a: { revision: snapshot.a.revision }, b: { revision: snapshot.b.revision } };
    if (!options.boundary && index.disconnected()) fail("INBOX_UNKNOWN");
    if (!gate.idleSwitch.available || (!gate.stepHandoff.available && index.read(session) !== "idle")) fail("BOUNDARY_UNSUPPORTED");
    return handoff.start({
      id, digest, root, session, target, role: node.role, nodeKey: node.nodeKey, from: node.model,
      compression: settings.handoffCompression, timeout: settings.handoffTimeoutMs, signal,
      fresh: trigger === "created",
      activity: trigger === "manual" ? undefined : node.activity,
      async dispatch(signal, send) {
        await exclusive(root, "policy", async () => {
          await bounded(unlocked(root, session), signal);
          signal.throwIfAborted();
          await bounded(send(), signal);
        });
      },
      async validate(signal) {
        lifetime.throwIfAborted();
        await unlocked(root, session);
        if (trigger !== "manual" && ((await ctx.storage.get(autoKey(root))) ?? settings.autoDefault) !== true)
          fail("AUTO_DISABLED");
        const catalog = await readCatalog(ctx, signal);
        const hold = modelHold([target], catalog.rows);
        if (hold) fail(hold);
        const current = await verified(session, root, signal);
        const latest = current.tree.nodes.find(n => n.current)!;
        if (!node.root) {
          const read = await readSlimPreset(ctx, { sessionID: root, signal });
          if (!preset || !node.role || !read.ok || !loadedPreset(read.state, preset, { requiredRoles: [node.role] }))
            return fail("ROLE_UNPROVEN");
          if (reload.blocked(preset, snapshot.b.revision, read.state)) return fail("SLIM_RELOAD_UNCONFIRMED");
          proveRoles(current, preset, index);
          if (!latest.roleProven || latest.role !== node.role ||
            current.ids.get(latest.parentKey!) !== tree.ids.get(node.parentKey!)) fail("ROLE_UNPROVEN");
        }
        checkDisk(revisions);
        signal.throwIfAborted();
      },
      record(op, messageID) {
        if (!settings.historyEnabled || lifetime.aborted) return;
        const fields = { at: now(), role: op.role, from: op.from, to: target, preset: preset?.name ?? null, reason: op.reason };
        history.append(root, { ...fields, nodeKey: node.nodeKey, kind: "handoff", trigger, operationID: id, ruleID: null,
          result: op.executionVerified ? "confirmed" : op.phase === "adopted" ? "applied" : op.phase === "uncertain" ? "uncertain" : "held" },
          messageID ? { ...fields, eventID: id, messageID, kind: "handoff", confirmed: true } : undefined);
      },
    });
  }
  async function mutate(method: Name, input: Input, revisions: Revisions, signal: AbortSignal,
    effect: (state: "committed" | "uncertain" | "none") => void) {
    const { operationID: id, sessionID, requestID } = input;
    if (options.authorizeMutation) {
      let allowed;
      try { allowed = await options.authorizeMutation({ method, sessionID, requestID, operationID: id, signal }); }
      catch { return fail("CALLER_UNVERIFIED"); }
      if (allowed !== true) return fail("UNAUTHORIZED");
    }
    const manual = method === "handoffStart" || method === "quickHandoff";
    const lifecycle = method.startsWith("operation");
    if (!store) return fail(manual || lifecycle ? "BOUNDARY_UNSUPPORTED" : "HOST_UNSUPPORTED");
    const digest = fingerprint(method, input);
    return exclusive(id, "operation", async () => {
      const tree = sessionID ? await resolve(sessionID, signal) : undefined;
      if (tree && !tree.tree.complete) return fail("TREE_INCOMPLETE");
      const root = tree?.tree.rootSessionID ?? null;
      if (lifecycle && root) return handoff.status(root, id, method);
      const existing = await journal.read(id, digest);
      if (existing) {
        if (existing.root !== root) return fail("OPERATION_CONFLICT");
        if (!existing.result) { effect("uncertain"); return fail("OPERATION_CONFLICT"); }
        if ("phase" in existing.result && root) return handoff.status(root, id, "operationStatus");
        if (existing.intent !== "ack") { effect("uncertain"); return fail("OPERATION_CONFLICT"); }
        return existing.result;
      }
      if (!("expected" in input)) return fail("INVALID_INPUT");
      const { expected } = input;
      let value = disk(revisions)!;
      const priorPresets = value.editor.presets;
      if (value.recovery) return fail("RECOVERY_REQUIRED");
      if (value.editor.migrationRequired) return fail("MIGRATION_REQUIRED");
      if (expected.trophilot !== revisions.trophilot || expected.slim !== revisions.slim ||
          expected.generation !== revisions.generation) return fail("REVISION_CONFLICT");
      const observed = root ? await readSlimPreset(ctx, { sessionID: root, signal }) : undefined;
      const reviewed = observed?.ok ? observed.state : undefined;
      revisions.tree = tree ? reviewedTreeRevision(tree.revision, reviewed) : null;
      if (tree && revisions.tree !== expected.tree) return fail("TREE_CHANGED");
      const row: JournalRow = { id, digest, root, session: sessionID ?? null, intent: "policy", result: null };
      const intent = async (intent: JournalRow["intent"]) => {
        signal.throwIfAborted();
        await journal.write({ ...row, intent });
        signal.throwIfAborted();
        checkDisk(value);
        effect("uncertain");
      };
      const ack = async (result: NonNullable<JournalRow["result"]>) => {
        await journal.write({ ...row, intent: "ack", result });
        effect("committed");
        return result;
      };
      return exclusive(root ?? "global", "policy" in input ? "policy" : "root", async () => {
        const result: MutationResult = { operationID: id, persistence: "not-requested", reconciliation: "complete", outcomes: [] };
        if (root && ("enabled" in input || "policy" in input)) {
          const key = "enabled" in input ? autoKey(root) : policyKey(sessionID!);
          const setting = "enabled" in input ? input.enabled : input.policy;
          await verified(sessionID!, root, signal);
          await intent("policy");
          await ctx.storage.set(key, setting);
          if (await ctx.storage.get(key) !== setting) return fail("READBACK_MISMATCH");
          return ack({ ...result, persistence: "committed" });
        }
        const config = ["presetSave","presetDuplicate","presetDelete","rulesSave","settingsSave","orchestratorSave","backupRestore"].includes(method);
        const catalog = method === "settingsSave" ? undefined : await readCatalog(ctx, signal);
        if (catalog) {
          revisions.catalog = catalog.revision;
          if (expected.catalog && expected.catalog !== catalog.revision) return fail("CATALOG_CHANGED");
        }
        function available(refs: ModelRef[]) {
          const hold = refs.length && modelHold(refs, catalog?.rows);
          if (hold) fail(hold);
        }
        if (config) {
          const change = { method, input } as Change | { method: "backupRestore"; input: { backupID: string } };
          if (change.method !== "backupRestore" && catalog) {
            const next = editDocument(value.a.text, change, value.editor).doc;
            available(next.presets.flatMap(models));
            const rule = next.orchestrator;
            if (rule) available([...rule.rules.flatMap(r => r.then.type === "select" ? [r.then.model] : []),
              ...(rule.fallback ? [rule.fallback] : [])]);
          }
          if (root) await verified(sessionID!, root, signal);
          await intent("configuration");
          effect("none");
          value = store.commit(expected, change);
          effect("committed");
          reload.committed(priorPresets, value.editor.presets, value.b.revision);
          disk(revisions);
          result.persistence = "committed";
          if (!("preset" in input) || input.applyNow === false) return ack(result);
          await journal.write({ ...row, result, intent: "binding" });
        }
        const editor = value.editor;
        if ("presetName" in input) {
          const preset = editor.presets.find(p => p.name === input.presetName);
          if (!preset || !gates(value).launcher.available) return fail("NO_TARGET");
          available(models(preset));
          await intent("create");
          creating++;
          try {
            const launched = await ctx.session.create({}, { signal });
            const session = launched.id;
            await exclusive(session, "root", async () => {
              await verified(session, session, signal);
              row.session = session;
              // Bind before installing the requested initial lock. Never
              // overwrite a lock independently committed during launch.
              await intent("binding");
              await bind(session, preset, value, signal);
              await exclusive(session, "policy", async () => {
                await unlocked(session, session);
                await intent("policy");
                await ctx.storage.set(policyKey(session), input.mode ?? "inherit");
                if (await policy(session) !== (input.mode ?? "inherit")) fail("READBACK_MISMATCH");
              });
            });
            return ack({ operationID: id, sessionID: session, state: "verified", reason: null });
          } catch (e) {
            return ack({ operationID: id, sessionID: null, state: "unconfirmed", reason: reason(e) });
          } finally { creating--; }
        }
        if (!root || !tree || !sessionID) return fail("INVALID_INPUT");
        const target = "target" in input ? input.target : { kind: "current" };
        const selected = tree.tree.nodes.find(n => "nodeKey" in target ? n.nodeKey === target.nodeKey :
          target.kind === "root" ? n.root : n.current);
        if (!selected) return fail("TREE_CHANGED");
        if ("model" in input) {
          if (method === "quickHandoff" && selected.root) return fail("SCOPE_MISMATCH");
          available([input.model]);
          const preset = !selected.root && reviewed?.status === "bound"
            ? editor.presets.find(p => p.slim === reviewed.presetName) : undefined;
          signal.throwIfAborted();
          effect("uncertain");
          return switchNode(tree, selected, value, input.model, id, digest, "manual", preset, signal);
        }
        let name = "preset" in input ? input.preset.name : "name" in input ? input.name : null;
        if (method === "rootApplyOnce") {
          const evidence = requiresQuota(undefined, undefined, editor) ?
            await readQuotaSnapshot(ctx, { sessionID: root, signal, now, maxAgeMs: editor.settings.maxAgeMs }) : null;
          if (!reviewed) return fail("SLIM_UNAVAILABLE");
          tree.tree.nodes[0].binding = { status: reviewed.status, presetName: reviewed.presetName };
          proveRoles(tree, reviewed.status === "bound" ? editor.presets.find(p => p.slim === reviewed.presetName) : undefined, index);
          const decision = dryRun(editor, tree.tree, {}, now(), undefined, evidence?.ok ? evidence : undefined,
            false, reviewed, catalog?.rows, undefined, p => reload.blocked(p, value.b.revision, reviewed));
          if (!decision.authorized && decision.reason !== "UNCHANGED") return fail(decision.reason ?? "NO_TARGET");
          name = decision.targetPreset;
        }
        const preset = editor.presets.find(p => p.name === name);
        if (!preset) return fail("NO_TARGET");
        available(models(preset));
        let confirmed: SlimPresetState;
        const source = reviewed?.status === "bound" ? priorPresets.find(p => p.slim === reviewed.presetName) : undefined;
        try {
          await unlocked(root, sessionID);
          if ((await verified(sessionID, root, signal)).revision !== tree.revision) fail("TREE_CHANGED");
          await intent("binding");
          const previous = "preset" in input ? priorPresets.find(p => p.name === (input.previousName ?? input.preset.name)) : undefined;
          confirmed = await bind(root, preset, value, signal, sessionID, before => {
            // A save may already have reloaded the exact new mapping. It
            // must never change the reviewed source of launch evidence.
            const reloaded = method === "presetSave" && reviewed?.status === "bound" &&
              reviewed.presetName === preset.slim && loadedPreset(before, preset, { previous });
            if (!reloaded && reviewedTreeRevision(tree.revision, before) !== expected.tree) fail("TREE_CHANGED");
          }, previous);
          const outcome = reviewed && loadedPreset(reviewed, preset, { previous }) ? "unchanged" : "applied";
          // Use the same pre-bind policy as preview, including when the
          // save just added a role to the currently selected preset.
          proveRoles(tree, source, index);
          result.outcomes.push({ nodeKey: tree.tree.rootKey, result: outcome, reason: null, operationID: id });
          if (editor.settings.historyEnabled) history.append(root, { kind: "preset", trigger: "manual", at: now(),
            nodeKey: tree.tree.rootKey, role: null, operationID: id, ruleID: null, from: null, to: null,
            preset: preset.name, result: "applied", reason: null });
        } catch (e) {
          result.outcomes.push({ nodeKey: tree.tree.rootKey, result: "blocked", reason: reason(e), operationID: id });
          result.reconciliation = "blocked";
          return ack(result);
        }
        for (const node of tree.tree.nodes) {
          if (node.root || (method === "presetApply" && !selected.root && selected !== node)) continue;
          const opID = crypto.randomUUID();
          const nodeKey = node.nodeKey;
          try {
            signal.throwIfAborted();
            const model = childTarget(node, preset);
            if (!model || !node.role || !source || !reviewed ||
                !loadedPreset(reviewed, source, { requiredRoles: [node.role] }) ||
                !loadedPreset(confirmed, preset, { requiredRoles: [node.role] })) throw new ReadFailure("ROLE_UNPROVEN");
            const op = await switchNode(tree, node, value, model, opID, revision([digest, nodeKey]), "manual", preset, signal);
            const status = op.phase === "adopted" ? "applied" : op.reason === "UNCHANGED" ? "unchanged" :
              op.phase === "uncertain" ? "uncertain" : op.reason ? "blocked" : "pending";
            result.outcomes.push({ nodeKey, result: status, reason: op.reason, operationID: opID });
          } catch (e) { result.outcomes.push({ nodeKey, result: "blocked", reason: reason(e), operationID: null }); }
        }
        result.reconciliation = result.outcomes.some(o => o.result === "blocked" || o.result === "uncertain") ? "partial" :
          result.outcomes.some(o => o.result === "pending") ? "pending" : "complete";
        return ack(result);
      });
    });
  }
  async function automatic(session: string, trigger: "created" | "idle" | "prompt") {
    if (!store || lifetime.aborted || creating) return;
    const value = store.read();
    const { editor } = value;
    const config = editor.orchestrator;
    if (!config?.enabled || value.recovery) return;
    const signal = AbortSignal.any([AbortSignal.timeout(5000), lifetime]);
    await exclusive(session, "root", async () => {
      const tree = await verified(session, session, signal);
      const auto = await ctx.storage.get(autoKey(session));
      if ((auto ?? editor.settings.autoDefault) !== true) return;
      await unlocked(session, session);
      const draft = { kind: "orchestrator", value: config } as const;
      const quota = requiresQuota(undefined, draft) ? await readQuotaSnapshot(ctx, {
        sessionID: session, signal, now, maxAgeMs: editor.settings.maxAgeMs,
      }) : null;
      const catalog = await readCatalog(ctx, signal);
      const plan = dryRun(editor, tree.tree, { draft, trigger }, now(), undefined,
        quota?.ok ? quota : undefined, trigger === "created" && index.evidence(session).fresh, undefined, catalog.rows);
      if (!plan.authorized || !plan.targetModel) return;
      signal.throwIfAborted();
      await switchNode(tree, tree.tree.nodes[0], value, plan.targetModel, crypto.randomUUID(),
        revision([session, plan.targetModel, trigger]), trigger, undefined, signal);
    });
  }
  return { disk, gates, store, mutate, automatic, handoff, policy, reload };
}
