import type { Plugin } from "@opencode/plugin";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { createActivity } from "./activity";
import { modelCatalog, readCatalog, ReadFailure } from "./catalog";
import { policyRevision } from "./config-file";
import { createHistory } from "./history";
import { backupSnapshot, editorRead, indicator, launchOptions, panelSnapshot } from "./panel";
import { createReconciler, proveRoles, type Phase6Options } from "./reconcile";
import { TransactionFailure } from "./config-transaction";
import { quotaSources } from "./quota-sources";
import { buildTeamFacts } from "./team";
import { ID, phase6Methods, type Phase6RpcMethods, type PresetDefinition, type Reason, type Revisions, type Trigger } from "./phase6-contract";
import type { Policy } from "./presets";
import { readQuotaSnapshot } from "./quota";
import { dryRun, requiresQuota } from "./routing";
import { autoKey } from "./runtime";
import { bounded, nodeKey, reviewedTreeRevision, sessionTree } from "./session-tree";
import { loadedPreset, readSlimPreset } from "./slim";

type Name = keyof Phase6RpcMethods;
type Input = Phase6RpcMethods[Name]["input"];
type Definition = { id: "trophilot.v1"; methods: typeof phase6Methods; events: {} };

export function createPhase6(ctx: Plugin.Context, policy: Policy | undefined, active: () => boolean, now = Date.now,
  options: Phase6Options = {}) {
  const activity = createActivity((id, trigger, message, model) => {
    if (!active()) return;
    if (trigger === "step") void service.handoff.executed(id, message!, model).catch(() => {});
    else void service.automatic(id, trigger).catch(() => {});
  });
  const history = createHistory();
  const lifetime = new AbortController();
  const trophilot = policyRevision(policy);
  const service = createReconciler(ctx, options, activity, history, now, lifetime.signal);

  async function read(name: Name, input: Input, revisions: Revisions, signal: AbortSignal) {
    let disk: ReturnType<typeof service.disk>;
    try { disk = service.disk(revisions); }
    catch (error) {
      if (["editorRead","backupSnapshot"].includes(name) ||
          (error instanceof ReadFailure && ["CONFIG_INVALID","EVIDENCE_MISMATCH"].includes(error.code) &&
           ["panelSnapshot","indicator","dryRun","launchOptions"].includes(name))) throw error;
    }
    const gates = service.gates(disk);
    if (name === "capabilities") return gates;
    if (name === "backupSnapshot") return service.store?.snapshot() ?? backupSnapshot();
    if (name === "modelCatalog") {
      if (!gates.catalogRead.available) throw new ReadFailure(gates.catalogRead.reason);
      const page = await modelCatalog(ctx, input as Phase6RpcMethods["modelCatalog"]["input"], signal);
      revisions.catalog = page.revision;
      return page.catalog;
    }
    if (name === "launchOptions") {
      const data = launchOptions(disk?.editor ?? (policy ? editorRead(policy, now()) : null));
      return gates.launcher.available ? { ...data, canCreate: true, reason: null } : data;
    }
    if (!input.sessionID) {
      if (name !== "editorRead") throw new ReadFailure("INVALID_INPUT");
      if (disk) return disk.editor;
      if (!policy) throw new ReadFailure("CONFIG_UNAVAILABLE");
      return editorRead(policy, now());
    }
    if (!gates.treeRead.available) throw new ReadFailure(gates.treeRead.reason);
    const resolved = await sessionTree(ctx, input.sessionID, activity.read,
      AbortSignal.any([signal, AbortSignal.timeout(2500)]));
    const { tree } = resolved;
    const root = tree.rootSessionID;
    signal.throwIfAborted();
    // Verified legacy applies are root-only. Re-key the detached page to
    // the current tree revision, including events recorded before discovery.
    function page(filter: Parameters<typeof history.page>[1]) {
      const result = history.page(root, filter);
      for (const event of result.events) {
        if (event.nodeKey === nodeKey(root)) event.nodeKey = tree.rootKey;
      }
      return result;
    }
    if (name === "history") return page(input as Phase6RpcMethods["history"]["input"]);
    if ("messageIDs" in input) return { events: history.turnEvents(root, input.messageIDs) };
    const draft = "draft" in input ? input.draft : undefined;
    const quotaRequired = requiresQuota(policy, draft, disk?.editor);
    const summary = name === "indicator" || name === "panelSnapshot";
    async function readBinding(node: typeof tree.nodes[number]) {
      const id = resolved.ids.get(node.nodeKey)!;
      const read = await readSlimPreset(ctx, { sessionID: id, signal }).catch(() => null);
      if (!read?.ok) return;
      node.binding = { status: read.state.status, presetName: ID.safeParse(read.state.presetName).data ?? null };
      return read.state;
    }
    async function readBindings() {
      const all = name === "panelSnapshot" || name === "sessionTree";
      const nodes = tree.nodes.filter(n => all || n.current || n.root);
      // Read the actual peer binding for each verified descendant, never
      // copy its parent's binding. Keep indicator and preview reads narrow.
      const bindings = [];
      for (let start = 0; start < nodes.length; start += 8) {
        signal.throwIfAborted();
        bindings.push(...await Promise.all(nodes.slice(start,start+8).map(readBinding)));
      }
      return bindings;
    }
    async function readLocks() {
      const locked = new Set<string>();
      if (!disk || name === "editorRead") return locked;
      for (let start = 0; start < tree.nodes.length; start += 8) {
        signal.throwIfAborted();
        await Promise.all(tree.nodes.slice(start,start+8).map(async node => {
          if (await service.policy(resolved.ids.get(node.nodeKey)!) === "locked") locked.add(node.nodeKey);
        }));
      }
      return locked;
    }
    const [stored, snapshot, bindings, catalog, locked] = await Promise.all([
      summary && (policy || disk) ? ctx.storage.get(disk ? `trophilot.v${disk.editor.diskVersion === 2 ? 1 : 3}.auto.${root}` : autoKey(policy!, root)) : undefined,
      (policy || disk) && name !== "sessionTree" && quotaRequired
        ? readQuotaSnapshot(ctx, { sessionID: root, now, signal,
          maxAgeMs: draft?.kind === "settings" ? draft.value.maxAgeMs : disk?.editor.settings.maxAgeMs ?? policy!.maxAgeMs }).catch(() => undefined)
        : undefined,
      readBindings(),
      (policy || disk) && gates.catalogRead.available && (summary || name === "dryRun")
        ? readCatalog(ctx, signal).catch(() => undefined) : undefined,
      readLocks(),
    ]);
    signal.throwIfAborted();
    revisions.tree = reviewedTreeRevision(resolved.revision, bindings[0]);
    const reloadBlocked = (preset: PresetDefinition) => !!disk && service.reload.blocked(preset, disk.b.revision, bindings[0]);
    const operations = service.handoff.active(root, resolved.ids);
    if (disk) {
      const binding = bindings?.[0];
      const preset = binding?.status === "bound" ? disk.editor.presets.find(p => p.slim === binding.presetName) : undefined;
      if (preset && binding) service.reload.observe(preset, disk.b.revision, binding);
      proveRoles(resolved, preset, activity);
      for (const node of tree.nodes) {
        if (!node.root && node.roleProven && node.role && preset && binding)
          node.roleProven = loadedPreset(binding, preset, { requiredRoles: [node.role] });
        node.pendingOperationID = operations.find(op => op.nodeKey === node.nodeKey)?.operationID ?? null;
        const evidence = activity.evidence(resolved.ids.get(node.nodeKey)!);
        const block = locked.has(tree.rootKey) || locked.has(node.nodeKey) ? "SESSION_LOCKED" :
          node.pendingOperationID ? "OPERATION_CONFLICT" :
          !node.root && !node.roleProven ? "ROLE_UNPROVEN" :
          !node.root && (!binding || !preset || reloadBlocked(preset)) ? "SLIM_RELOAD_UNCONFIRMED" :
          options.boundary ? null :
          evidence.pending ? "INPUT_PENDING" :
          node.activity === "busy" && evidence.pending === undefined ? "INBOX_UNKNOWN" :
          node.activity === "unknown" || node.activity === "retry" ? "ACTIVITY_UNKNOWN" : null;
        node.handoff = block ? { available: false, reason: block } :
          node.activity === "idle" ? gates.idleSwitch : gates.stepHandoff;
      }
    }
    if (name === "sessionTree") return tree;
    revisions.catalog = catalog?.revision ?? null;
    const at = now();
    const quota = snapshot?.ok ? snapshot : undefined;
    const editor = disk?.editor ?? (policy ? editorRead(policy, at, quota) : null);
    if (disk && editor) editor.quotaSources = quotaSources(buildTeamFacts(editor.settings, quota, at, { normalTask: "unknown" }));
    // The adapter removes stale providers before facts are built. Only use the
    // stale failure for diagnostics, never to recover rows for a decision.
    if (editor && snapshot && !snapshot.ok && snapshot.reason === "stale") {
      for (const source of editor.quotaSources) {
        if (snapshot.snapshot?.providers.some(p => p.providerId === source.provider &&
          p.rows.some(r => r.window === source.period))) source.state = "stale";
      }
    }
    if (name === "editorRead" || name === "dryRun") {
      if (!editor) throw new ReadFailure("CONFIG_UNAVAILABLE");
      if (name === "editorRead") return editor;
      const preview = input as Phase6RpcMethods["dryRun"]["input"];
      return dryRun(editor, tree, preview, at, policy, quota, false, bindings?.[0], catalog?.rows, locked, reloadBlocked);
    }
    if (!summary) throw new ReadFailure("HOST_UNSUPPORTED");
    if (stored !== undefined && typeof stored !== "boolean") throw new ReadFailure("CONFIG_INVALID");
    const state = {
      tree, editor, capabilities: gates, quotaRequired, auto: stored ?? editor?.settings.autoDefault ?? false,
      evaluation: editor ? dryRun(editor, tree, {}, at, policy, quota, false, bindings?.[0], catalog?.rows, locked, reloadBlocked) : null,
    };
    const info = indicator(state);
    if (disk) {
      info.sessionPolicy = locked.has(tree.currentKey) ? "locked" : "inherit";
      info.pending = operations.length;
      if (disk.recovery) info.health.syncState = "recovery-required";
      const gate = info.current.handoff;
      const hold = info.current.root ? "SCOPE_MISMATCH" :
        info.sessionPolicy === "locked" || locked.has(tree.rootKey) ? "SESSION_LOCKED" : !gate.available ? gate.reason :
        info.current.activity === "unknown" || info.current.activity === "retry" ? "ACTIVITY_UNKNOWN" : null;
      const plan = state.evaluation?.plan.find(p => p.nodeKey === tree.currentKey);
      const target = plan?.eligible ? plan.target : null;
      info.quickHandoff = { eligible: !hold && !!target, target,
        reason: hold ?? (target ? null : plan?.reason ?? "NO_TARGET") };
    }
    return name === "indicator" ? info : { ...panelSnapshot(state, page({ limit: 16 }).events), summary: info, activeOperations: operations };
  }

  async function handle(name: Name, raw: unknown, caller: AbortSignal) {
    const revisions: Revisions = { trophilot, slim: null, catalog: null, tree: null, generation: 1 };
    const signal = AbortSignal.any([lifetime.signal, caller, AbortSignal.timeout(5000)]);
    const method = phase6Methods[name];
    let requestID = "invalid";
    let sessionID: string | undefined;
    let operationID: string | undefined;
    let effect: "none" | "committed" | "uncertain" | "rolled-back" = "none";
    const envelope = () => ({ requestID, ...(sessionID ? { sessionID } : {}), revisions: { ...revisions } });
    const fail = (code: Reason) => method.output.parse({
      ...envelope(), ok: false, error: {
        code, retryable: ["TIMEOUT", "TREE_CHANGED", "CATALOG_CHANGED", "TREE_INCOMPLETE"].includes(code),
        effect, ...(operationID ? { operationID } : {}),
      },
    });
    let validated = false;
    try {
      const parsed = method.input.safeParse(raw);
      if (!parsed.success) {
        if (raw && typeof raw === "object") {
          if ("requestID" in raw) requestID = ID.safeParse(raw.requestID).data ?? requestID;
          if ("sessionID" in raw) sessionID = ID.safeParse(raw.sessionID).data;
        }
        return fail("INVALID_INPUT");
      }
      validated = true;
      const input = parsed.data;
      ({ requestID, sessionID } = input);
      if ("operationID" in input && typeof input.operationID === "string") operationID = input.operationID;
      if (!active() || lifetime.signal.aborted) return fail("DISPOSED");
      if (caller.aborted) return fail("CANCELLED");
      const data = await bounded<unknown>("operationID" in input
        ? service.mutate(name, input as Parameters<typeof service.mutate>[1], revisions, signal, state => { effect = state; })
        : read(name, input, revisions, signal), signal);
      signal.throwIfAborted();
      return method.output.parse({ ...envelope(), ok: true, data });
    } catch (error) {
      if (error instanceof TransactionFailure) effect = error.effect;
      return fail(!validated ? "INVALID_INPUT" : lifetime.signal.aborted ? "DISPOSED" :
        caller.aborted ? "CANCELLED" : signal.aborted ? "TIMEOUT" :
        error instanceof ReadFailure ? error.code : "INTERNAL");
    }
  }
  // The dynamic key loses the input/output correlation in Object.fromEntries.
  // Both directions above are parsed against that same method before dispatch/return.
  const handlers = Object.fromEntries((Object.keys(phase6Methods) as Name[]).map(name => [
    name, (input: unknown, { signal }: { signal: AbortSignal }) => handle(name, input, signal),
  ])) as unknown as RpcHandlers<Definition>;
  return {
    activity, handlers, step: service.handoff.step, automatic: service.automatic,
    applied(root: string, preset: string, at: number, trigger: Trigger) {
      if (!active()) return;
      history.append(root, {
        at, preset, trigger, kind: "preset", nodeKey: nodeKey(root),
        result: "applied", role: null, operationID: null, ruleID: null, from: null, to: null, reason: null,
      });
    },
    dispose() { lifetime.abort(); service.handoff.dispose(); activity.dispose(); history.clear(); },
  };
}
export const createPhase6Rpc = createPhase6;
