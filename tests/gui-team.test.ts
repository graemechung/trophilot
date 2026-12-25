import { expect, test } from "bun:test";
import { validate } from "../gui/validate";

// The panel validator proves version 2 policies only. The replies here are
// built by hand on purpose: this file shows what the panel does with a team
// policy reply without importing the node-typed backend into its type project.
const sessionID = "ses_panel";
const requestID = "req-1";
const v2 = {
  version: 2, auto: false,
  presets: { default: { slim: "base", roles: { deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" } } } },
  maxAgeMs: 300000, rules: [], fallback: "default",
};
const v3 = {
  version: 3, auto: false, timeZone: "Asia/Shanghai",
  presets: {
    default: {
      slim: "default",
      roles: {
        deep: { model: "openai/gpt-6.3-astra", variant: "medium" },
        designer: { model: "openai/gpt-6.3-astra", variant: "medium" },
        fixer: { model: "openai/gpt-6.3-astra", variant: "low" },
      },
    },
    "opencode-go": {
      slim: "opencode-go",
      roles: {
        deep: { model: "opencode-go/muse-ember-1.1", variant: "max" },
        designer: { model: "opencode-go/deepseek-v4.1-flash-fast", variant: "max" },
        fixer: { model: "opencode-go/muse-ember-1.1", variant: "xhigh" },
      },
    },
    zhipu: {
      slim: "zhipu",
      roles: {
        deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
        designer: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
        fixer: { model: "zhipuai-coding-plan/glm-5.3-flash", variant: "max" },
      },
    },
  },
  maxAgeMs: 300000, rules: [], fallback: { type: "select", preset: "zhipu" },
};
// A decided version 2 status for an unbound root session: fallback to default.
const decided = {
  session: "root", model: null, slim: { status: "unbound" }, roles: null,
  target: { preset: "default", reason: "fallback", slim: "base" }, hold: null, apply: { eligible: true },
};
const reply = (output: unknown) => ({ ok: true, status: 200, json: { output } });
const refresh = (policy: unknown, evidence: unknown, recent: unknown[] = []) => reply({
  sessionID, requestID, enabled: false, decision: { at: 0, result: "hold", reason: "auto disabled" },
  recent, policy, evidence,
});
const refused = (response: unknown, action: "refresh" | "preview") =>
  expect(() => validate(response as never, action, sessionID, requestID)).toThrow();

test("a version 2 reply still validates: the panel keeps its version 2 contract", () => {
  expect(validate(refresh(v2, decided) as never, "refresh", sessionID, requestID)).toMatchObject({
    enabled: false, policy: { version: 2 }, evidence: { target: { preset: "default" } },
  });
});

test("a team policy leaves the panel unverified: the version 3 policy is refused", () => {
  refused(refresh(v3, decided), "refresh");
});

test("the team proof is refused inside a version 2 shaped reply", () => {
  refused(refresh(v2, { ...decided, team: { rule: null, unknown: [], authorized: true, task: "none" } }), "refresh");
});

test("team presets and team holds are refused inside a version 2 shaped reply", () => {
  refused(refresh(v2, { ...decided, target: { preset: "zhipu", reason: "rule matched", slim: "zhipu" } }), "refresh");
  refused(refresh(v2, { ...decided, target: { preset: "opencode-go", reason: "rule matched", slim: "opencode-go" } }), "refresh");
  for (const hold of ["earlier unknown", "condition unknown", "observed"]) {
    refused(refresh(v2, {
      session: "root", model: null, slim: { status: "unbound" }, roles: null, target: null, hold,
      apply: { eligible: false, reason: "no target" },
    }), "refresh");
  }
});

test("controls refuse team decisions", () => {
  const control = (decision: unknown, recent: unknown[] = []) =>
    reply({ sessionID, requestID, enabled: false, decision, recent });
  refused(control({ at: 0, result: "selected", reason: "rule matched", preset: "opencode-go" }), "preview");
  refused(control({ at: 0, result: "applied", reason: "fallback", preset: "zhipu" }), "preview");
  refused(control({ at: 0, result: "hold", reason: "earlier unknown" }), "preview");
  refused(control({ at: 0, result: "hold", reason: "observed" }), "preview");
  refused(control({ at: 0, result: "hold", reason: "auto disabled" },
    [{ at: 0, result: "unchanged", reason: "rule matched", preset: "opencode-go" }]), "preview");
});
