// Offline only. The synthetic fixture is invented data, and the probe tests
// create nothing outside a private temporary directory. Nothing here
// contacts a host, service, plugin peer, GUI or session, reads a real policy
// file, or constitutes live evidence.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { statusEvidenceSchema } from "../src/control-contract";
import { setupControls } from "../src/controls";
import { loadPresetConfig } from "../src/config-file";
import {
  CANONICAL_BACKEND_REGISTRATIONS,
  CANARY_INVOCATION_KINDS,
  WITHHELD_NO_POLICY_EVIDENCE,
  policyProbeEvidence,
  probeAbsentPolicyPath,
  syntheticCanaryEvidence,
  validateCanaryEvidence,
  type CanaryEvidence,
} from "../scripts/canary-validate";

type Mutable = Record<string, any>;
type Mutation = (evidence: Mutable) => void;

const phaseIndex = { before: 0, activation: 1, status: 2, withdrawal: 3 } as const;
type PhaseName = keyof typeof phaseIndex;

function mutated(mutate: Mutation): Mutable {
  const evidence = structuredClone(syntheticCanaryEvidence()) as unknown as Mutable;
  mutate(evidence);
  return evidence;
}

function inPhase(evidence: Mutable, phase: PhaseName): Mutable {
  return evidence.observations[phaseIndex[phase]]!;
}

function expectFailure(input: unknown, code: string): void {
  const result = validateCanaryEvidence(input);
  expect(result.ok).toBe(false);
  expect(result.livePass).toBe(false);
  expect(result.failures.map((failure) => failure.code)).toContain(code);
}

function expectFailureAt(input: unknown, code: string, path: string): void {
  const result = validateCanaryEvidence(input);
  expect(result.ok).toBe(false);
  expect(result.failures).toContainEqual({ code, path });
}

const script = path.join(import.meta.dir, "..", "scripts", "canary-validate.ts");
const zeros = "0".repeat(64);
/** The uid that owns the private temporary directories the probe tests create. */
const currentUid = process.getuid?.() as number;

describe("synthetic canary evidence (offline fixture only)", () => {
  test("is internally consistent and still never a live pass", () => {
    const result = validateCanaryEvidence(syntheticCanaryEvidence());
    expect(result.ok).toBe(true);
    expect(result.verdict).toBe("consistent-with-submitted-evidence");
    expect(result.livePass).toBe(false);
    expect(result.failures).toEqual([]);
    expect(result.scope?.scopeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.scope?.sessionID).toBe("ses_synthetic_canary");
    expect(result.stability).toEqual({
      observedCycles: 1,
      requiredCyclesForStabilityClaim: 2,
      stabilityClaimAllowed: false,
    });
    const established = result.established?.join("\n") ?? "";
    expect(established).toContain("the 11 default backend registrations");
    expect(established).toContain("in-flight-observed");
    expect(established).toContain("lstat probe");
    expect(established).toContain("owner uid 501");
    expect(established).toContain("synthetic-incarnation-1");
    expect(result.negativeControl?.requestID).toBe("synthetic-status-1");
    expect(result.negativeControl?.meaning).toContain("only responsiveness");
    expect(result.negativeControl?.meaning).toContain("policy-absence");
    const notEstablished = result.notEstablished.join("\n");
    expect(notEstablished).toContain("Rune discovery, trust and behaviour");
    expect(notEstablished).toContain("later opt-in policy");
    expect(notEstablished).toContain("migration");
    expect(notEstablished).toContain("point-in-time");
    expect(result.externalObservationRequired.join("\n")).toContain("scopeDigest");
  });

  test("scope only the absent-policy, empty-storage canary", () => {
    const { scope } = syntheticCanaryEvidence();
    expect(scope.expected.policyState).toBe("absent");
    expect(scope.expected.storage).toEqual({ state: "empty", digest: null });
    expect(scope.expected.binding.status).toBe("bound");
    expect(scope.expected.registrations).toHaveLength(CANONICAL_BACKEND_REGISTRATIONS.length);
  });

  test("rejects another kind or version", () => {
    expectFailure(mutated((e) => { e.kind = "other-evidence"; }), "kind-mismatch");
    expectFailure(mutated((e) => { e.version = 2; }), "version-mismatch");
  });

  test("CLI prints the synthetic bundle and validates it from stdin", () => {
    const printed = spawnSync(process.execPath, [script, "--synthetic"], { encoding: "utf8" });
    expect(printed.status).toBe(0);
    const parsed = JSON.parse(printed.stdout) as unknown as Mutable;
    expect(validateCanaryEvidence(parsed).ok).toBe(true);
    const piped = spawnSync(process.execPath, [script, "-"], { encoding: "utf8", input: printed.stdout });
    expect(piped.status).toBe(0);
    const result = JSON.parse(piped.stdout) as Mutable;
    expect(result.ok).toBe(true);
    expect(result.livePass).toBe(false);
  });

  test("CLI exits 1 for an inconsistent stdin bundle", () => {
    const printed = spawnSync(process.execPath, [script, "--synthetic"], { encoding: "utf8" });
    const bundle = JSON.parse(printed.stdout) as unknown as Mutable;
    inPhase(bundle, "withdrawal").state.storage.digest = zeros;
    const piped = spawnSync(process.execPath, [script, "-"], {
      encoding: "utf8",
      input: JSON.stringify(bundle),
    });
    expect(piped.status).toBe(1);
    const result = JSON.parse(piped.stdout) as Mutable;
    expect(result.ok).toBe(false);
    expect(result.failures.map((failure: Mutable) => failure.code)).toContain("storage-drift");
  });

  test("CLI exits 2 on usage/IO errors and 1 on invalid JSON", () => {
    const usage = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(usage.status).toBe(2);
    const missing = spawnSync(process.execPath, [script, path.join(import.meta.dir, "no-such-evidence.json")], {
      encoding: "utf8",
    });
    expect(missing.status).toBe(2);
    const invalid = spawnSync(process.execPath, [script, "-"], { encoding: "utf8", input: "{" });
    expect(invalid.status).toBe(1);
    expect(JSON.parse(invalid.stdout).failures).toEqual([{ code: "invalid-json", path: "$" }]);
  });
});

describe("handler negative control", () => {
  test("a policy the collector cannot read is not absence, whatever the handler replied", () => {
    expectFailure(mutated((e) => {
      const policy = inPhase(e, "status").policy;
      policy.state = "unreadable";
      policy.fileRef = "policy-file";
      policy.digest = "e".repeat(64);
      policy.probe = null;
    }), "policy-not-absent");
  });

  test("a handler reply cannot vouch for the session location the collector reported", () => {
    expectFailure(mutated((e) => { inPhase(e, "status").session.locationRef = "other-location"; }), "location-mismatch");
  });

  const handlerCases: Array<[string, string, Mutation]> = [
    ["session ID", "handler-session-mismatch", (e) => { inPhase(e, "status").handler.sessionID = "ses_other"; }],
    ["request ID", "handler-request-invalid", (e) => { inPhase(e, "status").handler.requestID = "bad request!"; }],
    ["decision", "handler-not-hold", (e) => { inPhase(e, "status").handler.decisionResult = "selected"; }],
    ["reason", "handler-not-invalid-configuration", (e) => { inPhase(e, "status").handler.decisionReason = "auto enabled"; }],
    ["policy", "handler-policy-not-null", (e) => { inPhase(e, "status").handler.policy = { version: 2 }; }],
    ["enabled", "handler-enabled", (e) => { inPhase(e, "status").handler.enabled = true; }],
    ["recent", "handler-recent-not-empty", (e) => { inPhase(e, "status").handler.recentCount = 1; }],
    ["source", "handler-source-mismatch", (e) => { inPhase(e, "status").handler.sourceRef = "synthetic-independent-collector"; }],
    ["dialled endpoint", "handler-route-mismatch", (e) => { inPhase(e, "status").handler.viaEndpointRef = "other-endpoint"; }],
  ];

  test.each(handlerCases)("rejects a handler reply with another %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  test("a handler reply outside the status phase is rejected", () => {
    expectFailure(mutated((e) => {
      inPhase(e, "before").handler = structuredClone(inPhase(e, "status").handler);
    }), "handler-reply-outside-status");
  });

  const timingCases: Array<[string, Mutation]> = [
    ["sent before generation G was observed registered", (e) => {
      inPhase(e, "status").handler.sentAtMs = inPhase(e, "activation").observedAtMs;
    }],
    ["received after the status observation", (e) => {
      inPhase(e, "status").handler.receivedAtMs = inPhase(e, "status").observedAtMs + 1;
    }],
    ["received before it was sent", (e) => {
      const handler = inPhase(e, "status").handler;
      handler.receivedAtMs = handler.sentAtMs - 100;
    }],
    ["sent before the window", (e) => {
      const handler = inPhase(e, "status").handler;
      handler.sentAtMs = e.scope.window.startsAtMs - 5;
      handler.receivedAtMs = handler.sentAtMs + 10;
    }],
  ];

  test.each(timingCases)("rejects a status call %s", (_name, mutate) => {
    expectFailure(mutated(mutate), "handler-outside-generation-window");
  });

  // The withheld evidence is compared in its wire shape (`StatusEvidence`):
  // `slim` and `apply` are objects, and each deviation is named at its key.
  const withheldCases: Array<[string, string, Mutation]> = [
    ["slim claims unbound", "slim", (e) => { inPhase(e, "status").handler.evidence.slim = { status: "unbound" }; }],
    ["slim claims bound", "slim", (e) => { inPhase(e, "status").handler.evidence.slim = { status: "bound", presetName: null }; }],
    ["slim status differs", "slim", (e) => { inPhase(e, "status").handler.evidence.slim.status = "bound"; }],
    ["slim is flattened to a string", "slim", (e) => { inPhase(e, "status").handler.evidence.slim = "unavailable"; }],
    ["slim carries an extra key", "slim", (e) => { inPhase(e, "status").handler.evidence.slim.presetName = null; }],
    ["session resolved", "session", (e) => { inPhase(e, "status").handler.evidence.session = "root"; }],
    ["model named", "model", (e) => { inPhase(e, "status").handler.evidence.model = { providerID: "p", id: "m" }; }],
    ["roles resolved", "roles", (e) => { inPhase(e, "status").handler.evidence.roles = [{ role: "builder" }]; }],
    ["target named", "target", (e) => {
      inPhase(e, "status").handler.evidence.target = { preset: "default", reason: "fallback", slim: "base" };
    }],
    ["hold absent", "hold", (e) => { inPhase(e, "status").handler.evidence.hold = null; }],
    ["hold differs", "hold", (e) => { inPhase(e, "status").handler.evidence.hold = "auto enabled"; }],
    ["apply is eligible", "apply", (e) => { inPhase(e, "status").handler.evidence.apply = { eligible: true }; }],
    ["apply is flattened to a string", "apply", (e) => { inPhase(e, "status").handler.evidence.apply = "invalid"; }],
    ["apply reason repeats the hold", "apply", (e) => {
      inPhase(e, "status").handler.evidence.apply.reason = "invalid configuration";
    }],
    ["apply reason differs", "apply", (e) => {
      inPhase(e, "status").handler.evidence.apply = { eligible: false, reason: "no target" };
    }],
  ];

  test.each(withheldCases)("rejects handler evidence that is not fully withheld when %s", (_name, key, mutate) => {
    expectFailureAt(mutated(mutate), "handler-evidence-not-withheld", `$.observations.2.handler.evidence.${key}`);
  });

  test("requires the withheld evidence of the no-policy branch", () => {
    expectFailureAt(mutated((e) => { delete inPhase(e, "status").handler.evidence; }),
      "invalid-type", "$.observations.2.handler.evidence");
    expectFailureAt(mutated((e) => { delete inPhase(e, "status").handler.evidence.slim; }),
      "missing-field", "$.observations.2.handler.evidence.slim");
  });

  test("a mutated fixture never reaches the exported withheld evidence", () => {
    const shared = syntheticCanaryEvidence() as unknown as Mutable;
    inPhase(shared, "status").handler.evidence.slim.status = "bound";
    inPhase(shared, "status").handler.evidence.apply.reason = "stale";
    expect(WITHHELD_NO_POLICY_EVIDENCE).toEqual({
      session: null,
      model: null,
      slim: { status: "unavailable" },
      roles: null,
      target: null,
      hold: "invalid configuration",
      apply: { eligible: false, reason: "invalid" },
    });
    expect(inPhase(syntheticCanaryEvidence() as unknown as Mutable, "status").handler.evidence)
      .toEqual(WITHHELD_NO_POLICY_EVIDENCE);
  });

  test("the exported withheld evidence cannot be retargeted by in-process mutation", () => {
    const mutable = WITHHELD_NO_POLICY_EVIDENCE as unknown as Mutable;
    try {
      mutable.slim.status = "bound";
      mutable.apply.reason = "bound";
      mutable.hold = "different hold";
    } catch {
      // Frozen exports throw in strict mode; either way the value must hold.
    }
    expect(Object.isFrozen(WITHHELD_NO_POLICY_EVIDENCE)).toBe(true);
    expect(Object.isFrozen(WITHHELD_NO_POLICY_EVIDENCE.slim)).toBe(true);
    expect(Object.isFrozen(WITHHELD_NO_POLICY_EVIDENCE.apply)).toBe(true);
    expect(WITHHELD_NO_POLICY_EVIDENCE.slim.status).toBe("unavailable");
    expect(WITHHELD_NO_POLICY_EVIDENCE.apply.reason).toBe("invalid");
    expect(WITHHELD_NO_POLICY_EVIDENCE.hold).toBe("invalid configuration");
    // And a bundle whose reply claims bound evidence is still rejected,
    // whatever happened to the exported constant above.
    expectFailureAt(mutated((e) => { inPhase(e, "status").handler.evidence.slim.status = "bound"; }),
      "handler-evidence-not-withheld", "$.observations.2.handler.evidence.slim");
  });

  test("a handler reply cannot add its own policy-absence claim", () => {
    const result = validateCanaryEvidence(mutated((e) => { inPhase(e, "status").handler.policyAbsent = true; }));
    expect(result.ok).toBe(false);
    expect(result.failures).toContainEqual({ code: "unknown-field", path: "$.observations.2.handler.policyAbsent" });
  });

  test("a perfect handler reply cannot stand in for drain", () => {
    expectFailure(mutated((e) => { inPhase(e, "withdrawal").drain.inFlight = 1; }), "callbacks-in-flight");
  });

  test("a perfect handler reply cannot stand in for the filesystem probe", () => {
    expectFailure(mutated((e) => {
      for (const observation of e.observations) observation.policy.probe = null;
    }), "policy-probe-missing");
  });

  test("a perfect handler reply cannot stand in for the service observation", () => {
    expectFailure(mutated((e) => { inPhase(e, "status").service.listeners.push("fallback-endpoint"); }),
      "endpoint-set-mismatch");
  });
});

describe("the negative control's premises, pinned to the offline plugin code", () => {
  // Only the host boundary is simulated, by a recording context that offers
  // no policy, no confirmed session and no stored value. The plugin setup, the
  // registered RPC handler and the runtime run as in `src/controls.ts` and
  // `src/runtime.ts`. Nothing is read from disk, and nothing is contacted:
  // the policy loader is injected and yields no policy.
  type Reply = Record<string, unknown>;
  type Call = { signal: AbortSignal };
  type Registration = { kind: string; id: string };
  const fixedNow = 1_800_000_000_000;
  const call = (): Call => ({ signal: new AbortController().signal });

  function recordingHost(options: { collideTool?: boolean; failDisposeOf?: string } = {}) {
    const touches: string[] = [];
    const registered: Registration[] = [];
    let handlers: Record<string, (input: unknown, context: Call) => Promise<unknown>> = {};
    const disposable = (label: string) => ({
      async dispose() {
        touches.push(`dispose:${label}`);
        if (options.failDisposeOf === label) throw new Error("private host disposal error");
      },
    });
    const hookRegistration = (name: string, callback: unknown) => {
      if (typeof callback !== "function") throw new Error("a hook must register a callback");
      registered.push({ kind: "hook", id: name });
      return disposable(`hook:${name}`);
    };
    const ctx = {
      event: {
        subscribe({ signal }: { signal: AbortSignal }) {
          registered.push({ kind: "event", id: "subscribe" });
          signal.addEventListener("abort", () => touches.push("dispose:event"));
          return (async function* () {})();
        },
      },
      session: {
        async get() { touches.push("session.get"); return { id: "ses_host_disagrees" }; },
        async hook(name: string, callback: unknown) { return hookRegistration(name, callback); },
      },
      rpc: Object.assign((def: { id: string }) => {
        touches.push(`rpc.peer:${def.id}`);
        throw new Error("no peer RPC without a policy");
      }, {
        async register(def: { id: string }, impl: typeof handlers) {
          handlers = impl;
          registered.push({ kind: "rpc", id: def.id });
          return disposable("rpc");
        },
      }),
      storage: {
        async get(key: string) { touches.push(`storage.get:${key}`); return undefined; },
        async set(key: string, value: unknown) { touches.push(`storage.set:${key}:${String(value)}`); },
      },
      command: {
        async transform(edit: (editor: { add(command: { name: string }): void }) => void) {
          edit({ add: (command) => { registered.push({ kind: "command", id: command.name }); } });
          return disposable("command:transform");
        },
      },
      tool: {
        async transform(edit: (editor: { get(name: string): unknown; add(tool: { name: string }): void }) => void) {
          edit({
            // A host that already carries a tool of that name hands it back.
            get: (name) => (options.collideTool && name === "trophilot_control" ? { name } : undefined),
            add: (tool) => { registered.push({ kind: "tool", id: tool.name }); },
          });
          return disposable("tool:transform");
        },
        async hook(name: string, callback: unknown) { return hookRegistration(name, callback); },
      },
    } as unknown as Plugin.Context;
    return {
      touches,
      registered,
      handlers: () => handlers,
      /** The default backend on a host whose policy is absent. */
      setup: () => setupControls(ctx, () => undefined, { now: () => fixedNow, schedule: () => () => {} }),
    };
  }

  const byKindAndId = (a: Registration, b: Registration) =>
    `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`);

  test("the default backend registers exactly the set the validator expects, hooks included", async () => {
    const host = recordingHost();
    const dispose = await host.setup();
    expect([...host.registered].sort(byKindAndId)).toEqual(
      [...CANONICAL_BACKEND_REGISTRATIONS].map(({ kind, id }) => ({ kind, id })).sort(byKindAndId),
    );
    // The RPC method names are the validator's own RPC invocation kinds.
    expect(Object.keys(host.handlers()).sort()).toEqual(CANARY_INVOCATION_KINDS.slice(0, 32).sort());
    expect(Object.keys(host.handlers()).sort()).toEqual(["applyOnce","auto","backupRestore","backupSnapshot","capabilities","dryRun","editorRead","handoffStart","history","indicator","launchOptions","launchPreset","modelCatalog","operationCancel","operationReconcile","operationStatus","orchestratorSave","panelSnapshot","presetApply","presetDelete","presetDuplicate","presetSave","preview","quickHandoff","rootApplyOnce","rootAuto","rulesSave","sessionPolicySet","sessionTree","settingsSave","status","turnEvents"]);
    expect(host.touches).toEqual([]);
    await dispose();
  });

  test("a correlated no-policy status reply echoes the caller's IDs, reads nothing and withholds everything", async () => {
    const host = recordingHost();
    const dispose = await host.setup();
    const supplied = { sessionID: "ses_synthetic_canary", requestID: "synthetic-status-1" };
    const reply = await host.handlers().status!(supplied, call()) as Reply;
    // No session read, no storage access, no peer RPC: the reply was formed
    // from the caller's own identifiers and the absent policy alone, so
    // matching identifiers in it describe the caller, not the route.
    expect(host.touches).toEqual([]);
    expect(Object.keys(reply).sort())
      .toEqual(["decision", "enabled", "evidence", "policy", "recent", "requestID", "sessionID"]);
    expect(reply.sessionID).toBe(supplied.sessionID);
    expect(reply.requestID).toBe(supplied.requestID);
    expect(reply.policy).toBeNull();
    expect(reply.enabled).toBe(false);
    expect(reply.recent).toEqual([]);
    expect(reply.decision).toEqual({ at: fixedNow, result: "hold", reason: "invalid configuration" });
    expect(reply.evidence).toEqual(WITHHELD_NO_POLICY_EVIDENCE);
    expect(statusEvidenceSchema.parse(reply.evidence)).toEqual(WITHHELD_NO_POLICY_EVIDENCE);
    await dispose();
    await expect(host.handlers().status!(supplied, call())).rejects.toThrow("Trophilot control unavailable");
  });

  test("an uncorrelated status call receives neither identifiers, policy nor evidence", async () => {
    const host = recordingHost();
    const dispose = await host.setup();
    const reply = await host.handlers().status!({ sessionID: "ses_synthetic_canary" }, call()) as Reply;
    expect(Object.keys(reply).sort()).toEqual(["decision", "enabled", "recent"]);
    expect(host.touches).toEqual([]);
    await dispose();
  });

  // Why "disposal completed" is not a drain method: a colliding tool is
  // skipped without failing setup, and a disposal that fails is swallowed
  // while the remaining registrations are still released.
  test("a colliding tool name is skipped while setup still succeeds", async () => {
    const host = recordingHost({ collideTool: true });
    const dispose = await host.setup();
    expect(host.registered.filter((entry) => entry.kind === "tool")).toEqual([]);
    expect(host.registered.filter((entry) => entry.kind !== "tool"))
      .toHaveLength(CANONICAL_BACKEND_REGISTRATIONS.length - 1);
    const reply = await host.handlers().status!({ sessionID: "ses_synthetic_canary", requestID: "synthetic-status-1" }, call()) as Reply;
    expect(reply.decision).toEqual({ at: fixedNow, result: "hold", reason: "invalid configuration" });
    await dispose();
  });

  test("a failed disposal is swallowed and the other registrations are still released", async () => {
    const host = recordingHost({ failDisposeOf: "hook:prompt" });
    const dispose = await host.setup();
    await expect(dispose()).resolves.toBeUndefined();
    expect(host.touches).toEqual([
      "dispose:event",
      "dispose:hook:experimental.step",
      "dispose:hook:experimental.idle",
      "dispose:hook:execute.after",
      "dispose:hook:execute.before",
      "dispose:hook:prompt",
      "dispose:command:transform",
      "dispose:tool:transform",
      "dispose:rpc",
    ]);
    await expect(host.handlers().status!({ sessionID: "ses_synthetic_canary", requestID: "synthetic-status-1" }, call()))
      .rejects.toThrow("Trophilot control unavailable");
  });

  test("the real reply, transcribed field for field, is exactly the validator's negative control", async () => {
    const host = recordingHost();
    const dispose = await host.setup();
    const evidence = mutated(() => {});
    const scope = evidence.scope;
    const transcribed = inPhase(evidence, "status").handler;
    const reply = await host.handlers().status!(
      { sessionID: scope.sessionID, requestID: transcribed.requestID },
      call(),
    ) as Reply;
    // Only the collector's own facts are added: who watched, which endpoint
    // was dialled, and when. Everything about the reply is copied verbatim.
    inPhase(evidence, "status").handler = {
      sourceRef: scope.writers.handlerSourceRef,
      sessionID: reply.sessionID,
      requestID: reply.requestID,
      viaEndpointRef: scope.endpointRef,
      sentAtMs: transcribed.sentAtMs,
      receivedAtMs: transcribed.receivedAtMs,
      decisionResult: (reply.decision as Reply).result,
      decisionReason: (reply.decision as Reply).reason,
      policy: reply.policy,
      enabled: reply.enabled,
      recentCount: (reply.recent as unknown[]).length,
      evidence: reply.evidence,
    };
    const result = validateCanaryEvidence(evidence);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.livePass).toBe(false);
    expect(result.negativeControl?.requestID).toBe("synthetic-status-1");
    expect(result.negativeControl?.meaning).toContain("only responsiveness");
    await dispose();
  });
});

describe("identity, isolation and approval drift", () => {
  const driftCases: Array<[string, string, Mutation]> = [
    ["session", "session-mismatch", (e) => { inPhase(e, "activation").session.sessionID = "ses_other"; }],
    ["project", "project-mismatch", (e) => { inPhase(e, "before").session.projectRef = "other-project"; }],
    ["service", "service-mismatch", (e) => { inPhase(e, "withdrawal").service.serviceRef = "other-service"; }],
    ["endpoint", "endpoint-mismatch", (e) => { inPhase(e, "status").service.endpointRef = "other-endpoint"; }],
    ["executable", "executable-mismatch", (e) => { inPhase(e, "activation").service.executableDigest = zeros; }],
    ["archive bytes", "artifact-mismatch", (e) => { inPhase(e, "before").artifact.archiveDigest = zeros; }],
    ["manifest bytes", "artifact-mismatch", (e) => { inPhase(e, "status").artifact.manifestDigest = zeros; }],
    ["dependency", "dependency-mismatch", (e) => { inPhase(e, "status").artifact.dependencies[0].version = "9.9.9"; }],
    ["execution", "execution-mismatch", (e) => { inPhase(e, "status").executionID = "other-exec"; }],
    ["generation", "generation-mismatch", (e) => { inPhase(e, "before").generationID = "other-gen"; }],
    ["canary", "canary-mismatch", (e) => { inPhase(e, "withdrawal").canaryID = "other-canary"; }],
    ["shared roots", "roots-not-isolated", (e) => { e.scope.roots.dataRootRef = e.scope.roots.configRootRef; }],
    ["shared writer identity", "writers-not-distinct", (e) => {
      e.scope.writers.withdrawalRef = e.scope.writers.activationRef;
    }],
    ["inherited writer", "inherited-or-missing-writer", (e) => {
      inPhase(e, "before").writers.writerRefs.push("inherited-writer");
    }],
    ["approval for another generation", "approval-generation-mismatch", (e) => {
      e.scope.approvals.activation.generationID = "other-gen";
    }],
    ["shared approval", "approvals-not-separate", (e) => {
      e.scope.approvals.withdrawal.approvalRef = e.scope.approvals.activation.approvalRef;
    }],
    ["expired approval", "approval-expired", (e) => {
      e.scope.approvals.activation.expiresAtMs = inPhase(e, "activation").observedAtMs;
    }],
    ["unbounded window", "window-exceeds-bound", (e) => { e.scope.window.maxDurationMs = 1_000; }],
    ["late observation", "observation-after-window", (e) => {
      inPhase(e, "withdrawal").observedAtMs = e.scope.window.endsAtMs + 1;
    }],
    ["busy target", "target-not-idle", (e) => { inPhase(e, "activation").idle.target = "busy"; }],
    ["unknown activity", "activity-unknown", (e) => { inPhase(e, "before").idle.otherActiveCount = null; }],
    ["other active sessions", "other-sessions-active", (e) => { inPhase(e, "status").idle.otherActiveCount = 2; }],
    ["withdrawal observed by the activation writer", "actor-mismatch", (e) => {
      inPhase(e, "withdrawal").actorRef = e.scope.writers.activationRef;
    }],
    ["second collector", "collector-mismatch", (e) => { inPhase(e, "activation").collectorRef = "other-collector"; }],
    ["collector group sourced by an actor", "source-not-independent-collector", (e) => {
      inPhase(e, "status").state.sourceRef = e.scope.writers.activationRef;
    }],
    ["drain group sourced by the handler", "source-not-independent-collector", (e) => {
      inPhase(e, "withdrawal").drain.sourceRef = e.scope.writers.handlerSourceRef;
    }],
    ["policy scope other than absent", "unsupported-policy-scope", (e) => { e.scope.expected.policyState = "valid"; }],
    ["artifact with another package name", "artifact-name", (e) => { e.scope.artifact.packageName = "other-package"; }],
  ];

  test.each(driftCases)("rejects another %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  // A malformed scope value must be named at its exact path rather than being
  // absorbed by a later mismatch: the scope is what every observation is
  // compared against, so a scope that cannot be parsed seals nothing.
  const malformedCases: Array<[string, string, string, Mutation]> = [
    ["scope id", "invalid-id", "$.scope.canaryID", (e) => { e.scope.canaryID = "has space"; }],
    ["dependency name", "invalid-id", "$.scope.artifact.dependencies.0.name", (e) => {
      e.scope.artifact.dependencies[0].name = "!!";
    }],
    ["window start", "invalid-timestamp", "$.scope.window.startsAtMs", (e) => { e.scope.window.startsAtMs += 0.5; }],
    ["dependency list", "dependency-count", "$.scope.artifact.dependencies", (e) => { e.scope.artifact.dependencies = []; }],
    ["dependency listed twice", "duplicate-dependency", "$.scope.artifact.dependencies.1.name", (e) => {
      e.scope.artifact.dependencies.push(structuredClone(e.scope.artifact.dependencies[0]));
      for (const observation of e.observations as Mutable[]) {
        observation.artifact.dependencies = structuredClone(e.scope.artifact.dependencies);
      }
    }],
    ["zero window bound", "window-not-bounded", "$.scope.window.maxDurationMs", (e) => { e.scope.window.maxDurationMs = 0; }],
    ["empty window", "window-not-bounded", "$.scope.window", (e) => { e.scope.window.endsAtMs = e.scope.window.startsAtMs; }],
    ["approval issued inside the window", "approval-issued-after-window", "$.scope.approvals.activation.issuedAtMs", (e) => {
      e.scope.approvals.activation.issuedAtMs = e.scope.window.startsAtMs + 1;
    }],
    ["approval expiring as it was issued", "approval-not-bounded", "$.scope.approvals.activation.expiresAtMs", (e) => {
      e.scope.approvals.activation.expiresAtMs = e.scope.approvals.activation.issuedAtMs;
    }],
    ["approval outliving the window", "approval-outside-window", "$.scope.approvals.withdrawal.expiresAtMs", (e) => {
      e.scope.approvals.withdrawal.expiresAtMs = e.scope.window.endsAtMs + 1;
    }],
    ["identical inventories", "inventories-not-distinct", "$.scope.expected", (e) => {
      e.scope.expected.activeInventoryDigest = e.scope.expected.baselineInventoryDigest;
    }],
  ];

  test.each(malformedCases)("names a malformed %s at its exact path", (_name, code, at, mutate) => {
    expectFailureAt(mutated(mutate), code, at);
  });

  test("a scope that omits a canonical registration fails even if observations agree", () => {
    expectFailure(mutated((e) => {
      e.scope.expected.registrations = e.scope.expected.registrations.filter((entry: Mutable) => entry.id !== "trophilot-auto-on");
      for (const phase of ["activation", "status"] as const) {
        const observation = inPhase(e, phase);
        observation.registrations.entries = observation.registrations.entries.filter((entry: Mutable) => entry.id !== "trophilot-auto-on");
        observation.callbacks.registeredCount -= 1;
      }
    }), "scope-registrations-not-canonical");
  });
});

describe("routing and binding evidence", () => {
  const routingCases: Array<[string, string, Mutation]> = [
    ["incarnation", "incarnation-mismatch", (e) => {
      inPhase(e, "status").service.incarnationRef = "synthetic-incarnation-2";
    }],
    ["owner uid", "owner-mismatch", (e) => { inPhase(e, "status").service.uid = e.scope.ownerUid + 1; }],
    ["service config root", "service-config-root-mismatch", (e) => {
      inPhase(e, "status").service.configRootRef = "other-root-config";
    }],
    ["extra listener", "endpoint-set-mismatch", (e) => {
      inPhase(e, "status").service.listeners.push("fallback-endpoint");
    }],
    ["duplicate listener", "duplicate-endpoint", (e) => {
      inPhase(e, "status").service.listeners.push(e.scope.endpointRef);
    }],
    ["fallback listener in place of the approved endpoint", "endpoint-set-mismatch", (e) => {
      inPhase(e, "status").service.listeners = ["fallback-endpoint"];
    }],
    ["unknown service state", "invalid-service-state", (e) => { inPhase(e, "status").service.state = "starting"; }],
    ["exited before withdrawal", "service-state-mismatch", (e) => {
      inPhase(e, "status").service.state = "exited";
      inPhase(e, "status").service.listeners = [];
    }],
    ["artifact origin", "artifact-mismatch", (e) => { inPhase(e, "status").artifact.originRef = "other-origin"; }],
    ["artifact package name", "artifact-mismatch", (e) => { inPhase(e, "status").artifact.packageName = "other-package"; }],
    ["artifact package version", "artifact-mismatch", (e) => { inPhase(e, "status").artifact.packageVersion = "9.9.9"; }],
    ["artifact staged while registered", "artifact-load-state-mismatch", (e) => {
      inPhase(e, "status").artifact.state = "staged";
    }],
    ["artifact loaded before activation", "artifact-load-state-mismatch", (e) => {
      inPhase(e, "before").artifact.state = "loaded";
    }],
    ["artifact loaded after withdrawal", "artifact-load-state-mismatch", (e) => {
      inPhase(e, "withdrawal").artifact.state = "loaded";
    }],
    ["unknown artifact state", "invalid-artifact-state", (e) => { inPhase(e, "status").artifact.state = "verified"; }],
  ];

  test.each(routingCases)("rejects another %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  const bindingCases: Array<[string, string, Mutation]> = [
    ["storage no longer empty", "storage-drift", (e) => { inPhase(e, "activation").state.storage.digest = zeros; }],
    ["storage state present", "storage-drift", (e) => {
      inPhase(e, "activation").state.storage = { state: "present", digest: "e".repeat(64) };
    }],
    ["scope with non-empty storage", "unsupported-storage-scope", (e) => {
      e.scope.expected.storage = { state: "present", digest: "e".repeat(64) };
    }],
    ["scope empty storage with a digest", "storage-shape", (e) => { e.scope.expected.storage.digest = "e".repeat(64); }],
    ["binding digest drift", "binding-drift", (e) => { inPhase(e, "status").state.binding.digest = zeros; }],
    ["bound scope, unbound observation", "binding-drift", (e) => {
      inPhase(e, "status").state.binding = { status: "unbound", digest: null };
    }],
    ["unbound observation carrying a digest", "binding-drift", (e) => {
      inPhase(e, "status").state.binding = { status: "unbound", digest: "f".repeat(64) };
    }],
    ["unbound scope, bound observation", "binding-drift", (e) => {
      e.scope.expected.binding = { status: "unbound", digest: null };
    }],
    ["scope binding unavailable", "binding-status-unsupported", (e) => {
      e.scope.expected.binding = { status: "unavailable", digest: null };
    }],
    ["observation binding unavailable", "binding-status-unsupported", (e) => {
      inPhase(e, "status").state.binding = { status: "unavailable", digest: null };
    }],
    ["scope unbound with a digest", "binding-shape", (e) => {
      e.scope.expected.binding = { status: "unbound", digest: "f".repeat(64) };
    }],
    ["scope bound without a digest", "invalid-digest", (e) => {
      e.scope.expected.binding = { status: "bound", digest: null };
    }],
  ];

  test.each(bindingCases)("rejects %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  test("an unbound baseline is accepted only when the collector reports unbound too", () => {
    const result = validateCanaryEvidence(mutated((e) => {
      e.scope.expected.binding = { status: "unbound", digest: null };
      for (const observation of e.observations) observation.state.binding = { status: "unbound", digest: null };
    }));
    expect(result.ok).toBe(true);
    expect(result.established?.join("\n")).toContain("reported unbound");
  });
});

describe("filesystem policy-absence evidence", () => {
  const probeCases: Array<[string, string, Mutation]> = [
    ["probe removed", "policy-probe-missing", (e) => { delete inPhase(e, "before").policy.probe; }],
    ["probe null", "policy-probe-missing", (e) => { inPhase(e, "status").policy.probe = null; }],
    ["absence read from the handler", "policy-probe-unsupported", (e) => {
      inPhase(e, "status").policy.probe.method = "rpc-status";
    }],
    ["absence inferred from a directory listing", "policy-probe-unsupported", (e) => {
      inPhase(e, "status").policy.probe.method = "readdir";
    }],
    ["another config root probed", "policy-probe-root-mismatch", (e) => {
      inPhase(e, "status").policy.probe.configRootRef = "other-root-config";
    }],
    ["probe reason that is not absence", "invalid-probe-reason", (e) => {
      inPhase(e, "status").policy.probe.reason = "leaf-present";
    }],
    ["parent-absent with a parent identity", "policy-probe-shape", (e) => {
      inPhase(e, "status").policy.probe.reason = "parent-absent";
    }],
    ["leaf-absent without a parent identity", "policy-probe-shape", (e) => {
      inPhase(e, "status").policy.probe.parent = null;
    }],
    ["probe replayed from the previous phase", "policy-probe-time", (e) => {
      inPhase(e, "status").policy.probe.probedAtMs = inPhase(e, "activation").observedAtMs - 1;
    }],
    ["probe after its observation", "policy-probe-time", (e) => {
      inPhase(e, "status").policy.probe.probedAtMs = inPhase(e, "status").observedAtMs + 1;
    }],
    ["probe before the window", "policy-probe-time", (e) => {
      inPhase(e, "before").policy.probe.probedAtMs = e.scope.window.startsAtMs - 1;
    }],
    ["probed root not a directory", "policy-probe-not-directory", (e) => {
      inPhase(e, "status").policy.probe.root.mode = 0o100700;
    }],
    ["policy directory not a directory", "policy-probe-not-directory", (e) => {
      inPhase(e, "status").policy.probe.parent.mode = 0o100700;
    }],
    ["probed root world-writable", "policy-probe-insecure", (e) => {
      inPhase(e, "status").policy.probe.root.mode = 0o40777;
    }],
    ["policy directory group-writable", "policy-probe-insecure", (e) => {
      inPhase(e, "status").policy.probe.parent.mode = 0o40770;
    }],
    ["probed root owned by another uid", "policy-probe-owner-mismatch", (e) => {
      inPhase(e, "status").policy.probe.root.uid = e.scope.ownerUid + 1;
    }],
    ["policy directory owned by another uid", "policy-probe-owner-mismatch", (e) => {
      inPhase(e, "status").policy.probe.parent.uid = e.scope.ownerUid + 1;
    }],
    ["probed root replaced between phases", "policy-root-replaced", (e) => {
      inPhase(e, "status").policy.probe.root.ino = 999;
    }],
    ["policy directory replaced between phases", "policy-parent-replaced", (e) => {
      inPhase(e, "status").policy.probe.parent.ino = 999;
    }],
    ["probe reason changes between phases", "policy-probe-inconsistent", (e) => {
      inPhase(e, "status").policy.probe.reason = "parent-absent";
      inPhase(e, "status").policy.probe.parent = null;
    }],
    ["probe attached to a present policy", "absent-policy-shape", (e) => {
      const policy = inPhase(e, "status").policy;
      policy.state = "valid";
      policy.fileRef = "policy-file";
      policy.digest = "e".repeat(64);
    }],
    ["absent policy with a file reference", "absent-policy-shape", (e) => {
      inPhase(e, "status").policy.fileRef = "policy-file";
    }],
    ["absent policy with a digest", "absent-policy-shape", (e) => { inPhase(e, "status").policy.digest = "e".repeat(64); }],
    ["probe metadata malformed", "invalid-metadata", (e) => { inPhase(e, "status").policy.probe.root.ino = -1; }],
    ["probe metadata fractional", "invalid-metadata", (e) => { inPhase(e, "status").policy.probe.parent.dev = 1.5; }],
  ];

  test.each(probeCases)("rejects %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  test("extra keys inside the probe are rejected without echoing their value", () => {
    const secret = "/Users/someone/.config/trophilot/trophilot.jsonc";
    const result = validateCanaryEvidence(mutated((e) => { inPhase(e, "before").policy.probe.policyPath = secret; }));
    expect(result.ok).toBe(false);
    expect(result.failures).toContainEqual({ code: "unknown-field", path: "$.observations.0.policy.probe.policyPath" });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test("a parent-absent probe is consistent when every phase agrees", () => {
    const result = validateCanaryEvidence(mutated((e) => {
      for (const observation of e.observations) {
        observation.policy.probe.reason = "parent-absent";
        observation.policy.probe.parent = null;
      }
    }));
    expect(result.ok).toBe(true);
    expect(result.established?.join("\n")).toContain("lstat probe");
  });

  test("an unchanged probe identity across phases is accepted", () => {
    const result = validateCanaryEvidence(mutated((e) => {
      for (const observation of e.observations) {
        observation.policy.probe.root = { ...inPhase(e, "before").policy.probe.root };
        observation.policy.probe.parent = { ...inPhase(e, "before").policy.probe.parent };
      }
    }));
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("generation drain evidence", () => {
  function exitAtWithdrawal(e: Mutable): void {
    const withdrawal = inPhase(e, "withdrawal");
    withdrawal.service.state = "exited";
    withdrawal.service.listeners = [];
    withdrawal.drain.method = "process-group-exit";
    withdrawal.drain.remainingProcesses = 0;
  }

  test("a clean process-group exit at withdrawal is a supported drain observation", () => {
    const result = validateCanaryEvidence(mutated(exitAtWithdrawal));
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.established?.join("\n")).toContain("process-group-exit");
  });

  const drainCases: Array<[string, string, Mutation]> = [
    ["exited service with in-flight observation", "service-state-mismatch", (e) => {
      inPhase(e, "withdrawal").service.state = "exited";
      inPhase(e, "withdrawal").service.listeners = [];
    }],
    ["listening service with process-group exit", "service-state-mismatch", (e) => {
      inPhase(e, "withdrawal").drain.method = "process-group-exit";
      inPhase(e, "withdrawal").drain.remainingProcesses = 0;
    }],
    ["processes left in the group", "drain-processes-remaining", (e) => {
      exitAtWithdrawal(e);
      inPhase(e, "withdrawal").drain.remainingProcesses = 2;
    }],
    ["exit before withdrawal", "drain-exit-outside-withdrawal", (e) => {
      const status = inPhase(e, "status");
      status.service.state = "exited";
      status.service.listeners = [];
      status.drain.method = "process-group-exit";
      status.drain.remainingProcesses = 0;
    }],
    ["listeners after exit", "endpoint-set-mismatch", (e) => { inPhase(e, "withdrawal").service.state = "exited"; }],
    ["disposal as drain", "drain-method-unsupported", (e) => { inPhase(e, "withdrawal").drain.method = "disposal-complete"; }],
    ["reply received as drain", "drain-method-unsupported", (e) => { inPhase(e, "withdrawal").drain.method = "reply-received"; }],
    ["exit without a process count", "drain-shape", (e) => {
      exitAtWithdrawal(e);
      inPhase(e, "withdrawal").drain.remainingProcesses = null;
    }],
    ["process count without an exit", "drain-shape", (e) => { inPhase(e, "withdrawal").drain.remainingProcesses = 0; }],
    ["callback in flight", "callbacks-in-flight", (e) => { inPhase(e, "withdrawal").drain.inFlight = 1; }],
    ["callback queued", "callbacks-queued", (e) => { inPhase(e, "withdrawal").drain.queued = 1; }],
    ["external work outstanding", "external-work-outstanding", (e) => { inPhase(e, "withdrawal").drain.external = 1; }],
    ["ingress open at withdrawal", "ingress-not-fenced", (e) => { inPhase(e, "withdrawal").drain.ingress = "open"; }],
    ["ingress fenced at status", "ingress-shape", (e) => { inPhase(e, "status").drain.ingress = "fenced"; }],
    ["ingress fenced before activation", "ingress-shape", (e) => { inPhase(e, "before").drain.ingress = "fenced"; }],
    ["unknown ingress state", "invalid-ingress-state", (e) => { inPhase(e, "withdrawal").drain.ingress = "maybe"; }],
  ];

  test.each(drainCases)("rejects %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  const callbackCases: Array<[string, string, Mutation]> = [
    ["registered count disagreeing with registrations", "callbacks-not-drained-or-registered", (e) => {
      inPhase(e, "activation").callbacks.registeredCount = CANONICAL_BACKEND_REGISTRATIONS.length - 1;
    }],
    ["no status call observed", "status-invocation-count", (e) => {
      inPhase(e, "status").callbacks.invocations.status = 0;
    }],
    ["status call repeated", "status-invocation-count", (e) => {
      inPhase(e, "withdrawal").callbacks.invocations.status = 2;
    }],
    ["status call before the activation observation", "status-invocation-count", (e) => {
      inPhase(e, "activation").callbacks.invocations.status = 1;
    }],
    ["tool invocation", "unexpected-invocation", (e) => { inPhase(e, "status").callbacks.invocations.tool = 1; }],
    ["prompt hook invocation", "unexpected-invocation", (e) => {
      inPhase(e, "status").callbacks.invocations.promptHook = 1;
    }],
    ["tool hook invocation", "unexpected-invocation", (e) => {
      inPhase(e, "status").callbacks.invocations.toolHook = 1;
    }],
    ["command invocation after withdrawal", "unexpected-invocation", (e) => {
      inPhase(e, "withdrawal").callbacks.invocations.command = 1;
    }],
    ["auto invocation", "unexpected-invocation", (e) => { inPhase(e, "status").callbacks.invocations.auto = 1; }],
  ];

  test.each(callbackCases)("rejects %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  test("an invocation kind that is not reported at all is a missing field", () => {
    expectFailureAt(mutated((e) => { delete inPhase(e, "status").callbacks.invocations.toolHook; }),
      "missing-field", "$.observations.2.callbacks.invocations.toolHook");
  });
});

describe("state, registrations, writes and ordering", () => {
  const stateCases: Array<[string, string, Mutation]> = [
    ["storage drift", "storage-drift", (e) => { inPhase(e, "activation").state.storage.digest = zeros; }],
    ["binding drift", "binding-drift", (e) => { inPhase(e, "status").state.binding.digest = zeros; }],
    ["current-model drift", "current-model-drift", (e) => { inPhase(e, "withdrawal").state.currentModel.id = "other-model"; }],
    ["inventory not restored", "inventory-mismatch", (e) => {
      inPhase(e, "withdrawal").state.inventoryDigest = e.scope.expected.activeInventoryDigest;
    }],
    ["preset apply", "unexpected-write", (e) => { inPhase(e, "activation").writes.counts.presetApply = 1; }],
    ["handoff", "unexpected-write", (e) => { inPhase(e, "status").writes.counts.handoff = 1; }],
    ["storage write", "unexpected-write", (e) => { inPhase(e, "before").writes.counts.storageWrite = 1; }],
    ["model switch", "unexpected-write", (e) => { inPhase(e, "status").writes.counts.modelSwitch = 1; }],
    ["hook missing", "registrations-mismatch", (e) => {
      const activation = inPhase(e, "activation");
      activation.registrations.entries = activation.registrations.entries.filter((entry: Mutable) => entry.id !== "prompt");
      activation.callbacks.registeredCount -= 1;
    }],
    ["handoff tool conflated with a backend registration", "registrations-mismatch", (e) => {
      const status = inPhase(e, "status");
      status.registrations.entries.push({ kind: "tool", id: "trophilot_handoff", generationID: e.scope.generationID });
      status.callbacks.registeredCount += 1;
    }],
    ["invented alias for the tool hook", "registrations-mismatch", (e) => {
      const status = inPhase(e, "status");
      status.registrations.entries = status.registrations.entries.map((entry: Mutable) =>
        entry.id === "execute.before" ? { ...entry, id: "tool.execute.before" } : entry);
    }],
    ["registrations never withdrawn", "registrations-mismatch", (e) => {
      const withdrawal = inPhase(e, "withdrawal");
      withdrawal.registrations.entries = structuredClone(inPhase(e, "status").registrations.entries);
      withdrawal.callbacks.registeredCount = CANONICAL_BACKEND_REGISTRATIONS.length;
    }],
    ["callbacks not matching registrations", "callbacks-not-drained-or-registered", (e) => {
      inPhase(e, "withdrawal").callbacks.registeredCount = 1;
    }],
    ["registration from another generation", "cross-generation-registration", (e) => {
      inPhase(e, "status").registrations.entries[0].generationID = "other-gen";
    }],
    ["duplicate registration", "duplicate-registration", (e) => {
      const status = inPhase(e, "status");
      status.registrations.entries.push(structuredClone(status.registrations.entries[0]));
      status.callbacks.registeredCount += 1;
    }],
    ["phases swapped", "phase-out-of-order", (e) => {
      [e.observations[1], e.observations[2]] = [e.observations[2], e.observations[1]];
    }],
    ["replayed timestamp", "stale-or-replayed-observation", (e) => {
      inPhase(e, "status").observedAtMs = inPhase(e, "activation").observedAtMs;
    }],
    ["sequence gap", "sequence-mismatch", (e) => { inPhase(e, "withdrawal").sequence = 3; }],
    ["observation before the window", "observation-before-window", (e) => {
      inPhase(e, "before").observedAtMs = e.scope.window.startsAtMs - 1;
    }],
    ["writer listed twice", "duplicate-writer", (e) => {
      inPhase(e, "before").writers.writerRefs = [e.scope.writers.activationRef, e.scope.writers.activationRef];
    }],
  ];

  test.each(stateCases)("rejects %s", (_name, code, mutate) => {
    expectFailure(mutated(mutate), code);
  });

  test("a missing phase fails", () => {
    expectFailure(mutated((e) => { e.observations = e.observations.slice(0, 3); }), "observation-count");
  });

  test("a duplicated phase fails", () => {
    expectFailure(mutated((e) => { e.observations[3] = structuredClone(e.observations[2]); }), "phase-out-of-order");
  });

  // Programmatic-API holes: JSON cannot carry these, but the exported
  // validator takes unknown input, so a sparse length-4 array must never
  // compose as a complete four-phase bundle.
  test.each([0, 1, 2, 3])("a sparse observations hole at index %s fails closed", (index) => {
    const result = validateCanaryEvidence(mutated((e) => { delete e.observations[index]; }));
    expect(result.ok).toBe(false);
    expect(result.livePass).toBe(false);
    expect(result.failures).toContainEqual({ code: "invalid-type", path: `$.observations.${index}` });
  });

  test("an explicit undefined observations slot fails closed", () => {
    expectFailureAt(mutated((e) => { e.observations[1] = undefined; }), "invalid-type", "$.observations.1");
  });

  test("sparse submitted sub-arrays fail closed instead of being skipped", () => {
    expectFailureAt(mutated((e) => {
      const sparse: unknown[] = [];
      sparse.length = 1;
      inPhase(e, "withdrawal").registrations.entries = sparse;
      inPhase(e, "withdrawal").callbacks.registeredCount = 1;
    }), "invalid-type", "$.observations.3.registrations.entries.0");
    expectFailure(mutated((e) => {
      const refs = [e.scope.writers.activationRef, e.scope.writers.withdrawalRef];
      refs.length = 3;
      inPhase(e, "before").writers.writerRefs = refs;
    }), "invalid-id");
    expectFailure(mutated((e) => {
      const listeners: unknown[] = [];
      listeners.length = 1;
      inPhase(e, "withdrawal").service.listeners = listeners;
      inPhase(e, "withdrawal").service.state = "exited";
      inPhase(e, "withdrawal").drain.method = "process-group-exit";
      inPhase(e, "withdrawal").drain.remainingProcesses = 0;
    }), "invalid-id");
  });
});

describe("unknown, missing and sensitive fields", () => {
  test("rejects sensitive extras at the top level without echoing them", () => {
    const secret = "secret prompt text";
    const result = validateCanaryEvidence(mutated((e) => { e.prompt = secret; }));
    expect(result.ok).toBe(false);
    expect(result.failures).toContainEqual({ code: "unknown-field", path: "$.prompt" });
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test("rejects nested extras with exact paths and no echoed value", () => {
    const extras: Array<[Mutation, string]> = [
      [(e) => { inPhase(e, "activation").state.apiKey = "sk-live"; }, "$.observations.1.state.apiKey"],
      [(e) => { e.scope.artifact.token = "ghp_x"; }, "$.scope.artifact.token"],
      [(e) => { inPhase(e, "status").handler.rawQuota = { used: 1 }; }, "$.observations.2.handler.rawQuota"],
      [(e) => { inPhase(e, "status").handler.evidence.quota = { used: 1 }; }, "$.observations.2.handler.evidence.quota"],
      [(e) => { inPhase(e, "status").service.pid = 4242; }, "$.observations.2.service.pid"],
      [(e) => { inPhase(e, "before").drain.queueDepth = 3; }, "$.observations.0.drain.queueDepth"],
    ];
    for (const [mutate, at] of extras) {
      const result = validateCanaryEvidence(mutated(mutate));
      expect(result.ok).toBe(false);
      expect(result.failures).toContainEqual({ code: "unknown-field", path: at });
    }
  });

  test("reports missing fields with exact paths", () => {
    const missing: Array<[Mutation, string]> = [
      [(e) => { delete inPhase(e, "before").state.currentModel; }, "$.observations.0.state.currentModel"],
      [(e) => { delete e.scope.window.endsAtMs; }, "$.scope.window.endsAtMs"],
      [(e) => { delete inPhase(e, "status").handler.requestID; }, "$.observations.2.handler.requestID"],
      [(e) => { delete inPhase(e, "status").handler.viaEndpointRef; }, "$.observations.2.handler.viaEndpointRef"],
      [(e) => { delete e.scope.approvals.withdrawal; }, "$.scope.approvals.withdrawal"],
      [(e) => { delete inPhase(e, "withdrawal").drain; }, "$.observations.3.drain"],
      [(e) => { delete e.scope.ownerUid; }, "$.scope.ownerUid"],
      [(e) => { delete e.scope.incarnationRef; }, "$.scope.incarnationRef"],
      [(e) => { delete e.scope.expected.binding; }, "$.scope.expected.binding"],
    ];
    for (const [mutate, at] of missing) {
      expectFailureAt(mutated(mutate), "missing-field", at);
    }
  });

  test("rejects non-object bundles without throwing", () => {
    for (const input of [null, undefined, 42, "text", [], true]) {
      const result = validateCanaryEvidence(input);
      expect(result.ok).toBe(false);
      expect(result.livePass).toBe(false);
      expect(result.failures.length).toBeGreaterThan(0);
    }
  });

  test("rejects unknown and conflated policy states", () => {
    expectFailure(mutated((e) => { inPhase(e, "status").policy.state = "maybe"; }), "policy-not-absent");
    expectFailureAt(
      mutated((e) => { inPhase(e, "before").policy.state = 42; }),
      "invalid-policy-state",
      "$.observations.0.policy.state",
    );
    expectFailureAt(
      mutated((e) => { inPhase(e, "before").idle.otherActiveCount = -1; }),
      "invalid-count",
      "$.observations.0.idle.otherActiveCount",
    );
    expectFailure(mutated((e) => {
      e.scope.expected.policyState = "valid";
      const policy = inPhase(e, "status").policy;
      policy.state = "valid";
      policy.fileRef = "policy-file";
      policy.digest = "e".repeat(64);
      policy.probe = null;
    }), "unsupported-policy-scope");
  });

  test("fails closed on an input that cannot be enumerated, without throwing or echoing it", () => {
    const hostile = new Proxy({}, {
      ownKeys: () => { throw new Error("boom-secret"); },
    });
    const result = validateCanaryEvidence(hostile);
    expect(result.ok).toBe(false);
    expect(result.livePass).toBe(false);
    expect(result.failures).toContainEqual({ code: "unreadable-evidence", path: "$" });
    expect(JSON.stringify(result)).not.toContain("boom-secret");
  });

  test("caps the reported failures instead of growing with the input", () => {
    const injectedPerPhase = 80;
    const phases = syntheticCanaryEvidence().observations.length;
    const result = validateCanaryEvidence(mutated((e) => {
      for (const observation of e.observations as Mutable[]) {
        for (let i = 0; i < injectedPerPhase; i += 1) observation[`extra${i}`] = "x";
      }
    }));
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBeGreaterThan(0);
    expect(result.failures.length).toBeLessThan(injectedPerPhase * phases);
    expect(result.failures.length).toBeLessThanOrEqual(128);
  });
});

describe("absent-only policy path probe (private temporary directories only)", () => {
  // realpath: a symlinked temp ancestor (macOS /var -> /private/var) must
  // not turn every probe into symlink-ancestor; tests must not depend on
  // the shape of TMPDIR.
  function withRoot(run: (base: string, root: string) => void): void {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "canary-policy-probe-")));
    const root = path.join(base, "xdg-config");
    try {
      mkdirSync(root, { mode: 0o700 });
      run(base, root);
    } finally {
      for (const dir of [path.join(root, "trophilot"), root]) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          // absent or already removed
        }
      }
      rmSync(base, { recursive: true, force: true });
    }
  }

  test("reports leaf-absent with the identity of the probed directories", () => {
    withRoot((_base, root) => {
      mkdirSync(path.join(root, "trophilot"), { mode: 0o700 });
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("absent");
      expect(result.reason).toBe("leaf-absent");
      expect(result.xdgConfigHome).toBe(root);
      expect(result.policyPath).toBe(path.join(root, "trophilot", "trophilot.jsonc"));
      expect(result.limits.some((limit) => limit.includes("TOCTOU"))).toBe(true);
      expect(result.identity).not.toBe(null);
      expect(result.identity!.root.uid).toBe(currentUid);
      expect(result.identity!.root.mode & 0o170000).toBe(0o040000);
      expect(result.identity!.parent).not.toBe(null);
      expect(result.identity!.parent!.uid).toBe(currentUid);
      expect(result.identity!.parent!.mode & 0o170000).toBe(0o040000);
    });
  });

  test("reports parent-absent with no policy-directory identity", () => {
    withRoot((_base, root) => {
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("absent");
      expect(result.reason).toBe("parent-absent");
      expect(result.identity).not.toBe(null);
      expect(result.identity!.root.uid).toBe(currentUid);
      expect(result.identity!.parent).toBe(null);
    });
  });

  test("reports a present leaf without identity", () => {
    withRoot((_base, root) => {
      const dir = path.join(root, "trophilot");
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path.join(dir, "trophilot.jsonc"), "{\"preserved\":true}\n", { mode: 0o600 });
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("present");
      expect(result.reason).toBe("leaf-present");
      expect(result.identity).toBe(null);
      expect(readFileSync(path.join(dir, "trophilot.jsonc"), "utf8")).toBe("{\"preserved\":true}\n");
    });
  });

  test("reports a symlink leaf as present without following it", () => {
    withRoot((base, root) => {
      const dir = path.join(root, "trophilot");
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(path.join(base, "elsewhere.jsonc"), "{}\n", { mode: 0o600 });
      symlinkSync(path.join(base, "elsewhere.jsonc"), path.join(dir, "trophilot.jsonc"));
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("present");
      expect(result.reason).toBe("leaf-symlink");
      expect(result.identity).toBe(null);
    });
  });

  test("rejects invalid roots without consulting any default", () => {
    for (const invalid of ["", "relative/path", "trophilot.jsonc", "/definitely/not/absolute/../x\0y"]) {
      const result = probeAbsentPolicyPath(invalid);
      expect(result.state).toBe("unreadable");
      expect(result.reason).toBe("invalid-root");
      expect(result.policyPath).toBe(null);
      expect(result.identity).toBe(null);
    }
  });

  test("reports a missing ancestor as unreadable", () => {
    withRoot((base) => {
      const result = probeAbsentPolicyPath(path.join(base, "no-such-root"));
      expect(result.state).toBe("unreadable");
      expect(result.reason).toBe("missing-ancestor");
      expect(result.identity).toBe(null);
    });
  });

  test("reports a symlinked ancestor as unreadable", () => {
    withRoot((base) => {
      mkdirSync(path.join(base, "real", "config"), { recursive: true, mode: 0o700 });
      symlinkSync(path.join(base, "real"), path.join(base, "linked"));
      const result = probeAbsentPolicyPath(path.join(base, "linked", "config"));
      expect(result.state).toBe("unreadable");
      expect(result.reason).toBe("symlink-ancestor");
    });
  });

  test("reports an insecure root as unreadable", () => {
    withRoot((_base, root) => {
      chmodSync(root, 0o777);
      expect(probeAbsentPolicyPath(root).reason).toBe("insecure-ancestor");
    });
  });

  test("reports an insecure policy directory as unreadable", () => {
    withRoot((_base, root) => {
      const dir = path.join(root, "trophilot");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o775);
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("unreadable");
      expect(result.reason).toBe("insecure-ancestor");
      expect(result.identity).toBe(null);
    });
  });

  test("reports a non-directory policy path component as unreadable", () => {
    withRoot((_base, root) => {
      writeFileSync(path.join(root, "trophilot"), "not a directory\n", { mode: 0o600 });
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("unreadable");
      expect(result.reason).toBe("not-a-directory");
    });
  });

  test("reports a permission error as unreadable, not absent", () => {
    withRoot((_base, root) => {
      const dir = path.join(root, "trophilot");
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o000);
      const result = probeAbsentPolicyPath(root);
      expect(result.state).toBe("unreadable");
      expect(result.reason).toBe("permission-denied");
      expect(result.identity).toBe(null);
    });
  });

  test("policyProbeEvidence carries identity but never a path, and only for absence", () => {
    withRoot((_base, root) => {
      mkdirSync(path.join(root, "trophilot"), { mode: 0o700 });
      const absent = probeAbsentPolicyPath(root);
      const probedAtMs = 1_800_000_000_750;
      const evidence = policyProbeEvidence(absent, "root-ref", probedAtMs);
      expect(evidence).not.toBe(null);
      expect(evidence!.method).toBe("lstat");
      expect(evidence!.configRootRef).toBe("root-ref");
      expect(evidence!.reason).toBe("leaf-absent");
      expect(evidence!.probedAtMs).toBe(probedAtMs);
      expect(evidence!.root).toEqual(absent.identity!.root);
      expect(evidence!.parent).toEqual(absent.identity!.parent);
      expect(Object.keys(evidence!).sort()).toEqual(
        ["configRootRef", "method", "parent", "probedAtMs", "reason", "root"],
      );
      expect(JSON.stringify(evidence)).not.toContain(root);
      expect(policyProbeEvidence(absent, "", probedAtMs)).toBe(null);
      expect(policyProbeEvidence(absent, "/absolute/path", probedAtMs)).toBe(null);
      expect(policyProbeEvidence(absent, "root-ref", -1)).toBe(null);
      expect(policyProbeEvidence(absent, "root-ref", 1.5)).toBe(null);

      writeFileSync(path.join(root, "trophilot", "trophilot.jsonc"), "{}\n", { mode: 0o600 });
      const present = probeAbsentPolicyPath(root);
      expect(present.state).toBe("present");
      expect(policyProbeEvidence(present, "root-ref", probedAtMs)).toBe(null);

      chmodSync(path.join(root, "trophilot"), 0o775);
      const insecure = probeAbsentPolicyPath(root);
      expect(insecure.state).toBe("unreadable");
      expect(policyProbeEvidence(insecure, "root-ref", probedAtMs)).toBe(null);
    });
  });

  test("an absent probe of a real isolated root completes a bundle end to end", () => {
    withRoot((_base, root) => {
      mkdirSync(path.join(root, "trophilot"), { mode: 0o700 });
      const probe = probeAbsentPolicyPath(root);
      expect(currentUid).toBeNumber();
      const evidence = mutated((e) => {
        e.scope.ownerUid = currentUid;
        for (const observation of e.observations) {
          observation.service.uid = currentUid;
          observation.policy.probe = policyProbeEvidence(probe, e.scope.roots.configRootRef, observation.policy.probe.probedAtMs);
        }
      });
      const result = validateCanaryEvidence(evidence as CanaryEvidence);
      expect(result.failures).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.livePass).toBe(false);

      // The probed root must belong to the pinned owner, whoever that is:
      // pin a different owner (never equal to the real uid) and the same
      // real probe identity is rejected.
      const other = currentUid + 1;
      const mismatched = mutated((e) => {
        e.scope.ownerUid = other;
        for (const observation of e.observations) {
          observation.service.uid = other;
          observation.policy.probe = policyProbeEvidence(probe, e.scope.roots.configRootRef, observation.policy.probe.probedAtMs);
        }
      });
      expectFailureAt(mismatched, "policy-probe-owner-mismatch", "$.observations.0.policy.probe.root.uid");

      // Once the leaf exists the probe is no longer absence evidence, and
      // the helper refuses to dress the result up as absence.
      writeFileSync(path.join(root, "trophilot", "trophilot.jsonc"), "{}\n", { mode: 0o600 });
      const present = probeAbsentPolicyPath(root);
      expect(present.state).toBe("present");
      expect(present.identity).toBe(null);
      expect(policyProbeEvidence(present, "synthetic-root-config", 1)).toBe(null);
    });
  });

  test("classifies a private root exactly as the real policy loader treats it", () => {
    const policy = JSON.stringify({
      version: 2, auto: true,
      presets: { default: { slim: "base", roles: {
        deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
        coordinator: { model: "openai/gpt-5.2-codex", variant: "high" },
      } } },
      rules: [{ preset: "default", time: { timeZone: "UTC", start: 0, end: 1440 } }],
    });
    const directory = (root: string) => path.join(root, "trophilot");
    const leaf = (root: string) => path.join(root, "trophilot", "trophilot.jsonc");
    const cases: Array<[string, (base: string, root: string) => void, string, string]> = [
      ["no policy directory", () => {}, "absent", "parent-absent"],
      ["no policy leaf", (_base, root) => { mkdirSync(directory(root), { mode: 0o700 }); }, "absent", "leaf-absent"],
      ["a valid policy", (_base, root) => {
        mkdirSync(directory(root), { mode: 0o700 });
        writeFileSync(leaf(root), policy, { mode: 0o600 });
      }, "present", "leaf-present"],
      ["a symlinked leaf", (base, root) => {
        mkdirSync(directory(root), { mode: 0o700 });
        symlinkSync(path.join(base, "elsewhere.jsonc"), leaf(root));
      }, "present", "leaf-symlink"],
      ["a group-writable policy directory", (_base, root) => {
        mkdirSync(directory(root));
        chmodSync(directory(root), 0o775);
        writeFileSync(leaf(root), policy, { mode: 0o600 });
      }, "unreadable", "insecure-ancestor"],
      ["a world-writable root", (_base, root) => { chmodSync(root, 0o777); }, "unreadable", "insecure-ancestor"],
      ["a file where the policy directory belongs", (_base, root) => {
        writeFileSync(directory(root), "not a directory\n");
      }, "unreadable", "not-a-directory"],
    ];
    for (const [name, arrange, state, reason] of cases) {
      withRoot((base, root) => {
        arrange(base, root);
        const probe = probeAbsentPolicyPath(root);
        const loaded = loadPresetConfig(root);
        expect([name, probe.state]).toEqual([name, state]);
        expect([name, probe.reason]).toEqual([name, reason]);
        // Only a regular leaf yields a policy for the loader. "absent" is
        // reserved for the states in which the loader finds no policy for a
        // benign reason; a state the loader refuses is reported as present
        // (a leaf is there) or unreadable, never as absence.
        expect([name, loaded !== undefined]).toEqual([name, reason === "leaf-present"]);
        expect([name, policyProbeEvidence(probe, "config-root", 1) !== null]).toEqual([name, state === "absent"]);
      });
    }
  });
});
