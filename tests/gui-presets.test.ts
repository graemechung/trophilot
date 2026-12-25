import { expect, test } from "bun:test";
import { fixture } from "./gui-home.test";
import { model, snapshot, operation, revisions } from "./gui-contracts.test";
import { rebase } from "../gui/drafts";
import { review, applyDialog, conflictDialog } from "../gui/apply";
import { presets } from "../gui/presets";
import { impact } from "../gui/derive";
import { banner } from "../gui/kit";
import type { Evaluation } from "../gui/model";

function plan(input: any): Evaluation {
  const preset = input.draft.preset.name;
  return {
    draftID: input.draftID,
    trigger: "manual",
    at: 0,
    winner: null,
    authorized: true,
    reason: null,
    targetPreset: preset,
    targetModel: null,
    wouldChange: true,
    affectedRunningChildren: 1,
    trace: [],
    plan: snapshot().tree.nodes.map((n) => ({
      nodeKey: n.nodeKey,
      role: n.role,
      activity: n.activity,
      action: n.root ? "bind" : "handoff",
      current: null,
      target: n.root ? null : model,
      preset,
      eligible: true,
      reason: null,
    })),
  };
}
test("whole-tree review is required for immediate writes, including running children, modes and current revisions", async () => {
  const data = snapshot(),
    inputs: any[] = [];
  const { c, calls } = fixture((method, i) => {
    if (method === "panelSnapshot") return { data };
    inputs.push(i);
    return { data: plan(i) };
  });
  await c.refresh();
  const draft = { kind: "preset", preset: data.editor!.presets[0] } as const;
  await c.write("presetApply", { name: "base", target: { kind: "root" } });
  await review(c, draft, "apply");
  expect(inputs[0]).not.toHaveProperty("target");
  const r = c.state.review!,
    e = r.evaluation!;
  expect(c.canConfirm(r)).toBe(true);
  const gates = data.summary.capabilities;
  for (const gate of ["childHandoff", "stepHandoff", "orchestratorHandoff", "idleSwitch"] as const) {
    gates[gate] = { available: false, reason: "HOST_UNSUPPORTED" };
    e.plan[1].action = gate === "idleSwitch" ? "switch-idle" : "handoff";
    e.plan[0].action = gate === "orchestratorHandoff" ? "handoff" : "bind";
    e.plan[0].target = model;
    expect(c.canConfirm(r)).toBe(false);
    await c.write("presetApply", { name: "base", target: { kind: "root" } });
    gates[gate] = { available: true };
  }
  e.plan[1] = { ...e.plan[1], action: "none", eligible: false, reason: "ROLE_UNPROVEN" };
  expect(impact(e).blocked).toHaveLength(1);
  expect(impact(e).unchanged).toHaveLength(0);
  e.plan.pop();
  expect(c.canConfirm(r)).toBe(false);
  e.plan.push(plan(inputs[0]).plan[1]);
  c.patch({ revisions: { ...r.expected, tree: "changed" } });
  expect(c.canConfirm(r)).toBe(false);
  expect(calls).toEqual(["panelSnapshot", "dryRun"]);
});
test("both immediate mutations require readback of the intended Slim binding", async () => {
  for (const action of ["apply", "save"] as const) {
    const data = snapshot();
    data.summary.root.binding.presetName = "other";
    const requests: any[] = [];
    const { c } = fixture((m, i) => {
      if (m === "panelSnapshot") return { data };
      if (m === "dryRun") {
        requests.push(i);
        return { data: plan(i) };
      }
      requests.push(i);
      return {
        data: { operationID: i.operationID, reconciliation: "complete", persistence: "committed", outcomes: [] },
      };
    });
    await c.refresh();
    const draft = { kind: "preset", preset: data.editor!.presets[0] } as const;
    if (action === "save") c.draft(draft);
    await review(c, draft, action);
    const result =
      action === "save"
        ? await c.write("presetSave", { preset: draft.preset, applyNow: true })
        : await c.write("presetApply", { name: "base", target: { kind: "root" } });
    expect(requests[0]).not.toHaveProperty("target");
    if (action === "apply") expect(requests[1].target).toEqual({ kind: "root" });
    expect(result).toBeUndefined();
    expect(c.state.uncertain).toBe(requests[1].operationID);
    if (action === "save") expect(c.state.drafts.preset).toBe(draft);
  }
});
test("prompt completion cannot adopt newer revisions for create, rename, duplicate or delete", async () => {
  for (const action of ["create", "rename", "duplicate", "delete"]) {
    const { c, calls } = fixture(() => ({ data: snapshot() }));
    await c.refresh();
    let resolve!: (value: unknown) => void;
    const prompt = () =>
      new Promise((done) => {
        resolve = done;
      });
    Object.assign(c.ctx.services.Dialog, { PromptAsync: prompt, ConfirmAsync: prompt });
    const view = presets(c) as unknown as { children: { props?: UiButtonProps }[] };
    view.children.find((n) => n?.props?.key === `tp-${action}`)?.props?.onPress?.({ kind: "press" });
    c.patch({ revisions: { ...c.state.revisions!, slim: "concurrent" } });
    resolve(action === "delete" ? true : "new");
    await Bun.sleep(0);
    expect(c.state.error).toBe("REVISION_CONFLICT");
    expect(c.state.drafts.preset).toBeUndefined();
    expect(calls).toEqual(["panelSnapshot"]);
  }
});

test("three-way rebase preserves saved changes and refuses overlapping role edits", () => {
  const base = snapshot().editor!.presets[0];
  const changed = { ...base, roles: { deep: { models: [{ ...model, variant: "low" }] } } };
  const renamed = { ...base, name: "renamed" };
  expect(rebase(base, changed, renamed)).toEqual({ ...changed, name: "renamed" });
  expect(rebase(base, changed, { ...base, roles: {} })).toBeUndefined();
});
test("review shows running count and conflict retains the exact draft without retry", async () => {
  const { c, calls } = fixture((m, i) => {
    if (m === "panelSnapshot") return { data: snapshot() };
    if (m === "dryRun")
      return {
        data: plan(i),
      };
    return { ok: false, error: { code: "REVISION_CONFLICT", effect: "none", retryable: false } };
  });
  await c.refresh();
  const draft = {
    kind: "preset",
    preset: { ...snapshot().editor!.presets[0], name: "changed" },
    previousName: "base",
  } as const;
  c.draft(draft);
  await review(c, draft, "save");
  expect(JSON.stringify(applyDialog(c))).toContain("Running subagents affected · 1");
  await c.write("presetSave", { preset: draft.preset, previousName: "base", applyNow: true });
  expect(c.state.drafts.preset).toBe(draft);
  expect(c.state.conflictState).toBe("preset");
  expect(JSON.stringify(conflictDialog(c))).toContain("tp-revision-conflict");
  expect(calls).toEqual(["panelSnapshot", "dryRun", "presetSave", "panelSnapshot"]);
});

test("default immediate save and save-only both require fresh matching persisted definitions", async () => {
  for (const action of ["save", "only"] as const) {
    let saved = snapshot();
    const { c, calls } = fixture((method, i) => {
      if (method === "panelSnapshot") return { data: saved };
      if (method === "dryRun")
        return {
          data: plan(i),
        };
      expect(i.applyNow).toBe(action === "save");
      saved = snapshot();
      saved.editor!.presets = [i.preset];
      if (i.applyNow) saved.summary.current.model = model;
      return {
        data: { operationID: i.operationID, persistence: "committed", reconciliation: "complete", outcomes: [] },
      };
    });
    await c.refresh();
    const draft = {
      kind: "preset",
      previousName: "base",
      preset: { ...saved.editor!.presets[0], name: "new" },
    } as const;
    c.draft(draft);
    await review(c, draft, action);
    const dialog = applyDialog(c) as unknown as { children: { props?: UiButtonProps }[] };
    const confirm = dialog.children.find((child) => child?.props?.key === "tp-apply-confirm")?.props;
    expect(confirm?.disabled).toBe(false);
    confirm?.onPress?.({ kind: "press" });
    confirm?.onPress?.({ kind: "press" });
    await Bun.sleep(0);
    expect(calls).toEqual(["panelSnapshot", "dryRun", "presetSave", "panelSnapshot"]);
    expect(c.state.drafts.preset).toBeUndefined();
    expect(c.state.editor?.presets[0]?.name).toBe("new");
  }
});

test("UNCHANGED is not a blocked node, including ineligible nodes", () => {
  const e = plan({ draft: { preset: { name: "base" } } });
  e.plan[1] = { ...e.plan[1], reason: "UNCHANGED", eligible: false, action: "none" };
  expect(impact(e).unchanged).toEqual([e.plan[1]]);
  expect(impact(e).blocked).toEqual([]);
});

test("closing the panel revokes all four pending preset gestures", async () => {
  for (const action of ["create", "rename", "duplicate", "delete"]) {
    const { c, calls } = fixture(() => ({ data: snapshot() }));
    await c.refresh();
    let resolve!: (value: unknown) => void;
    const prompt = () =>
      new Promise((done) => {
        resolve = done;
      });
    Object.assign(c.ctx.services.Dialog, { PromptAsync: prompt, ConfirmAsync: prompt });
    const view = presets(c) as unknown as { children: { props?: UiButtonProps }[] };
    view.children.find((n) => n?.props?.key === `tp-${action}`)?.props?.onPress?.({ kind: "press" });
    c.revoke();
    resolve(action === "delete" ? true : "new");
    await Bun.sleep(0);
    expect(c.state.drafts.preset).toBeUndefined();
    expect(calls).toEqual(["panelSnapshot"]);
  }
});

test("same-revision changes invalidate preview; fresh preview cannot bypass a pending child or denied authorization", async () => {
  for (const change of ["activity", "pending", "idle", "binding", "role", "model", "denied"]) {
    const data = snapshot();
    const { c, calls } = fixture((m, i) => ({
      data: m === "panelSnapshot" ? data : { ...plan(i), authorized: change !== "denied" },
    }));
    await c.refresh();
    const draft = { kind: "preset", preset: data.editor!.presets[0] } as const;
    await review(c, draft, "apply");
    const n = data.summary.current;
    if (change === "activity") n.activity = "idle";
    if (change === "pending") n.pendingOperationID = crypto.randomUUID();
    if (change === "idle") data.summary.capabilities.idleSwitch = { available: false, reason: "HOST_UNSUPPORTED" };
    if (change === "binding") n.binding = { status: "unbound", presetName: null };
    if (change === "role") n.roleProven = false;
    if (change === "model") n.model = model;
    expect(c.canConfirm(c.state.review!)).toBe(false);
    if (change === "pending") {
      await review(c, draft, "apply");
      expect(c.canConfirm(c.state.review!)).toBe(false);
    }
    await c.write("presetApply", { name: "base", target: { kind: "root" } });
    expect(calls).not.toContain("presetApply");
  }
});

test("reviewed outcomes reject foreign, duplicate and unproved child effects, preserving partial or blocked receipts", async () => {
  for (const mode of ["foreign", "duplicate", "model", "binding", "pending", "partial", "blocked", "correct"]) {
    let sent = false;
    const id = crypto.randomUUID();
    const { c } = fixture((m, i) => {
      if (m === "dryRun") return { data: plan(i) };
      if (m === "panelSnapshot") {
        const data = snapshot();
        if (sent) {
          data.summary.current.model = mode === "model" ? null : model;
          if (mode === "binding") data.summary.current.binding = { status: "bound", presetName: "other" };
          if (mode === "pending")
            data.activeOperations = [{ ...operation(id, "armed"), target: { ...model, variant: "low" } }];
        }
        return { data };
      }
      sent = true;
      const child = {
        nodeKey: mode === "foreign" ? "outside" : "c",
        result: mode === "partial" || mode === "blocked" ? "blocked" : mode === "pending" ? "pending" : "applied",
        reason: null,
        operationID: id,
      };
      return {
        data: {
          operationID: i.operationID,
          persistence: "not-requested",
          reconciliation: ["partial", "blocked", "pending"].includes(mode) ? mode : "complete",
          outcomes: mode === "duplicate" ? [child, child] : [child],
        },
      };
    });
    await c.refresh();
    await review(c, { kind: "preset", preset: c.state.editor!.presets[0] }, "apply");
    await c.write("presetApply", { name: "base", target: { kind: "root" } });
    expect(!!c.state.uncertain).toBe(!["partial", "blocked", "correct"].includes(mode));
    if (mode === "partial" || mode === "blocked") expect(c.state.mutation?.reconciliation).toBe(mode);
  }
});

test("duplicated preset proves new Slim identity and exact source mapping, ignoring receipt catalog", async () => {
  for (const mode of ["slim", "roles", "correct"]) {
    let saved = false;
    const { c } = fixture((m, i) => {
      if (m !== "panelSnapshot") {
        saved = true;
        return {
          revisions: { ...revisions, catalog: null },
          data: { operationID: i.operationID, persistence: "committed", reconciliation: "complete", outcomes: [] },
        };
      }
      const data = snapshot();
      if (saved)
        data.editor!.presets.push({
          name: "copy",
          slim: mode === "slim" ? "wrong" : "copy",
          roles: { deep: { models: [mode === "roles" ? { ...model, variant: "low" } : model] } },
        });
      return { data };
    });
    await c.refresh();
    await c.write("presetDuplicate", { sourceName: "base", newName: "copy" });
    expect(!!c.state.uncertain).toBe(mode !== "correct");
  }
});

test("lost session config and preset replies settle only after the captured effect, without replay", async () => {
  for (const method of ["rulesSave", "orchestratorSave", "settingsSave", "presetSave", "presetApply"] as const) {
    const data = snapshot();
    const source = data.editor!.presets[0];
    const saved = { ...source, name: "renamed" };
    const settings = { ...data.editor!.settings, autoDefault: true };
    const team = { rules: [], fallback: { type: "select", preset: "base" } } as const;
    const orchestrator = { version: 3 as const, enabled: true, mode: "new-only" as const, rules: [], fallback: null };
    let committed = false;
    const { c, calls } = fixture((m, i) => {
      if (m === "dryRun") return { data: plan(i) };
      if (m !== "panelSnapshot") throw Error();
      const result = snapshot();
      if (committed) {
        if (method === "settingsSave") result.editor!.settings = settings;
        if (method === "rulesSave") result.editor!.team = { ...team, rules: [] };
        if (method === "orchestratorSave") result.editor!.orchestrator = orchestrator;
        if (method === "presetSave") result.editor!.presets = [saved];
        if (method === "presetApply") result.summary.current.model = model;
      }
      return { data: result };
    });
    await c.refresh();
    if (method === "rulesSave") await c.write(method, { value: { ...team, rules: [] } });
    if (method === "orchestratorSave") await c.write(method, { value: orchestrator });
    if (method === "settingsSave") await c.write(method, { value: settings });
    if (method === "presetSave") await c.write(method, { preset: saved, previousName: "base", applyNow: false });
    if (method === "presetApply") {
      await review(c, { kind: "preset", preset: source }, "apply");
      await c.write(method, { name: source.name, target: { kind: "root" } });
    }
    const id = c.state.uncertain!;
    expect(id).toBeDefined();
    await c.reconcile(id);
    expect(c.state.uncertain).toBe(id);
    committed = true;
    await c.reconcile(id);
    expect(c.state.uncertain).toBeUndefined();
    expect(calls.filter((m) => m === method)).toHaveLength(1);
  }
});

test("rootApplyOnce checks tree, not the catalog in the receipt", async () => {
  for (const tree of [revisions.tree, "other"]) {
    const data = snapshot();
    data.summary.current.model = model;
    data.evaluation = plan({ draftID: "p", draft: { preset: data.editor!.presets[0] } });
    data.evaluation.plan = data.evaluation.plan.slice(0, 1);
    const { c } = fixture((m, i) =>
      m === "panelSnapshot"
        ? { data }
        : {
            revisions: { ...revisions, tree, catalog: null },
            data: {
              operationID: i.operationID,
              persistence: "not-requested",
              reconciliation: "complete",
              outcomes: [],
            },
          },
    );
    await c.refresh();
    const result = await c.write("rootApplyOnce", {});
    expect(!!result).toBe(tree === revisions.tree);
    expect(!!c.state.uncertain).toBe(tree !== revisions.tree);
  }
});

test("pending aggregate children survive omitted snapshots and failed or contradictory status until verified", async () => {
  for (const action of ["apply", "save"] as const)
    for (const status of ["lost", "wrong", "armed", "uncertain"]) {
      const childID = crypto.randomUUID();
      let confirmed = false;
      const { c, calls } = fixture((m, i) => {
        if (m === "panelSnapshot") {
          const data = snapshot();
          if (confirmed) data.summary.current.model = model;
          return { data };
        }
        if (m === "dryRun") return { data: plan(i) };
        if (m === "operationStatus") {
          expect(i.operationID).toBe(childID);
          if (confirmed) return { data: operation(childID, "confirmed") };
          if (status === "lost" || status === "uncertain") throw Error();
          return {
            data: {
              ...operation(childID, "armed"),
              target: status === "wrong" ? { ...model, variant: "wrong" } : model,
            },
          };
        }
        return {
          data: {
            operationID: i.operationID,
            persistence: action === "save" ? "committed" : "not-requested",
            reconciliation: status === "uncertain" ? "partial" : "pending",
            outcomes: [
              { nodeKey: "r", result: "applied", reason: null, operationID: i.operationID },
              {
                nodeKey: "c",
                result: status === "uncertain" ? "uncertain" : "pending",
                reason: null,
                operationID: childID,
              },
            ],
          },
        };
      });
      await c.refresh();
      const draft = { kind: "preset", preset: c.state.editor!.presets[0] } as const;
      if (action === "save") c.draft(draft);
      await review(c, draft, action);
      if (action === "apply") await c.write("presetApply", { name: "base", target: { kind: "root" } });
      else await c.write("presetSave", { preset: draft.preset, applyNow: true });
      const fence = c.state.uncertain!;
      expect(fence).toBeDefined();
      expect(c.state.operations.some((o) => o.operationID === childID)).toBe(true);
      expect(c.allowed("quickHandoff")).toBe(false);
      await c.write("quickHandoff", { model });
      await c.write("handoffStart", { target: { kind: "current" }, model });
      expect(calls).not.toContain("quickHandoff");
      expect(calls).not.toContain("handoffStart");
      confirmed = true;
      await c.reconcile(fence);
      expect(c.state.uncertain).toBeUndefined();
      expect(c.state.operations.some((o) => o.operationID === childID && o.phase === "confirmed")).toBe(true);
      expect(c.state.mutation?.reconciliation).toBe(status === "uncertain" ? "partial" : "pending");
      const displayed = JSON.stringify(banner(c));
      expect(displayed).toContain(" · complete");
      expect(displayed).not.toContain(" · pending");
      expect(calls.filter((m) => m === "presetApply" || m === "presetSave")).toHaveLength(1);
    }
});

test("terminal evidence survives repeated re-keyed refreshes without an active projection or mutation replay", async () => {
  for (const phase of ["confirmed", "adopted"] as const) {
    const childID = crypto.randomUUID();
    let settled = false;
    const { c, calls } = fixture((method, input) => {
      if (method === "panelSnapshot") {
        const data = snapshot();
        if (settled) {
          data.tree.currentKey = data.summary.current.nodeKey = "new-child-key";
          data.summary.current.model = model;
        }
        return { data, revisions: { ...revisions, tree: settled ? "next" : revisions.tree } };
      }
      if (method === "dryRun") return { data: plan(input) };
      if (method === "operationStatus") {
        expect(input.operationID).toBe(childID);
        return { data: operation(childID, settled ? phase : "armed") };
      }
      return {
        data: {
          operationID: input.operationID,
          persistence: "not-requested",
          reconciliation: "pending",
          outcomes: [
            { nodeKey: "r", result: "applied", operationID: input.operationID, reason: null },
            { nodeKey: "c", result: "pending", operationID: childID, reason: null },
          ],
        },
      };
    });
    await c.refresh();
    await review(c, { kind: "preset", preset: c.state.editor!.presets[0] }, "apply");
    await c.write("presetApply", { name: "base", target: { kind: "root" } });
    expect(c.state.uncertain).toBeDefined();
    settled = true;
    await c.reconcile(c.state.uncertain!);
    expect(c.state.uncertain).toBeUndefined();
    const receipt = c.state.mutation;
    expect(JSON.stringify(banner(c))).toContain(" · complete");
    const beforeRefresh = calls.length;
    for (let i = 0; i < 2; i++) {
      await c.refresh();
      expect(c.state.operations).toContainEqual(operation(childID, phase));
      expect(JSON.stringify(banner(c))).toContain(" · complete");
      expect(c.state.mutation).toBe(receipt);
      expect(receipt?.reconciliation).toBe("pending");
      expect(receipt?.outcomes[1].result).toBe("pending");
    }
    expect(calls.slice(beforeRefresh)).toEqual(["panelSnapshot", "panelSnapshot"]);
    expect(calls.filter(m => m === "presetApply")).toHaveLength(1);
  }
});

test("unchanged variants and MODE_EXCLUDED children cannot masquerade as completed reviewed effects", async () => {
  for (const excluded of [true, false]) {
    let sent = false;
    const { c } = fixture((m, i) => {
      if (m === "panelSnapshot") {
        const data = snapshot();
        if (sent) data.summary.current.model = excluded ? model : { ...model, variant: "wrong" };
        return { data };
      }
      if (m === "dryRun") {
        const data = plan(i);
        if (excluded) data.plan[1] = { ...data.plan[1], action: "none", eligible: false, reason: "MODE_EXCLUDED" };
        return { data };
      }
      sent = true;
      return {
        data: {
          operationID: i.operationID,
          reconciliation: "complete",
          persistence: "not-requested",
          outcomes: [
            {
              nodeKey: "c",
              result: excluded ? "applied" : "unchanged",
              operationID: crypto.randomUUID(),
              reason: null,
            },
          ],
        },
      };
    });
    await c.refresh();
    await review(c, { kind: "preset", preset: c.state.editor!.presets[0] }, "apply");
    await c.write("presetApply", { name: "base", target: { kind: "root" } });
    expect(sent).toBe(true);
    expect(c.state.uncertain).toBeDefined();
  }
});

test("rootApplyOnce requires independent root binding or model proof even when keys change", async () => {
  for (const target of ["binding", "model"])
    for (const correct of [true, false]) {
      let sent = false;
      const { c } = fixture((m, i) => {
        if (m !== "panelSnapshot") {
          sent = true;
          return {
            data: {
              operationID: i.operationID,
              persistence: "not-requested",
              reconciliation: "complete",
              outcomes: [{ nodeKey: "r", result: "applied", operationID: i.operationID, reason: null }],
            },
          };
        }
        const data = snapshot();
        if (!sent) {
          data.evaluation = plan({ draftID: "p", draft: { preset: data.editor!.presets[0] } });
          data.evaluation.plan = data.evaluation.plan.slice(0, 1);
          if (target === "model") {
            data.evaluation.targetPreset = null;
            data.evaluation.targetModel = model;
            data.evaluation.plan[0] = {
              ...data.evaluation.plan[0],
              action: "switch-idle",
              target: model,
              preset: null,
            };
          }
        } else {
          data.tree.rootKey =
            data.summary.rootKey =
            data.summary.root.nodeKey =
            data.summary.current.parentKey =
              "root-next";
          if (target === "model") data.summary.root.model = correct ? model : { ...model, variant: "wrong" };
          else if (!correct) data.summary.root.binding = { status: "bound", presetName: "other" };
        }
        return { data, revisions: { ...revisions, tree: sent ? "next" : revisions.tree } };
      });
      await c.refresh();
      const result = await c.write("rootApplyOnce", {});
      expect(sent).toBe(true);
      expect(!!result).toBe(correct);
      expect(!!c.state.uncertain).toBe(!correct);
    }
});

test("lost duplicate and delete use exact copied mappings or absence with changed persistence hashes", async () => {
  for (const method of ["presetDelete", "presetDuplicate"] as const) {
    let stage = 0;
    const { c, calls } = fixture((m) => {
      if (m !== "panelSnapshot") throw Error();
      const data = snapshot();
      if (stage && method === "presetDelete") data.editor!.presets = [];
      if (stage && method === "presetDuplicate")
        data.editor!.presets.push({
          name: "copy",
          slim: "copy",
          roles: { deep: { models: [stage === 1 ? { ...model, variant: "wrong" } : model] } },
        });
      return {
        data,
        revisions: { ...revisions, generation: stage === 2 ? 1 : 200, slim: stage === 2 ? "new" : revisions.slim },
      };
    });
    await c.refresh();
    if (method === "presetDelete") await c.write(method, { name: "base" });
    else await c.write(method, { sourceName: "base", newName: "copy" });
    const fence = c.state.uncertain!;
    expect(fence).toBeDefined();
    stage = 1;
    await c.reconcile(fence);
    expect(c.state.uncertain).toBe(fence);
    stage = 2;
    await c.reconcile(fence);
    expect(c.state.uncertain).toBeUndefined();
    expect(calls.filter((m) => m === method)).toHaveLength(1);
  }
});

test("excluded unchanged children prove their original model, not the excluded destination", async () => {
  for (const changed of [true, false]) {
    const original = { ...model, variant: "low" };
    let sent = false;
    const { c } = fixture((m, i) => {
      if (m === "panelSnapshot") {
        const data = snapshot();
        data.summary.current.model = sent && changed ? model : original;
        return { data };
      }
      if (m === "dryRun") {
        const data = plan(i);
        data.plan[1] = { ...data.plan[1], action: "none", eligible: false, current: original, reason: "MODE_EXCLUDED" };
        return { data };
      }
      sent = true;
      return {
        data: {
          operationID: i.operationID,
          persistence: "not-requested",
          reconciliation: "complete",
          outcomes: [
            { nodeKey: "r", result: "applied", operationID: i.operationID, reason: null },
            { nodeKey: "c", result: "unchanged", operationID: null, reason: "UNCHANGED" },
          ],
        },
      };
    });
    await c.refresh();
    await review(c, { kind: "preset", preset: c.state.editor!.presets[0] }, "apply");
    const result = await c.write("presetApply", { name: "base", target: { kind: "root" } });
    expect(sent).toBe(true);
    expect(!!result).toBe(!changed);
    expect(!!c.state.uncertain).toBe(changed);
  }
});

test("rootApplyOnce rejects a conflicting node preset before dispatch", async () => {
  for (const index of [0, 1]) {
    const data = snapshot();
    data.evaluation = plan({ draftID: "manual", draft: { preset: data.editor!.presets[0] } });
    data.evaluation.plan[index].preset = "other";
    const { c, calls } = fixture(() => ({ data }));
    await c.refresh();
    expect(c.allowed("rootApplyOnce")).toBe(false);
    await c.write("rootApplyOnce", {});
    expect(calls).toEqual(["panelSnapshot"]);
  }
});

test("aggregate display distinguishes incomplete, failed and adopted children without rewriting the receipt", () => {
  const { c } = fixture(() => ({}));
  const id = crypto.randomUUID();
  c.patch({
    mutation: {
      operationID: crypto.randomUUID(),
      persistence: "committed",
      reconciliation: "pending",
      outcomes: [
        { nodeKey: "r", result: "applied", operationID: null, reason: null },
        { nodeKey: "c", result: "pending", operationID: id, reason: null },
      ],
    },
  });
  for (const [phase, label] of [
    ["armed", "pending"],
    ["blocked", "partial"],
    ["cancelled", "partial"],
    ["uncertain", "partial"],
    ["adopted", "complete"],
  ] as const) {
    c.patch({ operations: [operation(id, phase)] });
    expect(JSON.stringify(banner(c))).toContain(`committed · ${label}`);
    expect(c.state.mutation?.reconciliation).toBe("pending");
  }
});
