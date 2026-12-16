// Independent offline tests: temporary configs only; no live accounts or network.
import assert from "node:assert/strict";
import {mkdtemp, writeFile, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {resolveFingerprintConcurrency as resolve} from "./lib/fp-concurrency.mjs";
const root = await mkdtemp(join(tmpdir(), "ir-fp-concurrency-"));
const configFile = join(root, "providers.json");
const pluginConfigFile = join(root, "plugin-providers.json");
const pinned = {ok:true, accountId:"a1", pin:"p/a1", user:"me@example.com", account:"My Account"};
const target = {providerId:"p", rounds:3, account:"DO_NOT_TRUST_SELECTION"};
let checks = 0;
async function check(name, provider, want, extra = {}) {
  const {plugins = [], ...options} = extra;
  const bytes = JSON.stringify({providers:[{id:"p", key:"sk-PRIVATE_SENTINEL", ...provider}]});
  await writeFile(configFile, bytes);
  const pluginBytes = JSON.stringify(plugins);
  await writeFile(pluginConfigFile, pluginBytes);
  const before = await readFile(configFile, "utf8");
  const got = await resolve({gateway:"https://must-not-be-requested.invalid", pinned, target, configFile, ...options});
  assert.equal(got, want, name);
  assert.equal(await readFile(configFile, "utf8"), before, "config must not change");
  assert.equal(await readFile(pluginConfigFile, "utf8"), pluginBytes, "plugin cache must not change");
  assert.equal(Number.isInteger(got) && got >= 1 && got <= 9, true);
  checks++;
}
const realFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error("No network allowed"); };
try {
  await check("unknown defaults to one", {}, 1);
  await check("provider fallback", {maxConcurrency:5}, 5);
  const plugin = {id:"p", spec:"offline-auth", authType:"oauth", accounts:[{id:"a1"}], maxConcurrency:4};
  await check("actual plugin cache array supplies default four", {}, 4, {plugins:[plugin]});
  await check("null user bound follows plugin default", {maxConcurrency:null}, 4, {plugins:[plugin]});
  await check("explicit provider bound wins over plugin", {maxConcurrency:2}, 2, {plugins:[plugin]});
  await check("explicit unlimited wins over plugin", {maxConcurrency:0}, 9, {plugins:[plugin]});
  await check("account bound wins over plugin", {accountConcurrency:{a1:2}}, 2, {plugins:[plugin]});
  await check("account four wins over plugin", {accountConcurrency:{a1:4}}, 4, {plugins:[{...plugin,maxConcurrency:1}]});
  await check("invalid explicit bound never falls back", {maxConcurrency:"4"}, 1, {plugins:[plugin]});
  await check("another plugin ignored", {}, 1, {plugins:[{...plugin,id:"other"}]});
  await check("duplicate plugin declarations fail closed", {}, 1, {plugins:[plugin,plugin]});
  await check("plugin cache object is not actual array", {}, 1, {plugins:{providers:[plugin]}});
  await check("plugin maxAccounts is not lane concurrency", {}, 1, {plugins:[{id:"p",maxAccounts:4}]});
  await check("plugin unlimited is bounded", {}, 9, {plugins:[{...plugin,maxConcurrency:0}]});
  await check("plugin four respects one-round cap", {}, 3, {plugins:[plugin],target:{...target,rounds:1}});
  for (const value of [null,"4",true,-1,2.5,{},[],1e30])
    await check("invalid plugin limit", {}, 1, {plugins:[{...plugin,maxConcurrency:value}]});
  await check("maxAccounts is not request concurrency", {maxAccounts:9}, 1);
  for (const ref of ["a1", "p/a1", "me@example.com", "My Account"]) {
    await check("exact pinned alias "+ref, {maxConcurrency:1, accountConcurrency:{[ref]:4}}, 4);
  }
  await check("normalized exact alias", {accountConcurrency:{" ME@EXAMPLE.COM ":3}}, 3);
  await check("pin-only suffix", {accountConcurrency:{a1:2}}, 2, {pinned:{ok:true,pin:"p/a1"}});
  await check("label-only metadata on pinned account", {accountConcurrency:{Label:3}}, 3, {pinned:{pin:"p/a1",label:"Label"}});
  await check("id-only metadata on pinned account", {accountConcurrency:{id2:2}}, 2, {pinned:{pin:"p/a1",id:"id2"}});
  await check("no substring account match", {maxConcurrency:2,accountConcurrency:{"me@example":8,"My":8,a:8}}, 2);
  await check("target selection does not override pin", {maxConcurrency:2,accountConcurrency:{DO_NOT_TRUST_SELECTION:9}}, 2);
  await check("another account ignored", {maxConcurrency:3,accountConcurrency:{a2:1}}, 3);
  await check("account override may exceed provider fallback", {maxConcurrency:2,accountConcurrency:{a1:5}}, 5);
  await check("account override may lower provider", {maxConcurrency:5,accountConcurrency:{a1:2}}, 2);
  await check("conflicting aliases choose smallest", {accountConcurrency:{a1:5,"me@example.com":2,"My Account":0}}, 2);
  await check("duplicate normalized alias choose smallest", {accountConcurrency:{a1:5,A1:2}}, 2);
  await check("provider unlimited bounded to nine", {maxConcurrency:0}, 9);
  await check("account unlimited overrides provider", {maxConcurrency:1,accountConcurrency:{a1:0}}, 9);
  await check("one-round cap", {maxConcurrency:0}, 3, {target:{...target,rounds:1}});
  await check("two-round cap", {accountConcurrency:{a1:1000}}, 6, {target:{...target,rounds:2}});
  await check("too many rounds cap", {maxConcurrency:1000}, 9, {target:{...target,rounds:1000}});
  for (const value of [null,"3",true,-1,2.5,{},[],1e30]) {
    await check("invalid provider limit", {maxConcurrency:value}, 1);
    await check("invalid matched override is safe", {maxConcurrency:9,accountConcurrency:{a1:value}}, 1);
  }
  for (const rounds of [undefined,0,-5,"invalid",null]) await check("unknown rounds cap", {maxConcurrency:0}, 3, {target:{...target,rounds}});
  await check("unmatched provider", {id:"other",maxConcurrency:9}, 1);
  await check("wrong provider pin", {maxConcurrency:9}, 1, {pinned:{pin:"other/a1"}});
  await check("absent pin", {maxConcurrency:9}, 1, {pinned:{accountId:"a1"}});
  await check("failed preflight", {maxConcurrency:9}, 1, {pinned:{...pinned,ok:false}});
  for (const bytes of ["{bad", "null", "{}", JSON.stringify({providers:[{id:"p",maxConcurrency:9},{id:"p",maxConcurrency:9}]})]) {
    await writeFile(configFile, bytes); assert.equal(await resolve({pinned,target,configFile}),1); checks++;
  }
  await writeFile(configFile, JSON.stringify({providers:[{id:"p"}]}));
  for (const bytes of ["{bad", "null", "{}"]) {
    await writeFile(pluginConfigFile, bytes); assert.equal(await resolve({pinned,target,configFile}),1); checks++;
  }
  await rm(pluginConfigFile); assert.equal(await resolve({pinned,target,configFile}),1); checks++;
  await rm(configFile); assert.equal(await resolve({pinned,target,configFile}),1); checks++;
  console.log("ok fingerprint concurrency: "+checks+" cases; pinned exact identity, account precedence, bounded 0, no writes/network/secrets");
} finally { globalThis.fetch = realFetch; await rm(root, {recursive:true, force:true}); }
