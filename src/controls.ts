import type { Plugin, Rpc } from "@opencode/plugin";
import { z } from "zod";
import type { Control, ControlResult, RuntimeOptions } from "./control-contract";
import { createPromptLifecycle, sessionIDSchema } from "./host";
import type { PresetConfig } from "./presets";
import { createRuntime } from "./runtime";

type Registration = Awaited<ReturnType<Plugin.Context["session"]["hook"]>>;

const controlSessionID = sessionIDSchema.max(256);
const session = z.strictObject({ sessionID: controlSessionID });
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

/** Trusted host clients only: RPC supplies a target, not proof of caller identity. */
export const trophilotRpc = {
  id: "trophilot.v1",
  methods: {
    status: { input: session, output },
    preview: { input: session, output },
    applyOnce: { input: session, output },
    auto: { input: auto, output },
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
  load: () => PresetConfig | undefined,
  options?: RuntimeOptions,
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

  const runtime = createRuntime(ctx, load(), options);
  const registrations: Registration[] = [];
  let state: "installing" | "active" | "disposed" = "installing";
  async function cleanup() {
    if (state === "disposed") return;
    state = "disposed";
    runtime.dispose();
    for (const registration of registrations.reverse()) {
      try {
        await registration.dispose();
      } catch {
        // Keep releasing the other handles; any leaked callbacks are inert.
      }
    }
  }

  async function control(id: string, request: Control, signal?: AbortSignal) {
    if (state !== "active" || signal?.aborted || !controlSessionID.safeParse(id).success) {
      throw new Error("Trophilot control unavailable");
    }
    try {
      return output.parse(await runtime.control(id, request, signal));
    } catch {
      throw new Error("Trophilot control failed");
    }
  }

  async function activity(id: string) {
    if (state !== "active" || !controlSessionID.safeParse(id).success) return;
    try {
      await runtime.activity(id);
    } catch {
      // Scheduling failure must never block the original prompt or task.
    }
  }

  try {
    registrations.push(await ctx.rpc.register(trophilotRpc, {
      status: async (input, { signal }) =>
        control(parseInput(session, input).sessionID, { action: "status" }, signal),
      preview: async (input, { signal }) =>
        control(parseInput(session, input).sessionID, { action: "preview" }, signal),
      applyOnce: async (input, { signal }) =>
        control(parseInput(session, input).sessionID, { action: "apply-once" }, signal),
      auto: async (input, { signal }) => {
        const { sessionID, enabled } = parseInput(auto, input);
        return control(sessionID, { action: "auto", enabled }, signal);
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
    registrations.push(await ctx.tool.hook("execute.before", ({ tool, sessionID }) => {
      if (tool === "task" || tool === "subagent") return activity(sessionID);
    }));
    state = "active";
    return cleanup;
  } catch {
    await cleanup();
    throw new Error("Trophilot registration failed");
  }
}
