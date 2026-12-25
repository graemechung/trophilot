/**
 * Layered host verification. This script distinguishes two layers:
 *
 * 1. synthetic-pack: freshly packs the exact current package with
 *    `bun pm pack --ignore-scripts` into a temporary directory, checks the
 *    archive contents and checksums against `dist/` and direct `gui/` sources,
 *    then loads the extracted package BY NAME AND SUBPATH in a temporary
 *    consumer subprocess (no auto-install; only symlinks) under a whitelist
 *    environment with a synthetic setup context and a version 2 policy: one
 *    automatic evaluation through the prompt hook, then a correlated status
 *    through the registered handlers the window calls. This proves the
 *    packed files and typed subpath entries are loadable. It is NOT
 *    real-host compatibility evidence. `bun run
 *    verify:pack` runs only this layer.
 * 2. real-host: never launches a real host, plugin peer, service or live
 *    environment from here. This script implements no live executor, so this
 *    layer fails closed with BLOCKED. Real-host acceptance requires a
 *    separately reviewed and approved bounded plan with recovery and privacy
 *    controls (the gates below). Redirecting HOME/XDG/PATH is environment
 *    hygiene only.
 *
 * Exit codes: 0 = synthetic layer passed (verify:pack only),
 * 1 = synthetic layer failed, 2 = BLOCKED real-host layer. A BLOCKED result
 * is neither a pack failure nor live acceptance.
 *
 * Verified with Bun 1.4.5; after a dependency change run
 * `bun install --frozen-lockfile --ignore-scripts` first. `EXPECTED_ENTRIES`
 * must list exactly the packed files: the manifest, the license and readme
 * that packing always includes, `gui/` and the build output in `dist/`.
 * This checks GUI distribution, not loading or behavior in Rune.
 *
 * This script and `scripts/restart.ts` are retained local execution contracts;
 * their gates belong to this repository.
 *
 * What no layer here can prove, each needing separate, separately approved
 * evidence: Rune backend registration, client discovery and actual client
 * behaviour; real plugin load order; DCP compression; model switching;
 * handoff identity; rollback and live recovery. Do not open a client or
 * connect to a service before authorization. Discovering a registered tool
 * is neither a trusted caller identity nor execution success; the default
 * entry can apply configured future-child presets; handoff is separate.
 * A model switch, a preset apply, swapping the Quota/DCP load order or
 * triggering compression is not a read-only check: compare the same input
 * with and without the plugin for duplicate projections, prompt injection
 * and unexpected writes. Desktop trust covers only the exact reviewed
 * artifact, origin, files and capabilities: an authorized development task
 * covers the desktop approval expected for the artifact produced and
 * reviewed within that task, while external, mixed or uncertain provenance
 * needs an explicit human trust decision. Re-review changed files and stop
 * on an unexpected origin, capability or prompt. Desktop trust never
 * substitutes for live rollout approval. Never inspect credentials or
 * unrelated sessions, and never retain prompts, raw quota or raw logs.
 *
 * Live acceptance on Rune is a separate, separately approved procedure that
 * nothing here performs or replaces. Its gates, in order; none is verified
 * by anything in this repository:
 * 1. The live gates in `scripts/restart-core.ts` hold first. Complete a
 *    read-only discovery of the target, generate and verify the manifest of
 *    reviewed plugin files and capabilities, and review the restart plan.
 *    Record separately the review manifest digest and the approved
 *    Trophilot archive digest, plus the client and service versions, the
 *    plugin order and the baseline. Stop when the recovery process is not
 *    ready or another session is active. The designated session completes
 *    one small reversible task; record callback and write counts, never
 *    content.
 * 2. In the designated project enable the approved plugins one by one, then
 *    together, then with the Quota and DCP order swapped. Each time verify
 *    separately the service registration, the Rune plugin list and the
 *    behaviour on the same task. A plugin shown as active is not proof that
 *    its prompt hook is registered: count real prompt callbacks. With only
 *    the default entry loaded no handoff tool may appear, and the current
 *    model must not change. Verify an unconfigured session never applies
 *    a preset. An enabled-policy trial needs separate write approval.
 * 3. Handoff is checked only with its own approval, after the handoff end
 *    was installed explicitly, and only where the caller identity and the
 *    child-session state can be verified independently: then compare
 *    Rune's tool discovery and invocation. Without a trusted identity
 *    source stop at discovery and never fill identity in from request
 *    parameters. When compression is approved, compare injection, switch
 *    and message counts before and after the same operation, and confirm a
 *    handoff only by matching subsequent model execution, never by what the
 *    client displays or by an enqueue receipt.
 * 4. Stop writes and dispose the registrations; after verifying the version,
 *    withdraw the candidate. Afterwards verify the service, the original
 *    session, that the tool is gone and the baseline task. On a version
 *    conflict or an unclear result keep the recovery materials and stop
 *    automatic writes.
 *
 * The task lead runs the final build, packing and this script; focused
 * development checks typecheck this file without executing it.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dir, "..");
const SESSION_ID = "ses_verify";
const NOW_MS = 1_800_000_000_000;
// Packing always includes the license and the readme next to the manifest, so
// they are listed too: the archive must match this whitelist exactly.
const EXPECTED_ENTRIES = [
  "package/LICENSE",
  "package/README.md",
  "package/package.json",
  "package/gui/plugin.toml",
  "package/gui/activity.ts",
  "package/gui/app.ts",
  "package/gui/apply.ts",
  "package/gui/conditions.ts",
  "package/gui/contracts.ts",
  "package/gui/copy.ts",
  "package/gui/derive.ts",
  "package/gui/drafts.ts",
  "package/gui/evaluator.ts",
  "package/gui/footer.ts",
  "package/gui/home.ts",
  "package/gui/indicator.ts",
  "package/gui/kit.ts",
  "package/gui/launcher.ts",
  "package/gui/picker.ts",
  "package/gui/polling.ts",
  "package/gui/presets.ts",
  "package/gui/rpc.ts",
  "package/gui/rules.ts",
  "package/gui/scope.ts",
  "package/gui/settings.ts",
  "package/gui/store.ts",
  "package/gui/theme.ts",
  "package/gui/init.ts",
  "package/gui/controller.ts",
  "package/gui/validate.ts",
  "package/gui/model.ts",
  "package/gui/view.ts",
  "package/gui/tsconfig.json",
  "package/dist/dcp.js",
  "package/dist/handoff.js",
  "package/dist/host.js",
  "package/dist/index.js",
  "package/dist/policy.js",
  "package/dist/quota.js",
  "package/dist/scheduling.js",
  "package/dist/slim.js",
  "package/dist/trusted-file.js",
  "package/dist/types/activity.ts",
  "package/dist/types/boundary.ts",
  "package/dist/types/config-document.ts",
  "package/dist/types/config-transaction.ts",
  "package/dist/types/execution-fence.ts",
  "package/dist/types/operation-journal.ts",
  "package/dist/types/reconcile.ts",
  "package/dist/types/slim-config.ts",
  "package/dist/types/step-handoff.ts",
  "package/dist/types/catalog.ts",
  "package/dist/types/history.ts",
  "package/dist/types/orchestrator.ts",
  "package/dist/types/panel.ts",
  "package/dist/types/phase6-contract.ts",
  "package/dist/types/phase6-rpc.ts",
  "package/dist/types/quota-sources.ts",
  "package/dist/types/routing.ts",
  "package/dist/types/session-tree.ts",
  "package/dist/types/config-file.ts",
  "package/dist/types/control-contract.ts",
  "package/dist/types/controls.ts",
  "package/dist/types/dcp.ts",
  "package/dist/types/handoff.ts",
  "package/dist/types/handoff/adapter.ts",
  "package/dist/types/handoff/core.ts",
  "package/dist/types/handoff/journal.ts",
  "package/dist/types/handoff/registration.ts",
  "package/dist/types/host.ts",
  "package/dist/types/index.ts",
  "package/dist/types/policy.ts",
  "package/dist/types/policy/provider-map.ts",
  "package/dist/types/policy/quota.ts",
  "package/dist/types/policy/time.ts",
  "package/dist/types/presets.ts",
  "package/dist/types/quota.ts",
  "package/dist/types/runtime.ts",
  "package/dist/types/scheduling.ts",
  "package/dist/types/slim.ts",
  "package/dist/types/team.ts",
  "package/dist/types/trusted-file.ts",
];
const EXPECTED_PLUGIN_FILES = EXPECTED_ENTRIES.filter((entry) =>
  entry.startsWith("package/dist/") || entry.startsWith("package/gui/"),
).map((entry) => entry.slice("package/".length));

type AnyRecord = Record<string, any>;

function fail(message: string): never {
  console.error(`[verify:host] FAILED: ${message}`);
  process.exit(1);
}

function whitelistEnv(base: string): Record<string, string> {
  return {
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    HOME: path.join(base, "home"),
    XDG_CONFIG_HOME: path.join(base, "xdg-config"),
    XDG_DATA_HOME: path.join(base, "xdg-data"),
    XDG_STATE_HOME: path.join(base, "xdg-state"),
    XDG_CACHE_HOME: path.join(base, "xdg-cache"),
    TMPDIR: base,
    BUN_INSTALL_CACHE_DIR: path.join(base, "bun-cache"),
  };
}

async function run(
  command: string,
  args: Array<string>,
  env: Record<string, string>,
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([command, ...args], {
    env,
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

function sha256(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function freshQuotaSnapshot(sessionID: string) {
  return {
    version: 6,
    sessionID,
    sourceScope: "verify-scope",
    providers: [
      {
        providerId: "zhipu",
        label: "Provider A",
        rows: [
          {
            id: "zhipu.row-1",
            providerId: "zhipu",
            window: "five_hour",
            percentRemaining: 40,
            label: "Row 1",
            type: "quota",
            method: "remote_api",
            authority: "provider_reported",
            prominence: "primary",
            observedAtMs: NOW_MS - 1000,
          },
          {
            id: "zhipu.other",
            providerId: "zhipu",
            label: "Row 2",
            type: "quota",
            method: "remote_api",
            authority: "provider_reported",
            prominence: "primary",
            window: "five_hour",
            percentRemaining: 90,
            expiresAtMs: NOW_MS + 1,
          },
        ],
        okAtMs: NOW_MS - 1000,
        checkedAtMs: NOW_MS - 1000,
        refreshing: false,
      },
    ],
    resetNotices: [],
    generatedAtMs: NOW_MS - 1000,
    serverId: "verify-server",
    revision: 1,
  };
}

function dcpSnapshotFixture() {
  return {
    manualMode: false,
    canCompress: true,
    context: {
      system: 10, user: 20, assistant: 30, tools: 40, toolCount: 4,
      toolsInContextCount: 3, prunedTokens: 0, prunedToolCount: 0,
      prunedMessageCount: 0, total: 100,
    },
    stats: {
      sessionTokens: 100, sessionSummaryTokens: 0, sessionDurationMs: 1000,
      sessionTools: 4, sessionMessages: 3,
      allTime: { totalTokens: 100, totalTools: 4, totalMessages: 3, sessionCount: 1 },
    },
  };
}

/** Synthetic RPC client dispatching by definition id, like the real host client shape. */
function syntheticRpc(calls: string[] = []) {
  let boundPreset = "verify";
  // The team Slim would report for a preset the synthetic policy maps. A
  // mapped name alone proves nothing: the entry needs every critical role's
  // exact model and variant on the write receipt and on an independent read.
  const teams: Record<string, AnyRecord> = {
    packed: {
      agentModels: { deep: "zhipuai-coding-plan/glm-5.4" },
      agentVariants: { deep: "max" },
      inheritance: {},
    },
  };
  const state = (sessionID: string) => ({
    sessionID,
    status: "bound",
    presetName: boundPreset,
    selection: "explicit",
    affects: "future-children-only",
    ...(boundPreset in teams ? { team: teams[boundPreset] } : {}),
  });
  const handlers = new Map<string, (input: any) => unknown>([
    ["oh-my-opencode-slim.session-preset.v1.read", (input) => state(input?.sessionID ?? SESSION_ID)],
    [
      "oh-my-opencode-slim.session-preset.v1.apply",
      (input) => {
        boundPreset = input.presetName;
        return state(input.sessionID);
      },
    ],
    [
      "slkiser.opencode-quota.snapshot",
      (input) => ({ snapshot: freshQuotaSnapshot(input?.sessionID ?? SESSION_ID) }),
    ],
    ["dcp.status", () => ({ enabled: true })],
    ["dcp.snapshot", () => dcpSnapshotFixture()],
  ]);
  return ((definition: { readonly id: string }) =>
    new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === "events") {
            return {
              subscribe: () => (async function* () {})(),
              on: () => () => {},
            };
          }
          const key = `${definition.id}.${prop}`;
          return async (input: unknown) => {
            calls.push(key);
            const handler = handlers.get(key);
            if (!handler) {
              throw { type: "rpc.method_not_found", message: `${key} not found` };
            }
            return handler(input);
          };
        },
      },
    )) as unknown as PluginRpc;
}

type PluginRpc = import("@opencode/plugin").Plugin.Context["rpc"];

async function checkPackedHandoff(api: AnyRecord) {
  let handlers: AnyRecord | undefined;
  let tool: AnyRecord | undefined;
  const ctx = {
    rpc: {
      register: async (definition: unknown, methods: AnyRecord) => {
        if (definition !== api.handoffRpc) fail("unexpected handoff RPC definition");
        handlers = methods;
        return { dispose: async () => { handlers = undefined; } };
      },
    },
    tool: {
      list: async () => tool ? [tool] : [],
      transform: async (transform: (editor: AnyRecord) => void) => {
        transform({ get: () => undefined, list: () => [], add: (info: AnyRecord) => { tool = info; } });
        return { dispose: async () => { tool = undefined; } };
      },
    },
  };
  const store = {
    storeID: crypto.randomUUID(),
    directory: mkdtempSync(path.join(tmpdir(), "handoff-")), handover: { previousWriterExited: true },
  };
  await api.provisionHandoffStore(store);
  let model = { providerID: "test", id: "before" };
  let switches = 0, notices = 0;
  const session = {
    get: async ({ sessionID }: AnyRecord) => ({ id: sessionID, parentID: SESSION_ID, model }),
    switchModel: async (request: AnyRecord) => { switches++; model = request.model; },
    synthetic: async () => { notices++; throw new Error("unexpected wake"); },
  };
  const observation = {
    active: async () => false,
    inbox: async () => false,
    receipt: async () => undefined,
    execution: async () => undefined,
  };
  const owners = new WeakMap<AbortSignal, string>();
  function call() {
    const signal = new AbortController().signal;
    owners.set(signal, SESSION_ID);
    return { signal };
  }
  const open = () => api.setupHandoff({ ...ctx, session }, {
    store, observation, resolveCaller: (context: { signal: AbortSignal }) => owners.get(context.signal),
  });
  const installed = await open();
  if (!handlers || !tool) fail("handoff installation missing a registration");
  const operationID = "pack-verify";
  const begun = await handlers.begin({
    operationID, childID: "ses_child", model: { providerID: "test", id: "after" },
  }, call());
  if (!begun.ok || begun.phase !== "ready") fail("packed handoff failed to prepare");
  const status = await tool.execute({ action: "status", operationID }, { ...call(), sessionID: SESSION_ID });
  if (!status.output?.ok || status.output.phase !== "ready") fail("packed tool cannot see RPC state");
  const denied = await handlers.status({ operationID }, { signal: new AbortController().signal });
  if (denied.ok || denied.reason !== "unauthorized") fail("packed handoff disclosed foreign state");
  const adopted = await handlers.commit({ operationID }, call());
  if (!adopted.ok || adopted.phase !== "adopted" || switches !== 1 || notices !== 0) {
    fail("packed idle handoff did not switch silently");
  }
  const stale = handlers.commit;
  await installed.dispose();
  if (handlers || tool || (await stale({ operationID }, call())).ok) fail("packed handoff disposal failed");
  const reopened = await open();
  const replay = await (handlers as AnyRecord | undefined)?.commit({ operationID }, call());
  if (!replay?.ok || replay.phase !== "adopted" || switches !== 1 || notices !== 0) {
    fail("packed handoff did not preserve the adoption across restart");
  }
  await reopened.dispose();
}

/**
 * Runs inside the temporary consumer subprocess. Loads the extracted pack
 * by package name and subpath (through its exports map), never by file path
 * and never in this parent process.
 */
async function loadCheckMode(): Promise<void> {
  const importByName = async (specifier: string): Promise<AnyRecord> =>
    (await import(specifier)) as AnyRecord;

  const rootSpec = "trophilot";
  const hostSpec = "trophilot/host";
  const slimSpec = "trophilot/slim";
  const quotaSpec = "trophilot/quota";
  const dcpSpec = "trophilot/dcp";

  const indexMod = await importByName(rootSpec);
  const plugin = indexMod["default"] as AnyRecord | undefined;
  if (!plugin || plugin.id !== "trophilot" || typeof plugin.setup !== "function") {
    fail("packed trophilot entry does not export the trophilot plugin definition");
  }
  if (indexMod["trophilotRpc"]?.id !== "trophilot.v1") {
    fail("packed trophilot entry lacks the control RPC definition");
  }

  const activeCallbacks = new Set<(input: any) => Promise<void>>();
  const calls: string[] = [];
  const registrations: string[] = [];
  let rejectHook = false;
  const syntheticCtx = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        calls.push("session.get");
        return { id: sessionID };
      },
      hook: async (name: string, callback: (input: any) => Promise<void>) => {
        registrations.push(name);
        if (rejectHook) throw new Error("synthetic registration failure");
        activeCallbacks.add(callback);
        let disposed = false;
        return {
          dispose: async () => {
            if (disposed) return;
            disposed = true;
            activeCallbacks.delete(callback);
          },
        };
      },
    },
    rpc: syntheticRpc(calls),
  };

  // Exercise the published default export, not just the source lifecycle helper.
  for (const phase of ["initial", "reload", "registration-failure"]) {
    rejectHook = phase === "registration-failure";
    registrations.length = 0;
    const cleanup = await plugin.setup(syntheticCtx);
    if (registrations.join(",") !== "prompt" || activeCallbacks.size !== (rejectHook ? 0 : 1)) {
      fail(`${phase}: unexpected prompt registration`);
    }
    const input = { sessionID: SESSION_ID, messageID: "msg_verify", prompt: { text: "verify prompt" }, delivery: "prompt" };
    const original = JSON.stringify(input);
    for (const callback of [...activeCallbacks]) await callback(input);
    if (JSON.stringify(input) !== original) fail(`${phase}: prompt mutated`);
    if (typeof cleanup === "function") await cleanup();
    if (activeCallbacks.size !== 0) fail(`${phase}: prompt hook not released`);
  }
  if (calls.length) fail("default plugin performed an unsolicited backend read");

  // The parent provides a version 2 config tree. A partial SDK fake above
  // cannot activate writes; this complete one must actually compose policy:
  // one automatic evaluation proves the critical team on the write receipt
  // and on an independent read, then a correlated status publishes that
  // policy and evidence through the registered handlers the window calls.
  rejectHook = false;
  const configuredCalls: string[] = [];
  const register = async () => ({ dispose: async () => {} });
  let controls: AnyRecord | undefined;
  const release = await plugin.setup({
    ...syntheticCtx,
    storage: { get: async () => undefined, set: async () => fail("unexpected persistence") },
    command: { transform: register },
    tool: { transform: register, hook: register },
    rpc: Object.assign(syntheticRpc(configuredCalls), {
      register: async (definition: unknown, handlers: AnyRecord) => {
        if (definition !== indexMod["trophilotRpc"]) fail("unexpected control RPC definition");
        controls = handlers;
        return register();
      },
    }),
  });
  for (const callback of activeCallbacks) await callback({ sessionID: SESSION_ID });
  const slim = "oh-my-opencode-slim.session-preset.v1";
  if (configuredCalls.join(",") !== `${slim}.read,${slim}.apply,${slim}.read`) {
    fail("configured packed setup did not apply and confirm exactly once");
  }

  if (Object.keys(controls ?? {}).sort().join(",") !== "applyOnce,auto,backupRestore,backupSnapshot,capabilities,dryRun,editorRead,handoffStart,history,indicator,launchOptions,launchPreset,modelCatalog,operationCancel,operationReconcile,operationStatus,orchestratorSave,panelSnapshot,presetApply,presetDelete,presetDuplicate,presetSave,preview,quickHandoff,rootApplyOnce,rootAuto,rulesSave,sessionPolicySet,sessionTree,settingsSave,status,turnEvents") {
    fail("packed control RPC did not register exactly its reviewed methods");
  }
  let status: AnyRecord | undefined;
  try {
    status = await controls?.["status"]({ sessionID: SESSION_ID, requestID: "pack-status" },
      { signal: new AbortController().signal });
  } finally {
    await release();
  }
  if (activeCallbacks.size !== 0) fail("configured packed setup did not release its prompt hook");
  if (configuredCalls.length !== 4 || configuredCalls[3] !== `${slim}.read`) {
    fail("correlated status did not read Slim once and write nothing");
  }
  const recent = status?.recent?.[0];
  if (status?.sessionID !== SESSION_ID || status.requestID !== "pack-status" || status.enabled !== true ||
      status.decision?.result !== "hold" || status.decision.reason !== "auto enabled" ||
      status.recent?.length !== 1 || recent?.result !== "applied" || recent?.reason !== "rule matched" ||
      recent?.preset !== "default" || status.policy?.version !== 2 || status.policy.fallback !== "default" ||
      status.policy.presets?.default?.slim !== "packed" ||
      status.policy.presets.default.roles?.deep?.model !== "zhipuai-coding-plan/glm-5.4" ||
      status.policy.presets.default.roles.deep.variant !== "max" ||
      status.evidence?.session !== "root" || status.evidence.model !== null ||
      status.evidence.slim?.status !== "bound" || status.evidence.slim.presetName !== "packed" ||
      status.evidence.roles?.length !== 1 || status.evidence.roles[0]?.role !== "deep" ||
      status.evidence.roles[0]?.status !== "match" || status.evidence.target?.preset !== "default" ||
      status.evidence.target.reason !== "rule matched" || status.evidence.hold !== null ||
      status.evidence.apply?.eligible !== true) {
    fail("correlated status did not publish the version 2 policy with proving evidence");
  }
  // The packed wire contracts accept exactly what the packed entry produced.
  indexMod["statusEvidenceSchema"].parse(status.evidence);
  indexMod["trophilotRpc"].methods.status.output.parse(status);

  const readBackend = indexMod["readBackendState"];
  if (typeof readBackend !== "function") fail("packed root lacks readBackendState()");
  const state = await readBackend(syntheticCtx, { sessionID: SESSION_ID });
  if (state?.ok !== true || state.session?.id !== SESSION_ID || state.slim?.ok !== true ||
      state.dcp?.status?.ok !== true || state.dcp?.snapshot?.ok !== true ||
      state.quota?.requested !== false || calls.includes("slkiser.opencode-quota.snapshot")) {
    fail("packed backend failed the default read without Quota");
  }
  const requested = await readBackend(syntheticCtx, { sessionID: SESSION_ID, quota: { nowMs: NOW_MS } });
  if (requested?.quota?.ok !== true ||
      calls.filter(key => key === "slkiser.opencode-quota.snapshot").length !== 1) {
    fail("packed backend did not perform exactly one explicit Quota read");
  }

  const policy = await importByName("trophilot/policy");
  if (policy.localInfo(new Date(0), "Asia/Shanghai").time !== "08:00" ||
      policy.quotaProviderIdForModelProvider("glm-coding-plan") !== "zhipu" ||
      policy.evaluateQuota(state.quota, "zhipu", NOW_MS, 40).status !== "unknown" ||
      policy.evaluateQuota(requested.quota, "glm-coding-plan", NOW_MS, 40).status !== "sufficient" ||
      policy.evaluateQuota(requested.quota, "glm-coding-plan", NOW_MS + 1, 40).status !== "unknown") {
    fail("packed policy failed clock, mapping or backend quota checks");
  }

  const { decideSchedule } = await importByName("trophilot/scheduling");
  const current = { providerID: "other", id: "base" };
  const fallback = { providerID: "glm-coding-plan", id: "next" };
  const preview = decideSchedule({
    kind: "primary", now: new Date(NOW_MS), timeZone: "UTC", quota: requested.quota,
    current, requestModel: current, catalog: [{ ...fallback, enabled: true, variants: [] }],
    rules: [], fallback,
  });
  if (!preview.wouldChange || preview.target?.providerID !== fallback.providerID ||
      preview.target?.id !== fallback.id || preview.requestOverride !== null) {
    fail("packed scheduler confused a cross-provider candidate with a request override");
  }

  const hostMod = await importByName(hostSpec);
  for (const name of ["createPromptLifecycle", "readSession", "switchModelExplicit"]) {
    if (typeof hostMod[name] !== "function") fail(`packed trophilot/host lacks ${name}()`);
  }
  const slimMod = await importByName(slimSpec);
  const quotaMod = await importByName(quotaSpec);
  const dcpMod = await importByName(dcpSpec);
  for (const name of ["readSlimPreset", "applySlimPreset", "applySlimPresetAndConfirm"]) {
    if (typeof slimMod[name] !== "function") fail(`packed trophilot/slim lacks ${name}()`);
  }
  if (typeof quotaMod["readQuotaSnapshot"] !== "function") fail("packed trophilot/quota lacks readQuotaSnapshot()");
  for (const name of ["readDcpStatus", "readDcpSnapshot"]) {
    if (typeof dcpMod[name] !== "function") fail(`packed trophilot/dcp lacks ${name}()`);
  }

  const ctx = { rpc: syntheticRpc() };
  const binding = await slimMod["applySlimPresetAndConfirm"](ctx, {
    sessionID: SESSION_ID, presetName: "next",
  });
  if (binding.ok !== true || binding.confirmed !== true || binding.observed?.presetName !== "next") {
    fail("packed Slim adapter failed synthetic readback");
  }
  const storage = await importByName("trophilot/trusted-file");
  for (const name of ["readTrustedFile", "writeTrustedFile", "restoreTrustedFile"]) {
    if (typeof storage[name] !== "function") fail(`packed trophilot/trusted-file lacks ${name}()`);
  }
  const target = { directory: mkdtempSync(path.join(tmpdir(), "storage-")), name: "state" };
  const created = await storage.writeTrustedFile({
    ...target, content: Uint8Array.of(42), expected: { kind: "absent" },
    handover: { previousWriterExited: true },
  });
  const snapshot = await storage.readTrustedFile(target);
  if (!created.ok || !created.written || !snapshot.ok || snapshot.content?.[0] !== 42) {
    fail("packed storage failed synthetic create and read");
  }
  await checkPackedHandoff(await importByName("trophilot/handoff"));
  const checks: Array<[string, any]> = [
    ["slim.read", await slimMod["readSlimPreset"](ctx, { sessionID: SESSION_ID })],
    ["quota.snapshot", await quotaMod["readQuotaSnapshot"](ctx, { sessionID: SESSION_ID, nowMs: NOW_MS })],
    ["dcp.status", await dcpMod["readDcpStatus"](ctx)],
    ["dcp.snapshot", await dcpMod["readDcpSnapshot"](ctx, { sessionID: SESSION_ID })],
  ];
  for (const [name, result] of checks) {
    if (!result || result.ok !== true) {
      fail(`synthetic ${name} against packed entry failed: ${JSON.stringify(result)}`);
    }
  }

  console.log("[verify:host] load-check PASS");
}

async function verifySyntheticPack(base: string): Promise<string> {
  const env = whitelistEnv(base);
  for (const dir of Object.values(env)) {
    if (dir === env.PATH) continue;
    mkdirSync(dir, { recursive: true });
  }

  const manifest = JSON.parse(
    readFileSync(path.join(projectRoot, "package.json"), "utf8"),
  ) as AnyRecord;
  if (typeof manifest["name"] !== "string" || typeof manifest["version"] !== "string") {
    fail("project package.json lacks a name/version for the exact pack filename");
  }
  const expectedPack = `${manifest["name"]}-${manifest["version"]}.tgz`;

  // Always pack freshly into the temporary destination; never reuse an
  // arbitrary pre-existing archive from the project directory.
  const packed = await run(
    process.execPath,
    ["pm", "pack", "--ignore-scripts", "--destination", base],
    env,
    projectRoot,
  );
  if (packed.code !== 0) {
    fail(`bun pm pack exited ${packed.code}: ${packed.stderr.trim() || packed.stdout.trim()}`);
  }
  const pack = path.join(base, expectedPack);
  if (!existsSync(pack)) {
    fail(`bun pm pack did not produce the exact expected archive ${expectedPack} in the temporary destination`);
  }

  const tar = "/usr/bin/tar";
  if (!existsSync(tar)) fail("/usr/bin/tar is required to inspect the pack archive");
  const listing = await run(tar, ["-tzf", pack], env, base);
  if (listing.code !== 0) fail(`tar listing failed (${listing.code}): ${listing.stderr.trim()}`);
  const entries = listing.stdout.split("\n").map((line) => line.trim()).filter(Boolean).sort();
  const expected = [...EXPECTED_ENTRIES].sort();
  if (JSON.stringify(entries) !== JSON.stringify(expected)) {
    fail(
      `pack contents differ from whitelist\nexpected: ${expected.join(", ")}\nactual: ${entries.join(", ") || "(empty)"}`,
    );
  }

  const extractDir = path.join(base, "extracted");
  mkdirSync(extractDir, { recursive: true });
  const extracted = await run(tar, ["-xzf", pack, "-C", extractDir], env, base);
  if (extracted.code !== 0) fail(`tar extraction failed (${extracted.code}): ${extracted.stderr.trim()}`);

  const packageDir = path.join(extractDir, "package");
  const packedManifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
  if (packedManifest.exports?.["./gui-experimental"] !== "./gui/plugin.toml") {
    fail("packed package does not expose the reviewed Rune manifest");
  }

  // The freshly packed files must match the backend build and direct GUI exactly.
  for (const rel of EXPECTED_PLUGIN_FILES) {
    const built = path.join(projectRoot, rel);
    if (!existsSync(built)) {
      fail(`plugin file missing (${rel}); check GUI sources and backend build`);
    }
    if (sha256(path.join(packageDir, rel)) !== sha256(built)) {
      fail(`pack checksum mismatch for ${rel}; packed plugin differs from local file`);
    }
  }

  // Temporary consumer: symlinks only, no auto-install. The packed entry
  // imports @opencode/plugin externally (the real host resolves it to its
  // own instance); for this synthetic load resolve it from the project's
  // installed dependencies. zod is bundled in dist.
  const pluginTarget = path.join(projectRoot, "node_modules", "@opencode", "plugin");
  if (!existsSync(pluginTarget)) {
    fail("project @opencode/plugin missing; run bun install --ignore-scripts first");
  }
  const packedModules = path.join(packageDir, "node_modules");
  mkdirSync(path.join(packedModules, "@opencode"), { recursive: true });
  symlinkSync(pluginTarget, path.join(packedModules, "@opencode", "plugin"), "dir");
  // Source types import these dependencies even though the JS bundles them.
  for (const name of ["zod", "jsonc-parser"]) {
    symlinkSync(path.join(projectRoot, "node_modules", name), path.join(packedModules, name), "dir");
  }

  const consumerDir = path.join(base, "consumer");
  const consumerModules = path.join(consumerDir, "node_modules");
  mkdirSync(path.join(consumerModules, "@types"), { recursive: true });
  // The storage and journal source types use node:fs, node:path and
  // node:crypto.
  symlinkSync(path.join(projectRoot, "node_modules", "@types", "node"), path.join(consumerModules, "@types", "node"), "dir");
  writeFileSync(
    path.join(consumerDir, "package.json"),
    `${JSON.stringify(
      { name: "trophilot-verify-consumer", version: "0.0.0", private: true, type: "module" },
      null,
      2,
    )}\n`,
  );
  symlinkSync(packageDir, path.join(consumerModules, "trophilot"), "dir");
  writeFileSync(path.join(consumerDir, "consumer.ts"), `
import plugin, { readBackendState, trophilotRpc, type ControlResult, type ReadBackendStateContext } from "trophilot";
import { readSession } from "trophilot/host";
import {
  createHandoffCoordinator, createHandoffHost, createHandoffJournal, installHandoff, handoffRpc,
  provisionHandoffStore, setupHandoff, type HandoffHost, type HandoffResult, type Journal,
} from "trophilot/handoff";
declare const journal: Journal;
declare const host: HandoffHost;
const coordinator = createHandoffCoordinator({ journal, host });
const state: HandoffResult = await coordinator.run({ action: "status", operationID: "verify" }, "ses_parent");
// @ts-expect-error A caller cannot supply ownership in the request.
await coordinator.run({ action: "status", operationID: "verify", ownerID: "ses_parent" }, undefined);
const factories: Function[] = [createHandoffHost, createHandoffJournal, installHandoff, provisionHandoffStore, setupHandoff];
import { readSlimPreset, applySlimPresetAndConfirm } from "trophilot/slim";
declare const consumer: Pick<ReadBackendStateContext, "rpc">;
const remote: HandoffResult = await consumer.rpc(handoffRpc).status({ operationID: "verify" });
import { readTrustedFile, writeTrustedFile, restoreTrustedFile } from "trophilot/trusted-file";
import { readDcpSnapshot } from "trophilot/dcp";
import { readQuotaSnapshot } from "trophilot/quota";
import { evaluateQuota, localInfo, quotaProviderIdForModelProvider } from "trophilot/policy";
import { decideSchedule, type ScheduleInput } from "trophilot/scheduling";
declare const ctx: ReadBackendStateContext;
const request = { sessionID: "ses_verify" };
const setup: Function = plugin.setup;
const controls: Promise<ControlResult> = ctx.rpc(trophilotRpc).status(request);
import { statusEvidenceSchema, type StatusEvidence } from "trophilot";
declare const evidence: StatusEvidence;
const republished: StatusEvidence = statusEvidenceSchema.parse(evidence);
const scoped: Promise<ControlResult> = ctx.rpc(trophilotRpc).status({ ...request, requestID: "verify" });
readSession(ctx.session, request.sessionID);
readSlimPreset(ctx, request);
const confirmed: boolean = (await applySlimPresetAndConfirm(ctx, { ...request, presetName: "verify" })).confirmed;
declare const directory: string;
const target = { directory, name: "state", handover: { previousWriterExited: true } } as const;
const created = await writeTrustedFile({ ...target, content: Uint8Array.of(42), expected: { kind: "absent" } });
const backup = await readTrustedFile({ directory, name: target.name, role: "backup" });
if (created.ok && backup.ok && backup.state === "present") {
  await restoreTrustedFile({ ...target, expected: { current: created.version, backup: backup.version } });
}
readDcpSnapshot(ctx, request);
const quota = await readQuotaSnapshot(ctx, request);
const provider: "zhipu" | null = quotaProviderIdForModelProvider("glm-coding-plan");
const minutes: number = localInfo(new Date(0), "UTC").minutesOfDay;
evaluateQuota(quota, "zhipu", 0, 40);
const result = await readBackendState(ctx, request);
if (result.ok) {
  const id: string = result.session.id;
  const input: ScheduleInput = {
    kind: "primary", now: new Date(0), timeZone: "UTC", quota: result.quota,
    current: null, requestModel: null, catalog: [], rules: [], fallback: null,
  };
  const preview = decideSchedule(input);
  const changed: boolean = preview.wouldChange;
  const status: "unknown" | "sufficient" | "insufficient" =
    evaluateQuota(result.quota, "zhipu", 0, 40).status;
}
// @ts-expect-error Quota cannot override the verified session.
readBackendState(ctx, { ...request, quota: { sessionID: "ses_other" } });
`);
  // `--types node` includes the linked @types/node explicitly. Without it the
  // result depended on where the temporary directory happened to lie: the
  // check passed only while that directory sat inside a project whose
  // ancestors supply @types/node, and failed elsewhere with missing
  // node:fs, node:path, node:crypto, Buffer and process types.
  const types = await run(process.execPath, [
    "check", "--strict", "--skipLibCheck", "--module", "ESNext",
    "--moduleResolution", "Bundler", "--target", "ES2022", "--lib", "ES2022,DOM",
    "--types", "node", "consumer.ts",
  ], env, consumerDir);
  if (types.code !== 0) fail(`consumer type-check failed: ${types.stdout}${types.stderr}`);
  copyFileSync(import.meta.path, path.join(consumerDir, "verify-host.ts"));

  // A version 2 policy whose default maps the synthetic Slim preset. The
  // packed entry rejects version 1, so nothing but this policy can apply.
  const configDir = path.join(base, "xdg-config", "trophilot");
  mkdirSync(configDir, { mode: 0o700 });
  writeFileSync(path.join(configDir, "trophilot.jsonc"), JSON.stringify({
    version: 2, auto: true,
    presets: { default: { slim: "packed", roles: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } } } },
    rules: [{ preset: "default", time: { timeZone: "UTC", start: 0, end: 1440 } }],
  }), { mode: 0o600 });

  const loaded = await run(
    process.execPath,
    ["run", path.join(consumerDir, "verify-host.ts"), "--load-check"],
    env,
    consumerDir,
  );
  if (loaded.code !== 0 || !loaded.stdout.includes("load-check PASS")) {
    fail(
      `consumer load-check exited ${loaded.code}: ${loaded.stderr.trim() || loaded.stdout.trim()}`,
    );
  }

  return expectedPack;
}

async function main(): Promise<void> {
  if (process.argv.includes("--load-check")) {
    await loadCheckMode();
    return;
  }

  const base = mkdtempSync(path.join(tmpdir(), "trophilot-verify-host-"));
  const packName = await verifySyntheticPack(base);
  console.log(
    `[verify:host] layer=synthetic-pack status=PASS pack=${packName} entries=${EXPECTED_ENTRIES.length} note=synthetic load only, not real-host compatibility`,
  );

  if (process.argv.includes("--pack-only")) {
    console.log("[verify:host] verify:pack complete; real-host layer not attempted");
    return;
  }

  console.error(
    "[verify:host] layer=real-host status=BLOCKED reasons=this script implements no live executor; real-host acceptance requires a separately reviewed and approved bounded plan with recovery and privacy controls; redirecting HOME/XDG/PATH and disabling updates/telemetry are environment hygiene only; real host, plugin peers and live environments were not started",
  );
  process.exit(2);
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
