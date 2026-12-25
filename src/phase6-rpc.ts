import type { Plugin } from "@opencode/plugin";
import type { RpcHandlers } from "@opencode/plugin/promise/rpc";
import { createActivity } from "./activity";
import { modelCatalog, readCatalog, ReadFailure } from "./catalog";
import { policyRevision } from "./config-file";
import { createHistory } from "./history";
import { backupSnapshot, capabilities, editorRead, indicator, launchOptions, panelSnapshot } from "./panel";
import { ID, phase6Methods, type Phase6RpcMethods, type Reason, type Revisions, type Trigger } from "./phase6-contract";
import type { Policy } from "./presets";
import { readQuotaSnapshot } from "./quota";
import { dryRun, requiresQuota } from "./routing";
import { autoKey } from "./runtime";
import { bounded, nodeKey, sessionTree } from "./session-tree";
import { readSlimPreset } from "./slim";

type Name = keyof Phase6RpcMethods;
type Input = Phase6RpcMethods[Name]["input"];
type Definition = { id: "trophilot.v1"; methods: typeof phase6Methods; events: {} };

export function createPhase6(ctx: Plugin.Context, policy: Policy | undefined, active: () => boolean, now = Date.now) {
  const activity = createActivity();
  const history = createHistory();
  const lifetime = new AbortController();
  const trophilot = policyRevision(policy);

  async function read(name: Name, input: Input, revisions: Revisions, signal: AbortSignal) {
    if ("operationID" in input) {
      const boundary = ["handoffStart", "quickHandoff", "operationStatus", "operationCancel", "operationReconcile"];
      throw new ReadFailure(boundary.includes(name) ? "BOUNDARY_UNSUPPORTED" : "HOST_UNSUPPORTED");
    }
    const gates = capabilities(ctx);
    if (name === "capabilities") return gates;
    if (name === "backupSnapshot") return backupSnapshot();
    if (name === "modelCatalog") {
      if (!gates.catalogRead.available) throw new ReadFailure(gates.catalogRead.reason);
      const page = await modelCatalog(ctx, input as Phase6RpcMethods["modelCatalog"]["input"], signal);
      revisions.catalog = page.revision;
      return page.catalog;
    }
    if (name === "launchOptions") return launchOptions(policy ? editorRead(policy, now()) : null);
    if (!input.sessionID) {
      if (name !== "editorRead") throw new ReadFailure("INVALID_INPUT");
      if (!policy) throw new ReadFailure("CONFIG_UNAVAILABLE");
      return editorRead(policy, now());
    }
    if (!gates.treeRead.available) throw new ReadFailure(gates.treeRead.reason);
    const resolved = await sessionTree(ctx, input.sessionID, activity.read,
      AbortSignal.any([signal, AbortSignal.timeout(2500)]));
    revisions.tree = resolved.revision;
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
    const quotaRequired = requiresQuota(policy, draft);
    const summary = name === "indicator" || name === "panelSnapshot";
    async function readBinding(id: string) {
      const read = await readSlimPreset(ctx, { sessionID: id, signal }).catch(() => null);
      const node = tree.nodes.find(n => id === root ? n.root : n.current)!;
      if (!read?.ok) return;
      node.binding = { status: read.state.status, presetName: ID.safeParse(read.state.presetName).data ?? null };
      return read.state;
    }
    const [stored, snapshot, bindings, catalog] = await Promise.all([
      summary && policy ? ctx.storage.get(autoKey(policy, root)) : undefined,
      policy && name !== "sessionTree" && quotaRequired
        ? readQuotaSnapshot(ctx, { sessionID: root, now, signal,
          maxAgeMs: draft?.kind === "settings" ? draft.value.maxAgeMs : policy.maxAgeMs }).catch(() => undefined)
        : undefined,
      name !== "editorRead" ? Promise.all([...new Set([root, input.sessionID])].map(readBinding)) : undefined,
      policy && gates.catalogRead.available && (summary || name === "dryRun")
        ? readCatalog(ctx, signal).catch(() => undefined) : undefined,
    ]);
    signal.throwIfAborted();
    if (name === "sessionTree") return tree;
    revisions.catalog = catalog?.revision ?? null;
    const at = now();
    const quota = snapshot?.ok ? snapshot : undefined;
    const editor = policy ? editorRead(policy, at, quota) : null;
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
      return dryRun(editor, tree, preview, at, policy, quota, false, bindings?.[0], catalog?.rows);
    }
    if (!summary) throw new ReadFailure("HOST_UNSUPPORTED");
    if (stored !== undefined && typeof stored !== "boolean") throw new ReadFailure("CONFIG_INVALID");
    const state = {
      tree, editor, capabilities: gates, quotaRequired, auto: stored ?? policy?.auto ?? false,
      evaluation: editor ? dryRun(editor, tree, {}, at, policy, quota, false, bindings?.[0], catalog?.rows) : null,
    };
    return name === "indicator" ? indicator(state) : panelSnapshot(state, page({ limit: 16 }).events);
  }

  async function handle(name: Name, raw: unknown, caller: AbortSignal) {
    const revisions: Revisions = { trophilot, slim: null, catalog: null, tree: null, generation: 1 };
    const signal = AbortSignal.any([lifetime.signal, caller, AbortSignal.timeout(5000)]);
    const method = phase6Methods[name];
    let requestID = "invalid";
    let sessionID: string | undefined;
    let operationID: string | undefined;
    const envelope = () => ({ requestID, ...(sessionID ? { sessionID } : {}), revisions: { ...revisions } });
    const fail = (code: Reason) => method.output.parse({
      ...envelope(), ok: false, error: {
        code, retryable: ["TIMEOUT", "TREE_CHANGED", "CATALOG_CHANGED", "TREE_INCOMPLETE"].includes(code),
        effect: "none", ...(operationID ? { operationID } : {}),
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
      const data = await bounded(read(name, input, revisions, signal), signal);
      signal.throwIfAborted();
      return method.output.parse({ ...envelope(), ok: true, data });
    } catch (error) {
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
    activity, handlers,
    applied(root: string, preset: string, at: number, trigger: Trigger) {
      if (!active()) return;
      history.append(root, {
        at, preset, trigger, kind: "preset", nodeKey: nodeKey(root),
        result: "applied", role: null, operationID: null, ruleID: null, from: null, to: null, reason: null,
      });
    },
    dispose() { lifetime.abort(); activity.dispose(); history.clear(); },
  };
}
