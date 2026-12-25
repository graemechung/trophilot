import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { setupControls, trophilotRpc } from "../src/controls";
import { phase6Methods, type Phase6RpcMethods } from "../src/phase6-contract";
import { configSchema, teamConfigSchema, type Policy } from "../src/presets";
import { createPhase6 } from "../src/phase6-rpc";
import { loadedPreset, type SlimPresetState } from "../src/slim";
import { editSlim, readSlimPresets } from "../src/slim-config";
import type { PresetDefinition } from "../src/phase6-contract";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Observation } from "../src/boundary";

const policy = configSchema.parse({
  version: 2, rules: [], presets: { default: { slim: "base", roles: {
    deep: { model: "zhipuai-coding-plan/glm-5.4", variant: "max" },
  } } },
});
const scope = { sessionID: "child", requestID: "req" };
const global = { requestID: "req" };
const call = { signal: new AbortController().signal };
test("Slim 3.0.9: hydrate inherited v3/v4 teams, verify runtime primaries, hold unobservable changes", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"trophilot-slim309-")));
  const path = join(root,"opencode","oh-my-opencode-slim.json"), target = join(root,"target");
  const names = ["default","zhipu","opencode-go"];
  const proofs = ["deep","designer","fixer"];
  const runtime = ["orchestrator","explorer","oracle",...proofs,"ultrabrain","desktop","coordinator"];
  const primary = (name:string) => ({id:`p/${name}`,variant:"fast"});
  const agents = (name:string) => Object.fromEntries(proofs.map(role =>
    [role,{model:[primary(name),{id:"p/spare"}],mcps:["docs"]}]));
  const base = { ...Object.fromEntries(runtime.map(role => [role,{model:[{id:"p/default"}]}])),
    ...agents("default"), observer:{model:"p/spare",mcps:[]} };
  const slim = {other:true,presets:{default:base,zhipu:{extends:"default",agents:agents("zhipu")},
    "opencode-go":{extends:"default",agents:agents("opencode-go")}}};
  const policy = teamConfigSchema.parse({version:3,timeZone:"Asia/Shanghai",rules:[],
    fallback:{type:"select",preset:"default"},presets:Object.fromEntries(names.map(slim =>
      [slim,{slim,roles:Object.fromEntries(proofs.map(role => [role,{model:`p/${slim}`,variant:"fast"}]))}]))});
  const team = {agentModels:Object.fromEntries(runtime.map(r=>[r,"p/default"])),
    agentVariants:Object.fromEntries(proofs.map(r=>[r,"fast"])),inheritance:{}};
  const read = async ({sessionID}:{sessionID:string}):Promise<SlimPresetState> =>
    ({sessionID,status:"bound",presetName:"default",affects:"future-children-only",team});
  let agent = "deep";
  const switched:string[] = [];
  const session = (id:string) => ({id,projectID:"p",time:{},location:{directory:root},
    ...(id === "child" ? {parentID:"root",agent} : {})});
  const db = new Map<string,unknown>();
  const ctx = {
    storage:{get:async (k:string)=>db.get(k),set:async (k:string,v:unknown)=>{db.set(k,v);}},
    rpc:()=>({read,apply:read}),
    session:{get:async ({sessionID}:{sessionID:string})=>session(sessionID),
      list:async ({parentID}:{parentID:string})=>({data:parentID==="root"?[session("child")]:[],cursor:{}})},
    model:{list:async ()=>({data:[...names,"spare"].map(id=>({providerID:"p",id,enabled:true,variants:[{id:"fast"}]}))})},
    provider:{list:async ()=>({data:[]})},
  } as unknown as Plugin.Context;
  const service = createPhase6(ctx,policy,()=>true,Date.now,{config:{root,allowedSymlinkRoots:[root]},
    boundary:{
      observe:async () => ({activity:"idle",tools:0,pending:0,generation:"g",model:null}),
      switchAtBoundary:async id => { switched.push(id); },
      continue:async () => {},
    }});
  const api = service.handlers as unknown as Handlers;
  const retry = (expected:unknown) => api.presetApply({...scope,expected,operationID:crypto.randomUUID(),
    name:"default",target:{kind:"root"}},call);
  async function verifyHeld() {
    const refreshed = await api.panelSnapshot(scope,call);
    expect(refreshed.data.summary.hold).toBe("SLIM_RELOAD_UNCONFIRMED");
    expect(refreshed.data.evaluation.authorized).toBeFalse();
    expect(await api.dryRun(scope,call)).toMatchObject({ok:true,data:{authorized:false,reason:"SLIM_RELOAD_UNCONFIRMED"}});
    expect(await retry(refreshed.revisions)).toMatchObject({ok:true,data:{reconciliation:"blocked",
      outcomes:[{reason:"SLIM_RELOAD_UNCONFIRMED"}]}});
    expect(switched).toEqual([]);
  }
  try {
    for (const dir of ["opencode","trophilot"]) fs.mkdirSync(join(root,dir));
    fs.writeFileSync(join(root,"trophilot","trophilot.jsonc"),JSON.stringify(policy));
    fs.writeFileSync(target,JSON.stringify(slim));
    fs.symlinkSync(target,path);
    service.activity.observe("child","idle");
    const panel = await api.panelSnapshot(scope,call);
    expect(panel).toMatchObject({ok:true,data:{summary:{hold:null},evaluation:{authorized:true}}});
    const presets:PresetDefinition[] = panel.data.editor.presets;
    for (const p of presets) {
      expect(Object.keys(p.roles).sort()).toEqual([...runtime,"observer"].sort());
      expect(p.roles.deep.models).toEqual([{providerID:"p",id:p.slim,variant:"fast"},{providerID:"p",id:"spare"}]);
    }
    const preset = presets.find(p=>p.name==="default")!;
    const peer = await read({sessionID:"root"});
    expect(loadedPreset(peer,{...preset,roles:{deep:preset.roles.deep}})).toBeTrue();
    delete team.agentModels.deep;
    expect(loadedPreset(peer,preset)).toBeFalse();
    team.agentModels.deep="p/default";
    team.agentVariants.oracle="unexpected";
    expect(loadedPreset(peer,preset)).toBeFalse();
    delete team.agentVariants.oracle;
    const derived = presets.find(p=>p.name==="zhipu")!;
    const changed = structuredClone(derived);
    changed.roles.deep.models.pop();
    const output = JSON.parse(editSlim(JSON.stringify(slim),derived,changed));
    expect(output.presets.zhipu).toEqual({extends:"default",agents:{...agents("zhipu"),
      deep:{model:[primary("zhipu")],mcps:["docs"]}}});
    expect(output.other).toBeTrue();
    expect(output.presets.default).toEqual(base);
    expect(JSON.stringify(output)).not.toContain('"models"');
    // A configured non-runtime role cannot authorize a child migration.
    agent = "observer";
    const omitted = await api.panelSnapshot(scope,call);
    expect(omitted.data.tree.nodes[1].roleProven).toBeFalse();
    expect(omitted.data.evaluation.plan[1]).toMatchObject({eligible:false,reason:"ROLE_UNPROVEN"});
    expect((await api.dryRun(scope,call)).data.plan[1]).toMatchObject({eligible:false,reason:"ROLE_UNPROVEN"});
    expect((await retry(omitted.revisions)).data.outcomes[1]).toMatchObject({result:"blocked",reason:"ROLE_UNPROVEN"});
    expect(switched).toEqual([]);
    agent = "deep";
    const fallback = structuredClone(preset);
    fallback.roles.deep.models[1].id="zhipu";
    const save = await api.presetSave({...scope,expected:panel.revisions,operationID:crypto.randomUUID(),preset:fallback},call);
    expect(save).toMatchObject({ok:true,data:{persistence:"committed",reconciliation:"blocked",
      outcomes:[{reason:"SLIM_RELOAD_UNCONFIRMED"}]}});
    await verifyHeld();
    expect(readSlimPresets(path,[root]).get("default")!.deep.models).toEqual(fallback.roles.deep.models);
    const v4 = await api.editorRead(global,call);
    expect(v4.data.diskVersion).toBe(4);
    expect(v4.data.presets).toContainEqual(derived);
    const saved = JSON.parse(fs.readFileSync(target,"utf8"));
    expect(saved.presets.default.deep).toEqual({model:[primary("default"),{id:"p/zhipu"}],mcps:["docs"]});
    expect(JSON.stringify(saved)).not.toContain('"models"');
    // Rewriting identical bytes changes the file revision, not the proof.
    fs.writeFileSync(target,JSON.stringify(saved));
    await verifyHeld();
    const update = structuredClone(fallback);
    update.roles.deep.models[0].id="opencode-go";
    const persist = async (preset:PresetDefinition, applyNow:boolean) => api.presetSave({...scope,
      expected:(await api.panelSnapshot(scope,call)).revisions,operationID:crypto.randomUUID(),preset,applyNow},call);
    expect((await persist(update,false)).data.persistence).toBe("committed");
    expect((await api.panelSnapshot(scope,call)).data.evaluation.authorized).toBeFalse();
    team.agentModels.deep="p/opencode-go";
    expect((await api.panelSnapshot(scope,call)).data.evaluation.authorized).toBeTrue();
    // A deleted runtime role still reported by Slim must survive refresh
    // and a brand new operation ID, even without the save's old mapping.
    delete update.roles.fixer;
    expect(await persist(update,true)).toMatchObject({ok:true,data:{persistence:"committed",
      reconciliation:"blocked",outcomes:[{reason:"SLIM_RELOAD_UNCONFIRMED"}]}});
    await verifyHeld();
    delete team.agentModels.fixer;
    delete team.agentVariants.fixer;
    expect((await api.panelSnapshot(scope,call)).data.evaluation.authorized).toBeTrue();
    team.agentModels.fixer="p/default";
    team.agentVariants.fixer="fast";
    expect((await api.panelSnapshot(scope,call)).data.summary.hold).toBe("EVIDENCE_MISMATCH");
    expect((await retry((await api.panelSnapshot(scope,call)).revisions)).data.reconciliation).toBe("blocked");
    expect(switched).toEqual([]);
    saved.presets.zhipu.agents.fixer.model[0].variant="slow";
    fs.writeFileSync(target,JSON.stringify(saved));
    for (const method of ["panelSnapshot","editorRead","dryRun"])
      expect(await api[method](scope,call)).toMatchObject({ok:false,error:{code:"EVIDENCE_MISMATCH"}});
  } finally { service.dispose(); fs.rmSync(root,{recursive:true}); }
});
for (const method of ["presetApply","presetSave"] as const) {
  test(`${method}: root lock committed during Slim pre-read prevents dispatch`, () => liveFixture(method));
}
test("isolated live-method adapter: child parity, mutations, launch, backup, handoff and reconciliation", () => liveFixture());
async function liveFixture(lockDuring?: "presetApply" | "presetSave") {
  // The intentionally uncertain continuation retains its process-wide fence.
  const child = crypto.randomUUID();
  const scope = {sessionID:child,requestID:"req"};
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(),"trophilot-rpc-")));
  const model = { providerID:"p",id:"m",variant:"fast" };
  const role = { model:"p/m",variant:"fast" };
  const roles = { deep:role,designer:role,fixer:role };
  const names = ["default","opencode-go","zhipu"];
  const config = teamConfigSchema.parse({ version:3, timeZone:"Asia/Shanghai", rules:[],
    presets:Object.fromEntries(names.map(slim => [slim,{ slim,roles }])),fallback:{type:"select",preset:"default"} });
  const db = new Map();
  const activities = new Map<string,Observation>(["root",child,"other"].map(id => [id,{
    activity:id === "other" ? "busy" : "idle", tools:0, pending:0, generation:"g", model:null,
  }]));
  const session = (id:string) => ({ id, time:{}, parentID:[child,"other"].includes(id) ? "root" : undefined,
    agent:"deep", projectID:"p", location:{ directory:dir }, model:activities.get(id)?.model ?? undefined });
  const effects: string[] = [];
  let stale = false;
  let pauseRead: (() => Promise<void>) | undefined;
  let pause: (() => Promise<void>) | undefined;
  const read = async ({ sessionID }: {sessionID:string}) => ({
    sessionID, status:"bound", presetName:"default", affects:"future-children-only",
    team:{ agentModels:{deep:stale ? "p/stale" : "p/m",designer:"p/m",fixer:"p/m"},
      agentVariants:{ deep:"fast",designer:"fast",fixer:"fast" }, inheritance:{} },
  });
  const ctx = {
    storage:{ get:async (k:string) => db.get(k),set:async (k:string,v:unknown) => { db.set(k,v); } },
    session:{ get:async ({sessionID}:{sessionID:string}) => session(sessionID),
      list:async ({parentID}:{parentID:string}) => ({data:parentID === "root" ? [child,"other"].map(session) : [],cursor:{}}),
      create:async () => { effects.push("create"); return session("launched"); } },
    rpc:() => ({
      read:async (args:{sessionID:string}) => { await pauseRead?.(); return read(args); },
      apply:async (args:{sessionID:string}) => { effects.push(`bind:${args.sessionID}`); return read(args); },
    }),
    model:{ list:async () => ({data:[{...model,enabled:true,variants:[{id:"fast"}]}]}) },
    provider:{list:async () => ({data:[]})},
  } as unknown as Plugin.Context;
  let authorized = true;
  const service = createPhase6(ctx,config,()=>true,Date.now,{
    config:{root:dir,allowedSymlinkRoots:[dir]},authorizeMutation:()=>authorized,
    boundary:{
      observe:async id => { await pause?.(); return {...activities.get(id)!}; },
      switchAtBoundary:async (id,target) => { effects.push(`switch:${id}`); activities.get(id)!.model=target; },
      continue:async id => { effects.push(`continue:${id}`); },
    },
  });
  const api = service.handlers as unknown as Handlers;
  async function run(name:string,fields:object={},success=true) {
    const expected = (await api.panelSnapshot(scope,call)).revisions;
    const input = {...scope,operationID:crypto.randomUUID(),expected,...fields};
    const reply = await api[name](input,call);
    if (success) expect({ name, error:reply.error }).toEqual({ name,error:undefined });
    return {input,reply};
  }
  try {
    fs.mkdirSync(join(dir,"trophilot"));
    fs.mkdirSync(join(dir,"opencode"));
    fs.writeFileSync(join(dir,"trophilot","trophilot.jsonc"),JSON.stringify(config));
    fs.writeFileSync(join(dir,"opencode","oh-my-opencode-slim.json"),JSON.stringify({presets:{default:roles}}));
    if (lockDuring) {
      const {data,revisions:expected} = await api.panelSnapshot(scope,call);
      const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      pauseRead = () => { pauseRead = undefined; entered.resolve(); return resume.promise; };
      const fields = lockDuring === "presetApply" ? {name:"default",target:{kind:"root"}} :
        {preset:data.editor.presets.find((p:{name:string}) => p.name === "default")}; // applyNow omitted
      const applying = api[lockDuring]({...scope,expected,operationID:crypto.randomUUID(),...fields},call);
      await entered.promise;
      try {
        // Refresh revisions: presetSave has already committed the dual edit.
        const locked = await run("sessionPolicySet",{sessionID:"root",policy:"locked"});
        expect(locked.reply.ok).toBeTrue();
        expect(db.get("trophilot.policy.root")).toBe("locked");
      } finally { resume.resolve(); }
      expect(await applying).toMatchObject({ok:true,data:{
        persistence:lockDuring === "presetSave" ? "committed" : "not-requested",
        reconciliation:"blocked",outcomes:[{result:"blocked",reason:"SESSION_LOCKED"}],
      }});
      expect(effects).toEqual([]);
      return;
    }
    expect((await api.capabilities(global,call)).data.launcher.available).toBeTrue();
    expect((await api.launchOptions(global,call)).data.canCreate).toBeTrue();
    authorized = false;
    expect((await run("rootAuto",{enabled:true},false)).reply.error.code).toBe("UNAUTHORIZED");
    authorized = true;
    const auto = await run("rootAuto",{enabled:true});
    expect(db.get("trophilot.v3.auto.root")).toBeTrue();
    expect((await api.rootAuto({ ...auto.input,requestID:"again" },call)).data).toEqual(auto.reply.data);
    expect((await run("quickHandoff",{model,sessionID:"root"},false)).reply.error.code).toBe("SCOPE_MISMATCH");
    expect((await api.rootAuto({...auto.input,enabled:false},call)).error.code).toBe("OPERATION_CONFLICT");
    await run("sessionPolicySet",{policy:"locked"});
    expect((await run("quickHandoff",{model})).reply.data.reason).toBe("SESSION_LOCKED");
    await run("sessionPolicySet",{policy:"inherit"});
    const editor = (await api.editorRead(global,call)).data;
    const preset = editor.presets.find((p:{name:string}) => p.name === "default");
    const save = await run("presetSave",{preset});
    expect(save.reply.data.reconciliation).toBe("pending");
    expect(effects).toEqual(["bind:root",`switch:${child}`]);
    const pending = save.reply.data.outcomes.find((o:{result:string})=>o.result==="pending");
    const panel = (await api.panelSnapshot(scope,call)).data;
    expect(panel.tree.nodes.some((n:{pendingOperationID:string}) => n.pendingOperationID === pending.operationID)).toBeTrue();
    const lookup = {...scope,operationID:pending.operationID};
    expect((await api.operationStatus(lookup,call)).data.phase).toBe("armed");
    await service.step("other");
    expect(effects.slice(-2)).toEqual(["switch:other","continue:other"]);
    expect((await api.operationReconcile(lookup,call)).data.phase).toBe("awaiting_execution");
    const active = await run("handoffStart",{target:{kind:"root"},model});
    expect(active.reply.data.phase).toBe("adopted");
    expect((await api.handoffStart(active.input,call)).data.phase).toBe("adopted");
    activities.get(child)!.activity="busy";
    const handoff = await run("quickHandoff",{model:{providerID:"p",id:"m"}});
    expect((await api.operationCancel({...scope,operationID:handoff.input.operationID},call)).data.phase).toBe("cancelled");
    await run("quickHandoff",{model:{providerID:"p",id:"m"}});
    const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    pause = () => { entered.resolve(); return resume.promise; };
    const step = service.step(child);
    await entered.promise;
    await run("sessionPolicySet",{policy:"locked"});
    pause = undefined;
    resume.resolve();
    const beforeLock = effects.length;
    expect(await step).toMatchObject({phase:"blocked",reason:"SESSION_LOCKED"});
    expect(effects.length).toBe(beforeLock);
    await run("sessionPolicySet",{policy:"inherit"});
    stale=true;
    const staleResult = await run("presetApply",{name:"default",target:{kind:"root"}});
    expect(staleResult.reply.data.outcomes[0].reason).toBe("SLIM_RELOAD_UNCONFIRMED");
    stale=false;
    await run("rootApplyOnce");
    await run("presetDuplicate",{sourceName:"default",newName:"additional"});
    await run("presetDelete",{name:"additional"});
    await run("rulesSave",{value:editor.team});
    const orchestrate = async (mode: string) => run("orchestratorSave",{value:{
      version:3,mode,enabled:true,rules:[],fallback:{providerID:"p",id:"m"},
    }});
    const before = effects.length;
    service.activity.observe("root","idle");
    await orchestrate("new-only");
    await service.automatic("root","idle");
    expect(effects.length).toBe(before);
    await orchestrate("idle-and-new");
    await service.automatic("root","idle");
    expect(effects.slice(before)).toEqual(["switch:root"]);
    activities.get("root")!.model=model;
    activities.get("root")!.activity="busy";
    service.activity.observe("root","busy");
    await service.automatic("root","prompt");
    expect((await api.panelSnapshot(scope,call)).data.activeOperations).toHaveLength(1);
    await orchestrate("active-handoff");
    await service.automatic("root","prompt");
    expect((await api.panelSnapshot(scope,call)).data.activeOperations).toHaveLength(2);
    await run("rootAuto",{enabled:false});
    expect((await service.step("root"))?.reason).toBe("AUTO_DISABLED");
    expect(effects.slice(before)).toEqual(["switch:root"]);
    await run("orchestratorSave",{value:{version:3,mode:"new-only",enabled:false,rules:[],fallback:null}});
    await run("settingsSave",{value:editor.settings});
    const launch = await run("launchPreset",{presetName:"default",mode:"locked"});
    expect(launch.reply.data.state).toBe("verified");
    expect(db.get("trophilot.policy.launched")).toBe("locked");
    const pendingContinue = await run("quickHandoff",{model:{providerID:"p",id:"m"}});
    expect(pendingContinue.reply.data.phase).toBe("armed");
    const observing = Promise.withResolvers<void>(), unlock = Promise.withResolvers<void>();
    let observations = 0;
    pause = async () => {
      if (++observations === 3) { observing.resolve(); await unlock.promise; }
    };
    const beforeContinue = effects.length;
    const continuing = service.step(child);
    await observing.promise;
    await run("sessionPolicySet",{policy:"locked"});
    unlock.resolve();
    expect(await continuing).toMatchObject({phase:"uncertain", reason:"SESSION_LOCKED"});
    expect(effects.slice(beforeContinue)).toEqual([`switch:${child}`]);
    const entries = (await api.backupSnapshot(global,call)).data.entries;
    await run("backupRestore",{backupID:entries.at(-1).id});
    expect((await api.editorRead(global,call)).data.diskVersion).toBe(3);
  } finally {
    service.dispose();
    fs.rmSync(dir,{recursive:true});
  }
}
type Handlers = Record<string, (input: unknown, options: typeof call) => Promise<any>>;
test("legacy mutations cannot bypass installed authorization; reads remain available", async () => {
  const {ctx,handlers,writes} = fixture();
  const methods: string[] = [];
  const close = await setupControls(ctx,()=>policy,{authorizeMutation: ({method}) => {
    methods.push(method);
    if (method === "applyOnce") throw Error("private");
    return false;
  }});
  try {
    await handlers.status(scope,call);
    await handlers.preview(scope,call);
    await expect(handlers.auto({...scope,enabled:true},call)).rejects.toThrow("UNAUTHORIZED");
    await expect(handlers.applyOnce(scope,call)).rejects.toThrow("CALLER_UNVERIFIED");
    expect(methods).toEqual(["auto","applyOnce"]);
    expect(writes).toEqual([]);
  } finally { await close(); }
});
function fixture(fail?: string, saved: Policy = policy) {
  const handlers: Handlers = {};
  const released: string[] = [];
  const reads: string[] = [];
  const writes: string[] = [];
  const snapshots: string[] = [];
  const registration = async (key: string) => {
    if (fail === key) throw Error("private");
    return { dispose: async () => { released.push(key); } };
  };
  const session = (id: string) => ({
    id, parentID: id === "child" ? "root" : undefined, time: {}, agent: "deep", projectID: "project",
    location: { directory: "/offline" }, title: "private",
  });
  const models = [
    { providerID: "p", id: "m", name: "Model", enabled: true, variants: [{ id: "fast" }] },
    { providerID: "p", id: "off", name: "Disabled", enabled: false, variants: [] },
    { providerID: "zhipuai-coding-plan", id: "glm-5.4", name: "GLM", enabled: true, variants: [{ id: "max" }] },
  ];
  const ctx = {
    event: { subscribe: async function* () {} },
    storage: { get: async (key: string) => { reads.push(key); return true; }, set: () => writes.push("storage") },
    session: {
      get: async ({ sessionID }: typeof scope) => session(sessionID),
      list: async ({ parentID }: { parentID: string }) => ({ data: parentID === "root" ? [session("child")] : [], cursor: {} }),
      hook: registration, switchModel: () => writes.push("switch"),
    },
    tool: { hook: registration, transform: () => registration("tool") },
    command: { transform: () => registration("command") },
    model: { list: async () => ({ data: models }) }, provider: { list: async () => ({ data: [] }) },
    rpc: Object.assign(() => ({
      snapshot: async ({ sessionID }: typeof scope) => { snapshots.push(sessionID); throw Error("offline"); },
      read: async ({ sessionID }: typeof scope) => ({
        sessionID, status: "bound", presetName: "base", affects: "future-children-only",
      }),
      apply: () => writes.push("apply"),
    }), { register: async (definition: unknown, methods: Handlers) => {
      expect(definition).toBe(trophilotRpc);
      Object.assign(handlers, methods);
      return registration("rpc");
    } }),
  } as unknown as Plugin.Context;
  return { ctx, handlers, reads, writes, released, snapshots, models, setup: () => setupControls(ctx, () => saved, { now: () => 1000 }) };
}
test("saved and rules-selected role chains require unique live models and supported variants", async () => {
  const { setup, handlers, models } = fixture();
  const dispose = await setup();
  const draft = { kind: "rules", value: { rules: [], fallback: { type: "select", preset: "default" } } };
  const enabled = models.pop()!;
  const disabled = { ...enabled, enabled: false };
  async function held(reason: string) {
    for (const input of [scope, { ...scope, draft }]) {
      const reply = await handlers.dryRun(input, call);
      expect(reply.data).toMatchObject({ targetPreset: "default", authorized: false, reason, wouldChange: false });
      for (const plan of reply.data.plan) expect(plan).toMatchObject({ eligible: false, action: "none" });
    }
    expect((await handlers.panelSnapshot(scope, call)).data.summary.hold).toBe(reason);
  }
  await held("MODEL_UNAVAILABLE");
  models.push({ ...enabled, variants: [] });
  await held("VARIANT_UNSUPPORTED");
  models.pop();
  for (const pair of [[disabled, enabled], [enabled, disabled]]) {
    models.push(...pair);
    expect((await handlers.modelCatalog({ ...global, limit: 1 }, call)).error.code).toBe("CATALOG_CHANGED");
    await held("MODEL_UNAVAILABLE");
    models.splice(-2);
  }
  await dispose();
});
test("all reads use the strict envelope, route child to root and never mutate", async () => {
  const { handlers, setup, reads, writes, snapshots } = fixture();
  const dispose = await setup();
  const inputs = {
    capabilities: global, editorRead: global, launchOptions: global, backupSnapshot: global, modelCatalog: global,
    panelSnapshot: scope, indicator: scope, sessionTree: scope, history: scope, turnEvents: { ...scope, messageIDs: [] },
    dryRun: { ...scope, draftID: "draft" },
  };
  for (const [name, input] of Object.entries(inputs)) {
    const reply = await handlers[name](input, call);
    expect(phase6Methods[name as keyof typeof inputs].output.parse(reply)).toMatchObject({ ...global, ok: true });
    expect(JSON.stringify(reply)).not.toContain("private");
    if (name === "panelSnapshot") expect(reply.data.summary).toMatchObject({
      rootSessionID: "root", currentSessionID: "child", auto: true,
      hold: "EVIDENCE_MISMATCH",
      current: { roleProven: false, binding: { status: "bound", presetName: "base" } },
    });
    if (name === "dryRun") expect(reply.data.draftID).toBe("draft");
  }
  expect(reads).toEqual(["trophilot.v1.auto.root", "trophilot.v1.auto.root"]);
  expect(snapshots).toEqual([]);
  expect(writes).toEqual([]);
  expect((await handlers.history(scope, call)).data.events).toEqual([]);
  expect((await handlers.sessionTree(scope, { signal: AbortSignal.abort() })).error.code).toBe("CANCELLED");
  await dispose();
  expect((await handlers.indicator(scope, call)).error.code).toBe("DISPOSED");
});
test("snapshot failure vetoes an earlier weekday winner; effective draft rules govern actual peer calls", async () => {
  const role = { model: "p/m", variant: "fast" };
  const saved = teamConfigSchema.parse({
    version: 3, timeZone: "Asia/Shanghai",
    presets: Object.fromEntries(["default", "zhipu", "opencode-go"].map(slim =>
      [slim, { slim, roles: { deep: role, designer: role, fixer: role } }])),
    rules: [
      { id: "first", enabled: true, when: { type: "weekday", id: "day", days: [4] },
        then: { type: "select", preset: "default" } },
      { id: "quota", enabled: true, when: { type: "remaining", id: "remaining",
        source: { provider: "openai", period: "week" }, op: "gt", value: 10 }, then: { type: "observe" } },
    ], fallback: { type: "select", preset: "zhipu" },
  });
  const { setup, handlers, snapshots } = fixture(undefined, saved);
  const dispose = await setup();
  const root = { ...scope, sessionID: "root" };
  expect((await handlers.preview(root, call)).decision).toMatchObject({ result: "hold", reason: "quota unavailable" });
  const panel = (await handlers.panelSnapshot(scope, call)).data;
  expect(panel.summary.health).toMatchObject({ rules: "held", quota: "unavailable" });
  for (const evaluation of [panel.evaluation, (await handlers.dryRun(scope, call)).data]) {
    expect(evaluation).toMatchObject({ winner: "first", authorized: false, reason: "QUOTA_UNAVAILABLE", wouldChange: false });
    for (const plan of evaluation.plan) expect(plan).toMatchObject({ action: "none", eligible: false });
  }
  expect(snapshots).toEqual(["root", "root", "root"]);
  const value = { rules: [saved.rules[0], { ...saved.rules[1], enabled: false }], fallback: saved.fallback };
  const reply = await handlers.dryRun({ ...scope, draft: { kind: "rules", value } }, call);
  expect(reply.data).toMatchObject({ authorized: true, winner: "first" });
  expect(snapshots).toHaveLength(3);
  await dispose();

  const legacy = fixture();
  const close = await legacy.setup();
  const draft = { kind: "rules", value: { rules: saved.rules, fallback: saved.fallback } };
  expect((await legacy.handlers.dryRun({ ...scope, draft }, call)).data.reason).toBe("QUOTA_UNAVAILABLE");
  expect((await legacy.handlers.indicator(scope, call)).data.health.quota).toBe("not-required");
  expect(legacy.snapshots).toEqual(["root"]);
  await close();
});
test("reject unsafe own keys before record parsing; verify every draft model and variant", async () => {
  const { setup, handlers, writes } = fixture();
  const dispose = await setup();
  const run = (roles: unknown) => handlers.dryRun({ ...scope, draft: {
    kind: "preset", preset: { name: "new", slim: "new", roles },
  } }, call);
  const model = { providerID: "p", id: "m", variant: "fast" };
  const deep = { models: [model] };
  for (const key of ["__proto__", "prototype", "constructor"]) {
    const roles = JSON.parse(`{"${key}":${JSON.stringify(deep)},"deep":${JSON.stringify(deep)}}`);
    expect((await run(roles)).error.code).toBe("INVALID_INPUT");
  }
  expect((await run({})).error.code).toBe("INVALID_INPUT");
  for (const [change, reason] of [
    [{ id: "missing" }, "MODEL_UNAVAILABLE"], [{ id: "off" }, "MODEL_UNAVAILABLE"],
    [{ variant: "slow" }, "VARIANT_UNSUPPORTED"],
  ] as const) {
    const ref = { ...model, ...change };
    const preset = await run({ deep: { models: [model, ref] } });
    const orchestrator = await handlers.dryRun({ ...scope, draft: { kind: "orchestrator", value: {
      version: 3, enabled: true, mode: "active-handoff", rules: [], fallback: ref,
    } } }, call);
    for (const reply of [preset, orchestrator]) {
      expect(reply.revisions.catalog).toBeString();
      expect(reply.data).toMatchObject({ authorized: false, reason, wouldChange: false });
      for (const plan of reply.data.plan) expect(plan).toMatchObject({ action: "none", eligible: false });
    }
  }
  expect((await run({ deep })).data.plan[0]).toMatchObject({ action: "bind", eligible: true });
  expect(writes).toEqual([]);
  await dispose();
});
test("root applies recorded before discovery correlate with current tree and panel keys", async () => {
  const phase = createPhase6(fixture().ctx, policy, () => true, () => 1000);
  phase.applied("root", "default", 500, "manual");
  const handlers = phase.handlers as unknown as Handlers;
  const panel = (await handlers.panelSnapshot(scope, call)).data;
  const history = (await handlers.history(scope, call)).data;
  expect(history.events[0].nodeKey).toBe(panel.tree.rootKey);
  expect(panel.recent[0].nodeKey).toBe(panel.tree.rootKey);
  phase.dispose();
});
test("without configured persistence all reserved methods reject without side effects", async () => {
  const { handlers, setup, reads, writes } = fixture();
  const dispose = await setup();
  const operationID = crypto.randomUUID();
  const operation = { ...scope, operationID };
  const { data, revisions } = await handlers.editorRead(global, call);
  const write = { ...operation, expected: revisions };
  const model = { providerID: "p", id: "m" };
  const inputs = {
    rootAuto: { ...write, enabled: true }, rootApplyOnce: write, sessionPolicySet: { ...write, policy: "locked" },
    presetSave: { ...write, preset: data.presets[0] }, presetDuplicate: { ...write, sourceName: "a", newName: "b" },
    presetDelete: { ...write, name: "a" }, presetApply: { ...write, name: "a", target: { kind: "root" } },
    rulesSave: { ...write, value: { rules: [], fallback: { type: "select", preset: "default" } } },
    orchestratorSave: { ...write, value: { version: 3, mode: "new-only", rules: [], fallback: model, enabled: true } },
    settingsSave: { ...write, value: data.settings }, launchPreset: { ...write, presetName: "a" },
    backupRestore: { ...write, backupID: "a" }, quickHandoff: { ...write, model },
    handoffStart: { ...write, model, target: { kind: "current" } },
    operationStatus: operation, operationCancel: operation, operationReconcile: operation,
  } satisfies Partial<{ [K in keyof Phase6RpcMethods]: Phase6RpcMethods[K]["input"] }>;
  for (const [name, input] of Object.entries(inputs)) {
    const reply = await handlers[name](input, call);
    expect(reply).toMatchObject({ ...scope, ok: false, error: { effect: "none", operationID, retryable: false } });
    expect(["HOST_UNSUPPORTED", "BOUNDARY_UNSUPPORTED"]).toContain(reply.error.code);
    expect((await handlers[name]({ ...input, operationID: "bad" }, call)).error.code).toBe("INVALID_INPUT");
  }
  expect(reads).toEqual([]);
  expect(writes).toEqual([]);
  await dispose();
});
test("partial registration unwinds in reverse, leaked RPC is inert", async () => {
  const host = fixture("experimental.idle");
  await expect(host.setup()).rejects.toThrow("Trophilot registration failed");
  expect(host.released).toEqual(["execute.after", "execute.before", "prompt", "command", "tool", "rpc"]);
  expect((await host.handlers.indicator(scope, call)).error.code).toBe("DISPOSED");
});
