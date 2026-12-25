import type { Plugin, Rpc } from "@opencode/plugin";
import { z } from "zod";
import {
  controlSessionIDSchema,
  statusEvidenceSchema,
  teamStatusEvidenceSchema,
  type Control,
  type ControlResult,
  type RuntimeOptions,
  type RuntimeRequestOptions,
} from "./control-contract";
import { createPromptLifecycle } from "./host";
import { configSchema, teamConfigSchema, type Policy } from "./presets";
import { createRuntime } from "./runtime";
import { recoveryPending } from "./config-transaction";
import { phase6Methods } from "./phase6-contract";
import { createPhase6 } from "./phase6-rpc";

type Registration = Awaited<ReturnType<Plugin.Context["session"]["hook"]>>;

const controlSessionID = controlSessionIDSchema;
const requestID = z.string().min(1).max(64).regex(/^[a-zA-Z0-9-]+$/);
const session = z.strictObject({ sessionID: controlSessionID, requestID: requestID.optional() });
const auto = session.extend({ enabled: z.boolean() });
const decision = z.strictObject({
  at: z.number(),
  result: z.enum(["hold", "selected", "unchanged", "applied", "failed"]),
  reason: z.string(),
  preset: z.string().optional(),
});
const output = z.strictObject({
  enabled: z.boolean(),
  decision,
  recent: z.array(decision),
}) satisfies z.ZodType<ControlResult>;
const correlated = output.extend({ sessionID: controlSessionID, requestID });
const rpcOutput = z.union([output, correlated]);
// Only a correlated status reply carries policy and evidence. The method
// input gains no field for either: correlation alone opts in, and evidence is
// computed by the runtime only on that path. Each policy version pairs with
// its own evidence schema and never with the other's; "no policy" pairs only
// with a withheld version 2 report.
const statusOutput = z.union([
  output,
  correlated.extend({ policy: configSchema.nullable(), evidence: statusEvidenceSchema }),
  correlated.extend({ policy: teamConfigSchema, evidence: teamStatusEvidenceSchema }),
]);

/** Trusted host clients only: RPC supplies a target, not proof of caller identity. */
export const trophilotRpc = {
  id: "trophilot.v1",
  methods: {
    status: { input: session, output: statusOutput },
    preview: { input: session, output: rpcOutput },
    applyOnce: { input: session, output: rpcOutput },
    auto: { input: auto, output: rpcOutput },
    ...phase6Methods,
  },
  events: {},
} as const satisfies Rpc.PortableDefinition;

const toolName = "trophilot_control";
const readOnly = z.strictObject({ action: z.enum(["status", "preview"]) });

// Strict schema errors may repeat arbitrary caller-supplied property names.
function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  try {
    const parsed = schema.safeParse(input);
    if (parsed.success) return parsed.data;
  } catch {
    // Direct callers may also supply throwing accessors.
  }
  throw new Error("Invalid Trophilot input");
}

const commands = [
  ["trophilot-auto-on", { action: "auto", enabled: true }],
  ["trophilot-auto-off", { action: "auto", enabled: false }],
  ["trophilot-apply-once", { action: "apply-once" }],
] as const;

/** Injection is internal: host options and tool inputs cannot supply policy. */
export async function setupControls(
  ctx: Plugin.Context,
  load: () => Policy | undefined,
  options?: RuntimeOptions & import("./reconcile").Phase6Options,
) {
  // Session-only synthetic hosts must never even attempt a user config read.
  if (!ctx.storage) {
    const lifecycle = createPromptLifecycle(ctx.session);
    await lifecycle.attach();
    return () => lifecycle.dispose();
  }
  const required = [
    ctx.storage.get, ctx.storage.set, ctx.session?.get, ctx.session?.hook,
    ctx.rpc, ctx.rpc?.register, ctx.command?.transform, ctx.tool?.transform, ctx.tool?.hook,
  ];
  if (required.some((method) => typeof method !== "function")) {
    throw new Error("Incomplete Trophilot host context");
  }

  const policy = load();
  const registrations: Registration[] = [];
  let state: "installing" | "active" | "disposed" = "installing";
  const phase6 = createPhase6(ctx, policy, () => state === "active", options?.now, options);
  const runtime = createRuntime(ctx, policy, options, phase6.applied, options?.config ? async id => {
    const setting = await ctx.storage.get(`trophilot.policy.${id}`);
    if ((setting !== undefined && setting !== "inherit") || recoveryPending(options.config!.root) ||
        JSON.stringify(load()) !== JSON.stringify(policy))
      throw new Error("Trophilot configuration changed or session locked");
  } : undefined);
  async function cleanup() {
    if (state === "disposed") return;
    state = "disposed";
    phase6.dispose();
    runtime.dispose();
    for (const registration of registrations.reverse()) {
      try {
        await registration.dispose();
      } catch {
        // Keep releasing the other handles; any leaked callbacks are inert.
      }
    }
  }

  // Evidence is detached here and returned apart from the strict public
  // result, which stays exactly `ControlResult`: the model-facing tool, the
  // commands and uncorrelated callers never receive it.
  async function evaluate(
    id: string,
    request: Control,
    signal?: AbortSignal,
    options?: RuntimeRequestOptions,
  ) {
    if (state !== "active" || signal?.aborted || !controlSessionID.safeParse(id).success) {
      throw new Error("Trophilot control unavailable");
    }
    try {
      const { evidence, ...result } = await runtime.control(id, request, signal, options);
      return { result: output.parse(result), evidence };
    } catch {
      throw new Error("Trophilot control failed");
    }
  }

  async function control(id: string, request: Control, signal?: AbortSignal) {
    return (await evaluate(id, request, signal)).result;
  }

  async function activity(id: string, delegation = false) {
    if (state !== "active" || !controlSessionID.safeParse(id).success) return;
    try {
      await (delegation ? runtime.delegation(id) : runtime.activity(id));
      if (!delegation) await phase6.automatic(id, "prompt");
    } catch {
      // Scheduling failure must never block the original prompt or task.
    }
  }

  // Correlation is opt-in for trusted clients, not authentication or deduplication.
  // Never expand the model-facing tool output or disclose policy on a failed read.
  async function rpc(input: z.infer<typeof session>, request: Control, signal: AbortSignal) {
    const { sessionID, requestID } = input;
    if (options?.authorizeMutation && (request.action === "apply-once" || request.action === "auto")) {
      if (state !== "active" || signal.aborted) throw new Error("Trophilot control unavailable");
      let allowed;
      try {
        allowed = await options.authorizeMutation({
          method: request.action === "auto" ? "auto" : "applyOnce", sessionID, signal,
          requestID: requestID ?? crypto.randomUUID(), operationID: crypto.randomUUID(),
        });
      } catch { throw new Error("CALLER_UNVERIFIED"); }
      if (allowed !== true) throw new Error("UNAUTHORIZED");
    }
    const { result, evidence } = await evaluate(sessionID, request, signal, { evidence: Boolean(requestID) });
    if (!requestID) return result;
    const reply = { ...result, sessionID, requestID };
    if (request.action !== "status") return reply;
    const validStatus = policy
      ? ["auto enabled", "auto disabled", "setting pending"].includes(result.decision.reason)
      : result.decision.reason === "invalid configuration";
    if (state !== "active" || signal.aborted || result.decision.result !== "hold" || !validStatus) {
      throw new Error("Trophilot status unavailable");
    }
    try {
      // Validate and detach even for direct calls that skip SDK output parsing.
      // A missing or malformed report withholds the whole status. Each policy
      // version validates as itself, so neither can pass as the other.
      if (!policy) return { ...reply, policy: null, evidence: statusEvidenceSchema.parse(evidence) };
      return policy.version === 2
        ? { ...reply, policy: configSchema.parse(policy), evidence: statusEvidenceSchema.parse(evidence) }
        : { ...reply, policy: teamConfigSchema.parse(policy), evidence: teamStatusEvidenceSchema.parse(evidence) };
    } catch {
      throw new Error("Trophilot status unavailable");
    }
  }

  try {
    registrations.push(await ctx.rpc.register(trophilotRpc, {
      ...phase6.handlers,
      status: async (input, { signal }) =>
        rpc(parseInput(session, input), { action: "status" }, signal),
      preview: async (input, { signal }) =>
        rpc(parseInput(session, input), { action: "preview" }, signal),
      applyOnce: async (input, { signal }) =>
        rpc(parseInput(session, input), { action: "apply-once" }, signal),
      auto: async (input, { signal }) => {
        const parsed = parseInput(auto, input);
        return rpc(parsed, { action: "auto", enabled: parsed.enabled }, signal);
      },
    }));
    registrations.push(await ctx.tool.transform((editor) => {
      if (state === "disposed" || editor.get(toolName)) return;
      editor.add({
        name: toolName,
        description: "Inspect Trophilot status or preview a preset for this session without applying it.",
        input: readOnly,
        output,
        execute: async (input, { sessionID, signal }) => ({
          output: await control(sessionID, parseInput(readOnly, input), signal),
        }),
      });
    }));
    // CommandInvocation has a session but no response channel. Never parse
    // arguments from a prompt; each trusted host command has a fixed effect.
    registrations.push(await ctx.command.transform((editor) => {
      if (state === "disposed") return;
      for (const [name, request] of commands) {
        editor.add({
          name,
          execute: async ({ sessionID }) => {
            const { decision } = await control(sessionID, request);
            if (decision.result === "failed" || decision.result === "hold") {
              throw new Error("Trophilot command did not complete");
            }
          },
        });
      }
    }));
    // @opencode/plugin 2.6.6 SessionPrompt has no command discriminator.
    registrations.push(await ctx.session.hook("prompt", ({ sessionID }) => activity(sessionID)));
    registrations.push(await ctx.tool.hook("execute.before", (call) => {
      const { tool, sessionID } = call;
      if (state === "active" && typeof ctx.event?.subscribe === "function") phase6.activity.tool(call, true);
      if (tool === "task" || tool === "subagent") return activity(sessionID, true);
    }));
    if (typeof ctx.event?.subscribe === "function") {
      registrations.push(await ctx.tool.hook("execute.after", call => {
        if (state === "active") phase6.activity.tool(call, false);
      }));
      registrations.push(await ctx.session.hook("experimental.idle", ({ sessionID }) => {
        if (state === "active") phase6.activity.provisionalIdle(sessionID);
      }));
      registrations.push(await ctx.session.hook("experimental.step", async ({ sessionID }) => {
        if (state === "active") await phase6.step(sessionID).catch(() => {});
      }));
      phase6.activity.subscribe(ctx.event);
    }
    state = "active";
    return cleanup;
  } catch {
    await cleanup();
    throw new Error("Trophilot registration failed");
  }
}
