import { expect, test } from "bun:test";
import { capabilities, validateReply, validInput } from "../gui/contracts";
import type { Capabilities, PanelSnapshot, TreeNode, Revisions, Operation, RuleSet } from "../gui/model";

export const revisions: Revisions = { trophilot: "t1", slim: "s1", catalog: "m1", tree: "a1", generation: 1 };
export const model = { providerID: "provider", id: "model", variant: "high" };
export function snapshot(session = "child"): PanelSnapshot {
  const root: TreeNode = {
    nodeKey: "r",
    parentKey: null,
    role: "orchestrator",
    roleProven: true,
    current: session === "root",
    root: true,
    activity: "idle",
    model: null,
    binding: { status: "bound", presetName: "base" },
    handoff: { available: true },
    pendingOperationID: null,
  };
  const current: TreeNode = root.current
    ? root
    : { ...root, nodeKey: "c", parentKey: "r", role: "deep", current: true, root: false, activity: "busy" };
  const shared = { rootSessionID: "root", rootKey: "r", currentSessionID: session };
  return {
    summary: {
      ...shared,
      root,
      current,
      auto: false,
      sessionPolicy: "inherit",
      orchestratorMode: "active-handoff",
      targetPreset: null,
      targetModel: null,
      hold: null,
      health: { configuration: "valid", rules: "ready", quota: "fresh", syncState: "synced" },
      activeChildren: 1,
      pending: 0,
      quickHandoff: { eligible: true, target: model, reason: null },
      capabilities: Object.fromEntries(capabilities.map((k) => [k, { available: true }])) as Capabilities,
    },
    tree: { ...shared, currentKey: current.nodeKey, complete: true, nodes: root.current ? [root] : [root, current] },
    editor: {
      diskVersion: 4,
      team: null,
      orchestrator: null,
      presets: [{ name: "base", slim: "base", roles: { deep: { models: [model] } } }],
      quotaSources: [],
      migrationRequired: false,
      settings: {
        autoDefault: false,
        orchestratorMode: "active-handoff",
        handoffCompression: true,
        handoffTimeoutMs: 30000,
        maxAgeMs: 300000,
        timeZone: "UTC",
        refreshIntervalMs: 15000,
        historyEnabled: true,
        indicatorEnabled: true,
      },
    },
    evaluation: null,
    activeOperations: [],
    recent: [],
  };
}
export function operation(operationID: string, phase: Operation["phase"]): Operation {
  return {
    operationID,
    phase,
    nodeKey: "c",
    role: "deep",
    from: null,
    target: model,
    switchVerified: phase === "confirmed",
    executionVerified: phase === "confirmed",
    reason: null,
    updatedAt: 1,
    canCancel: false,
  };
}
const scope = { requestID: crypto.randomUUID(), sessionID: "child" };
const reply = { ...scope, revisions, ok: true as const, data: snapshot() };
test("closed records fail when symbols exist but cannot be enumerated", () => {
  const enumerate = Object.getOwnPropertySymbols;
  const tagged = { ...scope, [Symbol("extra")]: true };
  try {
    Object.assign(Object, { getOwnPropertySymbols: undefined });
    expect(validInput("panelSnapshot", tagged)).toBeFalse();
    expect(validInput("panelSnapshot", scope)).toBeFalse();
  } finally {
    Object.getOwnPropertySymbols = enumerate;
  }
  expect(validInput("panelSnapshot", scope)).toBeTrue();
});

test("Psychoscript reads validate closed records and IANA syntax without Reflect or Intl", () => {
  const saved = { Reflect: globalThis.Reflect, Intl: globalThis.Intl };
  const panel = snapshot();
  const editor = panel.editor!;
  editor.settings.timeZone = "Asia/Shanghai";
  const data = { panelSnapshot: panel, indicator: panel.summary, editorRead: editor, capabilities: panel.summary.capabilities };
  const write = { ...scope, operationID: crypto.randomUUID(), expected: revisions };
  const settings = (timeZone: string) =>
    validInput("settingsSave", { ...write, value: { ...editor.settings, timeZone } });
  const preset = editor.presets[0];
  try {
    Object.assign(globalThis, { Reflect: undefined, Intl: undefined });
    for (const method of ["panelSnapshot", "indicator", "editorRead", "capabilities"] as const) {
      expect(validInput(method, scope)).toBeTrue();
      expect(validateReply(method, scope, { ...reply, data: data[method] }).ok).toBeTrue();
    }
    for (const key of ["hidden", Symbol("hidden")]) {
      const extra = (v: object) => Object.defineProperty({ ...v }, key, { value: true, enumerable: typeof key === "symbol" });
      expect(validInput("panelSnapshot", extra(scope))).toBeFalse();
      expect(validInput("presetSave", { ...write, preset: { ...preset, roles: extra(preset.roles) } })).toBeFalse();
      expect(() => validateReply("panelSnapshot", scope, extra(reply))).toThrow();
    }
    for (const zone of ["UTC", "GMT", "Asia/Shanghai", "America/Argentina/Buenos_Aires", "Etc/GMT+9"])
      expect(settings(zone)).toBeTrue();
    for (const zone of ["", "../etc", "bad zone", "local", "Asia//Shanghai", "A/B/C/D", "A/" + "b".repeat(127)])
      expect(settings(zone)).toBeFalse();
    Object.assign(globalThis, { Intl: { DateTimeFormat: class { constructor() { throw new RangeError(); } } } });
    expect(settings("Asia/Shanghai")).toBeTrue();
  } finally {
    Object.assign(globalThis, saved);
  }
  expect(settings("Asia/Shanghai")).toBeTrue();
  expect(settings("Trophilot/None")).toBeFalse();
});

test("Phase 6 accepts only closed correlated DTOs including deep payloads", () => {
  expect(validateReply("panelSnapshot", scope, reply)).toEqual(reply);
  for (const change of [
    { requestID: "other" },
    { sessionID: "root" },
    { revisions: { ...revisions, generation: -1 } },
    { extra: true },
    { data: snapshot("root") },
    { data: { ...reply.data, summary: { ...reply.data.summary, hold: "untrusted" } } },
    { data: { ...reply.data, activeOperations: [{ ...operation("x", "confirmed"), private: 1 }] } },
    {
      data: {
        ...reply.data,
        editor: { ...reply.data.editor, settings: { ...reply.data.editor!.settings, maxAgeMs: NaN } },
      },
    },
    { data: { ...reply.data, tree: { ...reply.data.tree, currentKey: "r" } } },
  ])
    expect(() => validateReply("panelSnapshot", scope, { ...reply, ...change })).toThrow();
  const error = { code: "WRITER_BUSY", retryable: true, effect: "none" };
  expect(validateReply("indicator", scope, { ...scope, revisions, ok: false, error }).ok).toBe(false);
  expect(() =>
    validateReply("indicator", scope, { ...scope, revisions, ok: false, error: { ...error, detail: "unexpected" } }),
  ).toThrow();
});
test("reject unknown methods, invalid writes, out-of-range chains and message cross-talk", () => {
  const preset = snapshot().editor!.presets[0];
  const save = { ...scope, operationID: crypto.randomUUID(), expected: revisions, preset };
  expect(validInput("presetSave", save)).toBe(true);
  expect(validInput("constructor" as never, save)).toBe(false);
  for (const change of [
    { operationID: "bad" },
    { extra: true },
    { preset: { ...preset, roles: { deep: { models: Array(9).fill(model) } } } },
  ])
    expect(validInput("presetSave", { ...save, ...change })).toBe(false);
  expect(() =>
    validateReply(
      "quickHandoff",
      { ...scope, operationID: save.operationID, expected: revisions, model },
      { ...reply, data: operation(crypto.randomUUID(), "armed") },
    ),
  ).toThrow();
  const event = {
    eventID: "e",
    messageID: "m",
    at: 0,
    kind: "model",
    role: null,
    from: null,
    to: model,
    preset: null,
    reason: null,
    confirmed: true,
  };
  expect(() =>
    validateReply("turnEvents", { ...scope, messageIDs: ["other"] }, { ...reply, data: { events: [event] } }),
  ).toThrow();
});

test("Phase 6 legacy conditions restrict providers, windows and team selection separately from fallback IDs", () => {
  const source = { provider: "openai", period: "five_hour" };
  const value: RuleSet = {
    rules: [
      {
        id: "custom",
        enabled: true,
        then: { type: "select", preset: "default" },
        when: { id: "window", type: "reset-by", source, time: "23:59" },
      },
    ],
    fallback: { type: "select", preset: "day-shift" },
  };
  const input = { ...scope, expected: revisions, operationID: crypto.randomUUID(), value };
  expect(validInput("rulesSave", input)).toBe(true);
  const data = snapshot();
  data.editor!.team = value;
  expect(validateReply("panelSnapshot", scope, { ...reply, data }).ok).toBe(true);
  source.period = "week";
  expect(validInput("rulesSave", input)).toBe(false);
  source.period = "five_hour";
  source.provider = "opaque-id";
  expect(validInput("rulesSave", input)).toBe(false);
  source.provider = "zhipu";
  value.rules[0].then = { type: "select", preset: "custom" };
  expect(validInput("rulesSave", input)).toBe(false);
});

test("reject invalid IDs, settings, collections, pagination and private display strings", () => {
  const doc = snapshot().editor!,
    preset = doc.presets[0];
  const write = { ...scope, expected: revisions, operationID: crypto.randomUUID() };
  for (const change of [
    { roles: {} },
    { roles: { deep: { models: Array(9).fill(model) } } },
    { name: "day shift" },
    { name: "a\nb" },
    { slim: "prototype" },
  ])
    expect(validInput("presetSave", { ...write, preset: { ...preset, ...change } })).toBe(false);
  for (const field of ["handoffTimeoutMs", "maxAgeMs", "refreshIntervalMs"])
    for (const limit of [0, 86400001])
      expect(validInput("settingsSave", { ...write, value: { ...doc.settings, [field]: limit } })).toBe(false);
  expect(validInput("operationCancel", { ...scope, operationID: "not-uuid" })).toBe(false);
  expect(validInput("modelCatalog", { ...scope, limit: 129 })).toBe(false);
  expect(validInput("history", { ...scope, cursor: "c".repeat(513) })).toBe(false);
  const row = {
    providerID: "openai",
    providerLabel: "OpenAI",
    id: "family/m",
    name: "family/m",
    enabled: true,
    variants: [],
    defaultVariant: null,
  };
  const catalog = (m: object) =>
    validateReply("modelCatalog", scope, { ...reply, data: { models: [m], nextCursor: null, complete: true } });
  expect(catalog(row).ok).toBe(true);
  for (const label of ["a\x00b", "a\x1fb", "a\x7fb", "a\x85b", "a@b.example", "TypeError: test", "at example (line)", "file://example"]) {
    for (const field of ["providerLabel", "name"]) expect(() => catalog({ ...row, [field]: label })).toThrow();
    const quotaSources = [{ provider: "opaque-id", period: "month", label, state: "ready", supported: [] }];
    expect(() => validateReply("editorRead", scope, { ...reply, data: { ...doc, quotaSources } })).toThrow();
  }
});

test("wire request identifiers are bounded independently from operation UUIDs and quota labels", () => {
  for (const requestID of ["r.1:ok-yes_2", "r+1", "_a", "a".repeat(256)]) {
    const input = { ...scope, requestID };
    expect(validateReply("panelSnapshot", input, { ...reply, requestID }).ok).toBe(true);
    expect(validInput("operationStatus", { ...input, operationID: requestID })).toBe(false);
  }
  for (const requestID of [
    "",
    "a".repeat(257),
    "a/b",
    "x y",
    "x\n",
    "-bad",
    ".bad",
    "prototype",
    "constructor",
    "__proto__",
  ])
    expect(validInput("panelSnapshot", { ...scope, requestID })).toBe(false);
  const read = (label: string, provider = "openai", period = "week") =>
    validateReply("editorRead", scope, {
      ...reply,
      data: {
        ...snapshot().editor,
        quotaSources: [{ provider, period, state: "ready", label, supported: [] }],
      },
    });
  for (const [provider, name] of [
    ["openai", "OpenAI"],
    ["zhipu", "Zhipu"],
  ]) {
    for (const [period, window] of [
      ["five_hour", "5h"],
      ["week", "Weekly"],
    ]) {
      expect(read(`${provider} · ${period}`, provider, period).ok).toBe(true);
      expect(read(`${name} · ${window}`, provider, period).ok).toBe(true);
    }
  }
  for (const label of [
    "OpenAI · 5h",
    "zhipu · week",
    "Zhipu · Weekly",
    "Source 1",
    "Failure: details",
    "a/b",
    "a@b",
    "a\t",
    "x".repeat(65),
    ".hidden",
  ])
    expect(() => read(label)).toThrow();
});
