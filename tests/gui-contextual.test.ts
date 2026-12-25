import { expect, test } from "bun:test";
import { fixture } from "./gui-home.test";
import { control } from "./gui-rules.test";
import { model, snapshot } from "./gui-contracts.test";
import { launcher } from "../gui/launcher";
import { footer } from "../gui/footer";
import type { LaunchResult } from "../gui/model";

test("completed message IDs batch only in their exact session and open recorded details", async () => {
  const requests: any[] = [];
  const { c, route } = fixture((_, input) => {
    requests.push(input);
    return { data: { events: [{ eventID: "event", messageID: "m1", at: 1, kind: "handoff", role: "deep",
      from: model, to: { ...model, variant: "low" }, preset: "recorded", reason: "UNCHANGED", confirmed: true }] } };
  });
  const specs: Record<string, any> = {};
  const register = (spec: any) => specs[spec.id] = spec;
  Object.assign(c.ctx, { AddSlot: register, AddDialog: register });
  footer(c, () => {});
  const slot = specs["routing-footer"];
  expect(slot.at).toBe("session.message.footer");
  const render = (messageId: string, completed = true, sessionId = "child") => slot.render({}, { messageId, completed, sessionId });
  expect(render("incomplete", false)).toBeNull();
  expect(render("m1", true, "root")).toBeNull();
  for (const id of ["m1", "m1", "m2"]) expect(render(id)).toBeNull();
  await Bun.sleep(60);
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ messageIDs: ["m1", "m2"], sessionID: "child" });
  expect(render("m1", false)).toBeNull();
  expect(render("m2")).toBeNull();
  control(render("m1"), "tp-turn-event").onPress();
  const dialog = specs["routing-event"];
  const detail = JSON.stringify(dialog.render());
  for (const text of ["handoff", "deep", "high", "low", "recorded", "Unchanged", "1970-01-01"]) expect(detail).toContain(text);
  route.sessionId = "root";
  c.route();
  expect(dialog.render()).toBeNull();
  expect(render("m1", true, "root")).toBeNull();
  c.dispose();
});

test("launcher requires empty local draft, capabilities, confirmation and verified creation before opening a tab", async () => {
  for (const state of ["created", "blocked", "unconfirmed", "verified"] as LaunchResult["state"][]) {
    const data = snapshot();
    const options = { canCreate: true, presets: [{ name: "base", slim: "base" }], reason: null };
    const launches: any[] = [], tabs: any[] = [];
    const { c, route, calls } = fixture((method, input) => {
      if (method === "launchOptions") return { data: options };
      if (method === "editorRead") return { data: data.editor };
      if (method === "capabilities") return { data: data.summary.capabilities };
      if (method === "backupSnapshot") return { data: { entries: [] } };
      launches.push(input);
      return { data: { operationID: input.operationID, state, sessionID: "new-root", reason: null } };
    });
    route.kind = "draft";
    Reflect.deleteProperty(route, "sessionId");
    c.route();
    let empty = true, confirm = false, posts = 0;
    let slot: any;
    const { Server, Dialog } = c.ctx.services;
    const rpc = Server.RpcAsync;
    Object.assign(Server, { RequestAsync: () => posts++,
      RpcAsync: async (...args: Parameters<typeof rpc>) => JSON.parse(JSON.stringify(await rpc(...args))) });
    Object.assign(Dialog, { ConfirmAsync: async () => confirm });
    Object.assign(c.ctx.services, { Composer: { Active: () => true, Directory: () => route.directory, IsEmpty: () => empty },
      Tabs: { Open: (spec: unknown) => tabs.push(spec) } });
    Object.assign(c.ctx, { AddSlot: (spec: any) => slot = spec });
    launcher(c, () => {});
    expect(slot.at).toBe("new-session.composer.after");
    const render = () => slot.render({}, route);
    expect(render()).toBeNull();
    await c.refresh();
    empty = false;
    expect(render()).toBeNull();
    empty = true;
    const caps = c.state.capabilities!;
    caps.launcher = { available: false, reason: "HOST_UNSUPPORTED" };
    expect(render()).toBeNull();
    caps.launcher = { available: true };
    c.state.launchOptions!.canCreate = false;
    expect(render()).toBeNull();
    c.state.launchOptions!.canCreate = true;
    const choose = control(render(), "tp-launcher").onChange;
    choose({ value: "base" });
    await Bun.sleep(0);
    expect(launches).toHaveLength(0);
    confirm = true;
    choose({ value: "base" });
    choose({ value: "base" });
    await Bun.sleep(0);
    expect(posts).toBe(0);
    expect(calls.filter((m) => m === "launchPreset")).toHaveLength(1);
    expect(Object.keys(launches[0]).sort()).toEqual(["expected", "operationID", "presetName", "requestID"]);
    expect(tabs).toEqual(state === "verified" ? [{ server: "local", sessionId: "new-root", focus: true }] : []);
    if (state === "unconfirmed") {
      c.patch({ capabilities: undefined, launchOptions: undefined });
      expect(JSON.stringify(render())).toContain("cannot verify a launch");
      control(render(), "tp-global-reconcile").onPress();
      await Bun.sleep(0);
      expect(calls.slice(-3)).toEqual(["editorRead", "backupSnapshot", "launchOptions"]);
      expect(c.state.uncertainMethod).toBe("launchPreset");
      expect(launches).toHaveLength(1);
      expect(tabs).toHaveLength(0);
    }
    c.dispose();
  }
});
