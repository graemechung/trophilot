import type {
  Action, Block, Decision, DecisionReason, NativeModel, Notice, PanelStateModel, Policy, PolicyHold, Preset,
  PresetName, RoleEvidence, RoleRequirement, SessionKind, StatusEvidence, TeamCondition, TeamPolicy,
  TeamPresetName, TimeWindow,
} from "./model.ts";

// A pure function of controller state. The panel decides nothing: a gesture is
// offered exactly when the controller has not withheld it, and every reason is
// written out in plain words from the closed enums the validator accepts.

const gestures: Action[] = ["preview", "on", "off", "apply"];
const presets = ["default", "gpt-led"] as const;
const teams: TeamPresetName[] = ["default", "opencode-go", "zhipu"];
const teamRoles = ["deep", "designer", "fixer"] as const;

/** Shared text styles, frozen so the host decodes each one once. */
const HEADING = Object.freeze({ role: "heading", weight: "semibold", color: "text-strong", size: 15 } as const);
const TITLE = Object.freeze({ weight: "semibold", color: "text-strong", size: 13 } as const);
const LABEL = Object.freeze({ size: 12, weight: "medium", color: "text-weak" } as const);
const NAME = Object.freeze({ mono: true, weight: "semibold", color: "text-strong", wrap: true } as const);
const NOTE = Object.freeze({ color: "text-weak", lineHeight: 18, wrap: true } as const);
const PART = Object.freeze({ size: 12, lineHeight: 17, wrap: true, color: "text-weak" } as const);
const VALUE = Object.freeze({ mono: true, selectable: true, wrap: true, color: "text-strong" } as const);
const TIME = Object.freeze({ size: 12, tabular: true, color: "text-weak" } as const);
const STATUS = Object.freeze({ role: "status", wrap: true } as const);
const ALERT = Object.freeze({ role: "alert", wrap: true } as const);
const CARD = Object.freeze({ pad: 10, radius: 8, fill: "surface-1" } as const);

const pendingLabels: Record<Action, string> = {
  refresh: "Checking…",
  preview: "Previewing…",
  on: "Turning auto on…",
  off: "Turning auto off…",
  apply: "Applying once…",
};

const noticeText: Record<Notice, string> = {
  unverified: "Not verified: Trophilot has no checked reading of this session. Refresh before making a change.",
  unconfirmed: "Not confirmed: a change was sent, but its result is unknown. It may still take effect. Refresh before trying again.",
};

/** Why a gesture is withheld. The two notices also serve when they are the reason. */
const blockText: Record<Block, string> = {
  unverified: noticeText.unverified,
  unconfirmed: noticeText.unconfirmed,
  "no session": "This panel is not attached to a session. Open it from a session.",
  "invalid configuration": "The policy configuration is invalid, so nothing can be changed until it is fixed.",
  "setting pending": "An auto setting change is still in progress. Refresh to check again.",
  "invalid session": "This session could not be identified as a top-level or child session, so nothing is offered.",
  "unbound child": "This is a child session with no preset of its own, so there is nothing to switch.",
  "child bound": "This child session is bound to a preset the policy does not map, so it is not this session’s to change.",
  "evidence mismatch": "The preset is bound, but not every critical role matches exactly.",
  "no target": "Policy selects no preset right now.",
  stale: "This reading may be out of date because a change was in progress. Refresh to read again.",
  unavailable: "The preset binding for this session could not be read. Refresh to try again.",
};

const holdText: Record<PolicyHold, string> = {
  "earlier unknown": "An earlier rule is unknown. The later recommendation cannot authorize a change.",
  "condition unknown": "No rule matched and an unknown rule prevents fallback.",
  observed: "An observe rule matched. Evaluation stops without a change.",
  "quota unavailable": "Quota information is unavailable.",
  "invalid time": "The current time could not be checked against the rules.",
  "no matching rule": "No rule matched and there is no fallback.",
  "invalid configuration": "The policy configuration is invalid.",
};

/** Every reason a decision can carry. */
const reasonText: Record<DecisionReason, string> = {
  ...holdText,
  cancelled: "Cancelled. A change may already have been sent and may still take effect. Refresh before trying again.",
  "invalid configuration": "The policy configuration is invalid.",
  "invalid timeout": "The time limit for the request was not valid.",
  "invalid session": "This session could not be identified.",
  "invalid control": "The control requested was not valid.",
  "invalid setting": "The auto setting requested was not valid.",
  "session limit": "The limit on tracked sessions was reached, so nothing was changed.",
  "disable queued": "Auto off is queued behind a change already in progress. It is not saved yet.",
  "setting busy": "An auto setting change is already in progress.",
  "evaluation busy": "Another evaluation is already in progress.",
  "setting pending": "An auto setting change is still in progress.",
  "auto enabled": "Auto is on.",
  "auto disabled": "Auto is off.",
  "quota unavailable": "Quota information is unavailable.",
  "decision expired": "The policy’s choice changed while the change was in progress. A change may already have been sent and may still take effect. Refresh before trying again.",
  "invalid time": "The current time could not be checked against the rules.",
  "no matching rule": "No rule matched and there is no fallback.",
  "child unbound": "This child session has no preset of its own.",
  "child bound": "This child session is bound to a preset the policy does not map.",
  "session unavailable": "The session could not be read.",
  "preset unavailable": "The preset binding could not be read.",
  "apply unconfirmed": "The preset was sent, but Slim did not confirm it. It may or may not have been applied.",
  "apply timeout": "Applying timed out. The preset may or may not have been applied.",
  "apply interrupted": "Applying was interrupted. The preset may or may not have been applied.",
  "readback mismatch": "Reading the preset back did not match what was applied.",
  timeout: "The request timed out.",
  "operation unavailable": "The operation is unavailable right now.",
  "evidence mismatch": "The preset is bound, but not every critical role matches exactly.",
  "rule matched": "A rule matched.",
  fallback: "No rule matched, so the default is used.",
};

const resultText: Record<Decision["result"], string> = {
  hold: "No change",
  selected: "Selected in preview",
  unchanged: "Already set",
  applied: "Applied",
  failed: "Failed",
};

/** A hold that may follow a dispatched change is not "No change". */
function resultLabel(item: Decision): string {
  return item.result === "hold" && item.reason === "cancelled" ? "Cancelled" : resultText[item.result];
}

const sessionText: Record<SessionKind, string> = {
  root: "Top-level session",
  child: "Child session",
  invalid: "Could not be identified",
};

const roleText: Record<RoleEvidence["status"], string> = {
  match: "Matches",
  mismatch: "Differs",
  missing: "Not reported",
};

type Tone = "success" | "warning" | "danger" | "neutral";

const ink: Record<Tone, SemanticToken> = {
  success: "status-success",
  warning: "status-warning",
  danger: "status-danger",
  neutral: "text-strong",
};

const roleTone: Record<RoleEvidence["status"], Tone> = {
  match: "success",
  mismatch: "danger",
  missing: "warning",
};

function autoMode({ available, pending, status, uncertain, notice }: PanelStateModel, cause?: Unsettled): string {
  if (!available) return "Unavailable";
  if (pending) return pendingLabels[pending];
  if (!status) return "Not verified";
  if (notice === "unverified") return "Not verified";
  if (!status.policy) return "Invalid configuration";
  if (status.decision.reason === "setting pending") return "Change pending";
  // A sent change may still land, and a stale or contradicted reading cannot
  // confirm the setting either way.
  if (cause || uncertain || notice === "unconfirmed" || status.decision.result !== "hold") return "Unconfirmed";
  return status.enabled ? "On" : "Off";
}

function overrideMode(item?: Decision): "On" | "Off" | undefined {
  if (item?.result !== "unchanged") return;
  if (item.reason === "auto enabled") return "On";
  if (item.reason === "auto disabled") return "Off";
}

/** The one reason every gesture shares, when all are withheld alike. */
function commonBlock(blocked: PanelStateModel["blocked"]): Block | undefined {
  const [first, ...rest] = gestures.map(action => blocked[action]);
  return first !== undefined && rest.every(reason => reason === first) ? first : undefined;
}

/** The two notices, when they are the reason every gesture is withheld. */
function isNotice(block: Block): block is Notice {
  return block === "unverified" || block === "unconfirmed";
}

function withheldText(block: Block, evidence: StatusEvidence | null): string {
  const hold = block === "no target" ? evidence?.hold : null;
  return hold ? `${blockText[block]} ${holdText[hold]}` : blockText[block];
}

/** The logical preset the policy maps to a Slim name, if any. */
function ownerOf(policy: Policy, slim: string): PresetName | undefined {
  if (policy.version === 3) return teams.find(name => policy.presets[name].slim === slim);
  return presets.find(name => policy.presets[name]?.slim === slim);
}

function requirement({ model, variant }: RoleRequirement): string {
  return `${model} · ${variant}`;
}

function modelLine({ providerID, id, variant }: NativeModel): string {
  return variant ? `${providerID}/${id} · ${variant}` : `${providerID}/${id}`;
}

function timestamp(at: number): string {
  const date = new Date(at);
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC")
    : "Time unavailable";
}

function clock(minutes: number): string {
  return [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, "0")).join(":");
}

function windowLabel(time: TimeWindow): string {
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const days = time.days?.map(day => weekdays[day - 1]).join(", ") ?? "Daily";
  const overnight = time.end < time.start ? " (next day)" : "";
  return `${days} · ${clock(time.start)}–${clock(time.end)}${overnight} · ${time.timeZone}`;
}

interface Reading {
  tone: Tone;
  text: string;
  /** Whether the report could observe the target, the binding and the roles. */
  checked: boolean;
  /** Why the facts are not confirmed to hold now; absent for a settled reading. */
  caveat?: string;
}

/**
 * Why what was read is not confirmed to hold now. `stale` is the server's own
 * mark on an observation that raced a change. The others are the panel's:
 * the facts are from before a request still in flight, a change sent earlier
 * may still land, or the last result disagrees with the reading.
 */
type Unsettled = "pending" | "uncertain" | "stale" | "contradicted";

const unsettledText: Record<Unsettled, string> = {
  stale: blockText.stale,
  pending: "These facts are from the last completed reading. They are not confirmed while a change or a check is in progress.",
  uncertain: "These facts are not confirmed to hold now, because a change sent earlier may still take effect. Refresh to read again.",
  contradicted: "These facts are not confirmed to hold now, because the last result disagrees with this reading. Refresh to read again.",
};

/** Whether the evidence supports the affirmative reading, if settled. */
function provesReading(e: StatusEvidence, policy: Policy | null): boolean {
  if (!policy || e.session === "invalid" || !e.target) return false;
  if (e.slim.status !== "bound" || e.slim.presetName !== e.target.slim) return false;
  const roles = e.roles ?? [];
  if (policy.version === 3) {
    const active = teams.find(name => name === e.target?.preset);
    return !!active && !!e.team?.authorized && roles.length === teamRoles.length &&
      teamRoles.every(name => {
        const row = roles.find(role => role.role === name);
        const need = policy.presets[active].roles[name];
        return row?.status === "match" && row.observed.model === need.model && row.observed.variant === need.variant;
      });
  }
  return roles.length > 0 && roles.every(role => role.status === "match");
}

/** Whether the last result disagrees with what the reading reports. */
function contradicts(outcome: Decision | undefined, e: StatusEvidence, policy: Policy | null): boolean {
  if (!outcome) return false;
  if (outcome.result === "failed") return true;
  const verified = provesReading(e, policy);
  if (outcome.result === "selected") {
    return !outcome.preset || !e.target || outcome.preset !== e.target.preset || verified;
  }
  if (outcome.result === "unchanged" || outcome.result === "applied") {
    if (outcome.preset === undefined) return false;
    return !e.target || outcome.preset !== e.target.preset || !verified;
  }
  switch (outcome.reason) {
    case "cancelled":
    case "decision expired":
    case "setting pending":
      return true;
    case "child unbound":
      return !(e.session === "child" && e.slim.status === "unbound");
    case "child bound":
      return e.session !== "child" || e.slim.status !== "bound"
        || (e.slim.presetName !== null && policy !== null && ownerOf(policy, e.slim.presetName) !== undefined);
    case "invalid session":
      return e.session === "root" || e.session === "child";
    case "earlier unknown":
    case "condition unknown":
    case "observed":
      return e.hold !== outcome.reason;
    case "no matching rule":
    case "quota unavailable":
    case "invalid time":
    case "invalid configuration":
      return e.target !== null;
    default:
      return false;
  }
}

/** The first reason the facts read are not confirmed to hold now, if any. */
function unsettled(state: PanelStateModel, e: StatusEvidence, policy: Policy | null): Unsettled | undefined {
  if (state.pending) return "pending";
  // A sent change may still land, so nothing read is claimed until it is read again.
  if (state.uncertain || state.notice === "unconfirmed") return "uncertain";
  if (e.apply.eligible === false && e.apply.reason === "stale") return "stale";
  if (contradicts(state.outcome, e, policy)) return "contradicted";
  return undefined;
}

/**
 * What the facts together support. The target, the binding and the roles are
 * separate: only a binding to the target's mapped Slim name with every critical
 * role matching exactly counts as verified, and only while the reading is
 * settled. A stale or unsettled reading is shown as what was read, never
 * claimed as what holds now.
 */
function reading(
  e: StatusEvidence, policy: Policy | null, pendingSetting: boolean, cause: Unsettled | undefined,
): Reading {
  const checked = !!policy && e.session !== "invalid" && !pendingSetting;
  const done = (tone: Tone, text: string): Reading =>
    checked && cause ? { checked, tone, text, caveat: unsettledText[cause] } : { checked, tone, text };
  if (!policy) {
    return done("neutral", "Not checked: the policy configuration is invalid.");
  }
  if (e.session === "invalid") {
    return done("neutral", "Not checked: this session could not be identified.");
  }
  if (pendingSetting) {
    return done("neutral", "Not checked: an auto setting change is still in progress.");
  }
  const child = e.session === "child";
  const target = e.target;
  if (policy.version === 3 && !target) {
    return done("neutral", e.hold ? holdText[e.hold] : "No recommendation was reported.");
  }
  if (!target) {
    const held = e.hold ? holdText[e.hold] : "Nothing was checked.";
    return done("warning", child && e.slim.status === "unbound"
      ? `Nothing to switch: this child session has no preset of its own. ${held}`
      : `Policy selects no preset right now. ${held}`);
  }
  const bound = e.slim.status === "bound" ? e.slim.presetName : undefined;
  if (bound === undefined) {
    if (e.slim.status === "unavailable") {
      return done("warning", "Not verified: the preset for future children could not be read.");
    }
    return done("warning", child
      ? "Nothing to switch: this child session has no preset of its own."
      : `No preset is set for future children yet. Policy selects ${target.preset}.`);
  }
  if (bound === null) {
    return done("warning", "Not verified: a preset is bound, but its name was not reported.");
  }
  if (bound !== target.slim) {
    const owner = ownerOf(policy, bound);
    return done("warning", owner
      ? `Differs: future children are set to ${owner}, while policy selects ${target.preset}.`
      : `Differs: future children are set to Slim preset ${bound}, which the policy does not map. Policy selects ${target.preset}.`);
  }
  const roles = e.roles ?? [];
  const off = roles.filter(role => role.status !== "match").length;
  if (!roles.length) {
    return done("danger", `Not verified: bound to ${target.preset}, but its critical roles were not checked.`);
  }
  if (off) {
    return done("danger", `Not verified: bound to ${target.preset}, but ${off} of ${roles.length} critical role${roles.length === 1 ? "" : "s"} ${off === 1 ? "does" : "do"} not match exactly.`);
  }
  if (policy.version === 3 && !provesReading(e, policy)) {
    return done("warning", "Not verified: the reading does not prove the full team.");
  }
  // Past tense for what was read; the present tense only for a settled reading.
  const report = `Slim ${cause ? "reported" : "reports"} ${target.preset} with every critical role matching.`;
  return cause ? done("warning", `Not confirmed: ${report}`) : done("success", `Verified: ${report}`);
}

function fact(ui: UiLibrary, key: string, label: string, lines: UiNode[]): UiNode {
  return ui.col({ key, gap: 4, ...CARD }, [ui.text(label, LABEL), ...lines]);
}

function targetLines(ui: UiLibrary, e: StatusEvidence): UiNode[] {
  const { target } = e;
  if (!target) {
    return [
      ui.text(e.hold ? "No preset right now" : "Not checked for this reading.", VALUE),
      ...(e.hold ? [ui.text(holdText[e.hold], PART)] : []),
    ];
  }
  return [
    ui.text(`${target.preset} → Slim preset ${target.slim}`, VALUE),
    ui.text(reasonText[target.reason], PART),
  ];
}

function bindingLines(ui: UiLibrary, e: StatusEvidence, policy: Policy | null): UiNode[] {
  const { slim, target } = e;
  const child = e.session === "child";
  if (slim.status === "unavailable") return [ui.text("Could not be read", VALUE)];
  if (slim.status === "unbound") {
    return [
      ui.text("No preset of its own", VALUE),
      ui.text(child
        ? "This child session has nothing to switch."
        : "Nothing is set for future children yet.", PART),
    ];
  }
  if (slim.presetName === null) {
    return [ui.text("Bound, but the preset name was not reported", VALUE)];
  }
  const owner = policy ? ownerOf(policy, slim.presetName) : undefined;
  const bound = ui.text(`Bound to Slim preset ${slim.presetName}${owner ? ` (${owner})` : ""}`, VALUE);
  if (!owner) {
    return [bound, ui.text(policy
      ? child
        ? "The policy does not map this preset, so this child session cannot switch it."
        : "The policy does not map this preset."
      : "The policy is invalid, so nothing can be mapped.", PART)];
  }
  if (!target) return [bound];
  if (slim.presetName === target.slim) return [bound, ui.text("Matches what policy selects.", PART)];
  return [bound, ui.text(`Differs from what policy selects (${target.preset}).`, PART)];
}

function roleLines(ui: UiLibrary, e: StatusEvidence, settled: boolean, policy?: TeamPolicy): UiNode[] {
  if (!e.roles) {
    if (policy) return [ui.text("Not verified: no role comparison was reported for this session.", NOTE)];
    return [ui.text(e.target
      ? "Not checked: Slim reports roles only while a named preset is bound."
      : "Not checked: policy selects no preset right now.", VALUE)];
  }
  // Slim compares the bound roles with the target, not necessarily the active
  // preset. Only the observed pair can establish a different team's roles.
  const active = policy && teams.find(name => e.slim.status === "bound" && e.slim.presetName === name);
  return e.roles.map((role, index) => {
    const seen = role.observed;
    const observed = seen.model === null && seen.variant === null
      ? "nothing reported by Slim"
      : `${seen.model ?? "model not reported"} · ${seen.variant ?? "variant not reported"}`;
    const tone = role.status === "match" && !settled ? policy ? "neutral" : "warning" : roleTone[role.status];
    const name = teamRoles.find(name => name === role.role);
    const need = policy && active && name && active !== e.target?.preset
      ? policy.presets[active].roles[name] : undefined;
    const comparison = !need || !seen.model || !seen.variant ? "Not verified"
      : seen.model === need.model && seen.variant === need.variant ? "Matches" : "Differs";
    return ui.col({ key: `role-${index}`, gap: 3, pt: index ? 8 : 0 }, [
      ui.row({ gap: 8, wrap: true, align: "center" }, [
        ui.text(role.role, NAME),
        ui.text(policy && role.status !== "missing" ? `${roleText[role.status]} ${role.status === "mismatch" ? "from " : ""}${e.target?.preset}`
          : roleText[role.status], { weight: "medium", wrap: true, color: ink[tone] }),
      ]),
      ui.text(`${policy ? e.target?.preset : "Needs"}: ${requirement(role.expected)}`, PART),
      ui.text(`Bound: ${observed}`, PART),
      need && ui.text(`Active ${active}: ${requirement(need)} · ${comparison}`, PART),
    ]);
  });
}

function teamDecision(ui: UiLibrary, e: StatusEvidence, settled: boolean): UiNode[] {
  const { team, apply } = e;
  if (!team) return [ui.text("Not verified: no rule or authorization was reported.", NOTE)];
  const { rule, task, authorized, unknown } = team;
  const recommendation = rule?.preset ?? e.target?.preset;
  const winner = rule ? `Winning rule: ${rule.id} · ${rule.action}`
    : e.target?.reason === "fallback" ? "Fallback · all enabled rules were false" : "No winning rule";
  const eligibility = apply.eligible === false
    ? `Not eligible · ${apply.reason === "invalid" ? "Invalid reading" : blockText[apply.reason]}`
    : settled ? "Eligible at last check" : "Not confirmed";
  return [
    ui.text(recommendation ?? "No recommendation", VALUE),
    ui.text(winner, { wrap: true }),
    ui.text(`Ordinary task: ${{ normal: "Present", none: "None", unknown: "Unknown" }[task]}`, PART),
    ...unknown.map(item => ui.text(`Unknown rule: ${item.ruleId} · Nodes: ${item.nodeIds.join(", ")}`, PART)),
    ui.text(`Policy authorization: ${authorized ? "Yes" : "No"}`, { wrap: true }),
    ui.text(`Apply once: ${eligibility}`, PART),
  ];
}

function modelLines(ui: UiLibrary, model: NativeModel | null): UiNode[] {
  return [
    ui.text(model ? modelLine(model) : "Not reported by the host", VALUE),
    ui.text("This is the model of the session you are in. It is separate from the preset future children inherit.", PART),
  ];
}

function facts(ui: UiLibrary, e: StatusEvidence, policy: Policy | null, read: Reading): UiNode[] {
  const unread = () => ui.text("Not checked for this reading.", VALUE);
  const team = policy?.version === 3 ? policy : undefined;
  const binding = fact(ui, "binding", team ? "This session’s active Slim binding" : "Slim binding for future children",
    read.checked ? bindingLines(ui, e, policy) : [unread()]);
  return [
    ui.text(read.text, { role: "status", weight: "semibold", color: ink[read.tone], wrap: true }),
    // Stale or unsettled, the facts below are what was read, not what holds now.
    ...(read.caveat ? [ui.text(read.caveat, { role: "status", color: ink.warning, wrap: true })] : []),
    fact(ui, "session", "Session", [ui.text(e.session ? sessionText[e.session] : "Not read", VALUE)]),
    ...(team ? [
      binding,
      fact(ui, "target", "Policy recommendation", read.checked ? teamDecision(ui, e, !read.caveat) : [unread()]),
    ] : [fact(ui, "target", "Policy selects", read.checked ? targetLines(ui, e) : [unread()]), binding]),
    fact(ui, "roles", team && e.target ? `Critical roles vs ${e.target.preset}` : "Critical roles",
      read.checked ? roleLines(ui, e, !read.caveat && (!team || read.tone === "success"), team) : [unread()]),
    fact(ui, "model", "This session’s own model", modelLines(ui, e.model)),
    ui.text("A verified result is what Slim reports for future children. Trophilot cannot guarantee which model the host actually starts them with, and no control here changes this session’s own model.", NOTE),
  ];
}

function decision(ui: UiLibrary, item: Decision, policy: Policy | null): UiNode {
  const auto = overrideMode(item);
  const mapped = policy?.version === 3
    ? item.preset && item.preset !== "gpt-led" && policy.presets[item.preset].slim
    : item.preset && (item.preset === "default" || item.preset === "gpt-led") && policy?.presets[item.preset]?.slim;
  return ui.col({ gap: 5, pt: 10 }, [
    ui.text(auto ? `Session override · ${auto}` : resultLabel(item), {
      weight: "semibold", wrap: true,
      color: item.result === "failed" ? ink.danger : ink.neutral,
    }),
    item.preset && ui.text(mapped ? `${item.preset} → Slim preset ${mapped}` : item.preset, VALUE),
    !auto && ui.text(item.reason === "fallback" && policy?.version !== 2
      ? "All enabled rules were false, so the fallback was used." : reasonText[item.reason], { wrap: true }),
    ui.text(timestamp(item.at), TIME),
  ]);
}

function conditionText(node: TeamCondition): string {
  const label = `${node.id}: `;
  const source = "source" in node
    ? `${node.source.provider} · ${node.source.period === "week" ? "weekly" : "5-hour"}` : "";
  switch (node.type) {
    case "all":
    case "any":
      return `${label}${node.type === "all" ? "All" : "Any"} (${node.children.map(conditionText).join("; ")})`;
    case "not": return `${label}Not (${conditionText(node.child)})`;
    case "weekday": return label + node.days.map(day => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][day - 1]).join(", ");
    case "time-range": return `${label}${node.start}–${node.end}`;
    case "normal-task": return label + (node.value ? "Ordinary task" : "No ordinary task");
    case "window-state": return `${label}${source} window ${node.value === "inactive-confirmed" ? "confirmed inactive" : node.value}`;
    case "reset-by": return `${label}${source} resets by ${node.time} today`;
    case "remaining":
    case "pacing-surplus": {
      const threshold = `${{ gt: ">", gte: "≥", lt: "<", lte: "≤" }[node.op]} ${node.value}`;
      return label + source + (node.type === "remaining"
        ? ` remaining ${threshold}%` : ` surplus over even spending ${threshold} percentage points`);
    }
  }
}

function inspectTeam(ui: UiLibrary, policy: TeamPolicy): UiNode {
  return ui.col({ key: "policy", gap: 10, role: "region", label: "Preset policy" }, [
    ui.text("Policy · Read only", HEADING),
    ui.text(`Team policy v3 · ${policy.timeZone}`, TITLE),
    ui.text(`Auto by default: ${policy.auto ? "On" : "Off"}`),
    ui.text(`Maximum quota age: ${policy.maxAgeMs} ms`, NOTE),
    ui.text(`Fallback: ${policy.fallback.preset}, only when every enabled rule is false.`, { wrap: true }),
    ui.text(`Rules (${policy.rules.length})`, TITLE),
    ui.text("The first enabled match wins. Observe stops without writing. An earlier unknown rule blocks a write even if a later rule matches.", NOTE),
    ui.text("Time ranges exclude the end. Reset deadlines include the stated minute.", NOTE),
    ...policy.rules.map(({ id, enabled, when, then }, index) => ui.col({ key: `rule-${index}`, gap: 5, ...CARD }, [
      ui.text(`${index + 1}. ${id}${enabled ? "" : " · Disabled"}`, NAME),
      ui.text(then.type === "observe" ? "Observe only" : `Select ${then.preset}`, { wrap: true }),
      ui.text(conditionText(when), PART),
    ])),
    ui.text("Presets (3)", TITLE),
    ui.text("Each critical role must match both the primary model and the variant.", NOTE),
    ...teams.map(name => ui.col({ key: `preset-${name}`, gap: 5, ...CARD }, [
      ui.text(`${name} → Slim preset ${policy.presets[name].slim}`, NAME),
      ...teamRoles.map(role => ui.text(`${role}: ${requirement(policy.presets[name].roles[role])}`, VALUE)),
    ])),
  ]);
}

function inspect(ui: UiLibrary, policy: Policy): UiNode {
  if (policy.version === 3) return inspectTeam(ui, policy);
  const defined: [PresetName, Preset][] = [];
  for (const name of presets) {
    const preset = policy.presets[name];
    if (preset) defined.push([name, preset]);
  }
  return ui.col({ key: "policy", gap: 10, role: "region", label: "Preset policy" }, [
    ui.text("Policy · Read only", HEADING),
    ui.text(`Auto by default: ${policy.auto ? "On" : "Off"}`),
    ui.text("Fallback: default, used when no rule matches"),
    ui.text(`Maximum quota age: ${policy.maxAgeMs} ms`),
    ui.text(`Presets (${defined.length})`, TITLE),
    ui.text("Each preset is one Slim preset with a team of critical roles. Every role must use exactly the model and variant listed.", NOTE),
    ...defined.map(([name, preset]) => ui.col({ key: `preset-${name}`, gap: 5, ...CARD }, [
      ui.text(name, NAME),
      ui.text(name === "default"
        ? "The fallback. Used when no rule matches."
        : "Chosen only by a rule that matches. Never the fallback.", { wrap: true }),
      ui.text(`Led by deep: ${requirement(preset.roles.deep)}`, { wrap: true }),
      ui.text(`Slim preset: ${preset.slim}`, VALUE),
      ui.text(`Critical roles (${Object.keys(preset.roles).length})`, { weight: "medium" }),
      ...Object.entries(preset.roles).map(([role, need]) => ui.text(`${role}: ${requirement(need)}`, VALUE)),
    ])),
    !policy.presets["gpt-led"] && ui.text("No gpt-led preset is defined, so no rule can choose it.", NOTE),
    ui.text(`Rules (${policy.rules.length})`, TITLE),
    ui.text("First match wins. Both conditions must pass when listed together. End times are exclusive.", NOTE),
    policy.rules.some(rule => rule.quota) &&
      ui.text("Every quota row must be available and fresh, even for the fallback.", NOTE),
    ...policy.rules.map(({ preset, time, quota }, index) => ui.col({ key: `rule-${index}`, gap: 5, ...CARD }, [
      ui.text(`${index + 1}. ${preset} → Slim preset ${policy.presets[preset]?.slim ?? "not defined"}`, VALUE),
      time && ui.text(windowLabel(time), { wrap: true, tabular: true }),
      quota && ui.text(`At least ${quota.minPercentRemaining}% remaining`, { weight: "medium" }),
      quota && ui.text(`Quota row: ${quota.providerId} · ${quota.rowId}`, VALUE),
    ])),
  ]);
}

export function panel(
  ui: UiLibrary,
  props: PanelProps,
  state: PanelStateModel,
  act: (action: Action) => void,
): UiNode {
  const pad = props.compact || props.width < 360 ? 12 : 18;
  const { status, pending, outcome } = state;
  const policy = status?.policy ?? null;
  const evidence = status?.evidence ?? null;
  const pendingSetting = status?.decision.reason === "setting pending";
  const cause = evidence ? unsettled(state, evidence, policy) : undefined;
  const read = evidence ? reading(evidence, policy, pendingSetting, cause) : undefined;
  const mode = autoMode(state, cause);
  const override = overrideMode(outcome);
  const common = commonBlock(state.blocked);
  const withheld = !pending && common !== undefined
    ? isNotice(common) ? blockText[common] : `Changes are unavailable right now: ${withheldText(common, evidence)}`
    : undefined;

  function button(action: Action, text: string, variant: ButtonVariant = "outline"): UiNode {
    const reason = action === "refresh" || pending ? undefined : state.blocked[action];
    const disabled = !state.available || !!pending || reason !== undefined;
    return ui.button({
      key: action, text, variant, disabled, loading: pending === action,
      size: props.placement === "mobile" ? "large" : "normal",
      // A withheld control names its reason where assistive technology and a pointer look.
      ...(reason !== undefined && {
        label: `${text}. Unavailable: ${withheldText(reason, evidence)}`,
        help: withheldText(reason, evidence),
      }),
      ...(!disabled && { onPress: () => act(action) }),
    });
  }

  // What Apply once would do, or why it is withheld, in the terms the evidence shows.
  const block = state.blocked.apply;
  const target = evidence?.target;
  const effect = pending ? undefined
    : block !== undefined
      ? (block === common ? undefined : `Apply once is unavailable: ${withheldText(block, evidence)}`)
    : !target ? undefined
    // Apply once checks the policy again, so even a verified reading is no promise about its result.
    : read?.tone === "success"
      ? `Apply once checks the policy again first. ${target.preset} is set and verified now, so it would switch only if the policy selects something else at that moment.`
    : `Apply once would set future children to ${target.preset} (Slim preset ${target.slim}). It checks the policy again first, so the choice may differ.`;

  return ui.col({
    w: "full", h: "full", scrollY: true, pad, gap: 16,
    role: "region", label: "Trophilot session presets",
  }, [
    ui.row({ key: "header", justify: "between", align: "center", wrap: true, gap: 8 }, [
      ui.text("Session presets", HEADING),
      button("refresh", "Refresh", "ghost"),
    ]),
    ui.text("These controls apply only to this session. Only its future child sessions use the preset. Running sessions stay unchanged.", NOTE),
    ui.col({ key: "auto", gap: 10, pad, radius: 10, fill: "surface-1", border: "border-weak" }, [
      ui.text(`Auto · ${mode}`, {
        role: "status", size: 17, weight: "semibold", wrap: true,
        color: mode === "On" ? ink.success : mode === "Off" || pending ? ink.neutral : ink.warning,
      }),
      override && ui.text(override === mode
        ? `Confirmed: auto is ${override.toLowerCase()} for this session.`
        : "Session override not confirmed.", STATUS),
      ui.text(`Configuration: ${policy ? "Valid" : status ? "Invalid" : "Not verified"}`),
      status && ui.text(`Last check ${timestamp(status.decision.at)}: ${reasonText[status.decision.reason]}`, { wrap: true }),
      withheld && ui.text(withheld, state.notice ? ALERT : STATUS),
      ui.row({ gap: 8, wrap: true }, [button("on", "Auto on"), button("off", "Auto off")]),
      ui.text("Both buttons save a session override. Turning auto off stops polling but can’t undo a preset or recall a write already sent.", NOTE),
    ]),
    status && evidence && read && ui.col({ key: "future", gap: 10, role: "region", label: "Preset for future children" }, [
      ui.text("Future children", HEADING),
      ...facts(ui, evidence, policy, read),
    ]),
    ui.col({ key: "apply", gap: 9 }, [
      ui.text("One-time selection", HEADING),
      ui.text("Preview makes no changes. Apply once rechecks the policy, even with auto off. It may pick a different preset and won’t change auto.", NOTE),
      ui.text("A timed-out change may still take effect. There’s no automatic rollback.", NOTE),
      ui.row({ gap: 8, wrap: true }, [button("preview", "Preview", "primary"), button("apply", "Apply once")]),
      effect && ui.text(effect, { role: "status", wrap: true }),
      outcome && !override && ui.col({ key: "result", role: "status", gap: 6, pad, radius: 8, fill: "surface-1" }, [
        ui.text(outcome.result === "selected" ? "Preview" : "Last result", TITLE),
        decision(ui, outcome, policy),
      ]),
    ]),
    status && ui.col({ key: "history", gap: 0 }, [
      ui.text("Recent decisions", HEADING),
      ui.text("Newest first. Up to ten are kept, and only while the plugin is loaded.", NOTE),
      ...status.recent.map(item => decision(ui, item, policy)),
      !status.recent.length && ui.text("No decisions recorded yet.", NOTE),
    ]),
    policy && ui.divider(),
    policy && inspect(ui, policy),
  ]);
}

import type { WindowController } from "./controller.ts";
import { presets as presetPage } from "./presets.ts";
import { rules } from "./rules.ts";
import { settings } from "./settings.ts";
import { childAction, pages, pageTitle } from "./home.ts";
import { button, scopeStrip, progress } from "./kit.ts";
import { matches } from "./scope.ts";
import { tr } from "./copy.ts";

export function windowPanel(c: WindowController, props: PanelProps): UiNode {
  const { ui } = c,
    { scope, page, operations } = c.state;
  if (!matches(scope, props) || !c.current(c.state.generation))
    return ui.text(tr(c, "Session unavailable", "会话不可用"));
  return ui.col({ w: "full", h: "full", pad: 10, gap: 8 }, [
    scopeStrip(c),
    childAction(c),
    ui.tabs({
      key: "tp-tabs",
      items: pages.map((p) => ({ id: `tp-tab-${p}`, label: pageTitle(c, p) })),
      value: `tp-tab-${page}`,
      size: "small",
      onChange: c.guard(({ value }: UiEvent) => {
        const p = pages.find((p) => value === `tp-tab-${p}`);
        if (p) c.patch({ page: p });
      }),
    }),
    button(c, "tp-refresh", tr(c, "Refresh", "刷新"), () => c.refresh()),
    ui.col({ grow: 1, scrollY: true, gap: 8 }, [
      ...(page === "settings" ? [] : operations.map((op) => progress(c, op))),
      page === "presets" ? presetPage(c) : page === "rules" ? rules(c, props.width ?? 320) : settings(c, false),
    ]),
  ]);
}
