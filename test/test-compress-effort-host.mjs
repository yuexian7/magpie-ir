import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { isIRGroupId } from "../lib/group-policy.mjs";
import { renameIRGroup } from "../lib/group-id.mjs";

const host = readFileSync(new URL("../host.js", import.meta.url), "utf8");
const MARK = "IR 插件：上下文压缩模型（自动维护）";
const rows = [{ providerId: "p", models: [{ id: "m", apiId: "m" }] }];
function fixture(state = {}, groups = []) {
  const box = { state: structuredClone(state), text: JSON.stringify({ providers: [{ id: "keep" }], groups }), writes: 0, runs: 0, mutations: 0, failWrite: false, job: {} };
  const ctx = {
    num: Number, isIRGroupId, renameIRGroup, ROUTING_PREFIX: "plugin", DIR: "owned", DATA_DIR: "owned",
    groupEditBusy: false, groupModelsBusy: false, join: (...parts) => parts.join("/"),
    loadState: async () => structuredClone(box.state),
    updateJob: async (_key, job) => { box.job = { ...box.job, ...job }; },
    readFile: async () => box.text, readJSONFile: async () => [], liveModelRows: () => rows,
    normalizeModelRefs: refs => refs, mkdir: async () => {}, writeFile: async () => {},
    writeAtomic: async (_file, text) => { box.writes++; if (box.failWrite) throw new Error("disk failure"); box.text = text; },
    clearFileCache: () => {}, mutateState: async fn => { box.mutations++; fn(box.state); },
  };
  const start = host.indexOf("let compressBusy = false;");
  vm.runInNewContext(host.slice(start, host.indexOf("// ---------------------------------------------------------------- 插件", start)) + ";this.manage=manageCompressRule;this.normalize=normalizeCompressEffort", ctx);
  box.save = (token, effort, enabled = true) => ctx.manage({ configDir: "fixture", irCompressRule: { token, enabled, models: ["p/m"], ...(effort === undefined ? {} : { effort }) } }, async () => { box.runs++; });
  box.saved = () => {
    const publicGroups = JSON.parse(box.text).groups;
    const begin = host.indexOf("    compressSaved: {");
    const end = host.indexOf("    routingData,", begin);
    return vm.runInNewContext("({" + host.slice(begin, end) + "})", { st: box.state, data: { rows }, publicGroups, COMPRESS_MARK: MARK, normalizeCompressEffort: ctx.normalize, normalizeCompressRefs: refs => refs || [], deadCompressRefs: () => [] }).compressSaved;
  };
  return box;
}
const group = effort => ({ id: "ir-compress", name: "IR 压缩模型", note: MARK, hidden: false, disabled: false, context: 0, members: ["p/m"], placed: ["p/m"], match: [], routing: "plugin/ircompact", affinity: "off", rules: [], effort: "", ...(effort === undefined ? {} : { levels: [effort] }) });
const state = effort => ({ compressOn: true, compressGroup: "ir-compress", compressModels: ["p/m"], ...(effort === undefined ? {} : { compressEffort: effort }) });

const legacy = fixture(state(), [group()]);
assert.equal(legacy.saved().effort, "low", "old state reads low");
assert.equal(legacy.saved().group, false, "old group without native effort requires save");
await legacy.save(1);
assert.equal(legacy.state.compressEffort, "low");
assert.equal(JSON.parse(legacy.text).groups[0].levels[0], "low");
assert.equal(legacy.saved().group, true);
assert.equal(legacy.runs, 1);

for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
  const box = fixture();
  await box.save(1, effort);
  assert.equal(box.job.phase, "done");
  assert.deepEqual(Array.from(box.job.models), ["p/m"], "receipt reports actual saved models");
  assert.equal(box.job.effort, effort);
  assert.equal(box.state.compressEffort, effort);
  assert.equal(JSON.parse(box.text).groups[0].levels[0], effort, "native custom levels stores selected level");
  assert.equal(box.saved().effort, effort);
  assert.equal(box.saved().group, true);
  const native = JSON.parse(box.text).groups[0];
  assert.equal(native.context, 0);
  assert.equal(native.affinity, "off");
  assert.equal(native.effort, "");
  assert.deepEqual(native.levels, [effort]);
}
const drift = fixture(state("low"), [group("high")]);
assert.equal(drift.saved().group, false, "group drift is detected");
await drift.save(1, "low");
assert.equal(drift.writes, 1);
assert.equal(drift.runs, 1);
assert.equal(drift.saved().group, true);
const stateOnly = fixture(state("low"), [group("high")]);
await stateOnly.save(1, "high");
assert.equal(stateOnly.writes, 0, "matching native group does not rewrite providers");
assert.equal(stateOnly.runs, 1, "effort-only state change regenerates payload");
assert.equal(stateOnly.state.compressEffort, "high");
const unchanged = fixture(state("low"), [group("low")]);
await unchanged.save(1, "low");
assert.equal(unchanged.writes, 0);
assert.equal(unchanged.runs, 0);
await unchanged.save(1, "high");
assert.equal(unchanged.state.compressEffort, "low", "processed token is ignored");

for (const effort of ["auto", "", "LOW", "bogus", null, 1, {}, ["high"]]) {
  const box = fixture(state("low"), [group("low")]);
  const before = structuredClone(box.state);
  await box.save(2, effort);
  assert.equal(box.job.phase, "error");
  assert.match(box.job.error, /档位无效/);
  assert.deepEqual(box.state, before, "invalid level does not persist state or token");
  assert.equal(box.writes, 0);
  assert.equal(box.mutations, 0);
}
const failure = fixture(state("low"), [group("low")]);
const before = structuredClone(failure.state), beforeText = failure.text;
failure.failWrite = true;
await failure.save(2, "high");
assert.equal(failure.job.phase, "error");
assert.deepEqual(failure.state, before, "failed write does not persist effort or token");
assert.equal(failure.text, beforeText);
assert.equal(failure.mutations, 0);
failure.failWrite = false;
await failure.save(2, "high");
assert.equal(failure.state.compressEffort, "high", "failed token remains retryable");
assert.equal(failure.state.lastCompressToken, 2);
const disabled = fixture(state("low"), [group("low")]);
await disabled.save(1, "medium", false);
assert.equal(disabled.state.compressEffort, "medium", "disabled setting retains chosen level");
assert.equal(JSON.parse(disabled.text).groups.length, 0);
assert.equal(disabled.saved().effort, "medium");
const corrupt = fixture(state("bogus"));
const customized = group("low");Object.assign(customized,{context:272000,affinity:"strict",effort:"auto",levels:["low","high"],output:500,compact:100,accounts:["p/a"],speed:"priority",unlists:true,rules:[{target:"p/m"}]});
const migrated = fixture(state("low"), [customized]);
assert.equal(migrated.saved().group,false);await migrated.save(1,"high");
const native = JSON.parse(migrated.text).groups[0];
assert.equal(native.context,0);assert.equal(native.affinity,"off");assert.deepEqual(native.levels,["high"]);assert.equal(native.effort,"");assert.deepEqual(native.rules,[]);
for(const key of ["output","compact","accounts","speed","unlists"])assert.equal(Object.hasOwn(native,key),false,"其它设置恢复原生默认："+key);
assert.equal(corrupt.saved().effort, "low", "corrupt old state falls back safely");
console.log("compression effort host: legacy low, native effort levels, group/state drift, validation, write failure/retry and disable PASS");
