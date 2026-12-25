import { expect, test } from "bun:test";
import type {
  Action, Block, Decision, DecisionReason, Notice, PanelStateModel, Policy, PolicyHold, Preset, Status,
  StatusEvidence, TeamPolicy, TeamProof, V2,
} from "../gui/model";
import { panel } from "../gui/view";

// Policy v2: the Zhipu-led default is the fallback; gpt-led is chosen only by a rule.
const deep = { model: "zhipuai-coding-plan/glm-5.4", variant: "max" };
const coder = { model: "openai/gpt-5.3-codex", variant: "high" };
const base: Preset = { slim: "base", roles: { deep } };
const led: Preset = { slim: "fast", roles: { deep: coder, coordinator: deep } };
const policy: Policy = {
  version: 2, auto: true, presets: { default: base, "gpt-led": led }, maxAgeMs: 300000,
  rules: [{
    preset: "gpt-led",
    time: { timeZone: "Asia/Shanghai", days: [7], start: 1380, end: 60 },
    quota: { providerId: "openai", rowId: "openai.week", minPercentRemaining: 10 },
  }],
  fallback: "default",
};

// A top-level session bound to what a rule selects, with every critical role matching.
const observing: StatusEvidence = {
  session: "root",
  model: { providerID: "anthropic", id: "claude-opus-4-6", variant: "thinking" },
  slim: { status: "bound", presetName: "fast" },
  roles: [
    { role: "deep", status: "match", expected: coder, observed: coder },
    { role: "coordinator", status: "match", expected: deep, observed: deep },
  ],
  target: { preset: "gpt-led", reason: "rule matched", slim: "fast" },
  hold: null,
  apply: { eligible: true },
};
const status: Status = {
  enabled: false,
  decision: { at: 0, result: "hold", reason: "auto disabled" },
  recent: [],
  policy,
  evidence: observing,
};
const on: Status = { ...status, enabled: true, decision: { at: 0, result: "hold", reason: "auto enabled" } };
// Shapes the validator admits when nothing can be checked.
const invalid: Status = {
  enabled: false, decision: { at: 0, result: "hold", reason: "invalid configuration" }, recent: [], policy: null,
  evidence: {
    session: null, model: null, slim: { status: "unavailable" }, roles: null, target: null,
    hold: "invalid configuration", apply: { eligible: false, reason: "invalid" },
  },
};
const unidentified: Status = {
  ...status, evidence: {
    ...observing, session: "invalid", model: null, slim: { status: "unavailable" }, roles: null, target: null,
    hold: null, apply: { eligible: false, reason: "invalid" },
  },
};
const pendingSetting: Status = {
  ...status, decision: { at: 0, result: "hold", reason: "setting pending" }, evidence: {
    ...observing, slim: { status: "unavailable" }, roles: null, target: null,
    hold: null, apply: { eligible: false, reason: "stale" },
  },
};

/** Every member of `T`: a missing or extra member fails the type check. */
function complete<T extends string>() {
  return <L extends readonly T[]>(
    list: L & (Exclude<T, L[number]> extends never ? unknown : never),
  ): readonly T[] => list;
}

const reasons = complete<DecisionReason>()([
  "cancelled", "invalid configuration", "invalid timeout", "invalid session", "invalid control", "invalid setting",
  "session limit", "disable queued", "setting busy", "evaluation busy", "setting pending", "auto enabled",
  "auto disabled", "quota unavailable", "decision expired", "invalid time", "no matching rule", "child unbound",
  "child bound", "session unavailable", "preset unavailable", "apply unconfirmed", "apply timeout",
  "apply interrupted", "readback mismatch", "timeout", "operation unavailable", "evidence mismatch",
  "rule matched", "fallback", "earlier unknown", "condition unknown", "observed",
] as const);
const failures: DecisionReason[] = [
  "session unavailable", "preset unavailable", "apply unconfirmed", "apply timeout", "apply interrupted",
  "readback mismatch", "decision expired", "timeout", "operation unavailable", "evidence mismatch",
];
const blocks = complete<Block>()([
  "unverified", "unconfirmed", "no session", "invalid configuration", "setting pending", "invalid session",
  "unbound child", "child bound", "evidence mismatch", "no target", "stale", "unavailable",
] as const);
const notices = complete<Notice>()(["unverified", "unconfirmed"] as const);
const holdWords: Record<PolicyHold, string> = {
  "earlier unknown": "An earlier rule is unknown. The later recommendation cannot authorize a change.",
  "condition unknown": "No rule matched and an unknown rule prevents fallback.",
  observed: "An observe rule matched. Evaluation stops without a change.",
  "quota unavailable": "Quota information is unavailable.",
  "invalid time": "The current time could not be checked against the rules.",
  "no matching rule": "No rule matched and there is no fallback.",
  "invalid configuration": "The policy configuration is invalid.",
};

interface Node {
  kind?: "col" | "row" | "divider";
  props?: UiBoxProps & UiTextProps;
  children?: unknown[];
  text?: string;
  button?: UiButtonProps;
}

function render(
  change: Partial<PanelStateModel> = {},
  { mobile = false, ...props }: Partial<PanelProps> & { mobile?: boolean } = {},
) {
  const calls: Action[] = [];
  const group = (kind: "col" | "row") => (props: UiBoxProps, children: unknown[]) => ({ kind, props, children });
  // Only the kit the host guarantees; every node is kept as data.
  const ui = {
    col: group("col"), row: group("row"), divider: () => ({ kind: "divider" }),
    button: (button: UiButtonProps) => ({ button }),
    text: (text: string, props?: UiTextProps) => ({ text, props }),
  } as unknown as UiLibrary;
  const root = panel(ui, {
    active: true, sessionId: "private-session", directory: "private-directory",
    width: mobile ? 260 : 500, height: 650, placement: mobile ? "mobile" : "side", ...props,
  }, { available: true, blocked: {}, status, ...change }, action => calls.push(action));
  const nodes: Node[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    nodes.push(node as Node);
    for (const child of (node as Node).children ?? []) walk(child);
  };
  walk(root);
  const texts = nodes.flatMap(node => typeof node.text === "string" ? [{ text: node.text, props: node.props }] : []);
  const buttons = nodes.flatMap(node => node.button ? [node.button] : []);
  const lines = texts.map(label => label.text);
  return {
    calls, texts, buttons, lines,
    json: JSON.stringify(root),
    boxes: nodes.flatMap(node => node.kind ? [{ kind: node.kind, props: node.props ?? {} }] : []),
    /** The lines shown between one label and the next. */
    slice: (from: string, to: string) => lines.slice(lines.indexOf(from) + 1, lines.indexOf(to)),
    press: (key: Action) => buttons.find(button => button.key === key)?.onPress?.({} as UiEvent),
  };
}

const all = (reason: Block): PanelStateModel["blocked"] => ({ preview: reason, on: reason, off: reason, apply: reason });
const evidence = (change: Partial<StatusEvidence>, extra: Partial<Status> = {}): Status =>
  ({ ...status, ...extra, evidence: { ...observing, ...change } });
const offered = (view: ReturnType<typeof render>) =>
  view.buttons.filter(button => !button.disabled && button.onPress).map(button => button.key).sort();
const withheld = (view: ReturnType<typeof render>) =>
  view.buttons.filter(button => button.disabled && !button.onPress).map(button => button.key).sort();
const auto = (change: Partial<PanelStateModel>) => render(change).lines.find(line => line.startsWith("Auto · "));
const historyNote = "Newest first. Up to ten are kept, and only while the plugin is loaded.";
const checked = "Not checked for this reading.";

const source = { provider: "zhipu", period: "five_hour" } as const;
const go = { model: "opencode-go/muse-ember-1.1", variant: "max" };
const teamPolicy: TeamPolicy = {
  version: 3, auto: false, timeZone: "Asia/Shanghai", maxAgeMs: 300000,
  presets: {
    default: { slim: "default", roles: { deep: coder, designer: coder, fixer: coder } },
    "opencode-go": { slim: "opencode-go", roles: { deep: go, designer: go, fixer: go } },
    zhipu: { slim: "zhipu", roles: { deep, designer: deep, fixer: deep } },
  },
  fallback: { type: "select", preset: "zhipu" },
  rules: [
    { id: "r2", enabled: true, then: { type: "select", preset: "default" },
      when: { id: "pace", type: "all", children: [
        { id: "week", type: "pacing-surplus", source: { provider: "openai", period: "week" }, op: "gte", value: 15 },
      ] } },
    { id: "r1", enabled: true, then: { type: "select", preset: "opencode-go" },
      when: { id: "low", type: "remaining", source, op: "lte", value: 20 } },
    { id: "midday", enabled: true, then: { type: "observe" },
      when: { id: "lunch", type: "all", children: [
        { id: "days", type: "weekday", days: [1, 2] },
        { id: "time", type: "time-range", start: "12:00", end: "14:00" },
        { id: "task", type: "normal-task", value: false },
      ] } },
    { id: "peak", enabled: false, then: { type: "select", preset: "opencode-go" },
      when: { id: "windows", type: "any", children: [
        { id: "inactive", type: "window-state", source, value: "inactive-confirmed" },
        { id: "late", type: "not", child: { id: "reset", type: "reset-by", source, time: "19:00" } },
      ] } },
  ],
};
const proof: TeamProof = {
  rule: { id: "r1", action: "select", preset: "opencode-go" }, authorized: true, task: "none", unknown: [],
};
const matches = (expected: typeof go) => ["deep", "designer", "fixer"].map(role => ({
  role, status: "match" as const, expected, observed: expected,
}));
const teamStatus = (change: Partial<StatusEvidence> = {}) => evidence({
  slim: { status: "bound", presetName: "opencode-go" }, roles: matches(go),
  target: { preset: "opencode-go", reason: "rule matched", slim: "opencode-go" }, team: proof, ...change,
}, { policy: teamPolicy });

test("v3 separates this session’s Slim team, policy recommendation and native model on narrow panels", () => {
  const view = render({ status: teamStatus() }, { mobile: true });
  expect(view.lines).toContain("Verified: Slim reports opencode-go with every critical role matching.");
  expect(view.slice("This session’s active Slim binding", "Policy recommendation")).toContain("Bound to Slim preset opencode-go (opencode-go)");
  expect(view.slice("Policy recommendation", "Critical roles vs opencode-go")).toEqual([
    "opencode-go", "Winning rule: r1 · select", "Ordinary task: None", "Policy authorization: Yes", "Apply once: Eligible at last check",
  ]);
  expect(view.lines).toContain("anthropic/claude-opus-4-6 · thinking");
  expect(view.lines).toContain("Fallback: zhipu, only when every enabled rule is false.");
  expect(view.slice("Rules (4)", "Presets (3)").slice(2)).toEqual([
    "1. r2", "Select default", "pace: All (week: openai · weekly surplus over even spending ≥ 15 percentage points)",
    "2. r1", "Select opencode-go", "low: zhipu · 5-hour remaining ≤ 20%",
    "3. midday", "Observe only", "lunch: All (days: Mon, Tue; time: 12:00–14:00; task: No ordinary task)",
    "4. peak · Disabled", "Select opencode-go",
    "windows: Any (inactive: zhipu · 5-hour window confirmed inactive; late: Not (reset: zhipu · 5-hour resets by 19:00 today))",
  ]);
  for (const name of ["default", "opencode-go", "zhipu"]) expect(view.lines).toContain(`${name} → Slim preset ${name}`);
  expect(view.json).not.toMatch(/gpt-led|private-|fallback: default/i);
  expect(view.buttons.map(button => button.size)).toEqual(Array(5).fill("large"));
  expect(view.calls).toEqual([]);
  const fallback = render({ status: teamStatus({
    team: { ...proof, rule: null }, target: { preset: "zhipu", slim: "zhipu", reason: "fallback" },
    slim: { status: "bound", presetName: "zhipu" }, roles: matches(deep),
  }), outcome: { result: "unchanged", at: 0, preset: "zhipu", reason: "fallback" } });
  expect(fallback.lines).toContain("Fallback · all enabled rules were false");
  expect(fallback.json).not.toContain("the default is used");
});

test("v3 reports unknown nodes and a non-writable recommendation, observe, or no winner without inferring a team", () => {
  const unknown = [{ ruleId: "r2", nodeIds: ["pace", "week"] }];
  for (const [hold, team, winner, recommendation] of [
    ["earlier unknown", { ...proof, authorized: false, unknown }, "Winning rule: r1 · select", "opencode-go"],
    ["condition unknown", { ...proof, rule: null, authorized: false, unknown }, "No winning rule", "No recommendation"],
    ["observed", { ...proof, rule: { id: "midday", action: "observe", preset: null }, authorized: false, unknown },
      "Winning rule: midday · observe", "No recommendation"],
  ] as const) {
    const view = render({ status: teamStatus({
      hold, team, target: null, roles: null, apply: { eligible: false, reason: "no target" },
    }), blocked: { apply: "no target" } });
    expect(view.slice("Policy recommendation", "Critical roles")).toEqual([
      recommendation, winner, "Ordinary task: None", "Unknown rule: r2 · Nodes: pace, week",
      "Policy authorization: No", "Apply once: Not eligible · Policy selects no preset right now.",
    ]);
    expect(view.lines).toContain(holdWords[hold]);
    expect(view.lines).toContain("Not verified: no role comparison was reported for this session.");
    expect(view.json).not.toMatch(/status-success|Apply once would/);
    view.press("apply");
    view.press("preview");
    expect(view.calls).toEqual(["preview"]);
  }
  const unavailable = render({ status: teamStatus({
    hold: "quota unavailable", team: null, roles: null, target: null, apply: { eligible: false, reason: "no target" },
  }), blocked: { apply: "no target" } });
  expect(unavailable.lines).toContain("Not verified: no rule or authorization was reported.");
  expect(unavailable.json).not.toMatch(/Winning rule|Policy authorization: Yes|status-success/);
});

test("v3 compares observed pairs to the active team separately and never treats authorization as eligibility", () => {
  const roles = matches(go).map(row => ({ ...row, observed: deep, status: "mismatch" as const }));
  const slim = { status: "bound", presetName: "zhipu" } as const;
  const different = render({ status: teamStatus({ slim, roles }) });
  expect(different.lines.filter(line => line === "Active zhipu: zhipuai-coding-plan/glm-5.4 · max · Matches")).toHaveLength(3);
  expect(different.lines.filter(line => line === "Differs from opencode-go")).toHaveLength(3);
  expect(different.json).not.toContain("status-success");
  const blocked = render({ status: teamStatus({
    session: "child", slim, roles: [roles[0], { ...roles[1], observed: { ...deep, variant: "low" } },
      { ...roles[2], observed: { model: null, variant: null }, status: "missing" }],
    apply: { eligible: false, reason: "evidence mismatch" },
  }), blocked: { apply: "evidence mismatch" } });
  expect(blocked.lines).toContain("Active zhipu: zhipuai-coding-plan/glm-5.4 · max · Differs");
  expect(blocked.lines).toContain("Active zhipu: zhipuai-coding-plan/glm-5.4 · max · Not verified");
  expect(blocked.lines).toContain("Policy authorization: Yes");
  expect(blocked.lines).toContain("Apply once: Not eligible · The preset is bound, but not every critical role matches exactly.");
  expect(withheld(blocked)).toEqual(["apply"]);
  const stale = render({ status: teamStatus({ apply: { eligible: false, reason: "stale" } }), blocked: { apply: "stale" } });
  expect(stale.json).not.toMatch(/status-success|Verified:|set and verified now/);
  expect(stale.lines).toContain("Auto · Unconfirmed");
});

test("the panel is scoped to future children, labelled for assistive technology, and never shows host identifiers", () => {
  const view = render();
  expect(view.boxes[0]).toMatchObject({ kind: "col", props: { role: "region", label: "Trophilot session presets", scrollY: true } });
  expect(view.lines).toContain("These controls apply only to this session. Only its future child sessions use the preset. Running sessions stay unchanged.");
  expect(view.lines).toContain("A verified result is what Slim reports for future children. Trophilot cannot guarantee which model the host actually starts them with, and no control here changes this session’s own model.");
  expect(view.boxes.some(box => box.props.role === "region" && box.props.label === "Preset for future children")).toBe(true);
  for (const title of ["Session presets", "Future children", "One-time selection", "Recent decisions", "Policy · Read only"]) {
    expect(view.texts.find(label => label.text === title)?.props, title).toMatchObject({ role: "heading" });
  }
  expect(view.texts.find(label => label.text === "Auto · Off")?.props).toMatchObject({ role: "status" });
  // Rows wrap, so a narrow panel never clips a control or a model name.
  for (const box of view.boxes.filter(box => box.kind === "row")) expect(box.props.wrap).toBe(true);
  // Only the five agreed controls exist, in the order a reader meets them.
  expect(view.buttons.map(button => button.key)).toEqual(["refresh", "on", "off", "preview", "apply"]);
  expect(view.buttons.map(button => button.text)).toEqual(["Refresh", "Auto on", "Auto off", "Preview", "Apply once"]);
  // The session identity is read by the controller and never displayed.
  expect(view.json).not.toContain("private-");
  // The only percentage is the configured threshold, never a quota reading.
  expect(view.json.match(/\d+%/g)).toEqual(["10%"]);
});

test("the blocked map alone decides which gestures are offered", () => {
  for (const reason of blocks) {
    const view = render({ blocked: all(reason) });
    expect(withheld(view), reason).toEqual(["apply", "off", "on", "preview"]);
    expect(offered(view), reason).toEqual(["refresh"]);
  }
  for (const reason of ["unbound child", "child bound", "evidence mismatch", "no target", "stale", "unavailable"] as const) {
    const view = render({ blocked: { apply: reason } });
    expect(withheld(view), reason).toEqual(["apply"]);
    expect(offered(view), reason).toEqual(["off", "on", "preview", "refresh"]);
  }
  // One withheld control leaves its neighbours alone: the controller is the single arbiter.
  expect(withheld(render({ blocked: { on: "setting pending" } }))).toEqual(["on"]);
  // Unavailable: nothing is offered.
  expect(offered(render({ available: false, blocked: all("no session") }))).toEqual([]);
  expect(auto({ available: false, blocked: all("no session") })).toBe("Auto · Unavailable");
  // Busy: nothing is offered twice, and the running one says so.
  for (const pending of ["refresh", "preview", "on", "off", "apply"] as const) {
    const view = render({ pending });
    expect(offered(view), pending).toEqual([]);
    expect(view.buttons.filter(button => button.loading).map(button => button.key), pending).toEqual([pending]);
  }
});

test("every withheld gesture states its reason in plain words, on the control and above it", () => {
  for (const reason of blocks) {
    const view = render({ blocked: all(reason) });
    for (const key of ["preview", "on", "off", "apply"] as const) {
      const button = view.buttons.find(item => item.key === key);
      // A withheld control names its reason for assistive technology and for a pointer.
      expect(button?.label, reason).toBe(`${button?.text}. Unavailable: ${button?.help}`);
      // …and once more above the controls, as the reason they are unavailable.
      expect(view.lines.some(line => line.includes(button?.help ?? "\u0000")), reason).toBe(true);
      // A sentence in words, never the raw code.
      expect(button?.help).toMatch(/^[A-Z].+\.$/);
      expect(button?.help?.split(" ").length ?? 0).toBeGreaterThan(3);
    }
    expect(view.lines).not.toContain(reason);
  }
  // Withheld for Apply once alone, the reason sits under the buttons.
  const alone = [
    ["unbound child", "This is a child session with no preset of its own, so there is nothing to switch."],
    ["child bound", "This child session is bound to a preset the policy does not map, so it is not this session’s to change."],
    ["evidence mismatch", "The preset is bound, but not every critical role matches exactly."],
    ["stale", "This reading may be out of date because a change was in progress. Refresh to read again."],
    ["unavailable", "The preset binding for this session could not be read. Refresh to try again."],
  ] as const;
  for (const [reason, sentence] of alone) {
    const view = render({ blocked: { apply: reason } });
    expect(view.lines).toContain(`Apply once is unavailable: ${sentence}`);
    expect(view.texts.find(label => label.text === `Apply once is unavailable: ${sentence}`)?.props).toMatchObject({ role: "status" });
  }
  // When policy selects nothing, the reason says why.
  for (const [hold, sentence] of Object.entries(holdWords) as [PolicyHold, string][]) {
    const view = render({ blocked: { apply: "no target" }, status: evidence({ target: null, hold, roles: null }) });
    expect(view.lines).toContain(`Apply once is unavailable: Policy selects no preset right now. ${sentence}`);
  }
});

test("notices are enum values, shown as alerts in plain words", () => {
  const words: Record<Notice, string> = {
    unverified: "Not verified: Trophilot has no checked reading of this session. Refresh before making a change.",
    unconfirmed: "Not confirmed: a change was sent, but its result is unknown. It may still take effect. Refresh before trying again.",
  };
  for (const notice of notices) {
    const view = render({ notice, blocked: all(notice) });
    expect(view.texts.find(label => label.text === words[notice])?.props, notice).toMatchObject({ role: "alert" });
    expect(view.lines).not.toContain(notice);
    expect(offered(view)).toEqual(["refresh"]);
  }
  // An unconfirmed change never claims the setting either way.
  const view = render({
    uncertain: true, blocked: all("unconfirmed"), status: on,
    outcome: { at: 0, result: "unchanged", reason: "auto enabled" },
  });
  expect(view.lines).toContain("Auto · Unconfirmed");
  expect(view.lines).toContain("Session override not confirmed.");
  expect(view.lines).not.toContain("Confirmed: auto is on for this session.");
  // The same reason is shown as a status, not an alarm, while nothing has failed.
  expect(render({ uncertain: true, blocked: all("unconfirmed") }).lines).toContain(words.unconfirmed);
  expect(render({ blocked: all("unconfirmed") }).texts.find(label => label.text === words.unconfirmed)?.props).toMatchObject({ role: "status" });
});

test("auto reads from a verified status only, and an override is confirmed only by a matching readback", () => {
  expect(auto({})).toBe("Auto · Off");
  expect(auto({ status: on })).toBe("Auto · On");
  expect(auto({ status: undefined, blocked: all("unverified") })).toBe("Auto · Not verified");
  expect(auto({ status: invalid, blocked: all("invalid configuration") })).toBe("Auto · Invalid configuration");
  expect(auto({ status: pendingSetting, blocked: all("setting pending") })).toBe("Auto · Change pending");
  expect(auto({ uncertain: true, blocked: all("unconfirmed") })).toBe("Auto · Unconfirmed");
  expect(auto({ pending: "on" })).toBe("Auto · Turning auto on…");
  expect(auto({ pending: "refresh" })).toBe("Auto · Checking…");
  expect(auto({ pending: "apply" })).toBe("Auto · Applying once…");

  const lines = (change: Partial<PanelStateModel>) => render(change).lines;
  const turnedOn: Decision = { at: 0, result: "unchanged", reason: "auto enabled" };
  expect(lines({ outcome: turnedOn, status: on })).toContain("Confirmed: auto is on for this session.");
  expect(lines({ outcome: turnedOn })).toContain("Session override not confirmed.");
  // Another outcome never reads as an override.
  expect(lines({ outcome: { at: 0, result: "applied", reason: "rule matched", preset: "gpt-led" }, status: on }))
    .not.toContain("Confirmed: auto is on for this session.");
  // Invalidity is stated, not smoothed over.
  expect(lines({})).toContain("Configuration: Valid");
  expect(lines({ status: invalid })).toContain("Configuration: Invalid");
  expect(lines({ status: invalid, blocked: all("invalid configuration") })).toContain("Changes are unavailable right now: The policy configuration is invalid, so nothing can be changed until it is fixed.");
  expect(lines({ status: undefined })).toContain("Configuration: Not verified");
  expect(lines({ status: unidentified, blocked: all("invalid session") })).toContain("Changes are unavailable right now: This session could not be identified as a top-level or child session, so nothing is offered.");
  expect(lines({})).toContain("Last check 1970-01-01 00:00:00 UTC: Auto is off.");
  expect(lines({ status: on })).toContain("Last check 1970-01-01 00:00:00 UTC: Auto is on.");
});

test("the policy target, the Slim binding and the critical roles are separate checks, and the session’s own model is a separate fact", () => {
  const view = render();
  expect(view.lines).toContain("Verified: Slim reports gpt-led with every critical role matching.");
  expect(view.texts.find(label => label.text.startsWith("Verified:"))?.props).toMatchObject({ role: "status", color: "status-success" });
  expect(view.lines).toContain("Top-level session");
  // Target: the logical preset and the Slim preset the policy maps it to.
  expect(view.slice("Policy selects", "Slim binding for future children")).toEqual(["gpt-led → Slim preset fast", "A rule matched."]);
  // Binding: what Slim actually reports, with the logical preset it maps to.
  expect(view.slice("Slim binding for future children", "Critical roles")).toEqual(["Bound to Slim preset fast (gpt-led)", "Matches what policy selects."]);
  // Roles: what policy selects against what the binding reports, role by role.
  expect(view.slice("Critical roles", "This session’s own model")).toEqual([
    "deep", "Matches", "Needs: openai/gpt-5.3-codex · high", "Bound: openai/gpt-5.3-codex · high",
    "coordinator", "Matches", "Needs: zhipuai-coding-plan/glm-5.4 · max", "Bound: zhipuai-coding-plan/glm-5.4 · max",
  ]);
  // The native model is its own fact, never merged into the preset evidence.
  expect(view.slice("This session’s own model", "One-time selection")).toEqual([
    "anthropic/claude-opus-4-6 · thinking",
    "This is the model of the session you are in. It is separate from the preset future children inherit.",
    "A verified result is what Slim reports for future children. Trophilot cannot guarantee which model the host actually starts them with, and no control here changes this session’s own model.",
  ]);
  expect(view.lines).toContain("Apply once checks the policy again first. gpt-led is set and verified now, so it would switch only if the policy selects something else at that moment.");

  // Bound to the other mapped preset: roles are judged against what policy selects, not what is bound.
  const differs = render({ status: evidence({
    slim: { status: "bound", presetName: "base" },
    roles: [
      { role: "deep", status: "mismatch", expected: coder, observed: deep },
      { role: "coordinator", status: "missing", expected: deep, observed: { model: null, variant: null } },
    ],
  }) });
  expect(differs.lines).toContain("Differs: future children are set to default, while policy selects gpt-led.");
  expect(differs.texts.find(label => label.text.startsWith("Differs:"))?.props).toMatchObject({ role: "status", color: "status-warning" });
  expect(differs.slice("Slim binding for future children", "Critical roles")).toEqual(["Bound to Slim preset base (default)", "Differs from what policy selects (gpt-led)."]);
  expect(differs.slice("Critical roles", "This session’s own model")).toEqual([
    "deep", "Differs", "Needs: openai/gpt-5.3-codex · high", "Bound: zhipuai-coding-plan/glm-5.4 · max",
    "coordinator", "Not reported", "Needs: zhipuai-coding-plan/glm-5.4 · max", "Bound: nothing reported by Slim",
  ]);
  expect(differs.lines).toContain("Apply once would set future children to gpt-led (Slim preset fast). It checks the policy again first, so the choice may differ.");

  // A binding the policy does not map is named, not guessed at.
  const unmapped = render({ status: evidence({
    slim: { status: "bound", presetName: "other" },
    roles: [
      { role: "deep", status: "missing", expected: coder, observed: { model: null, variant: null } },
      { role: "coordinator", status: "missing", expected: deep, observed: { model: null, variant: null } },
    ],
  }) });
  expect(unmapped.lines).toContain("Differs: future children are set to Slim preset other, which the policy does not map. Policy selects gpt-led.");
  expect(unmapped.slice("Slim binding for future children", "Critical roles")).toEqual(["Bound to Slim preset other", "The policy does not map this preset."]);

  // The target's mapped name without every critical role proves nothing.
  const partial = render({ status: evidence({
    roles: [
      { role: "deep", status: "match", expected: coder, observed: coder },
      { role: "coordinator", status: "mismatch", expected: deep, observed: { model: deep.model, variant: "low" } },
    ],
    apply: { eligible: false, reason: "evidence mismatch" },
  }), blocked: { apply: "evidence mismatch" } });
  expect(partial.lines).toContain("Not verified: bound to gpt-led, but 1 of 2 critical roles does not match exactly.");
  expect(partial.texts.find(label => label.text.startsWith("Not verified:"))?.props).toMatchObject({ role: "status", color: "status-danger" });
  expect(partial.slice("Critical roles", "This session’s own model")).toEqual([
    "deep", "Matches", "Needs: openai/gpt-5.3-codex · high", "Bound: openai/gpt-5.3-codex · high",
    "coordinator", "Differs", "Needs: zhipuai-coding-plan/glm-5.4 · max", "Bound: zhipuai-coding-plan/glm-5.4 · low",
  ]);
  expect(partial.lines).toContain("Apply once is unavailable: The preset is bound, but not every critical role matches exactly.");
  const both = render({ status: evidence({
    roles: [
      { role: "deep", status: "missing", expected: coder, observed: { model: null, variant: null } },
      { role: "coordinator", status: "mismatch", expected: deep, observed: { model: null, variant: "max" } },
    ],
    apply: { eligible: false, reason: "evidence mismatch" },
  }) });
  expect(both.lines).toContain("Not verified: bound to gpt-led, but 2 of 2 critical roles do not match exactly.");
  expect(both.lines).toContain("Bound: model not reported · max");

  // A child with no preset of its own has nothing to switch, whatever policy selects.
  const unbound = { session: "child" as const, slim: { status: "unbound" as const }, roles: null };
  const child = render({ status: evidence({
    ...unbound, apply: { eligible: false, reason: "unbound child" },
  }), blocked: { apply: "unbound child" } });
  expect(child.lines).toContain("Child session");
  expect(child.lines).toContain("Nothing to switch: this child session has no preset of its own.");
  expect(child.slice("Slim binding for future children", "Critical roles")).toEqual(["No preset of its own", "This child session has nothing to switch."]);
  expect(child.lines).toContain("Apply once is unavailable: This is a child session with no preset of its own, so there is nothing to switch.");
  expect(child.lines).toContain("gpt-led → Slim preset fast");
  const childHeld = render({ status: evidence({
    ...unbound, target: null, hold: "quota unavailable", apply: { eligible: false, reason: "unbound child" },
  }), blocked: { apply: "unbound child" } });
  expect(childHeld.lines).toContain("Nothing to switch: this child session has no preset of its own. Quota information is unavailable.");

  // A child on a preset the policy does not map is not its own to change.
  const foreign = render({ status: evidence({
    session: "child", slim: { status: "bound", presetName: "other" },
    roles: [
      { role: "deep", status: "missing", expected: coder, observed: { model: null, variant: null } },
      { role: "coordinator", status: "missing", expected: deep, observed: { model: null, variant: null } },
    ],
    apply: { eligible: false, reason: "child bound" },
  }), blocked: { apply: "child bound" } });
  expect(foreign.slice("Slim binding for future children", "Critical roles")).toEqual([
    "Bound to Slim preset other", "The policy does not map this preset, so this child session cannot switch it.",
  ]);

  // Nothing is verified on a name that was not reported or a binding that could not be read.
  const unnamed = render({ status: evidence({ slim: { status: "bound", presetName: null } }) });
  expect(unnamed.lines).toContain("Not verified: a preset is bound, but its name was not reported.");
  expect(unnamed.slice("Slim binding for future children", "Critical roles")).toEqual(["Bound, but the preset name was not reported"]);
  const unreadable = render({ status: evidence({
    slim: { status: "unavailable" }, roles: null, apply: { eligible: false, reason: "unavailable" },
  }), blocked: { apply: "unavailable" } });
  expect(unreadable.lines).toContain("Not verified: the preset for future children could not be read.");
  expect(unreadable.slice("Slim binding for future children", "Critical roles")).toEqual(["Could not be read"]);
  expect(unreadable.lines).toContain("Not checked: Slim reports roles only while a named preset is bound.");

  // A fallback target reads as the fallback.
  expect(render({ status: evidence({
    slim: { status: "bound", presetName: "base" },
    roles: [{ role: "deep", status: "match", expected: deep, observed: deep }],
    target: { preset: "default", reason: "fallback", slim: "base" },
  }) }).slice("Policy selects", "This session’s own model")).toEqual([
    "default → Slim preset base", "No rule matched, so the default is used.",
    "Slim binding for future children", "Bound to Slim preset base (default)", "Matches what policy selects.",
    "Critical roles", "deep", "Matches", "Needs: zhipuai-coding-plan/glm-5.4 · max", "Bound: zhipuai-coding-plan/glm-5.4 · max",
  ]);

  // Stale: a reading that raced a change says so and withholds Apply once.
  const stale = { eligible: false as const, reason: "stale" as const };
  const raced = render({ status: evidence({ apply: stale }), blocked: { apply: "stale" } });
  expect(raced.lines).toContain("This reading may be out of date because a change was in progress. Refresh to read again.");
  expect(raced.lines).toContain("Apply once is unavailable: This reading may be out of date because a change was in progress. Refresh to read again.");

  // Withheld reports say what was not checked and why, and still show the model.
  const pending = render({ status: pendingSetting, blocked: all("setting pending") });
  expect(pending.lines).toContain("Not checked: an auto setting change is still in progress.");
  expect(pending.slice("Policy selects", "This session’s own model")).toEqual([
    checked, "Slim binding for future children", checked, "Critical roles", checked,
  ]);
  expect(pending.lines).not.toContain("This reading may be out of date because a change was in progress. Refresh to read again.");
  const unknown = render({ status: unidentified, blocked: all("invalid session") });
  expect(unknown.lines).toContain("Not checked: this session could not be identified.");
  expect(unknown.lines).toContain("Could not be identified");
  expect(unknown.slice("Policy selects", "This session’s own model")).toEqual([
    checked, "Slim binding for future children", checked, "Critical roles", checked,
  ]);
  expect(unknown.lines).toContain("Not reported by the host");
  const broken = render({ status: invalid, blocked: all("invalid configuration") });
  expect(broken.lines).toContain("Not checked: the policy configuration is invalid.");
  expect(broken.lines).toContain("Not read");
  expect(broken.slice("Policy selects", "This session’s own model")).toEqual([
    checked, "Slim binding for future children", checked, "Critical roles", checked,
  ]);
  // There is no policy to show when it is invalid.
  expect(broken.lines).not.toContain("Policy · Read only");
});

test("a matching reading is never claimed as verified while it is stale or unsettled", () => {
  /** The verdict over the facts and the line after it. */
  const verdict = (view: ReturnType<typeof render>) => {
    const at = view.lines.indexOf("Future children") + 1;
    return {
      text: view.lines[at], next: view.lines[at + 1],
      props: view.texts.find(label => label.text === view.lines[at])?.props,
    };
  };
  const claims = (view: ReturnType<typeof render>, text: string, next: string, color: string, label = text) => {
    const found = verdict(view);
    expect([found.text, found.next], label).toEqual([text, next]);
    expect(found.props, label).toMatchObject({ role: "status", color });
  };
  const unclaimed = (view: ReturnType<typeof render>, label: string) =>
    expect(view.lines.some(line => line.startsWith("Verified:")), label).toBe(false);
  const staleWords = "This reading may be out of date because a change was in progress. Refresh to read again.";
  const pendingWords = "These facts are from the last completed reading. They are not confirmed while a change or a check is in progress.";
  const uncertainWords = "These facts are not confirmed to hold now, because a change sent earlier may still take effect. Refresh to read again.";
  const shown = "Not confirmed: Slim reported gpt-led with every critical role matching.";

  // Settled and fresh: the only reading that earns the affirmative verdict, with nothing to qualify it.
  const settled = render();
  claims(settled, "Verified: Slim reports gpt-led with every critical role matching.", "Session", "status-success");

  // The server marked an otherwise matching observation stale.
  const raced = render({ status: evidence({ apply: { eligible: false, reason: "stale" } }), blocked: { apply: "stale" } });
  claims(raced, shown, staleWords, "status-warning", "server stale");
  unclaimed(raced, "server stale");
  expect(raced.texts.find(label => label.text === staleWords)?.props).toMatchObject({ role: "status", color: "status-warning" });
  expect(withheld(raced)).toEqual(["apply"]);
  expect(raced.lines).toContain(`Apply once is unavailable: ${staleWords}`);

  // The same reading while a change is being made is only the last completed one.
  for (const pending of ["apply", "on", "off", "refresh", "preview"] as const) {
    const view = render({ pending });
    claims(view, shown, pendingWords, "status-warning", pending);
    unclaimed(view, pending);
    expect(offered(view), pending).toEqual([]);
    expect(view.lines.some(line => line.startsWith("Apply once")), pending).toBe(false);
  }

  // A change sent earlier may still land, whether or not anything failed.
  for (const [label, change] of [
    ["racing", { uncertain: true, blocked: all("unconfirmed") }],
    ["failed", { uncertain: true, notice: "unconfirmed", blocked: all("unconfirmed") }],
  ] as const satisfies readonly [string, Partial<PanelStateModel>][]) {
    const view = render(change);
    claims(view, shown, uncertainWords, "status-warning", label);
    unclaimed(view, label);
    expect(offered(view), label).toEqual(["refresh"]);
    expect(view.lines.some(line => line.startsWith("Apply once")), label).toBe(false);
  }

  // A reading that already differs says it is the last one, too.
  const differs = render({ pending: "apply", status: evidence({
    slim: { status: "bound", presetName: "base" },
    roles: [
      { role: "deep", status: "mismatch", expected: coder, observed: deep },
      { role: "coordinator", status: "missing", expected: deep, observed: { model: null, variant: null } },
    ],
  }) });
  claims(differs, "Differs: future children are set to default, while policy selects gpt-led.", pendingWords, "status-warning", "differs while applying");

  // Nothing read, nothing to qualify.
  const changingSetting = render({ status: pendingSetting, blocked: all("setting pending") });
  claims(changingSetting, "Not checked: an auto setting change is still in progress.", "Session", "text-strong", "not checked");
  expect(changingSetting.lines).not.toContain(staleWords);
  expect(changingSetting.lines).not.toContain(pendingWords);

  // Apply once checks the policy again, so even a verified reading is no promise about its result.
  const again = "Apply once checks the policy again first. gpt-led is set and verified now, so it would switch only if the policy selects something else at that moment.";
  expect(settled.lines).toContain(again);
  expect(settled.texts.find(label => label.text === again)?.props).toMatchObject({ role: "status" });
  for (const [label, view] of [["settled", settled], ["server stale", raced], ["differs while applying", differs], ["not checked", changingSetting]] as const) {
    expect(view.json, label).not.toContain("would change nothing");
    expect(view.json, label).not.toContain("already set and verified");
  }
});

test("a stale reading never confirms auto or leaves a green claim", () => {
  const stale = { eligible: false as const, reason: "stale" as const };
  const staleOff: Status = { ...status, evidence: { ...observing, apply: stale } };
  const staleOn: Status = { ...on, evidence: { ...observing, apply: stale } };
  for (const [label, status] of [["off", staleOff], ["on", staleOn]] as const) {
    const view = render({ status, blocked: { apply: "stale" } });
    expect(auto({ status, blocked: { apply: "stale" } }), label).toBe("Auto · Unconfirmed");
    expect(view.lines, label).not.toContain("Auto · On");
    expect(view.lines, label).not.toContain("Auto · Off");
    expect(view.lines.some(line => line.startsWith("Verified:")), label).toBe(false);
    expect(view.lines, label).not.toContain("Confirmed: auto is on for this session.");
    expect(view.lines, label).not.toContain("Confirmed: auto is off for this session.");
    expect(view.json, label).not.toContain("status-success");
    expect(view.json, label).not.toContain("set and verified now");
  }
  // A matching override from before the stale reading cannot confirm itself.
  const override = render({
    status: staleOn, blocked: { apply: "stale" },
    outcome: { at: 0, result: "unchanged", reason: "auto enabled" },
  });
  expect(override.lines).toContain("Auto · Unconfirmed");
  expect(override.lines).toContain("Session override not confirmed.");
  expect(override.lines).not.toContain("Confirmed: auto is on for this session.");
  expect(override.json).not.toContain("status-success");
});

test("a result that contradicts the reading never leaves a green claim", () => {
  const noGreen = (view: ReturnType<typeof render>, label: string) => {
    expect(view.json, label).not.toContain("status-success");
    expect(view.lines.some(line => line.startsWith("Verified:")), label).toBe(false);
    expect(view.lines, label).not.toContain("Auto · On");
    expect(view.lines, label).not.toContain("Auto · Off");
    expect(view.lines.some(line => line.startsWith("Confirmed: auto is")), label).toBe(false);
    expect(view.json, label).not.toContain("set and verified now");
    expect(view.json, label).not.toContain("would change nothing");
    expect(view.json, label).not.toContain("already set and verified");
  };
  const contradicted = "These facts are not confirmed to hold now, because the last result disagrees with this reading. Refresh to read again.";
  const unbound = { at: 0, result: "hold", reason: "child unbound" } as const;
  const childBound: Status = { ...status, evidence: { ...observing, session: "child" } };

  // Preview says the child is unbound while the last reading claims a verified binding.
  for (const [label, current] of [["root", status], ["bound child", childBound]] as const) {
    const change = { status: current, outcome: { ...unbound }, blocked: { apply: "unbound child" as const } };
    const view = render(change);
    expect(view.lines, label).toContain(contradicted);
    expect(view.lines, label).toContain("Not confirmed: Slim reported gpt-led with every critical role matching.");
    expect(view.texts.find(node => node.text?.startsWith("Not confirmed:"))?.props, label)
      .toMatchObject({ role: "status", color: "status-warning" });
    expect(auto(change), label).toBe("Auto · Unconfirmed");
    noGreen(view, label);
  }

  // A preview cannot both select another preset and agree with the reading.
  const other = render({ outcome: { at: 0, result: "selected", reason: "rule matched", preset: "default" } });
  expect(other.lines).toContain(contradicted);
  expect(other.lines).toContain("default → Slim preset base");
  noGreen(other, "selected other");

  // A preview that selects a preset says it was not already proven.
  const selected = render({ outcome: { at: 0, result: "selected", reason: "rule matched", preset: "gpt-led" } });
  expect(selected.lines).toContain(contradicted);
  noGreen(selected, "selected verified");

  // A failed result also means the settled reading cannot be claimed now.
  const failed = render({ outcome: { at: 60_000, result: "failed", reason: "evidence mismatch", preset: "gpt-led" } });
  expect(failed.lines).toContain(contradicted);
  noGreen(failed, "failed");
});

test("cancellation and expiry allow for a change that already landed", () => {
  for (const [reason, sentence] of [
    ["cancelled", "Cancelled. A change may already have been sent and may still take effect. Refresh before trying again."],
    ["decision expired", "The policy’s choice changed while the change was in progress. A change may already have been sent and may still take effect. Refresh before trying again."],
  ] as const) {
    const view = render({ status: { ...status, recent: [{ at: 0, result: "hold", reason }] } });
    expect(view.lines, reason).toContain(sentence);
    expect(sentence, reason).not.toMatch(/before anything changed|before it could be applied/i);
    expect(sentence, reason).toMatch(/may already have been sent/i);
    expect(sentence, reason).toMatch(/may still take effect/i);
    expect(sentence, reason).toMatch(/refresh/i);
    expect(sentence, reason).toMatch(/trying again/i);
  }
  // A cancelled hold may follow a dispatched change, so it is never "No change".
  const cancelled: Decision = { at: 0, result: "hold", reason: "cancelled" };
  const sentence = "Cancelled. A change may already have been sent and may still take effect. Refresh before trying again.";
  const recent = render({ status: { ...status, recent: [cancelled] } });
  const at = recent.lines.indexOf(historyNote);
  expect(recent.lines.slice(at + 1, at + 4)).toEqual(["Cancelled", sentence, "1970-01-01 00:00:00 UTC"]);
  expect(recent.slice("Recent decisions", "Policy · Read only")).not.toContain("No change");
  const last = render({ outcome: cancelled });
  expect(last.slice("Last result", "Recent decisions")).toEqual(["Cancelled", sentence, "1970-01-01 00:00:00 UTC"]);
  expect(last.slice("Last result", "Recent decisions")).not.toContain("No change");
});

test("the read-only policy shows the Zhipu-led default as the fallback and gpt-led only by rule, with every rule in order", () => {
  const view = render();
  expect(view.boxes.some(box => box.props.role === "region" && box.props.label === "Preset policy")).toBe(true);
  expect(view.lines.slice(view.lines.indexOf("Policy · Read only"))).toEqual([
    "Policy · Read only",
    "Auto by default: On",
    "Fallback: default, used when no rule matches",
    "Maximum quota age: 300000 ms",
    "Presets (2)",
    "Each preset is one Slim preset with a team of critical roles. Every role must use exactly the model and variant listed.",
    "default",
    "The fallback. Used when no rule matches.",
    "Led by deep: zhipuai-coding-plan/glm-5.4 · max",
    "Slim preset: base",
    "Critical roles (1)",
    "deep: zhipuai-coding-plan/glm-5.4 · max",
    "gpt-led",
    "Chosen only by a rule that matches. Never the fallback.",
    "Led by deep: openai/gpt-5.3-codex · high",
    "Slim preset: fast",
    "Critical roles (2)",
    "deep: openai/gpt-5.3-codex · high",
    "coordinator: zhipuai-coding-plan/glm-5.4 · max",
    "Rules (1)",
    "First match wins. Both conditions must pass when listed together. End times are exclusive.",
    "Every quota row must be available and fresh, even for the fallback.",
    "1. gpt-led → Slim preset fast",
    "Sun · 23:00–01:00 (next day) · Asia/Shanghai",
    "At least 10% remaining",
    "Quota row: openai · openai.week",
  ]);

  // Without a gpt-led preset nothing can choose it, and the default is all there is.
  const solo = render({ status: evidence({
    slim: { status: "bound", presetName: "base" },
    roles: [{ role: "deep", status: "match", expected: deep, observed: deep }],
    target: { preset: "default", reason: "fallback", slim: "base" },
  }, { policy: { ...policy, auto: false, presets: { default: base }, rules: [] } }) });
  expect(solo.lines).toContain("Auto by default: Off");
  expect(solo.lines).toContain("No gpt-led preset is defined, so no rule can choose it.");
  expect(solo.lines).not.toContain("gpt-led");
  expect(solo.lines).not.toContain("Every quota row must be available and fresh, even for the fallback.");
  expect(solo.lines.slice(solo.lines.indexOf("Presets (1)"), solo.lines.indexOf("No gpt-led preset is defined, so no rule can choose it."))).toEqual([
    "Presets (1)",
    "Each preset is one Slim preset with a team of critical roles. Every role must use exactly the model and variant listed.",
    "default", "The fallback. Used when no rule matches.", "Led by deep: zhipuai-coding-plan/glm-5.4 · max",
    "Slim preset: base", "Critical roles (1)", "deep: zhipuai-coding-plan/glm-5.4 · max",
  ]);
  expect(solo.lines).toContain("Verified: Slim reports default with every critical role matching.");
  expect(solo.lines).toContain("Apply once checks the policy again first. default is set and verified now, so it would switch only if the policy selects something else at that moment.");

  // Narrow and long: every rule survives, in order, inside a scrolling panel.
  const rules = Array.from({ length: 64 }, (_, index): V2["rules"][number] => ({
    preset: "gpt-led", time: { timeZone: "UTC", start: index * 15, end: index * 15 + 15 },
  }));
  const mobile = render({ status: { ...status, policy: { ...policy, rules } } }, { mobile: true });
  expect(mobile.lines.filter(line => /^\d+\. gpt-led → Slim preset fast$/.test(line))).toHaveLength(64);
  expect(mobile.lines).toContain("Rules (64)");
  expect(mobile.lines).toContain("1. gpt-led → Slim preset fast");
  expect(mobile.lines).toContain("64. gpt-led → Slim preset fast");
  expect(mobile.lines).toContain("Daily · 00:00–00:15 · UTC");
  expect(mobile.lines).toContain("Daily · 15:45–16:00 · UTC");
  expect(mobile.lines).not.toContain("Every quota row must be available and fresh, even for the fallback.");
  expect(mobile.boxes[0].props.scrollY).toBe(true);
  expect(mobile.boxes.filter(box => box.kind === "row").every(box => box.props.wrap)).toBe(true);
  expect(mobile.buttons.map(button => button.size)).toEqual(["large", "large", "large", "large", "large"]);
  expect(mobile.buttons).toHaveLength(5);
});

test("preview, results and history are worded outcomes with plain reasons and times", () => {
  const preview: Decision = { at: 0, result: "selected", reason: "rule matched", preset: "gpt-led" };
  const failed: Decision = { at: 60_000, result: "failed", reason: "apply timeout", preset: "gpt-led" };
  const view = render({ outcome: preview, status: { ...status, recent: [preview, failed] } });
  expect(view.slice("Preview", "Recent decisions")).toEqual([
    "Selected in preview", "gpt-led → Slim preset fast", "A rule matched.", "1970-01-01 00:00:00 UTC",
  ]);
  expect(view.slice("Recent decisions", "Policy · Read only")).toEqual([
    historyNote,
    "Selected in preview", "gpt-led → Slim preset fast", "A rule matched.", "1970-01-01 00:00:00 UTC",
    "Failed", "gpt-led → Slim preset fast", "Applying timed out. The preset may or may not have been applied.", "1970-01-01 00:01:00 UTC",
  ]);
  expect(render({ outcome: failed }).lines).toContain("Last result");
  expect(render().lines).toContain("No decisions recorded yet.");

  // Every reason a decision can carry reads as a sentence, never as its code.
  for (const reason of reasons) {
    const item: Decision = { at: 0, result: failures.includes(reason) ? "failed" : "hold", reason };
    const label = item.result === "failed" ? "Failed" : reason === "cancelled" ? "Cancelled" : "No change";
    const history = render({ status: { ...status, recent: [item] } });
    const at = history.lines.indexOf(historyNote);
    const [shown, sentence, time] = history.lines.slice(at + 1, at + 4);
    expect([shown, time], reason).toEqual([label, "1970-01-01 00:00:00 UTC"]);
    expect(sentence, reason).toMatch(/^[A-Z].+\.$/);
    expect(history.lines).not.toContain(reason);
    // The same reason in the last result, beside the preset it names.
    const last = render({ outcome: { ...item, preset: "gpt-led" } });
    expect(last.slice("Last result", "Recent decisions"), reason).toEqual([
      label, "gpt-led → Slim preset fast", sentence, "1970-01-01 00:00:00 UTC",
    ]);
  }
  // Consequences a reader must not miss are spelled out.
  const said = (reason: DecisionReason) => render({ outcome: { at: 0, result: "hold", reason } }).lines;
  expect(said("disable queued")).toContain("Auto off is queued behind a change already in progress. It is not saved yet.");
  expect(said("child unbound")).toContain("This child session has no preset of its own.");
  expect(said("session limit")).toContain("The limit on tracked sessions was reached, so nothing was changed.");
  expect(render({ outcome: failed }).lines).toContain("Applying timed out. The preset may or may not have been applied.");
  expect(render().lines).toContain("A timed-out change may still take effect. There’s no automatic rollback.");

  // Every result has a worded label.
  for (const [result, label] of [
    ["hold", "No change"], ["selected", "Selected in preview"], ["unchanged", "Already set"], ["applied", "Applied"], ["failed", "Failed"],
  ] as const) {
    const history = render({ status: { ...status, recent: [{ at: 0, result, reason: "rule matched", preset: "gpt-led" }] } });
    expect(history.lines, result).toContain(label);
    expect(history.lines).not.toContain(result);
  }
  // An auto override is recorded as such, without a policy reason.
  const overrides = render({ status: { ...status, recent: [
    { at: 0, result: "unchanged", reason: "auto disabled" }, { at: 0, result: "hold", reason: "setting busy" },
  ] } });
  expect(overrides.slice("Recent decisions", "Policy · Read only")).toEqual([
    historyNote,
    "Session override · Off", "1970-01-01 00:00:00 UTC",
    "No change", "An auto setting change is already in progress.", "1970-01-01 00:00:00 UTC",
  ]);
});

test("rendering never dispatches, and only an offered control dispatches its own action", () => {
  const view = render();
  expect(view.calls).toEqual([]);
  for (const key of ["refresh", "preview", "on", "off", "apply"] as const) view.press(key);
  expect(view.calls).toEqual(["refresh", "preview", "on", "off", "apply"]);
  // A withheld, busy or unavailable control has no handler to press; its offered neighbours still do.
  for (const [change, dispatched] of [
    [{ blocked: { apply: "unbound child" as const } }, ["refresh", "preview", "on", "off"]],
    [{ pending: "apply" as const }, []],
    [{ available: false, blocked: all("no session") }, []],
  ] as const satisfies readonly [Partial<PanelStateModel>, Action[]][]) {
    const view = render(change);
    for (const key of ["refresh", "preview", "on", "off", "apply"] as const) view.press(key);
    expect(view.calls).toEqual(dispatched);
  }
  // Disabled never depends on the order of keys: a refresh stays offered.
  const partial = render({ blocked: { apply: "stale" } });
  partial.press("refresh");
  partial.press("apply");
  expect(partial.calls).toEqual(["refresh"]);
});
