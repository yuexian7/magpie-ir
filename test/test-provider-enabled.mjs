import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { isProviderEnabled, liveModelRows, registeredProviderCatalog } from "../lib/model-refs.mjs";
import { collect } from "../lib/endurance.mjs";
const old = { id: "vendor-plugin", models: ["m"] };
const modern = { id: "vendor", off: true, noModels: true };
const meta = id => ({ id, name: id, models: [{ id: "m", rate: 1 }], accounts: [{ accountId: "a" }] });
const config = { providers: [old, modern], groups: [] };
const rows = (cfg, catalog) => collect({ providersJson: cfg, pluginProviders: catalog, quota: { "vendor-plugin/a": { quota: { balance: "100 credits" } } }, quotaHistory: {}, creditsDaily: {}, settings: {}, ix: { days: {}, all: { "vendor-plugin|a|m": { reqs: 20 } } } }).rows;
assert.equal(isProviderEnabled(old, config, [meta("vendor")]), false);
assert.deepEqual(rows(config, [meta("vendor")]), []);
assert.deepEqual(liveModelRows(config, [meta("vendor")]), []);
assert.equal(isProviderEnabled(old, { providers: [old] }, [meta("vendor")]), false, "catalog registration alone proves stale alias");
assert.equal(isProviderEnabled(old, config, []), false, "modern config still blocks synthesis when catalog is empty");
assert.equal(isProviderEnabled(old, config, [meta("vendor-plugin"), meta("vendor")]), true, "exact legacy registration stays independent");
assert.equal(rows(config, [meta("vendor-plugin"), meta("vendor")])[0].providerId, old.id);
assert.equal(isProviderEnabled(old, { providers: [old] }, []), true, "unknown standalone configured provider is preserved");
assert.equal(isProviderEnabled({id:"api",models:["m"]}, config, []), true, "API providers do not require plugin catalog");
for (const field of ["off", "hidden", "noModels"]) assert.equal(isProviderEnabled({...old,[field]:true},config,[meta(old.id)]), false);
assert.equal(isProviderEnabled({ id: "other-plugin", models: ["m"] }, config, [meta("vendor")]), true, "no family/name guesses");
assert.equal(isProviderEnabled({...old,chat:"https://custom.invalid/v1"},config,[meta("vendor")]),true,"custom API is not a stale plugin alias");
const cached = [{...meta("vendor"),spec:"auth-plugin"}];
for (const plugins of [{plugins:[]},{plugins:[{spec:"auth-plugin",off:true}]}]) {
  const registered=registeredProviderCatalog(cached,plugins);
  assert.equal(isProviderEnabled({id:"vendor",models:["m"]},config,registered),false,"disabled/missing plugin cannot use cached metadata");
  assert.deepEqual(rows({providers:[{id:"vendor",models:["m"]}]},registered),[]);
}
assert.equal(isProviderEnabled({id:"vendor"},config,registeredProviderCatalog(cached,{plugins:[{spec:"auth-plugin"}]})),true);
const work = mkdtempSync(join(tmpdir(), "ir-enabled-")), cfg = join(work, "cfg");
mkdirSync(cfg); let plugin;
try {
  for (const file of ["host.js", "routing-core.mjs", "package.json"]) cpSync(file, join(work, file));
  for (const dir of ["lib", "page"]) cpSync(dir, join(work, dir), { recursive: true });
  for (const file of ["data.js", "data-version.js"]) rmSync(join(work, "page", file), { force: true });
  const write = (file, value) => writeFileSync(join(cfg,file), JSON.stringify(value));
  for (const file of ["quotas.json", "quota-history.json", "credits-daily.json", "settings.json"]) write(file, {});
  writeFileSync(join(cfg,"usage.jsonl"), "");
  const options = { disableModelLibrary: true, manualPollMs: 100000, quotaPollMs: 100000, schemes: [], settings: {} };
  write("plugins.json", {plugins:[{spec:work,options}]});
  const factory = (await import(pathToFileURL(join(work,"host.js")).href)).default;
  const payload = () => { const s = readFileSync(join(work,"page/data.js"),"utf8"), marker="window.__IR_DATA__ = "; return JSON.parse(s.slice(s.indexOf(marker)+marker.length).trim().slice(0,-1)); };
  const wait = async predicate => { const until=Date.now()+12000; while(Date.now()<until) { try { if(predicate())return; } catch {} await new Promise(r=>setTimeout(r,30)); } throw Error("host refresh timeout"); };
  const settled = async () => {
    await wait(()=>{ const state=JSON.parse(readFileSync(join(work,".ir-state.json"),"utf8")); return state.providerSig===payload().providerSig && /__IR_DATA_OK__ = true/.test(readFileSync(join(work,"page/data-version.js"),"utf8")); });
    // Host queues group sync after publishing; wait for that finite work before cleanup.
    await new Promise(r=>setTimeout(r,150));
  };
  // First boot: an exact registered legacy plugin is valid.
  write("providers.json", config); write("plugin-providers.json", [meta(old.id),meta(modern.id)]);
  plugin=factory({directory:cfg},options);
  await wait(()=>existsSync(join(work,"page/data-version.js"))&&payload().rows.some(r=>r.providerId===old.id));
  await settled(); await plugin.dispose(); plugin=null;
  // Registration moves to modern ID while the stale config retains models. Fresh
  // boot cache must invalidate, and metadata synthesis must not recreate the alias.
  write("plugin-providers.json", [meta(modern.id)]);
  plugin=factory({directory:cfg},options);
  await wait(()=>payload().rows.length===0&&!readFileSync(join(work,"routing.mjs"),"utf8").includes("vendor-plugin|m"));
  assert.deepEqual(liveModelRows(config,[meta(modern.id)]),[]);
  assert.equal(readFileSync(join(work,"routing.mjs"),"utf8").includes("vendor-plugin|m"),false);
  assert.deepEqual(JSON.parse(readFileSync(join(cfg,"providers.json"),"utf8")),config,"refresh must not alter user config");
  await settled(); await plugin.dispose(); plugin=null;
  // Re-enable the modern provider: only its real ID appears, never the stale one.
  write("providers.json", {providers:[old,{id:modern.id,models:["m"]}],groups:[]});
  plugin=factory({directory:cfg},options);
  await wait(()=>payload().rows.length===1&&payload().rows[0].providerId===modern.id);
  await settled(); await plugin.dispose(); plugin=null;
  // Only plugins.json changes; the provider catalog cache remains byte-identical.
  write("plugin-providers.json", cached);
  write("plugins.json", {plugins:[{spec:work,options},{spec:"auth-plugin"}]});
  plugin=factory({directory:cfg},options);
  await wait(()=>payload().rows.length===1);
  await settled(); await plugin.dispose(); plugin=null;
  write("plugins.json", {plugins:[{spec:work,options},{spec:"auth-plugin",off:true}]});
  plugin=factory({directory:cfg},options);
  await wait(()=>payload().rows.length===0);
  assert.deepEqual(JSON.parse(readFileSync(join(cfg,"plugin-providers.json"),"utf8")),cached);
  await settled();
  console.log("provider enabled: stale aliases, exact registrations, synthesis, boot invalidation and re-enable PASS");
} finally { if(plugin)await plugin.dispose(); rmSync(work,{recursive:true,force:true}); }
