/**
 * Offline consistency validator for ONE isolated-backend canary evidence
 * bundle. It does not run, probe, authorize or contact any host, service,
 * plugin peer, GUI or session, and it never reports a live PASS.
 *
 * What it checks is only the internal consistency of redacted evidence that
 * was collected elsewhere: a concrete sealed scope (separate sanitized
 * project location, exact session, distinct service incarnation/endpoint,
 * pinned owner, reviewed artifact and resolved dependencies, distinct
 * isolated roots, named activation/withdrawal/collector/handler-source
 * identities, bounded window and pre-issued approvals) against four
 * independently collected phase observations (before, activation, status,
 * withdrawal). Expectations are derived from the scope and from the actual
 * default backend registration set in `src/controls.ts`; there are no
 * caller-supplied pass/fail booleans to trust. Unknown fields are rejected
 * everywhere, so prompts, secrets, credentials and other sensitive extras
 * cannot ride along unnoticed.
 *
 * The correlated no-policy status reply is a NEGATIVE CONTROL ONLY. In
 * `src/runtime.ts` the invalid-configuration return precedes the session
 * read and any storage read, and in `src/controls.ts` the handler merely
 * echoes the caller-supplied session/request IDs. A matching hold reply
 * therefore proves responsiveness to that one call and nothing else. Every
 * other fact needs its own evidence from the independent collector, bound
 * to the sealed scope and cross-checked against the other groups; a bundle
 * that asserts a fact without that evidence, or with evidence that
 * contradicts itself, is rejected:
 *
 *   - Filesystem policy absence comes only from the collector's own lstat
 *     probe of the pinned config root (`policy.probe`): its reason, a probe
 *     time inside the phase, and the dev/ino/uid/mode identity of the root
 *     and of `trophilot/`. The identity must be unchanged in all phases,
 *     the root must belong to the pinned service owner, and the service
 *     must be observed resolving that same config root. Missing, malformed
 *     and insecure policy files all collapse to the same handler hold, so
 *     absence can never be read from the handler's `null`.
 *   - Exact routing and binding come only from the collector's service
 *     observation (incarnation, owner uid, sole listener, executable, the
 *     config root the process resolves), from the artifact it observes
 *     loaded from the reviewed origin, from the trusted client's dialled
 *     endpoint and call times (after generation G was observed registered),
 *     and from the collector's explicit bound/unbound future-child binding
 *     and empty storage. An "unavailable" binding proves nothing and is
 *     rejected.
 *   - Generation drain comes only from the collector's explicit drain
 *     observation with a supported method, zero registered callbacks,
 *     exactly one status callback invocation and no other, nothing in
 *     flight or queued, no outstanding external work and ingress fenced at
 *     withdrawal. A completed reply, or a completed disposal, is never
 *     drain evidence.
 *
 * `probeAbsentPolicyPath` below is a small lstat-only probe for one
 * explicitly supplied, reviewed XDG_CONFIG_HOME root. It reads no file
 * content, consults no HOME/environment default, and reports "absent" only
 * for ENOENT at the leaf or its parent after no-symlink/insecure checks on
 * the root chain pass; `policyProbeEvidence` turns an absent result into
 * the `policy.probe` object. Both are point-in-time: a trusted same-user
 * writer can still create or replace the leaf or an ancestor afterwards
 * (TOCTOU), so absence must be re-probed immediately before reliance with
 * all other writers stopped.
 *
 * What must be observed outside this bundle (none of it is established by a
 * consistent bundle): that the scope was actually sealed and approved
 * before activation (bind the reported `scopeDigest` to the separate
 * review/approval record); that a named recovery owner was operational with
 * the withdrawal scope in hand; that the isolated service, endpoint routing
 * and executables are what the observations claim in the real host; that
 * the collectors were in fact independent of the actors and handler and
 * really made the probe, drain and invocation observations they report; the
 * freshness of the bundle against a trusted external clock or ledger
 * (replay across separate bundles cannot be seen from one bundle); Rune
 * discovery, trust and behaviour; any later opt-in policy trial; migration
 * or legacy retirement; and stability, which needs two reproducible clean
 * cycles under separate plans — one bundle is one cycle and can never
 * support a stability claim.
 *
 * Runnable offline use (synthetic fixture only, never live evidence):
 *   bun scripts/canary-validate.ts --synthetic   # print a synthetic bundle
 *   bun scripts/canary-validate.ts evidence.json
 *   bun scripts/canary-validate.ts - < evidence.json
 * Exit codes: 0 = bundle internally consistent, 1 = inconsistent/incomplete
 * or invalid JSON, 2 = usage/IO error. A 0 is not a live acceptance.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, type Stats } from "node:fs";
import path from "node:path";

export const CANARY_EVIDENCE_KIND = "trophilot-canary-evidence";
export const CANARY_EVIDENCE_VERSION = 1;

/**
 * The default backend's registrations, exactly as `src/controls.ts` hands them
 * to the host: the id is the literal identifier of the registration (the RPC
 * definition id, the tool or command name, the hook event name), with no
 * qualification added. A collector reports what the host was asked to
 * register, so an invented alias here would be a transcription rule to get
 * wrong. The event subscription is counted as a separate ingress.
 */
export const CANONICAL_BACKEND_REGISTRATIONS = [
  { kind: "rpc", id: "trophilot.v1" },
  { kind: "tool", id: "trophilot_control" },
  { kind: "command", id: "trophilot-auto-on" },
  { kind: "command", id: "trophilot-auto-off" },
  { kind: "command", id: "trophilot-apply-once" },
  { kind: "hook", id: "prompt" },
  { kind: "hook", id: "execute.before" },
  { kind: "hook", id: "execute.after" },
  { kind: "hook", id: "experimental.idle" },
  { kind: "hook", id: "experimental.step" },
  { kind: "event", id: "subscribe" },
] as const;

const PHASES = ["before", "activation", "status", "withdrawal"] as const;
type Phase = (typeof PHASES)[number];

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
/** A dependency name: a plain identifier or a scoped `@scope/name`. */
const DEPENDENCY_NAME = /^(@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REQUEST_ID = /^[A-Za-z0-9-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * How many plugin callbacks of each kind generation G has executed,
 * cumulatively. The RPC methods are named as in `trophilotRpc`; `tool` and
 * `command` are the model-facing tool and the three fixed commands; the
 * hook and event counters cover every remaining ingress.
 */
export const CANARY_INVOCATION_KINDS = [
  "status",
  "preview",
  "applyOnce",
  "auto",
  "capabilities",
  "indicator",
  "panelSnapshot",
  "sessionTree",
  "editorRead",
  "modelCatalog",
  "dryRun",
  "history",
  "turnEvents",
  "backupSnapshot",
  "launchOptions",
  "rootAuto",
  "sessionPolicySet",
  "rootApplyOnce",
  "presetSave",
  "presetDuplicate",
  "presetDelete",
  "presetApply",
  "rulesSave",
  "orchestratorSave",
  "settingsSave",
  "backupRestore",
  "launchPreset",
  "handoffStart",
  "quickHandoff",
  "operationStatus",
  "operationCancel",
  "operationReconcile",
  "tool",
  "command",
  "promptHook",
  "toolHook",
  "afterHook",
  "idleHook",
  "stepHook",
  "event",
] as const;
type InvocationKind = (typeof CANARY_INVOCATION_KINDS)[number];

/**
 * The only drain observations this validator understands. "disposal
 * completed" is deliberately absent: `src/controls.ts` catches dispose
 * failures and a colliding tool is skipped, so neither proves that no
 * callback of the generation is still executing or queued.
 */
export const CANARY_DRAIN_METHODS = ["in-flight-observed", "process-group-exit"] as const;
type DrainMethod = (typeof CANARY_DRAIN_METHODS)[number];

/**
 * A fresh, detached copy of the `evidence` of a correlated no-policy status
 * reply, exactly as `src/runtime.ts` withholds it on that path
 * (`withheld("invalid", "invalid configuration")`, a `StatusEvidence` that
 * satisfies `statusEvidenceSchema`): nothing was read. `slim.status` is
 * "unavailable", which is not "unbound" and never establishes a binding fact;
 * `apply.reason` is "invalid" while `hold` carries "invalid configuration".
 */
function withheldNoPolicyEvidence() {
  return {
    session: null,
    model: null,
    slim: { status: "unavailable" },
    roles: null,
    target: null,
    hold: "invalid configuration",
    apply: { eligible: false, reason: "invalid" },
  } as const;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

/**
 * The only evidence a no-policy status reply carries, in its wire shape.
 * Deeply frozen so in-process mutation of a nested field (e.g.
 * `slim.status`) cannot silently retarget the comparison below; the
 * handler check additionally compares against a fresh copy.
 */
export const WITHHELD_NO_POLICY_EVIDENCE = deepFreeze(withheldNoPolicyEvidence());

export interface CanaryModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface CanaryDependency {
  name: string;
  version: string;
  digest: string;
}

/** lstat identity of one directory (no path, name or content). */
export interface CanaryProbeIdentity {
  dev: number;
  ino: number;
  uid: number;
  mode: number;
}

/** The collector's filesystem evidence that the policy leaf is absent. */
export interface CanaryPolicyProbe {
  method: "lstat";
  /** The reviewed root that was probed; must be the scope's config root. */
  configRootRef: string;
  reason: "leaf-absent" | "parent-absent";
  probedAtMs: number;
  root: CanaryProbeIdentity;
  /** `trophilot/` when it exists; null exactly when reason is parent-absent. */
  parent: CanaryProbeIdentity | null;
}

export interface CanaryScope {
  canaryID: string;
  executionID: string;
  generationID: string;
  sessionID: string;
  locationRef: string;
  projectRef: string;
  serviceRef: string;
  endpointRef: string;
  /** The one service process incarnation pinned before activation. */
  incarnationRef: string;
  /** The uid that must own the service and the probed policy root. */
  ownerUid: number;
  executableDigest: string;
  artifact: {
    packageName: string;
    packageVersion: string;
    archiveDigest: string;
    manifestDigest: string;
    originRef: string;
    dependencies: CanaryDependency[];
  };
  roots: {
    projectRootRef: string;
    configRootRef: string;
    dataRootRef: string;
    cacheRootRef: string;
    stateRootRef: string;
    homeRootRef: string;
    tmpRootRef: string;
  };
  writers: {
    activationRef: string;
    withdrawalRef: string;
    collectorRef: string;
    handlerSourceRef: string;
  };
  window: { startsAtMs: number; endsAtMs: number; maxDurationMs: number };
  approvals: {
    activation: Approval;
    withdrawal: Approval;
  };
  expected: {
    policyState: "absent";
    /** No Trophilot storage keys: this scope has no storage to preserve. */
    storage: { state: "empty"; digest: null };
    /** The future-child binding baseline, read independently of the plugin. */
    binding:
      | { status: "bound"; digest: string }
      | { status: "unbound"; digest: null };
    currentModel: CanaryModelRef;
    baselineInventoryDigest: string;
    activeInventoryDigest: string;
    registrations: Array<{ kind: string; id: string }>;
  };
}

export interface Approval {
  approvalRef: string;
  issuedAtMs: number;
  expiresAtMs: number;
  executionID: string;
  generationID: string;
}

export interface CanaryObservation {
  phase: Phase;
  sequence: number;
  observedAtMs: number;
  collectorRef: string;
  actorRef: string;
  executionID: string;
  generationID: string;
  canaryID: string;
  session: {
    sourceRef: string;
    sessionID: string;
    locationRef: string;
    projectRef: string;
  };
  service: {
    sourceRef: string;
    serviceRef: string;
    endpointRef: string;
    incarnationRef: string;
    uid: number;
    executableDigest: string;
    state: "listening" | "exited";
    /** Every endpoint the incarnation listens on; empty once it has exited. */
    listeners: string[];
    /** The config root the service process itself resolves policy from. */
    configRootRef: string;
  };
  artifact: {
    sourceRef: string;
    packageName: string;
    packageVersion: string;
    originRef: string;
    archiveDigest: string;
    manifestDigest: string;
    dependencies: CanaryDependency[];
    /** "loaded" only while the generation's registrations are observed. */
    state: "staged" | "loaded";
  };
  writers: { sourceRef: string; writerRefs: string[] };
  idle: {
    sourceRef: string;
    target: "idle" | "busy" | "unknown";
    otherActiveCount: number | null;
  };
  policy: {
    sourceRef: string;
    state: "absent" | "unreadable" | "invalid" | "valid";
    fileRef: string | null;
    digest: string | null;
    /** Required for an absent claim; null for any other state. */
    probe: CanaryPolicyProbe | null;
  };
  state: {
    sourceRef: string;
    storage: { state: string; digest: string | null };
    binding: { status: string; digest: string | null };
    currentModel: CanaryModelRef;
    inventoryDigest: string;
  };
  registrations: {
    sourceRef: string;
    entries: Array<{ kind: string; id: string; generationID: string }>;
  };
  callbacks: {
    sourceRef: string;
    /** Live callback registrations of any generation observed by the collector. */
    registeredCount: number;
    invocations: Record<InvocationKind, number>;
  };
  drain: {
    sourceRef: string;
    method: DrainMethod;
    /** New work is denied once withdrawal starts. */
    ingress: "open" | "fenced";
    inFlight: number;
    queued: number;
    /** Work the generation left outside the process (timers, peers, files). */
    external: number;
    /** Only meaningful for a process-group exit: processes left in the group. */
    remainingProcesses: number | null;
  };
  writes: {
    sourceRef: string;
    counts: {
      presetApply: number;
      modelSwitch: number;
      configWrite: number;
      storageWrite: number;
      handoff: number;
    };
  };
  /** Non-null only for the status phase; the negative control. */
  handler: {
    sourceRef: string;
    sessionID: string;
    requestID: string;
    /** The endpoint the trusted client dialled for this one call. */
    viaEndpointRef: string;
    /** Client-observed send and receipt times of the one status call. */
    sentAtMs: number;
    receivedAtMs: number;
    decisionResult: string;
    decisionReason: string;
    policy: null;
    enabled: boolean;
    recentCount: number;
    evidence: typeof WITHHELD_NO_POLICY_EVIDENCE;
  } | null;
}

export interface CanaryEvidence {
  kind: typeof CANARY_EVIDENCE_KIND;
  version: typeof CANARY_EVIDENCE_VERSION;
  scope: CanaryScope;
  observations: CanaryObservation[];
}

export interface CanaryFailure {
  code: string;
  path: string;
}

export interface CanaryValidationResult {
  ok: boolean;
  verdict: "consistent-with-submitted-evidence" | "inconsistent-or-incomplete";
  livePass: false;
  failures: CanaryFailure[];
  scope?: {
    canaryID: string;
    executionID: string;
    generationID: string;
    sessionID: string;
    locationRef: string;
    projectRef: string;
    serviceRef: string;
    scopeDigest: string;
  };
  established?: string[];
  negativeControl?: {
    meaning: string;
    requestID: string;
  };
  stability: {
    observedCycles: number;
    requiredCyclesForStabilityClaim: 2;
    stabilityClaimAllowed: false;
  };
  notEstablished: string[];
  externalObservationRequired: string[];
}

const NOT_ESTABLISHED = [
  "live backend routing, service identity or plugin behaviour in any real host",
  "that the scope was sealed and approved before activation, or that observations — policy probes, service identity, invocation counts and drain — were collected as claimed by independent collectors",
  "that the policy leaf stayed absent between or after the reported probes (lstat evidence is point-in-time; TOCTOU remains)",
  "that a completed status reply or a completed disposal means callbacks or queues drained; drain is only what the collector's drain observation reports",
  "recovery readiness in the real environment (named owner operational, withdrawal scope in hand, restore path rehearsed)",
  "Rune discovery, trust and behaviour (a separate reviewed and approved procedure)",
  "later opt-in policy behaviour (a separate scope; this validator accepts only the absent-policy canary)",
  "migration, legacy cutover or retirement",
  "stability (one bundle is one cycle; a stability claim needs two reproducible clean cycles)",
  "freshness against a trusted external clock or replay ledger across separate bundles",
];

const EXTERNAL_OBSERVATION_REQUIRED = [
  "bind scopeDigest to the separate review and approval record for this exact scope",
  "observe the isolated service incarnation, owner uid, listener set, executable digest and the config root its process resolves in the real host",
  "re-probe policy-path absence immediately before each effect with all other writers stopped, and confirm the probed root is the one the service process resolves",
  "observe in-flight and queued callback work and outstanding external work out of band (no advertised host API supplies per-callback drain); for a process-group exit, observe the empty group independently",
  "confirm the collector was independent of the activation/withdrawal actors and of the handler source",
  "confirm the named recovery owner, withdrawal approval and bounded window before any effect, and idle state with no other active sessions immediately before each effect",
  "observe Rune discovery, trust and behaviour separately if that is ever approved; never infer them from backend evidence",
];

const MAX_FAILURES = 128;

class Checker {
  readonly failures: CanaryFailure[] = [];
  fail(code: string, path: string): void {
    if (this.failures.length < MAX_FAILURES) this.failures.push({ code, path });
  }
}

type Rec = Record<string, unknown>;

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRec(c: Checker, value: unknown, path: string): Rec | undefined {
  if (!isRec(value)) {
    c.fail("invalid-type", path);
    return undefined;
  }
  return value;
}

/** Reject unknown keys (sensitive extras) and require mandatory keys. */
function exactKeys(
  c: Checker,
  obj: Rec,
  allowed: readonly string[],
  required: readonly string[],
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      const shown = SAFE_ID.test(key) && key.length <= 64 ? key : "<unknown>";
      c.fail("unknown-field", `${path}.${shown}`);
    }
  }
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      c.fail("missing-field", `${path}.${key}`);
    }
  }
}

function idValue(
  c: Checker,
  value: unknown,
  path: string,
  max = 128,
): string | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > max || !SAFE_ID.test(value)) {
    c.fail("invalid-id", path);
    return undefined;
  }
  return value;
}

/** Explicit null stays null; anything malformed is a failure and undefined. */
function nullableDigest(
  c: Checker,
  value: unknown,
  path: string,
): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || !SHA256.test(value)) {
    c.fail("invalid-digest", path);
    return undefined;
  }
  return value;
}

function digestValue(c: Checker, value: unknown, path: string): string | undefined {
  if (typeof value !== "string" || !SHA256.test(value)) {
    c.fail("invalid-digest", path);
    return undefined;
  }
  return value;
}

function msValue(c: Checker, value: unknown, path: string): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    c.fail("invalid-timestamp", path);
    return undefined;
  }
  return value;
}

function countValue(c: Checker, value: unknown, path: string): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    c.fail("invalid-count", path);
    return undefined;
  }
  return value;
}

/** Non-negative safe integer filesystem metadata (dev, ino, uid, mode). */
function metaValue(c: Checker, value: unknown, path: string): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    c.fail("invalid-metadata", path);
    return undefined;
  }
  return value;
}

function eqStr(
  c: Checker,
  actual: string | undefined,
  expected: string | undefined,
  code: string,
  path: string,
): void {
  if (actual !== undefined && expected !== undefined && actual !== expected) {
    c.fail(code, path);
  }
}

function eqNum(
  c: Checker,
  actual: number | undefined,
  expected: number | undefined,
  code: string,
  path: string,
): void {
  if (actual !== undefined && expected !== undefined && actual !== expected) {
    c.fail(code, path);
  }
}

function parseModelRef(
  c: Checker,
  value: unknown,
  path: string,
): CanaryModelRef | undefined {
  const obj = asRec(c, value, path);
  if (!obj) return undefined;
  exactKeys(c, obj, ["providerID", "id", "variant"], ["providerID", "id"], path);
  const providerID = idValue(c, obj["providerID"], `${path}.providerID`);
  const id = idValue(c, obj["id"], `${path}.id`);
  let variant: string | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, "variant")) {
    variant = idValue(c, obj["variant"], `${path}.variant`);
  }
  if (providerID === undefined || id === undefined) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, "variant") && variant === undefined) {
    return undefined;
  }
  return variant === undefined ? { providerID, id } : { providerID, id, variant };
}

function modelEquals(a: CanaryModelRef, b: CanaryModelRef): boolean {
  return a.providerID === b.providerID && a.id === b.id && (a.variant ?? null) === (b.variant ?? null);
}

function parseDependencies(
  c: Checker,
  value: unknown,
  path: string,
): CanaryDependency[] | undefined {
  if (!Array.isArray(value)) {
    c.fail("invalid-type", path);
    return undefined;
  }
  if (value.length < 1 || value.length > 32) {
    c.fail("dependency-count", path);
    return undefined;
  }
  const out: CanaryDependency[] = [];
  const names = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const entry: unknown = value[i];
    const p = `${path}.${i}`;
    const obj = asRec(c, entry, p);
    if (!obj) continue;
    exactKeys(c, obj, ["name", "version", "digest"], ["name", "version", "digest"], p);
    const rawName = obj["name"];
    const name = typeof rawName === "string" && rawName.length >= 1 && rawName.length <= 128 &&
        DEPENDENCY_NAME.test(rawName)
      ? rawName
      : (c.fail("invalid-id", `${p}.name`), undefined);
    const version = idValue(c, obj["version"], `${p}.version`);
    const digest = digestValue(c, obj["digest"], `${p}.digest`);
    if (name !== undefined) {
      if (names.has(name)) c.fail("duplicate-dependency", `${p}.name`);
      names.add(name);
    }
    if (name !== undefined && version !== undefined && digest !== undefined) {
      out.push({ name, version, digest });
    }
  }
  return out;
}

interface ParsedApproval {
  approvalRef?: string;
  issuedAtMs?: number;
  expiresAtMs?: number;
}

function parseApproval(
  c: Checker,
  value: unknown,
  path: string,
  executionID: string | undefined,
  generationID: string | undefined,
): ParsedApproval | undefined {
  const obj = asRec(c, value, path);
  if (!obj) return undefined;
  exactKeys(
    c,
    obj,
    ["approvalRef", "issuedAtMs", "expiresAtMs", "executionID", "generationID"],
    ["approvalRef", "issuedAtMs", "expiresAtMs", "executionID", "generationID"],
    path,
  );
  const approvalRef = idValue(c, obj["approvalRef"], `${path}.approvalRef`);
  eqStr(c, idValue(c, obj["executionID"], `${path}.executionID`), executionID, "approval-execution-mismatch", `${path}.executionID`);
  eqStr(c, idValue(c, obj["generationID"], `${path}.generationID`), generationID, "approval-generation-mismatch", `${path}.generationID`);
  return {
    approvalRef,
    issuedAtMs: msValue(c, obj["issuedAtMs"], `${path}.issuedAtMs`),
    expiresAtMs: msValue(c, obj["expiresAtMs"], `${path}.expiresAtMs`),
  };
}

interface ParsedScope {
  canaryID?: string;
  executionID?: string;
  generationID?: string;
  sessionID?: string;
  locationRef?: string;
  projectRef?: string;
  serviceRef?: string;
  endpointRef?: string;
  incarnationRef?: string;
  ownerUid?: number;
  executableDigest?: string;
  packageName?: string;
  packageVersion?: string;
  originRef?: string;
  configRootRef?: string;
  archiveDigest?: string;
  manifestDigest?: string;
  dependencies?: CanaryDependency[];
  writers?: { activationRef?: string; withdrawalRef?: string; collectorRef?: string; handlerSourceRef?: string };
  window?: { startsAtMs?: number; endsAtMs?: number; maxDurationMs?: number };
  activationApproval?: ParsedApproval;
  withdrawalApproval?: ParsedApproval;
  /** True once the scope declares the only supported storage baseline: empty. */
  storageEmpty?: boolean;
  bindingStatus?: "bound" | "unbound";
  bindingDigest?: string | null;
  currentModel?: CanaryModelRef;
  baselineInventoryDigest?: string;
  activeInventoryDigest?: string;
}

function keyOf(kind: string, id: string): string {
  return `${kind}:${id}`;
}

function parseScope(c: Checker, value: unknown, path: string): ParsedScope {
  const out: ParsedScope = {};
  const obj = asRec(c, value, path);
  if (!obj) return out;
  const scopeKeys = [
    "canaryID", "executionID", "generationID", "sessionID", "locationRef", "projectRef",
    "serviceRef", "endpointRef", "incarnationRef", "ownerUid", "executableDigest", "artifact",
    "roots", "writers", "window", "approvals", "expected",
  ];
  exactKeys(c, obj, scopeKeys, scopeKeys, path);
  out.canaryID = idValue(c, obj["canaryID"], `${path}.canaryID`);
  out.executionID = idValue(c, obj["executionID"], `${path}.executionID`);
  out.generationID = idValue(c, obj["generationID"], `${path}.generationID`);
  out.sessionID = idValue(c, obj["sessionID"], `${path}.sessionID`, 256);
  out.locationRef = idValue(c, obj["locationRef"], `${path}.locationRef`);
  out.projectRef = idValue(c, obj["projectRef"], `${path}.projectRef`);
  out.serviceRef = idValue(c, obj["serviceRef"], `${path}.serviceRef`);
  out.endpointRef = idValue(c, obj["endpointRef"], `${path}.endpointRef`);
  out.incarnationRef = idValue(c, obj["incarnationRef"], `${path}.incarnationRef`);
  out.ownerUid = metaValue(c, obj["ownerUid"], `${path}.ownerUid`);
  out.executableDigest = digestValue(c, obj["executableDigest"], `${path}.executableDigest`);

  const artifact = asRec(c, obj["artifact"], `${path}.artifact`);
  if (artifact) {
    const ap = `${path}.artifact`;
    exactKeys(c, artifact, ["packageName", "packageVersion", "archiveDigest", "manifestDigest", "originRef", "dependencies"],
      ["packageName", "packageVersion", "archiveDigest", "manifestDigest", "originRef", "dependencies"], ap);
    const packageName = idValue(c, artifact["packageName"], `${ap}.packageName`);
    if (packageName !== undefined && packageName !== "trophilot") c.fail("artifact-name", `${ap}.packageName`);
    out.packageName = packageName;
    out.packageVersion = idValue(c, artifact["packageVersion"], `${ap}.packageVersion`);
    out.archiveDigest = digestValue(c, artifact["archiveDigest"], `${ap}.archiveDigest`);
    out.manifestDigest = digestValue(c, artifact["manifestDigest"], `${ap}.manifestDigest`);
    out.originRef = idValue(c, artifact["originRef"], `${ap}.originRef`);
    out.dependencies = parseDependencies(c, artifact["dependencies"], `${ap}.dependencies`);
  }

  const roots = asRec(c, obj["roots"], `${path}.roots`);
  if (roots) {
    const rp = `${path}.roots`;
    const keys = ["projectRootRef", "configRootRef", "dataRootRef", "cacheRootRef", "stateRootRef", "homeRootRef", "tmpRootRef"];
    exactKeys(c, roots, keys, keys, rp);
    const values = keys.map((k) => idValue(c, roots[k], `${rp}.${k}`));
    out.configRootRef = values[1];
    const present = values.filter((v): v is string => v !== undefined);
    if (present.length !== new Set(present).size) c.fail("roots-not-isolated", rp);
  }

  const writers = asRec(c, obj["writers"], `${path}.writers`);
  if (writers) {
    const wp = `${path}.writers`;
    const keys = ["activationRef", "withdrawalRef", "collectorRef", "handlerSourceRef"];
    exactKeys(c, writers, keys, keys, wp);
    const activationRef = idValue(c, writers["activationRef"], `${wp}.activationRef`);
    const withdrawalRef = idValue(c, writers["withdrawalRef"], `${wp}.withdrawalRef`);
    const collectorRef = idValue(c, writers["collectorRef"], `${wp}.collectorRef`);
    const handlerSourceRef = idValue(c, writers["handlerSourceRef"], `${wp}.handlerSourceRef`);
    const present = [activationRef, withdrawalRef, collectorRef, handlerSourceRef]
      .filter((v): v is string => v !== undefined);
    if (present.length !== new Set(present).size) c.fail("writers-not-distinct", wp);
    out.writers = { activationRef, withdrawalRef, collectorRef, handlerSourceRef };
  }

  const win = asRec(c, obj["window"], `${path}.window`);
  if (win) {
    const wp = `${path}.window`;
    exactKeys(c, win, ["startsAtMs", "endsAtMs", "maxDurationMs"], ["startsAtMs", "endsAtMs", "maxDurationMs"], wp);
    const startsAtMs = msValue(c, win["startsAtMs"], `${wp}.startsAtMs`);
    const endsAtMs = msValue(c, win["endsAtMs"], `${wp}.endsAtMs`);
    const maxDurationMs = msValue(c, win["maxDurationMs"], `${wp}.maxDurationMs`);
    if (maxDurationMs !== undefined && maxDurationMs < 1) c.fail("window-not-bounded", `${wp}.maxDurationMs`);
    if (startsAtMs !== undefined && endsAtMs !== undefined) {
      if (endsAtMs <= startsAtMs) c.fail("window-not-bounded", wp);
      else if (maxDurationMs !== undefined && endsAtMs - startsAtMs > maxDurationMs) {
        c.fail("window-exceeds-bound", wp);
      }
    }
    out.window = { startsAtMs, endsAtMs, maxDurationMs };
  }

  const approvals = asRec(c, obj["approvals"], `${path}.approvals`);
  if (approvals) {
    const ap = `${path}.approvals`;
    exactKeys(c, approvals, ["activation", "withdrawal"], ["activation", "withdrawal"], ap);
    out.activationApproval = parseApproval(c, approvals["activation"], `${ap}.activation`, out.executionID, out.generationID);
    out.withdrawalApproval = parseApproval(c, approvals["withdrawal"], `${ap}.withdrawal`, out.executionID, out.generationID);
    const a = out.activationApproval;
    const w = out.withdrawalApproval;
    if (a?.approvalRef !== undefined && w?.approvalRef !== undefined && a.approvalRef === w.approvalRef) {
      c.fail("approvals-not-separate", ap);
    }
    for (const [name, approval] of [["activation", a], ["withdrawal", w]] as const) {
      const p = `${ap}.${name}`;
      if (approval?.issuedAtMs === undefined || approval.expiresAtMs === undefined) continue;
      if (out.window?.startsAtMs !== undefined && approval.issuedAtMs > out.window.startsAtMs) {
        c.fail("approval-issued-after-window", `${p}.issuedAtMs`);
      }
      if (approval.expiresAtMs <= approval.issuedAtMs) c.fail("approval-not-bounded", `${p}.expiresAtMs`);
      if (out.window?.endsAtMs !== undefined && approval.expiresAtMs > out.window.endsAtMs) {
        c.fail("approval-outside-window", `${p}.expiresAtMs`);
      }
    }
  }

  const expected = asRec(c, obj["expected"], `${path}.expected`);
  if (expected) {
    const ep = `${path}.expected`;
    exactKeys(c, expected,
      ["policyState", "storage", "binding", "currentModel", "baselineInventoryDigest", "activeInventoryDigest", "registrations"],
      ["policyState", "storage", "binding", "currentModel", "baselineInventoryDigest", "activeInventoryDigest", "registrations"], ep);
    if (expected["policyState"] !== "absent") c.fail("unsupported-policy-scope", `${ep}.policyState`);

    // Storage: this scope supports only the empty baseline (no Trophilot
    // keys). Anything else is a different, unsupported canary.
    const storage = asRec(c, expected["storage"], `${ep}.storage`);
    if (storage) {
      const sp = `${ep}.storage`;
      exactKeys(c, storage, ["state", "digest"], ["state", "digest"], sp);
      if (storage["state"] !== "empty") {
        c.fail(typeof storage["state"] === "string" ? "unsupported-storage-scope" : "storage-shape", `${sp}.state`);
      } else if (storage["digest"] !== null) {
        c.fail("storage-shape", `${sp}.digest`);
      } else {
        out.storageEmpty = true;
      }
    }

    // Binding: an explicit bound (with its preset digest) or unbound
    // baseline. "unavailable" cannot prove "unbound" and is rejected.
    const binding = asRec(c, expected["binding"], `${ep}.binding`);
    if (binding) {
      const bp = `${ep}.binding`;
      exactKeys(c, binding, ["status", "digest"], ["status", "digest"], bp);
      const status = binding["status"];
      if (status === "bound") {
        out.bindingDigest = digestValue(c, binding["digest"], `${bp}.digest`);
        out.bindingStatus = "bound";
      } else if (status === "unbound") {
        if (binding["digest"] !== null) c.fail("binding-shape", `${bp}.digest`);
        else {
          out.bindingDigest = null;
          out.bindingStatus = "unbound";
        }
      } else {
        c.fail(typeof status === "string" ? "binding-status-unsupported" : "binding-shape", `${bp}.status`);
      }
    }

    out.currentModel = parseModelRef(c, expected["currentModel"], `${ep}.currentModel`);
    out.baselineInventoryDigest = digestValue(c, expected["baselineInventoryDigest"], `${ep}.baselineInventoryDigest`);
    out.activeInventoryDigest = digestValue(c, expected["activeInventoryDigest"], `${ep}.activeInventoryDigest`);
    if (out.baselineInventoryDigest !== undefined && out.activeInventoryDigest !== undefined &&
        out.baselineInventoryDigest === out.activeInventoryDigest) {
      c.fail("inventories-not-distinct", ep);
    }
    const regs = expected["registrations"];
    if (!Array.isArray(regs)) {
      c.fail("invalid-type", `${ep}.registrations`);
    } else {
      const seen = new Set<string>();
      for (let i = 0; i < regs.length; i++) {
        const entry: unknown = regs[i];
        const p = `${ep}.registrations.${i}`;
        const eobj = asRec(c, entry, p);
        if (!eobj) continue;
        exactKeys(c, eobj, ["kind", "id"], ["kind", "id"], p);
        const kind = idValue(c, eobj["kind"], `${p}.kind`);
        const id = idValue(c, eobj["id"], `${p}.id`);
        if (kind !== undefined && id !== undefined) {
          const k = keyOf(kind, id);
          if (seen.has(k)) c.fail("duplicate-registration", p);
          seen.add(k);
        }
      }
      const canonical = new Set(CANONICAL_BACKEND_REGISTRATIONS.map((r) => keyOf(r.kind, r.id)));
      if (seen.size !== canonical.size || [...canonical].some((k) => !seen.has(k))) {
        c.fail("scope-registrations-not-canonical", `${ep}.registrations`);
      }
    }
  }
  return out;
}

function expectSource(
  c: Checker,
  group: Rec,
  collectorRef: string | undefined,
  path: string,
): void {
  const sourceRef = idValue(c, group["sourceRef"], `${path}.sourceRef`);
  eqStr(c, sourceRef, collectorRef, "source-not-independent-collector", `${path}.sourceRef`);
}

/** Every named group must name the one independent collector as its source. */
function collectorGroup(
  c: Checker,
  obj: Rec,
  key: string,
  path: string,
  collectorRef: string | undefined,
  allowed: readonly string[],
  required: readonly string[],
): Rec | undefined {
  const group = asRec(c, obj[key], `${path}.${key}`);
  if (!group) return undefined;
  exactKeys(c, group, allowed, required, `${path}.${key}`);
  expectSource(c, group, collectorRef, `${path}.${key}`);
  return group;
}

const IDENTITY_KEYS = ["dev", "ino", "uid", "mode"] as const;

function sameIdentity(a: CanaryProbeIdentity, b: CanaryProbeIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.mode === b.mode;
}

/**
 * One probed directory: exact identity keys, a directory, and not
 * group/world-writable (the trust checks `src/config-file.ts` applies).
 */
function parseIdentity(c: Checker, value: unknown, path: string): CanaryProbeIdentity | undefined {
  const obj = asRec(c, value, path);
  if (!obj) return undefined;
  exactKeys(c, obj, IDENTITY_KEYS, IDENTITY_KEYS, path);
  const dev = metaValue(c, obj["dev"], `${path}.dev`);
  const ino = metaValue(c, obj["ino"], `${path}.ino`);
  const uid = metaValue(c, obj["uid"], `${path}.uid`);
  const mode = metaValue(c, obj["mode"], `${path}.mode`);
  if (mode !== undefined && mode > 0o177777) c.fail("invalid-metadata", `${path}.mode`);
  if (dev === undefined || ino === undefined || uid === undefined || mode === undefined) return undefined;
  if ((mode & 0o170000) !== 0o040000) c.fail("policy-probe-not-directory", `${path}.mode`);
  if ((mode & 0o022) !== 0) c.fail("policy-probe-insecure", `${path}.mode`);
  return { dev, ino, uid, mode };
}

interface ParsedObservation {
  observedAtMs?: number;
  serviceUid?: number;
  serviceState?: "listening" | "exited";
  probe?: {
    reason?: string;
    root?: CanaryProbeIdentity;
    parent?: CanaryProbeIdentity | null;
  };
  drainMethod?: DrainMethod;
}

function parseObservation(
  c: Checker,
  value: unknown,
  index: number,
  scope: ParsedScope,
  prevObservedAtMs: number | undefined,
): ParsedObservation {
  const path = `$.observations.${index}`;
  const phase: Phase = PHASES[index] as Phase;
  const out: ParsedObservation = {};
  const obj = asRec(c, value, path);
  if (!obj) return out;
  const observationKeys = [
    "phase", "sequence", "observedAtMs", "collectorRef", "actorRef", "executionID",
    "generationID", "canaryID", "session", "service", "artifact", "writers", "idle",
    "policy", "state", "registrations", "callbacks", "drain", "writes", "handler",
  ];
  exactKeys(c, obj, observationKeys, observationKeys, path);

  if (obj["phase"] !== phase) c.fail("phase-out-of-order", `${path}.phase`);
  if (obj["sequence"] !== index + 1) c.fail("sequence-mismatch", `${path}.sequence`);
  const observedAtMs = msValue(c, obj["observedAtMs"], `${path}.observedAtMs`);
  out.observedAtMs = observedAtMs;
  if (observedAtMs !== undefined && prevObservedAtMs !== undefined && observedAtMs <= prevObservedAtMs) {
    c.fail("stale-or-replayed-observation", `${path}.observedAtMs`);
  }
  if (observedAtMs !== undefined && scope.window?.startsAtMs !== undefined && observedAtMs < scope.window.startsAtMs) {
    c.fail("observation-before-window", `${path}.observedAtMs`);
  }
  if (observedAtMs !== undefined && scope.window?.endsAtMs !== undefined && observedAtMs > scope.window.endsAtMs) {
    c.fail("observation-after-window", `${path}.observedAtMs`);
  }
  if (observedAtMs !== undefined) {
    const approval = phase === "withdrawal" ? scope.withdrawalApproval : scope.activationApproval;
    if (approval?.expiresAtMs !== undefined && observedAtMs > approval.expiresAtMs) {
      c.fail("approval-expired", `${path}.observedAtMs`);
    }
  }

  const collectorRef = idValue(c, obj["collectorRef"], `${path}.collectorRef`);
  eqStr(c, collectorRef, scope.writers?.collectorRef, "collector-mismatch", `${path}.collectorRef`);
  const actorRef = idValue(c, obj["actorRef"], `${path}.actorRef`);
  const allowedActors: Array<string | undefined> =
    phase === "before" ? [scope.writers?.collectorRef]
    : phase === "activation" ? [scope.writers?.activationRef]
    : phase === "status" ? [scope.writers?.activationRef, scope.writers?.collectorRef]
    : [scope.writers?.withdrawalRef];
  if (actorRef !== undefined && !allowedActors.includes(actorRef)) c.fail("actor-mismatch", `${path}.actorRef`);

  eqStr(c, idValue(c, obj["executionID"], `${path}.executionID`), scope.executionID, "execution-mismatch", `${path}.executionID`);
  eqStr(c, idValue(c, obj["generationID"], `${path}.generationID`), scope.generationID, "generation-mismatch", `${path}.generationID`);
  eqStr(c, idValue(c, obj["canaryID"], `${path}.canaryID`), scope.canaryID, "canary-mismatch", `${path}.canaryID`);

  const session = collectorGroup(c, obj, "session", path, collectorRef,
    ["sourceRef", "sessionID", "locationRef", "projectRef"], ["sourceRef", "sessionID", "locationRef", "projectRef"]);
  if (session) {
    eqStr(c, idValue(c, session["sessionID"], `${path}.session.sessionID`, 256), scope.sessionID, "session-mismatch", `${path}.session.sessionID`);
    eqStr(c, idValue(c, session["locationRef"], `${path}.session.locationRef`), scope.locationRef, "location-mismatch", `${path}.session.locationRef`);
    eqStr(c, idValue(c, session["projectRef"], `${path}.session.projectRef`), scope.projectRef, "project-mismatch", `${path}.session.projectRef`);
  }

  // Routing evidence: the incarnation behind the endpoint, its owner, its
  // complete listener set and the config root its process resolves. A
  // reply that merely arrived says none of this.
  const serviceKeys = [
    "sourceRef", "serviceRef", "endpointRef", "incarnationRef", "uid", "executableDigest",
    "state", "listeners", "configRootRef",
  ];
  const service = collectorGroup(c, obj, "service", path, collectorRef, serviceKeys, serviceKeys);
  if (service) {
    const sp = `${path}.service`;
    eqStr(c, idValue(c, service["serviceRef"], `${sp}.serviceRef`), scope.serviceRef, "service-mismatch", `${sp}.serviceRef`);
    eqStr(c, idValue(c, service["endpointRef"], `${sp}.endpointRef`), scope.endpointRef, "endpoint-mismatch", `${sp}.endpointRef`);
    eqStr(c, idValue(c, service["incarnationRef"], `${sp}.incarnationRef`), scope.incarnationRef, "incarnation-mismatch", `${sp}.incarnationRef`);
    out.serviceUid = metaValue(c, service["uid"], `${sp}.uid`);
    eqNum(c, out.serviceUid, scope.ownerUid, "owner-mismatch", `${sp}.uid`);
    eqStr(c, digestValue(c, service["executableDigest"], `${sp}.executableDigest`), scope.executableDigest, "executable-mismatch", `${sp}.executableDigest`);
    const state = service["state"];
    if (state !== "listening" && state !== "exited") {
      c.fail("invalid-service-state", `${sp}.state`);
    } else {
      out.serviceState = state;
      // A clean exit of the isolated process group is a withdrawal-time
      // drain observation only; the service must be alive for every
      // earlier phase.
      if (state === "exited" && phase !== "withdrawal") c.fail("service-state-mismatch", `${sp}.state`);
    }
    eqStr(c, idValue(c, service["configRootRef"], `${sp}.configRootRef`), scope.configRootRef,
      "service-config-root-mismatch", `${sp}.configRootRef`);
    const listeners = service["listeners"];
    if (!Array.isArray(listeners) || listeners.length > 16) {
      c.fail("invalid-type", `${sp}.listeners`);
    } else {
      const parsed: Array<string | undefined> = [];
      for (let i = 0; i < listeners.length; i++) {
        parsed.push(idValue(c, listeners[i], `${sp}.listeners.${i}`));
      }
      const present = parsed.filter((v): v is string => v !== undefined);
      if (present.length !== new Set(present).size) c.fail("duplicate-endpoint", `${sp}.listeners`);
      // No fallback route: the incarnation owns exactly the approved
      // endpoint while listening and nothing once it has exited.
      const want = out.serviceState === "exited" ? 0 : 1;
      if (out.serviceState !== undefined && scope.endpointRef !== undefined &&
          (present.length !== want || (want === 1 && present[0] !== scope.endpointRef))) {
        c.fail("endpoint-set-mismatch", `${sp}.listeners`);
      }
    }
  }

  // The artifact as the collector sees it: reviewed name/version/origin
  // and bytes, loaded only while the generation's registrations exist.
  const artifactKeys = [
    "sourceRef", "packageName", "packageVersion", "originRef", "archiveDigest", "manifestDigest",
    "dependencies", "state",
  ];
  const artifact = collectorGroup(c, obj, "artifact", path, collectorRef, artifactKeys, artifactKeys);
  if (artifact) {
    const ap = `${path}.artifact`;
    eqStr(c, idValue(c, artifact["packageName"], `${ap}.packageName`), scope.packageName, "artifact-mismatch", `${ap}.packageName`);
    eqStr(c, idValue(c, artifact["packageVersion"], `${ap}.packageVersion`), scope.packageVersion, "artifact-mismatch", `${ap}.packageVersion`);
    eqStr(c, idValue(c, artifact["originRef"], `${ap}.originRef`), scope.originRef, "artifact-mismatch", `${ap}.originRef`);
    eqStr(c, digestValue(c, artifact["archiveDigest"], `${ap}.archiveDigest`), scope.archiveDigest, "artifact-mismatch", `${ap}.archiveDigest`);
    eqStr(c, digestValue(c, artifact["manifestDigest"], `${ap}.manifestDigest`), scope.manifestDigest, "artifact-mismatch", `${ap}.manifestDigest`);
    const deps = parseDependencies(c, artifact["dependencies"], `${ap}.dependencies`);
    if (deps !== undefined && scope.dependencies !== undefined) {
      const byName = new Map(scope.dependencies.map((d) => [d.name, d]));
      const seen = new Set<string>();
      for (const dep of deps) {
        seen.add(dep.name);
        const want = byName.get(dep.name);
        if (!want || want.version !== dep.version || want.digest !== dep.digest) {
          c.fail("dependency-mismatch", `${ap}.dependencies`);
          break;
        }
      }
      if (seen.size !== byName.size) c.fail("dependency-mismatch", `${ap}.dependencies`);
    }
    const loaded = phase === "activation" || phase === "status";
    const artifactState = artifact["state"];
    if (artifactState !== "staged" && artifactState !== "loaded") c.fail("invalid-artifact-state", `${ap}.state`);
    else if ((artifactState === "loaded") !== loaded) c.fail("artifact-load-state-mismatch", `${ap}.state`);
  }

  const writers = collectorGroup(c, obj, "writers", path, collectorRef,
    ["sourceRef", "writerRefs"], ["sourceRef", "writerRefs"]);
  if (writers) {
    const refs = writers["writerRefs"];
    if (!Array.isArray(refs) || refs.length > 16) {
      c.fail("invalid-type", `${path}.writers.writerRefs`);
    } else {
      const parsed: Array<string | undefined> = [];
      for (let i = 0; i < refs.length; i++) {
        parsed.push(idValue(c, refs[i], `${path}.writers.writerRefs.${i}`));
      }
      const present = parsed.filter((v): v is string => v !== undefined);
      if (present.length !== new Set(present).size) c.fail("duplicate-writer", `${path}.writers.writerRefs`);
      const want = [scope.writers?.activationRef, scope.writers?.withdrawalRef]
        .filter((v): v is string => v !== undefined);
      if (want.length === 2 &&
          (present.length !== 2 || want.some((w) => !present.includes(w)))) {
        c.fail("inherited-or-missing-writer", `${path}.writers.writerRefs`);
      }
    }
  }

  const idle = collectorGroup(c, obj, "idle", path, collectorRef,
    ["sourceRef", "target", "otherActiveCount"], ["sourceRef", "target", "otherActiveCount"]);
  if (idle) {
    if (idle["target"] !== "idle") c.fail("target-not-idle", `${path}.idle.target`);
    const count = idle["otherActiveCount"];
    if (count === null) c.fail("activity-unknown", `${path}.idle.otherActiveCount`);
    else if (countValue(c, count, `${path}.idle.otherActiveCount`) !== 0) {
      if (typeof count === "number") c.fail("other-sessions-active", `${path}.idle.otherActiveCount`);
    }
  }

  // Filesystem policy absence: the collector's own probe of the pinned
  // config root, never the handler's `null`.
  const policyKeys = ["sourceRef", "state", "fileRef", "digest", "probe"];
  const policy = collectorGroup(c, obj, "policy", path, collectorRef, policyKeys, policyKeys);
  if (policy) {
    const state = policy["state"];
    if (state !== "absent") c.fail("policy-not-absent", `${path}.policy.state`);
    if (state === "absent") {
      if (policy["fileRef"] !== null) c.fail("absent-policy-shape", `${path}.policy.fileRef`);
      if (policy["digest"] !== null) c.fail("absent-policy-shape", `${path}.policy.digest`);
      const pp = `${path}.policy.probe`;
      const probe = policy["probe"];
      if (probe === undefined || probe === null) {
        // "absent" without the probe is an unsupported claim.
        c.fail("policy-probe-missing", pp);
      } else {
        const pobj = asRec(c, probe, pp);
        if (pobj) {
          const probeKeys = ["method", "configRootRef", "reason", "probedAtMs", "root", "parent"];
          exactKeys(c, pobj, probeKeys, probeKeys, pp);
          if (pobj["method"] !== "lstat") c.fail("policy-probe-unsupported", `${pp}.method`);
          eqStr(c, idValue(c, pobj["configRootRef"], `${pp}.configRootRef`), scope.configRootRef,
            "policy-probe-root-mismatch", `${pp}.configRootRef`);
          const reason = pobj["reason"];
          if (reason !== "leaf-absent" && reason !== "parent-absent") c.fail("invalid-probe-reason", `${pp}.reason`);
          const probedAtMs = msValue(c, pobj["probedAtMs"], `${pp}.probedAtMs`);
          if (probedAtMs !== undefined) {
            // Fresh for this phase: not the previous phase's probe replayed,
            // and not later than the observation that reports it.
            const lower = prevObservedAtMs ?? scope.window?.startsAtMs;
            if ((lower !== undefined && probedAtMs < lower) ||
                (observedAtMs !== undefined && probedAtMs > observedAtMs)) {
              c.fail("policy-probe-time", `${pp}.probedAtMs`);
            }
          }
          const root = parseIdentity(c, pobj["root"], `${pp}.root`);
          const parentValue = pobj["parent"];
          const parent = parentValue === null ? null : parseIdentity(c, parentValue, `${pp}.parent`);
          if ((reason === "parent-absent") !== (parent === null)) c.fail("policy-probe-shape", `${pp}.parent`);
          // The probed root must be the pinned owner's, and so must the
          // policy directory when it exists.
          if (root !== undefined) {
            eqNum(c, root.uid, scope.ownerUid, "policy-probe-owner-mismatch", `${pp}.root.uid`);
            eqNum(c, root.uid, out.serviceUid, "policy-probe-owner-mismatch", `${pp}.root.uid`);
            if (parent !== null && parent !== undefined) {
              eqNum(c, parent.uid, root.uid, "policy-probe-owner-mismatch", `${pp}.parent.uid`);
            }
          }
          out.probe = {
            reason: typeof reason === "string" ? reason : undefined,
            root,
            parent,
          };
        }
      }
    } else {
      if (typeof state === "string") {
        // A non-absent claim needs its own identity; an absent handler reply
        // can never substitute for it (and this scope allows no other state).
        idValue(c, policy["fileRef"], `${path}.policy.fileRef`);
        digestValue(c, policy["digest"], `${path}.policy.digest`);
      } else {
        c.fail("invalid-policy-state", `${path}.policy.state`);
      }
      // The absent-only probe does not describe a present or unreadable policy.
      if (policy["probe"] !== null) c.fail("absent-policy-shape", `${path}.policy.probe`);
    }
  }

  const stateGroup = collectorGroup(c, obj, "state", path, collectorRef,
    ["sourceRef", "storage", "binding", "currentModel", "inventoryDigest"],
    ["sourceRef", "storage", "binding", "currentModel", "inventoryDigest"]);
  if (stateGroup) {
    const gp = `${path}.state`;
    const storage = asRec(c, stateGroup["storage"], `${gp}.storage`);
    if (storage) {
      const sp = `${gp}.storage`;
      exactKeys(c, storage, ["state", "digest"], ["state", "digest"], sp);
      if (storage["state"] !== "empty") c.fail("storage-drift", `${sp}.state`);
      const digest = nullableDigest(c, storage["digest"], `${sp}.digest`);
      if (digest !== undefined && digest !== null && scope.storageEmpty === true) {
        c.fail("storage-drift", `${sp}.digest`);
      }
    }
    const binding = asRec(c, stateGroup["binding"], `${gp}.binding`);
    if (binding) {
      const bp = `${gp}.binding`;
      exactKeys(c, binding, ["status", "digest"], ["status", "digest"], bp);
      const status = binding["status"];
      if (status === "bound") {
        const digest = digestValue(c, binding["digest"], `${bp}.digest`);
        if (digest !== undefined && scope.bindingStatus !== undefined && scope.bindingDigest !== undefined &&
            (scope.bindingStatus !== "bound" || scope.bindingDigest !== digest)) {
          c.fail("binding-drift", bp);
        }
      } else if (status === "unbound") {
        if (binding["digest"] !== null) c.fail("binding-drift", `${bp}.digest`);
        else if (scope.bindingStatus !== undefined && scope.bindingStatus !== "unbound") c.fail("binding-drift", bp);
      } else {
        // "unavailable" (or anything else) proves neither bound nor unbound.
        c.fail("binding-status-unsupported", `${bp}.status`);
      }
    }
    const model = parseModelRef(c, stateGroup["currentModel"], `${gp}.currentModel`);
    if (model !== undefined && scope.currentModel !== undefined && !modelEquals(model, scope.currentModel)) {
      c.fail("current-model-drift", `${gp}.currentModel`);
    }
    const inventory = digestValue(c, stateGroup["inventoryDigest"], `${gp}.inventoryDigest`);
    const wantInventory = phase === "before" || phase === "withdrawal"
      ? scope.baselineInventoryDigest : scope.activeInventoryDigest;
    eqStr(c, inventory, wantInventory, "inventory-mismatch", `${gp}.inventoryDigest`);
  }

  let registrationCount: number | undefined;
  const registrations = collectorGroup(c, obj, "registrations", path, collectorRef,
    ["sourceRef", "entries"], ["sourceRef", "entries"]);
  if (registrations) {
    const entries = registrations["entries"];
    if (!Array.isArray(entries) || entries.length > 32) {
      c.fail("invalid-type", `${path}.registrations.entries`);
    } else {
      registrationCount = entries.length;
      const seen = new Set<string>();
      for (let i = 0; i < entries.length; i++) {
        const entry: unknown = entries[i];
        const p = `${path}.registrations.entries.${i}`;
        const eobj = asRec(c, entry, p);
        if (!eobj) continue;
        exactKeys(c, eobj, ["kind", "id", "generationID"], ["kind", "id", "generationID"], p);
        const kind = idValue(c, eobj["kind"], `${p}.kind`);
        const id = idValue(c, eobj["id"], `${p}.id`);
        const gen = idValue(c, eobj["generationID"], `${p}.generationID`);
        eqStr(c, gen, scope.generationID, "cross-generation-registration", `${p}.generationID`);
        if (kind !== undefined && id !== undefined) {
          const k = keyOf(kind, id);
          if (seen.has(k)) c.fail("duplicate-registration", p);
          seen.add(k);
        }
      }
      const want = phase === "activation" || phase === "status"
        ? new Set(CANONICAL_BACKEND_REGISTRATIONS.map((r) => keyOf(r.kind, r.id)))
        : new Set<string>();
      if (seen.size !== want.size || [...want].some((k) => !seen.has(k)) || [...seen].some((k) => !want.has(k))) {
        c.fail("registrations-mismatch", `${path}.registrations.entries`);
      }
    }
  }

  // Callbacks: what is registered, and what the collector observed the
  // generation actually execute. Exactly one status call is authorized,
  // after the activation observation and never repeated.
  const callbacks = collectorGroup(c, obj, "callbacks", path, collectorRef,
    ["sourceRef", "registeredCount", "invocations"], ["sourceRef", "registeredCount", "invocations"]);
  if (callbacks) {
    const cp = `${path}.callbacks`;
    const registered = countValue(c, callbacks["registeredCount"], `${cp}.registeredCount`);
    if (registered !== undefined && registrationCount !== undefined && registered !== registrationCount) {
      c.fail("callbacks-not-drained-or-registered", `${cp}.registeredCount`);
    }
    const invocations = asRec(c, callbacks["invocations"], `${cp}.invocations`);
    if (invocations) {
      exactKeys(c, invocations, CANARY_INVOCATION_KINDS, CANARY_INVOCATION_KINDS, `${cp}.invocations`);
      for (const kind of CANARY_INVOCATION_KINDS) {
        const n = countValue(c, invocations[kind], `${cp}.invocations.${kind}`);
        if (n === undefined) continue;
        const statusExpected = phase === "status" || phase === "withdrawal" ? 1 : 0;
        if (kind === "status" && n !== statusExpected) {
          c.fail("status-invocation-count", `${cp}.invocations.status`);
        } else if (kind !== "status" && n !== 0) {
          c.fail("unexpected-invocation", `${cp}.invocations.${kind}`);
        }
      }
    }
  }

  // Drain: an explicit observation with a supported method. A reply that
  // arrived, or a disposal that completed, is not drain evidence.
  const drainKeys = ["sourceRef", "method", "ingress", "inFlight", "queued", "external", "remainingProcesses"];
  const drain = collectorGroup(c, obj, "drain", path, collectorRef, drainKeys, drainKeys);
  if (drain) {
    const dp = `${path}.drain`;
    const method = drain["method"];
    let supported: DrainMethod | undefined;
    if (method !== "in-flight-observed" && method !== "process-group-exit") {
      c.fail("drain-method-unsupported", `${dp}.method`);
    } else {
      supported = method;
      out.drainMethod = method;
      if (method === "process-group-exit" && phase !== "withdrawal") {
        c.fail("drain-exit-outside-withdrawal", `${dp}.method`);
      }
      // Each method describes a service in exactly one state.
      const wantState = method === "process-group-exit" ? "exited" : "listening";
      if (out.serviceState !== undefined && out.serviceState !== wantState) {
        c.fail("service-state-mismatch", `${dp}.method`);
      }
    }
    const ingress = drain["ingress"];
    if (ingress !== "open" && ingress !== "fenced") {
      c.fail("invalid-ingress-state", `${dp}.ingress`);
    } else if (phase === "withdrawal" && ingress !== "fenced") {
      // Deny ingress before proving the drain, or new work can arrive.
      c.fail("ingress-not-fenced", `${dp}.ingress`);
    } else if (phase !== "withdrawal" && ingress !== "open") {
      // Before withdrawal the approved route must be open; a fenced
      // ingress there contradicts the activation and the status call.
      c.fail("ingress-shape", `${dp}.ingress`);
    }
    const zeroCodes: Array<[string, string]> = [
      ["inFlight", "callbacks-in-flight"],
      ["queued", "callbacks-queued"],
      ["external", "external-work-outstanding"],
    ];
    for (const [key, code] of zeroCodes) {
      const n = countValue(c, drain[key], `${dp}.${key}`);
      if (n !== undefined && n !== 0) c.fail(code, `${dp}.${key}`);
    }
    const remaining = drain["remainingProcesses"];
    if (supported === "process-group-exit") {
      const n = remaining === null ? undefined : countValue(c, remaining, `${dp}.remainingProcesses`);
      if (remaining === null) c.fail("drain-shape", `${dp}.remainingProcesses`);
      else if (n !== undefined && n !== 0) c.fail("drain-processes-remaining", `${dp}.remainingProcesses`);
    } else if (supported === "in-flight-observed" && remaining !== null) {
      // No process-group claim is being made; a count would be unsupported.
      c.fail("drain-shape", `${dp}.remainingProcesses`);
    }
  }

  const writes = collectorGroup(c, obj, "writes", path, collectorRef,
    ["sourceRef", "counts"], ["sourceRef", "counts"]);
  if (writes) {
    const counts = asRec(c, writes["counts"], `${path}.writes.counts`);
    if (counts) {
      const keys = ["presetApply", "modelSwitch", "configWrite", "storageWrite", "handoff"];
      exactKeys(c, counts, keys, keys, `${path}.writes.counts`);
      for (const key of keys) {
        const n = countValue(c, counts[key], `${path}.writes.counts.${key}`);
        if (n !== undefined && n !== 0) c.fail("unexpected-write", `${path}.writes.counts.${key}`);
      }
    }
  }

  // The handler reply is checked as the negative control it is: exact
  // echo, exact hold, null policy, no enabled path, and the fully
  // withheld evidence of the no-policy branch. Its route and call times
  // only place that one call; they contribute no session, storage,
  // binding, model, drain or policy-absence evidence, all of which were
  // required above from the independent collector.
  const handler = obj["handler"];
  if (phase !== "status") {
    if (handler !== null) c.fail("handler-reply-outside-status", `${path}.handler`);
  } else {
    const hobj = asRec(c, handler, `${path}.handler`);
    if (hobj) {
      const hp = `${path}.handler`;
      const handlerKeys = [
        "sourceRef", "sessionID", "requestID", "viaEndpointRef", "sentAtMs", "receivedAtMs",
        "decisionResult", "decisionReason", "policy", "enabled", "recentCount", "evidence",
      ];
      exactKeys(c, hobj, handlerKeys, handlerKeys, hp);
      eqStr(c, idValue(c, hobj["sourceRef"], `${hp}.sourceRef`), scope.writers?.handlerSourceRef, "handler-source-mismatch", `${hp}.sourceRef`);
      eqStr(c, idValue(c, hobj["sessionID"], `${hp}.sessionID`, 256), scope.sessionID, "handler-session-mismatch", `${hp}.sessionID`);
      const req = hobj["requestID"];
      if (typeof req !== "string" || req.length < 1 || req.length > 64 || !REQUEST_ID.test(req)) {
        c.fail("handler-request-invalid", `${hp}.requestID`);
      }
      // Routing: the one call went to the approved endpoint and nowhere else.
      eqStr(c, idValue(c, hobj["viaEndpointRef"], `${hp}.viaEndpointRef`), scope.endpointRef,
        "handler-route-mismatch", `${hp}.viaEndpointRef`);
      // Binding in time: sent after generation G was observed registered,
      // answered before the status observation. Otherwise the identical
      // reply could come from any generation or incarnation.
      const sentAtMs = msValue(c, hobj["sentAtMs"], `${hp}.sentAtMs`);
      const receivedAtMs = msValue(c, hobj["receivedAtMs"], `${hp}.receivedAtMs`);
      if (sentAtMs !== undefined && receivedAtMs !== undefined) {
        const beforeGeneration = prevObservedAtMs !== undefined && sentAtMs <= prevObservedAtMs;
        const reordered = receivedAtMs < sentAtMs;
        const afterObservation = observedAtMs !== undefined && receivedAtMs > observedAtMs;
        if (beforeGeneration || reordered || afterObservation) {
          c.fail("handler-outside-generation-window", `${hp}.sentAtMs`);
        }
      }
      if (hobj["decisionResult"] !== "hold") c.fail("handler-not-hold", `${hp}.decisionResult`);
      if (hobj["decisionReason"] !== "invalid configuration") c.fail("handler-not-invalid-configuration", `${hp}.decisionReason`);
      if (hobj["policy"] !== null) c.fail("handler-policy-not-null", `${hp}.policy`);
      if (hobj["enabled"] !== false) c.fail("handler-enabled", `${hp}.enabled`);
      if (countValue(c, hobj["recentCount"], `${hp}.recentCount`) !== 0) {
        if (typeof hobj["recentCount"] === "number") c.fail("handler-recent-not-empty", `${hp}.recentCount`);
      }
      const evidence = asRec(c, hobj["evidence"], `${hp}.evidence`);
      if (evidence) {
        // Compared against a fresh detached copy, never the exported
        // constant alone, so no in-process mutation of the export (frozen
        // or not) can retarget what counts as withheld.
        const expectedEvidence = withheldNoPolicyEvidence();
        const evidenceKeys = Object.keys(expectedEvidence);
        exactKeys(c, evidence, evidenceKeys, evidenceKeys, `${hp}.evidence`);
        for (const key of evidenceKeys) {
          // Compared by value, nested objects included, and never through a
          // flattened reading: the transcribed reply must carry the wire shape
          // itself, so a string where the code sends an object is a deviation.
          const value = evidence[key];
          if (Object.prototype.hasOwnProperty.call(evidence, key) &&
              (value === undefined ||
                stableStringify(value) !==
                  stableStringify(expectedEvidence[key as keyof typeof expectedEvidence]))) {
            c.fail("handler-evidence-not-withheld", `${hp}.evidence.${key}`);
          }
        }
      }
    }
  }
  return out;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) parts.push(stableStringify(value[i]));
    return `[${parts.join(",")}]`;
  }
  const obj = value as Rec;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function baseResult(): CanaryValidationResult {
  return {
    ok: false,
    verdict: "inconsistent-or-incomplete",
    livePass: false,
    failures: [],
    stability: { observedCycles: 1, requiredCyclesForStabilityClaim: 2, stabilityClaimAllowed: false },
    notEstablished: [...NOT_ESTABLISHED],
    externalObservationRequired: [...EXTERNAL_OBSERVATION_REQUIRED],
  };
}

/**
 * Validate one submitted evidence bundle. Pure and offline: no I/O, no
 * clock, no host contact. Failures carry only a code and a JSON path —
 * submitted values (above all, rejected extras) are never echoed.
 */
export function validateCanaryEvidence(input: unknown): CanaryValidationResult {
  const c = new Checker();
  const result = baseResult();
  try {
    const bundle = asRec(c, input, "$");
    if (!bundle) return finish(c, result);
    exactKeys(c, bundle, ["kind", "version", "scope", "observations"],
      ["kind", "version", "scope", "observations"], "$");
    if (bundle["kind"] !== CANARY_EVIDENCE_KIND) c.fail("kind-mismatch", "$.kind");
    if (bundle["version"] !== CANARY_EVIDENCE_VERSION) c.fail("version-mismatch", "$.version");

    const scope = parseScope(c, bundle["scope"], "$.scope");

    const observations = bundle["observations"];
    const parsed: ParsedObservation[] = [];
    if (!Array.isArray(observations)) {
      c.fail("invalid-type", "$.observations");
    } else if (observations.length !== PHASES.length) {
      c.fail("observation-count", "$.observations");
    } else {
      let prev: number | undefined;
      // Indexed, never forEach/map: those skip holes in a sparse array, so
      // a length-4 bundle missing a phase (e.g. withdrawal, and with it the
      // drain observation) could otherwise compose as complete. Every slot
      // 0..3 must be a present, non-null object before it is parsed.
      for (let i = 0; i < observations.length; i++) {
        const obs: unknown = observations[i];
        if (!Object.prototype.hasOwnProperty.call(observations, i) || !isRec(obs)) {
          c.fail("invalid-type", `$.observations.${i}`);
          parsed.push({});
          continue;
        }
        const current = parseObservation(c, obs, i, scope, prev);
        prev = current.observedAtMs;
        parsed.push(current);
      }
      // The probed policy location must be the very same directories in
      // every phase: a replaced root or policy directory, or a reason that
      // changes, means an earlier absence no longer describes this phase.
      const base = parsed[0]?.probe;
      for (let i = 1; i < parsed.length; i++) {
        const probe = parsed[i]?.probe;
        if (!base || !probe) continue;
        const pp = `$.observations.${i}.policy.probe`;
        if (probe.reason !== undefined && base.reason !== undefined && probe.reason !== base.reason) {
          c.fail("policy-probe-inconsistent", `${pp}.reason`);
        }
        if (probe.root && base.root && !sameIdentity(probe.root, base.root)) {
          c.fail("policy-root-replaced", `${pp}.root`);
        }
        // A missing policy directory on one side is already a reason change.
        if (probe.parent && base.parent && !sameIdentity(probe.parent, base.parent)) {
          c.fail("policy-parent-replaced", `${pp}.parent`);
        }
      }
    }

    const drainMethod = parsed[3]?.drainMethod;
    if (c.failures.length === 0 &&
        parsed.length === PHASES.length && drainMethod !== undefined &&
        scope.canaryID !== undefined && scope.executionID !== undefined &&
        scope.generationID !== undefined && scope.sessionID !== undefined &&
        scope.locationRef !== undefined && scope.projectRef !== undefined &&
        scope.serviceRef !== undefined) {
      const scopeDigest = createHash("sha256").update(stableStringify(bundle["scope"])).digest("hex");
      const statusObs = (observations as unknown[])[2] as Rec;
      const handler = statusObs["handler"] as Rec;
      result.scope = {
        canaryID: scope.canaryID,
        executionID: scope.executionID,
        generationID: scope.generationID,
        sessionID: scope.sessionID,
        locationRef: scope.locationRef,
        projectRef: scope.projectRef,
        serviceRef: scope.serviceRef,
        scopeDigest,
      };
      result.established = [
        `session ${scope.sessionID} at ${scope.locationRef} in project ${scope.projectRef} is reported identically by the independent collector in all four phases`,
        `service ${scope.serviceRef} (incarnation ${scope.incarnationRef}, owner uid ${scope.ownerUid}, sole listener ${scope.endpointRef}, config root ${scope.configRootRef}) and the reviewed artifact ${scope.packageName} ${scope.packageVersion} loaded from ${scope.originRef} are reported by the collector with unchanged digests and dependencies in all phases`,
        `policy is reported absent in all four phases only on the collector's lstat probe of that config root (leaf or parent ENOENT, root and policy-directory identity unchanged between phases); the no-policy handler hold is treated only as a negative control`,
        `storage is reported empty, the future-child binding is reported ${scope.bindingStatus} and unchanged, the current model is unchanged, and zero preset applies, model switches, config/storage writes and handoffs are reported`,
        `generation ${scope.generationID} registered exactly the ${CANONICAL_BACKEND_REGISTRATIONS.length} default backend registrations during activation/status and none by withdrawal, restoring the baseline inventory; the collector reports exactly one status callback invocation and no other, zero registered callbacks, nothing in flight or queued, no outstanding external work, ingress fenced at withdrawal, and drain observed by ${drainMethod}`,
      ];
      result.negativeControl = {
        meaning: "the correlated invalid-configuration hold proves only responsiveness of that one handler call; it echoes caller IDs before any session or storage read and establishes no routing, session, storage, binding, callback-completion or policy-absence fact — those are accepted only from the collector's service, state, drain and policy-probe fields",
        requestID: handler["requestID"] as string,
      };
      result.ok = true;
      result.verdict = "consistent-with-submitted-evidence";
    }
  } catch {
    c.fail("unreadable-evidence", "$");
  }
  return finish(c, result);
}

function finish(c: Checker, result: CanaryValidationResult): CanaryValidationResult {
  result.failures = c.failures;
  if (!result.ok) {
    delete result.scope;
    delete result.established;
    delete result.negativeControl;
  }
  return result;
}

/**
 * A sanitized SYNTHETIC bundle for offline demonstration and tests only.
 * Every digest, identity number and reference is invented; it is not live
 * evidence and must never be presented as an observation of any real host.
 */
export function syntheticCanaryEvidence(): CanaryEvidence {
  const digest = (ch: string): string => ch.repeat(64);
  const startsAtMs = 1_800_000_000_000;
  const ownerUid = 501;
  const scope: CanaryScope = {
    canaryID: "synthetic-canary-1",
    executionID: "synthetic-exec-1",
    generationID: "synthetic-gen-1",
    sessionID: "ses_synthetic_canary",
    locationRef: "synthetic-location",
    projectRef: "synthetic-project",
    serviceRef: "synthetic-service",
    endpointRef: "synthetic-endpoint",
    incarnationRef: "synthetic-incarnation-1",
    ownerUid,
    executableDigest: digest("c"),
    artifact: {
      packageName: "trophilot",
      packageVersion: "0.0.0",
      archiveDigest: digest("a"),
      manifestDigest: digest("b"),
      originRef: "synthetic-origin",
      dependencies: [
        { name: "@opencode/plugin", version: "2.6.6", digest: digest("d") },
      ],
    },
    roots: {
      projectRootRef: "synthetic-root-project",
      configRootRef: "synthetic-root-config",
      dataRootRef: "synthetic-root-data",
      cacheRootRef: "synthetic-root-cache",
      stateRootRef: "synthetic-root-state",
      homeRootRef: "synthetic-root-home",
      tmpRootRef: "synthetic-root-tmp",
    },
    writers: {
      activationRef: "synthetic-activation-writer",
      withdrawalRef: "synthetic-withdrawal-writer",
      collectorRef: "synthetic-independent-collector",
      handlerSourceRef: "synthetic-handler-source",
    },
    window: { startsAtMs, endsAtMs: startsAtMs + 60_000, maxDurationMs: 120_000 },
    approvals: {
      activation: {
        approvalRef: "synthetic-approval-activation",
        issuedAtMs: startsAtMs - 1_000,
        expiresAtMs: startsAtMs + 30_000,
        executionID: "synthetic-exec-1",
        generationID: "synthetic-gen-1",
      },
      withdrawal: {
        approvalRef: "synthetic-approval-withdrawal",
        issuedAtMs: startsAtMs - 1_000,
        expiresAtMs: startsAtMs + 60_000,
        executionID: "synthetic-exec-1",
        generationID: "synthetic-gen-1",
      },
    },
    expected: {
      policyState: "absent",
      storage: { state: "empty", digest: null },
      binding: { status: "bound", digest: digest("f") },
      currentModel: { providerID: "synthetic-provider", id: "synthetic-model", variant: "synthetic-variant" },
      baselineInventoryDigest: digest("1"),
      activeInventoryDigest: digest("2"),
      registrations: CANONICAL_BACKEND_REGISTRATIONS.map((r) => ({ kind: r.kind, id: r.id })),
    },
  };

  const collectorRef = scope.writers.collectorRef;
  function observation(
    phase: Phase,
    sequence: number,
    offsetMs: number,
  ): CanaryObservation {
    const isActive = phase === "activation" || phase === "status";
    const isWithdrawal = phase === "withdrawal";
    const noInvocations = Object.fromEntries(CANARY_INVOCATION_KINDS.map(k => [k, 0])) as Record<InvocationKind, number>;
    return {
      phase,
      sequence,
      observedAtMs: startsAtMs + offsetMs,
      collectorRef,
      actorRef: phase === "before" ? collectorRef
        : phase === "status" ? scope.writers.activationRef
        : phase === "activation" ? scope.writers.activationRef
        : scope.writers.withdrawalRef,
      executionID: scope.executionID,
      generationID: scope.generationID,
      canaryID: scope.canaryID,
      session: {
        sourceRef: collectorRef,
        sessionID: scope.sessionID,
        locationRef: scope.locationRef,
        projectRef: scope.projectRef,
      },
      service: {
        sourceRef: collectorRef,
        serviceRef: scope.serviceRef,
        endpointRef: scope.endpointRef,
        incarnationRef: scope.incarnationRef,
        uid: ownerUid,
        executableDigest: scope.executableDigest,
        state: "listening",
        listeners: [scope.endpointRef],
        configRootRef: scope.roots.configRootRef,
      },
      artifact: {
        sourceRef: collectorRef,
        packageName: scope.artifact.packageName,
        packageVersion: scope.artifact.packageVersion,
        originRef: scope.artifact.originRef,
        archiveDigest: scope.artifact.archiveDigest,
        manifestDigest: scope.artifact.manifestDigest,
        dependencies: scope.artifact.dependencies.map((d) => ({ ...d })),
        state: isActive ? "loaded" : "staged",
      },
      writers: {
        sourceRef: collectorRef,
        writerRefs: [scope.writers.activationRef, scope.writers.withdrawalRef],
      },
      idle: { sourceRef: collectorRef, target: "idle", otherActiveCount: 0 },
      policy: {
        sourceRef: collectorRef,
        state: "absent",
        fileRef: null,
        digest: null,
        probe: {
          method: "lstat",
          configRootRef: scope.roots.configRootRef,
          reason: "leaf-absent",
          probedAtMs: startsAtMs + offsetMs - 250,
          root: { dev: 1, ino: 100, uid: ownerUid, mode: 0o40700 },
          parent: { dev: 1, ino: 101, uid: ownerUid, mode: 0o40700 },
        },
      },
      state: {
        sourceRef: collectorRef,
        storage: { state: "empty", digest: null },
        binding: { status: "bound", digest: scope.expected.binding.status === "bound" ? scope.expected.binding.digest : null },
        currentModel: { ...scope.expected.currentModel },
        inventoryDigest: phase === "before" || phase === "withdrawal"
          ? scope.expected.baselineInventoryDigest
          : scope.expected.activeInventoryDigest,
      },
      registrations: {
        sourceRef: collectorRef,
        entries: isActive
          ? CANONICAL_BACKEND_REGISTRATIONS.map((r) => ({ kind: r.kind, id: r.id, generationID: scope.generationID }))
          : [],
      },
      callbacks: {
        sourceRef: collectorRef,
        registeredCount: isActive ? CANONICAL_BACKEND_REGISTRATIONS.length : 0,
        // Exactly one status call is authorized, in the status phase; the
        // count is cumulative, so withdrawal still reports it once.
        invocations: { ...noInvocations, status: phase === "status" || isWithdrawal ? 1 : 0 },
      },
      drain: {
        sourceRef: collectorRef,
        method: "in-flight-observed",
        ingress: isWithdrawal ? "fenced" : "open",
        inFlight: 0,
        queued: 0,
        external: 0,
        remainingProcesses: null,
      },
      writes: {
        sourceRef: collectorRef,
        counts: { presetApply: 0, modelSwitch: 0, configWrite: 0, storageWrite: 0, handoff: 0 },
      },
      handler: null,
    };
  }

  const observations: CanaryObservation[] = [
    observation("before", 1, 1_000),
    observation("activation", 2, 2_000),
    observation("status", 3, 3_000),
    observation("withdrawal", 4, 4_000),
  ];
  observations[2]!.handler = {
    sourceRef: scope.writers.handlerSourceRef,
    sessionID: scope.sessionID,
    requestID: "synthetic-status-1",
    viaEndpointRef: scope.endpointRef,
    sentAtMs: startsAtMs + 2_500,
    receivedAtMs: startsAtMs + 2_600,
    decisionResult: "hold",
    decisionReason: "invalid configuration",
    policy: null,
    enabled: false,
    recentCount: 0,
    evidence: withheldNoPolicyEvidence(),
  };
  return { kind: CANARY_EVIDENCE_KIND, version: CANARY_EVIDENCE_VERSION, scope, observations };
}

/**
 * Absent-only filesystem probe for the policy leaf under one explicitly
 * supplied, reviewed XDG_CONFIG_HOME root. This is the outside-the-RPC
 * evidence an independent collector needs before recording policy
 * "absent": the handler hold alone cannot distinguish a missing file from
 * a malformed, unreadable or insecure one.
 *
 * No content is read (lstat only), and no default HOME or environment value
 * is consulted — the caller supplies the exact root under review. "absent"
 * is returned only when the leaf or its parent (`trophilot/`) is ENOENT
 * after every ancestor of the supplied root is present, a directory and
 * not a symlink, and the root (and the policy directory, when present) is
 * owned by the current uid and not group/world-writable — the same trust
 * checks `src/config-file.ts` applies. A present leaf (including a symlink
 * leaf, which is not followed) is "present"; anything else that prevents a
 * sound absence conclusion — missing or symlinked or insecure ancestors,
 * a non-directory component, a permission error, or identity drift between
 * the first and confirming lstat — is "unreadable" with the reason named.
 *
 * Remaining assumptions: the result is point-in-time. A trusted same-user
 * writer can create, replace or remove the leaf or an ancestor after the
 * probe returns (TOCTOU race), so absence must be re-probed immediately
 * before reliance while all other writers are stopped. Ancestors above the
 * supplied root are checked for presence, directory type and no-symlink;
 * ownership/writability are enforced at the supplied root and the policy
 * directory. Same-user processes remain inside the trust boundary.
 */
export type AbsentPolicyProbeResult = {
  state: "absent" | "present" | "unreadable";
  reason:
    | "leaf-absent"
    | "parent-absent"
    | "leaf-present"
    | "leaf-symlink"
    | "invalid-root"
    | "missing-ancestor"
    | "symlink-ancestor"
    | "insecure-ancestor"
    | "not-a-directory"
    | "permission-denied"
    | "drift"
    | "other-error";
  /** The exact reviewed XDG_CONFIG_HOME supplied by the caller (resolved). */
  xdgConfigHome: string;
  /** `<xdgConfigHome>/trophilot/trophilot.jsonc`, or null for an invalid root. */
  policyPath: string | null;
  /**
   * lstat identity of the probed root and of `trophilot/` (null when that
   * directory is absent), for drift detection between probes. null unless
   * the state is "absent".
   */
  identity: { root: CanaryProbeIdentity; parent: CanaryProbeIdentity | null } | null;
  limits: string[];
};

const PROBE_LIMITS = [
  "point-in-time lstat only: a trusted same-user writer can create, replace or remove the leaf or an ancestor after this returns (TOCTOU); re-probe immediately before relying on absence with all other writers stopped",
  "no file content is read and no HOME/environment default is consulted; only the supplied reviewed root is probed",
  "ancestors above the supplied root are checked for presence, directory type and no-symlink; uid ownership and group/world-writability are enforced at the supplied root and the trophilot directory",
];

type ProbeSnapshot = CanaryProbeIdentity;

type UnreadableReason = Exclude<
  AbsentPolicyProbeResult["reason"],
  "leaf-absent" | "parent-absent" | "leaf-present" | "leaf-symlink"
>;

function snapshotOf(stat: Stats): ProbeSnapshot {
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode, uid: stat.uid };
}

function sameSnapshot(a: ProbeSnapshot, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function probeAbsentPolicyPath(xdgConfigHome: string): AbsentPolicyProbeResult {
  const present = (
    reason: "leaf-present" | "leaf-symlink",
    root: string,
    policyPath: string,
  ): AbsentPolicyProbeResult => ({
    state: "present", reason, xdgConfigHome: root, policyPath, identity: null, limits: [...PROBE_LIMITS],
  });

  const unreadable = (
    reason: UnreadableReason,
    policyPath: string | null,
    root: string,
  ): AbsentPolicyProbeResult => ({
    state: "unreadable", reason, xdgConfigHome: root, policyPath, identity: null, limits: [...PROBE_LIMITS],
  });

  if (typeof xdgConfigHome !== "string" || xdgConfigHome.length < 1 || xdgConfigHome.length > 4096 ||
      xdgConfigHome.includes("\0") || !path.isAbsolute(xdgConfigHome)) {
    return unreadable("invalid-root", null, typeof xdgConfigHome === "string" ? xdgConfigHome : "");
  }
  const root = path.resolve(xdgConfigHome);
  const policyDir = path.join(root, "trophilot");
  const policyPath = path.join(policyDir, "trophilot.jsonc");
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;

  const checkSecureDir = (stat: Stats): UnreadableReason | undefined => {
    if (stat.isSymbolicLink()) return "symlink-ancestor";
    if (!stat.isDirectory()) return "not-a-directory";
    if (uid === undefined || stat.uid !== uid || (stat.mode & 0o022) !== 0) return "insecure-ancestor";
    return undefined;
  };

  // Every ancestor of the supplied root must be a present, non-link
  // directory; the supplied root itself must also pass the trust checks.
  const parts = root.split(path.sep).filter(Boolean);
  let current = path.parse(root).root;
  let rootSnapshot: ProbeSnapshot | undefined;
  const chain = [current, ...parts.map((part) => (current = path.join(current, part)))];
  for (let i = 0; i < chain.length; i++) {
    const component = chain[i]!;
    let stat: Stats;
    try {
      stat = lstatSync(component);
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return unreadable("missing-ancestor", policyPath, root);
      if (code === "EACCES" || code === "EPERM") return unreadable("permission-denied", policyPath, root);
      return unreadable("other-error", policyPath, root);
    }
    if (i === chain.length - 1) {
      const problem = checkSecureDir(stat);
      if (problem !== undefined) return unreadable(problem, policyPath, root);
      rootSnapshot = snapshotOf(stat);
    } else {
      if (stat.isSymbolicLink()) return unreadable("symlink-ancestor", policyPath, root);
      if (!stat.isDirectory()) return unreadable("not-a-directory", policyPath, root);
    }
  }
  if (rootSnapshot === undefined) return unreadable("other-error", policyPath, root);

  const drifted = (snapshots: Array<[string, ProbeSnapshot]>): boolean => {
    for (const [p, snap] of snapshots) {
      try {
        if (!sameSnapshot(snap, lstatSync(p))) return true;
      } catch {
        return true;
      }
    }
    return false;
  };

  let dirSnapshot: ProbeSnapshot | undefined;
  try {
    const dirStat = lstatSync(policyDir);
    const problem = checkSecureDir(dirStat);
    if (problem !== undefined) return unreadable(problem, policyPath, root);
    dirSnapshot = snapshotOf(dirStat);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      if (drifted([[root, rootSnapshot]])) return unreadable("drift", policyPath, root);
      return {
        state: "absent", reason: "parent-absent", xdgConfigHome: root, policyPath,
        identity: { root: rootSnapshot, parent: null }, limits: [...PROBE_LIMITS],
      };
    }
    if (code === "EACCES" || code === "EPERM") return unreadable("permission-denied", policyPath, root);
    return unreadable("other-error", policyPath, root);
  }

  try {
    const leafStat = lstatSync(policyPath);
    if (drifted([[root, rootSnapshot], [policyDir, dirSnapshot]])) {
      return unreadable("drift", policyPath, root);
    }
    return present(leafStat.isSymbolicLink() ? "leaf-symlink" : "leaf-present", root, policyPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      if (drifted([[root, rootSnapshot], [policyDir, dirSnapshot]])) {
        return unreadable("drift", policyPath, root);
      }
      return {
        state: "absent", reason: "leaf-absent", xdgConfigHome: root, policyPath,
        identity: { root: rootSnapshot, parent: dirSnapshot }, limits: [...PROBE_LIMITS],
      };
    }
    if (code === "EACCES" || code === "EPERM") return unreadable("permission-denied", policyPath, root);
    if (code === "ENOTDIR") return unreadable("not-a-directory", policyPath, root);
    return unreadable("other-error", policyPath, root);
  }
}

function representableIdentity(value: CanaryProbeIdentity): boolean {
  return Number.isSafeInteger(value.dev) && value.dev >= 0 &&
    Number.isSafeInteger(value.ino) && value.ino >= 0 &&
    Number.isSafeInteger(value.uid) && value.uid >= 0 &&
    Number.isSafeInteger(value.mode) && value.mode >= 0;
}

/**
 * The `policy.probe` evidence for one phase, built from an absent probe
 * result: no path is carried, only the supplied root reference, the
 * reason, the caller's probe time and the probed directories' identity.
 * Returns null for anything that is not a sound "absent" result (a present
 * or unreadable policy, or identity numbers this format cannot represent),
 * so a non-absent probe can never be dressed up as absence evidence.
 */
export function policyProbeEvidence(
  probe: AbsentPolicyProbeResult,
  configRootRef: string,
  probedAtMs: number,
): CanaryPolicyProbe | null {
  if (probe.state !== "absent" || probe.identity === null) return null;
  if (probe.reason !== "leaf-absent" && probe.reason !== "parent-absent") return null;
  if (typeof configRootRef !== "string" || configRootRef.length < 1 || !SAFE_ID.test(configRootRef)) return null;
  if (!Number.isSafeInteger(probedAtMs) || probedAtMs < 0) return null;
  const { root, parent } = probe.identity;
  if (!representableIdentity(root) || (parent !== null && !representableIdentity(parent))) return null;
  return {
    method: "lstat",
    configRootRef,
    reason: probe.reason,
    probedAtMs,
    root: { dev: root.dev, ino: root.ino, uid: root.uid, mode: root.mode },
    parent: parent === null ? null : { dev: parent.dev, ino: parent.ino, uid: parent.uid, mode: parent.mode },
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--synthetic") {
    process.stdout.write(`${JSON.stringify(syntheticCanaryEvidence(), null, 2)}\n`);
    return;
  }
  if (args.length !== 1) {
    process.stderr.write("usage: bun scripts/canary-validate.ts (--synthetic | <evidence.json> | -)\n");
    process.exitCode = 2;
    return;
  }
  let text: string;
  try {
    text = args[0] === "-" ? readFileSync(0, "utf8") : readFileSync(args[0]!, "utf8");
  } catch {
    process.stderr.write("could not read evidence input\n");
    process.exitCode = 2;
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const result = baseResult();
    result.failures = [{ code: "invalid-json", path: "$" }];
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = 1;
    return;
  }
  const result = validateCanaryEvidence(parsed);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exitCode = result.ok ? 0 : 1;
}

if (import.meta.main) {
  await main();
}
