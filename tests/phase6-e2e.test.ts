import { expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setupControls, trophilotRpc } from "../src/controls";
import { teamConfigSchema } from "../src/presets";
import { readSlimConfig } from "../src/slim-config";
import { jsonDocument } from "../src/config-document";
import type { MethodName, ModelRef, OrchestratorConfig, PanelSnapshot, Evaluation, HistoryPage } from "../gui/model";

// Rune's ambient declarations replace @opencode/plugin with the window
// contract. Load its independently type-checked modules at runtime, keeping
// only the plain-data model in the server TypeScript project.
const rune = (module: string) => import(join(import.meta.dir,"..","gui",`${module}.ts`));
const { WindowController } = await rune("controller");
const { review } = await rune("apply");
const { validate } = await rune("validate");
const { validInput, validateReply } = await rune("contracts");

// Only the host services are synthetic. Both endpoints use their shipped
// handlers, validators and readback logic on detached JSON wire values.
test("Rune verifies real tree, editor, handoff and global RPCs across the JSON boundary", async () => {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "trophilot-wire-")));
  const slim = join(directory,"opencode","oh-my-opencode-slim.json");
  const role = { model:"p/a", variant:"fast" };
  const roles = { deep:role, designer:role, fixer:role };
  const policy = teamConfigSchema.parse({
    version:3,timeZone:"Asia/Shanghai",rules:[],fallback:{type:"select",preset:"default"},
    presets:Object.fromEntries(["default","opencode-go","zhipu"].map(slim => [slim,{slim,roles}])),
  });
  const ref = (id:string): ModelRef => ({ providerID:"p",id,variant:"fast" });
  const current = new Map(["root","running","idle"].map(id => [id,ref("a")]));
  const children = ["running","idle"];
  const session = (id:string) => ({
    id,projectID:"project",location:{directory},time:{},model:current.get(id),
    agent:children.includes(id) ? "deep" : "orchestrator",parentID:children.includes(id) ? "root" : undefined,
  });
  const bindings = new Map<string,string>();
  let stalePeer = false;
  let retainDeep = false;
  let applies = 0;
  let switches = 0;
  const read = async ({sessionID}:{sessionID:string}) => {
    const presetName = bindings.get(sessionID) ?? "default";
    const mapping: typeof roles = jsonDocument(readSlimConfig(slim,[directory]).text).presets[presetName];
    if (stalePeer) mapping.deep.model = "p/c";
    if (retainDeep && !mapping.deep) mapping.deep = {model:"p/b",variant:"fast"};
    return {sessionID,status:"bound",presetName,affects:"future-children-only",team:{
      agentModels:Object.fromEntries(Object.entries(mapping).map(([r,m]) => [r,m.model])),
      agentVariants:Object.fromEntries(Object.entries(mapping).map(([r,m]) => [r,m.variant])),inheritance:{},
    }};
  };
  const db = new Map<string,unknown>();
  const hooks = new Map<string,(input:object)=>Promise<void>>();
  const handlers = new Map<string,(input:unknown,call:{signal:AbortSignal})=>Promise<unknown>>();
  const registration = async () => ({dispose:async () => {}});
  const steered:string[] = [];
  let next = Promise.withResolvers<object | null>();
  let created = 0;
  async function emit(type:string,sessionID:string,extra:object={}) {
    next.resolve({type,id:`evt-${++created}`,created,data:{sessionID,...extra}});
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  const backend = {
    storage:{get:async (key:string)=>db.get(key),set:async (key:string,v:unknown)=>{db.set(key,structuredClone(v));}},
    model:{list:async ()=>({data:["a","b","c"].map(id=>({providerID:"p",id,enabled:true,variants:[{id:"fast"}]}))})},
    provider:{list:async ()=>({data:[{id:"p"}]})},
    command:{transform:registration},tool:{transform:registration,hook:registration},
    event:{subscribe:async function*() {
      while (true) {
        const event = await next.promise;
        if (!event) return;
        next = Promise.withResolvers<object | null>();
        yield event;
      }
    }},
    session:{
      hook:(name:string,fn:(input:object)=>Promise<void>)=>{ hooks.set(name,fn); return registration(); },
      get:async ({sessionID}:{sessionID:string})=>session(sessionID),
      list:async ({parentID}:{parentID:string})=>({data:parentID==="root"?children.map(session):[],cursor:{}}),
      create:async ()=>{ current.set("new-root",ref("a")); return session("new-root"); },
      switchModel:async ({sessionID,model}:{sessionID:string;model:ModelRef})=>{switches++;current.set(sessionID,model);},
      prompt:async ({sessionID,delivery}:{sessionID:string;delivery:string})=>{steered.push(`${sessionID}:${delivery}`);},
    },
    rpc:Object.assign(()=>({read,apply:async (args:{sessionID:string;presetName:string})=>{
      applies++;
      bindings.set(args.sessionID,args.presetName);
      return read(args);
    }}),{register:async (definition:unknown,methods:Record<string,ReturnType<typeof handlers.get>>)=>{
      expect(definition).toBe(trophilotRpc);
      for (const [name,method] of Object.entries(methods)) handlers.set(name,method!);
      return registration();
    }}),
  } as unknown as Plugin.Context;
  const route = {kind:"session",directory,server:"sidecar",sessionId:"root"};
  const call = {signal:new AbortController().signal};
  const wire = (v:unknown) => JSON.parse(JSON.stringify(v));
  const invalid:string[] = [];
  const calls:string[] = [];
  const ctx = {contract:"1.22",services:{
    App:{Route:()=>route},Sessions:{Routed:()=>({id:route.sessionId,directory,serverId:"local"})},
    System:{RandomId:()=>crypto.randomUUID()},Dialog:{Open(){},Close(){},IsOpen:()=>false},
    Server:{RpcAsync:async (id:string,method:MethodName,input:unknown)=>{
      try {
        if (id!==trophilotRpc.id || !validInput(method,input)) throw Error();
        const output = wire(await handlers.get(method)!(wire(input),call));
        const reply = validateReply(method,input,output);
        if (!reply.ok && !(method==="presetApply" && reply.error.code==="TREE_CHANGED" && reply.error.effect==="none"))
          throw Error(reply.error.code);
        calls.push(`${method}:${(input as {sessionID?:string}).sessionID ?? "global"}`);
        return {ok:true,status:200,json:{output}};
      } catch (e) { invalid.push(method); throw e; }
    }},
  }};
  const c = new WindowController(ctx,{});
  let dispose: (()=>Promise<void>) | undefined;
  try {
    for (const dir of ["opencode","trophilot"]) fs.mkdirSync(join(directory,dir));
    fs.writeFileSync(join(directory,"trophilot","trophilot.jsonc"),JSON.stringify(policy));
    const target = join(directory,"slim.json");
    fs.writeFileSync(target,JSON.stringify({presets:Object.fromEntries(Object.keys(policy.presets).map(k=>[k,roles]))}));
    fs.symlinkSync(target,slim);
    dispose = await setupControls(backend,()=>policy,{config:{root:directory,allowedSymlinkRoots:[directory]}});
    const status = await handlers.get("status")!({sessionID:"root",requestID:"legacy"},call);
    expect(validate(wire({ok:true,status:200,json:{output:status}}),"refresh","root","legacy").policy?.version).toBe(3);
    await emit("session.idle","root");
    await emit("session.idle","idle");
    await emit("session.execution.started","running");
    bindings.set("idle","zhipu");
    const root: PanelSnapshot = await c.read("panelSnapshot",{});
    expect(root?.tree.nodes).toHaveLength(3);
    expect(root?.tree.nodes.every(n=>n.binding.status==="bound")).toBeTrue();
    expect(root.tree.nodes.find(n=>!n.root && n.activity==="idle")?.binding.presetName).toBe("zhipu");
    bindings.delete("idle");
    expect(await c.read("indicator",{})).toEqual(root!.summary);
    route.sessionId = "running";
    c.route();
    const child: PanelSnapshot = await c.read("panelSnapshot",{});
    expect(child?.tree.rootKey).toBe(root!.tree.rootKey);
    expect(child?.summary.current).toMatchObject({root:false,roleProven:true,activity:"busy"});
    expect(await c.read("indicator",{})).toEqual(child!.summary);
    expect(await c.write("rootAuto",{enabled:true})).toBeDefined();
    expect(c.state.summary?.auto).toBeTrue();
    expect(await c.write("rootAuto",{enabled:false})).toBeDefined();
    for (const mode of ["locked","inherit"] as const) {
      expect(await c.write("sessionPolicySet",{policy:mode})).toBeDefined();
      expect(c.state.summary?.sessionPolicy).toBe(mode);
    }
    const preset = structuredClone(child.editor!.presets.find(p=>p.name==="default")!);
    preset.roles.deep.models = [ref("b")];
    const draft = {kind:"preset",preset,previousName:preset.name} as const;
    c.draft(draft);
    stalePeer = true;
    await c.refresh();
    expect(await c.preview(draft)).toMatchObject({authorized:false,reason:"EVIDENCE_MISMATCH",wouldChange:false});
    stalePeer = false;
    await c.refresh();
    await review(c,draft,"save");
    const evaluation: Evaluation = c.state.evaluation;
    expect(evaluation.plan.map(n=>n.action)).toEqual(["bind","handoff","switch-idle"]);
    expect(c.canConfirm(c.state.review!)).toBeTrue();
    // An armed operation is not proof of adoption. The controller must
    // retain the write until the real step and matching execution arrive.
    const before = c.state.revisions.tree;
    await c.write("presetSave",{preset,previousName:preset.name});
    const receipt = c.state.uncertain!;
    expect(receipt).toBeString();
    expect(current.get("idle")).toEqual(ref("b"));
    const op = c.state.snapshot!.activeOperations[0];
    expect((await c.read("operationStatus",{operationID:op.operationID}))?.phase).toBe("armed");
    await hooks.get("experimental.step")!({sessionID:"running"});
    expect(steered).toEqual(["running:steer"]);
    await emit("session.step.started","running",{agent:"deep",assistantMessageID:"msg",model:ref("b")});
    await c.reconcile(receipt);
    expect(c.state.uncertain).toBeUndefined();
    expect(c.state.mutation?.persistence).toBe("committed");
    const saved: PanelSnapshot = c.state.snapshot;
    expect(c.state.revisions.tree).not.toBe(before);
    expect(saved.tree.nodes.map(n=>n.nodeKey)).toEqual(child.tree.nodes.map(n=>n.nodeKey));
    expect(saved.tree.nodes.filter(n=>!n.root).every(n=>n.model?.id==="b" && n.binding.presetName==="default")).toBeTrue();
    c.close();
    await emit("session.execution.succeeded","running");
    await emit("session.idle","running");
    current.set("idle",ref("a"));
    await c.refresh();
    await review(c,{kind:"preset",preset},"apply");
    expect(c.canConfirm(c.state.review!)).toBeTrue();
    expect(await c.write("presetApply",{name:preset.name,target:{kind:"root"}})).toMatchObject({reconciliation:"complete"});
    expect(current.get("idle")).toEqual(ref("b"));
    c.close();
    current.set("running",ref("a"));
    await c.refresh();
    const quick = await c.write("quickHandoff",{model:ref("b")});
    expect(quick?.phase).toBe("adopted");
    expect((await c.read("operationStatus",{operationID:quick!.operationID}))?.switchVerified).toBeTrue();
    const history: HistoryPage = await c.read("history",{});
    expect(history.events.some(e=>e.result==="confirmed")).toBeTrue();
    expect((await c.read("turnEvents",{messageIDs:["msg"]}))?.events[0].confirmed).toBeTrue();
    const team = {...c.state.editor!.team!,fallback:{type:"select",preset:"zhipu"} as const};
    expect((await c.preview({kind:"rules",value:team}))?.targetPreset).toBe("zhipu");
    expect(await c.write("rulesSave",{value:team})).toBeDefined();
    const orchestrator:OrchestratorConfig={version:3,enabled:true,mode:"active-handoff",fallback:ref("c"),rules:[]};
    expect((await c.preview({kind:"orchestrator",value:orchestrator}))?.targetModel).toEqual(ref("c"));
    expect(await c.write("orchestratorSave",{value:orchestrator})).toBeDefined();
    const settings = {...c.state.editor!.settings,handoffCompression:true};
    expect(await c.write("settingsSave",{value:settings})).toBeDefined();
    const global = c.global();
    await global.refresh();
    expect(await c.globalSettingsSave({...settings,historyEnabled:false})).toBeDefined();
    const backups = await c.globalBackupSnapshot();
    expect(await c.globalBackupRestore(backups!.entries[0].id)).toMatchObject({persistence:"committed"});
    expect(global.state.editor?.settings.historyEnabled).toBeTrue();
    expect((await global.read("launchOptions",{}))?.canCreate).toBeTrue();
    expect(await global.write("launchPreset",{presetName:"default"})).toMatchObject({state:"verified",sessionID:"new-root"});

    // A sibling's lock must be visible even when reviewing from the root.
    route.sessionId = "idle";
    c.route();
    await c.refresh();
    expect(await c.write("sessionPolicySet",{policy:"locked"})).toBeDefined();
    current.set("idle",ref("a"));
    current.set("running",ref("a"));
    route.sessionId = "root";
    c.route();
    await c.refresh();
    await review(c,{kind:"preset",preset},"apply");
    expect(c.state.evaluation.plan[2]).toMatchObject({action:"none",eligible:false,reason:"SESSION_LOCKED"});
    expect(c.state.evaluation.plan[1].action).toBe("switch-idle");
    const partial = await c.write("presetApply",{name:"default",target:{kind:"root"}});
    expect(partial.outcomes[2]).toMatchObject({result:"blocked",reason:"SESSION_LOCKED"});
    expect(current.get("idle")).toEqual(ref("a"));
    expect(current.get("running")).toEqual(ref("b"));
    c.close();
    route.sessionId = "idle";
    c.route();
    await c.refresh();
    expect(await c.write("sessionPolicySet",{policy:"inherit"})).toBeDefined();
    current.set("idle",ref("b"));
    route.sessionId = "root";
    c.route();
    await c.refresh();

    // No primary changed. Removing fixer alone must still require a bind.
    const reduced = structuredClone(preset);
    delete reduced.roles.fixer;
    const removal = {kind:"preset",preset:reduced,previousName:"default"} as const;
    c.draft(removal);
    stalePeer = true;
    await c.refresh();
    expect(await c.preview(removal)).toMatchObject({authorized:false,reason:"EVIDENCE_MISMATCH"});
    stalePeer = false;
    await c.refresh();
    await review(c,removal,"save");
    expect(c.state.evaluation.plan.map((p:Evaluation["plan"][number])=>p.action)).toEqual(["bind","none","none"]);
    const removed = await c.write("presetSave",{preset:reduced,previousName:"default"});
    expect(removed.persistence).toBe("committed");
    expect(removed.outcomes[0].result).toBe("applied");
    expect(jsonDocument(readSlimConfig(slim,[directory]).text).presets.default.fixer).toBeUndefined();
    c.close();

    // A destination that defines deep cannot retroactively prove that
    // children of a preset lacking deep were launched in that role.
    const withoutDeep = structuredClone(reduced);
    delete withoutDeep.roles.deep;
    const dropDeep = {...removal,preset:withoutDeep};
    c.draft(dropDeep);
    await review(c,dropDeep,"save");
    retainDeep = true;
    const staleRemoval = await c.write("presetSave",{preset:withoutDeep,previousName:"default"});
    expect(staleRemoval.persistence).toBe("committed");
    expect(staleRemoval.outcomes[0]).toMatchObject({result:"blocked",reason:"SLIM_RELOAD_UNCONFIRMED"});
    retainDeep = false;
    c.close();
    await c.refresh();
    const destination = child.editor!.presets.find(p=>p.name==="zhipu")!;
    await review(c,{kind:"preset",preset:destination},"apply");
    const unproven: Evaluation = c.state.evaluation;
    expect(unproven.plan[0].action).toBe("bind");
    for (const node of unproven.plan.slice(1))
      expect(node).toMatchObject({eligible:false,action:"none",reason:"ROLE_UNPROVEN"});
    const beforeDrift = {applies,switches};
    for (const drift of ["name","roles"]) {
      if (drift === "name") bindings.set("root","opencode-go");
      else retainDeep = true;
      expect(await c.write("presetApply",{name:"zhipu",target:{kind:"root"}})).toBeUndefined();
      expect(c.state.error).toBe("TREE_CHANGED");
      expect(c.state.uncertain).toBeUndefined();
      expect({applies,switches}).toEqual(beforeDrift);
      bindings.set("root","default");
      retainDeep = false;
      c.close();
      await c.refresh();
      await review(c,{kind:"preset",preset:destination},"apply");
    }
    const held = await c.write("presetApply",{name:"zhipu",target:{kind:"root"}});
    expect(held.reconciliation).toBe("partial");
    for (const node of held.outcomes.slice(1))
      expect(node).toMatchObject({result:"blocked",reason:"ROLE_UNPROVEN",operationID:null});
    expect(children.map(id=>current.get(id))).toEqual([ref("b"),ref("b")]);
    expect(c.state.uncertain).toBeUndefined();
    expect(calls).toContain("settingsSave:global");
    expect(calls).toContain("settingsSave:running");
    expect(invalid).toEqual([]);
    expect(c.state.error ?? global.state.error).toBeUndefined();
    expect(fs.readlinkSync(slim)).toBe(target);
  } finally {
    c.dispose();
    await dispose?.();
    next.resolve(null);
    fs.rmSync(directory,{recursive:true});
  }
});
