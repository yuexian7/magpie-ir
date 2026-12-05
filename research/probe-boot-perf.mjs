import { cpSync, mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const SRC = process.argv[2];
const CFG = process.argv[3];
const WORK = mkdtempSync(join(tmpdir(), "ir-boot-perf-"));
for (const f of ["host.js","routing-core.mjs","package.json",".ir-state.json",".ir-model-library.json",".ir-usage-index.json","routing.mjs"]) {
  try { cpSync(join(SRC,f), join(WORK,f)); } catch {}
}
for (const d of ["lib","page"]) cpSync(join(SRC,d), join(WORK,d), {recursive:true});

const pj = JSON.parse(readFileSync(join(CFG,"plugins.json"),"utf8"));
const mine = pj.plugins.find(p => p.options && p.options.irRefreshAt != null);
const options = mine.options;
const plugin = (await import(pathToFileURL(join(WORK,"host.js")).href)).default;
const logFile = join(WORK,".ir-log.txt");
const versionFile = join(WORK,"page","data-version.js");
const countRefresh = () => { try { return readFileSync(logFile,"utf8").split("\n").filter(l=>l.includes("] refresh ")).length; } catch { return 0; } };
const checkedOf = () => existsSync(versionFile) ? (readFileSync(versionFile,"utf8").match(/__IR_DATA_CHECKED__ = (\d+)/)||[])[1] : null;

async function runOnce(label, waitMs) {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const p = plugin({ directory: CFG }, options);
  await new Promise(r=>setTimeout(r, waitMs));
  const t1 = performance.now();
  const cpu1 = process.cpuUsage(cpu0);
  const c = countRefresh(), v = checkedOf();
  await p.dispose();
  const t2 = performance.now();
  return { label, elapsedMs: Math.round(t1-t0), cpuMs: Math.round((cpu1.user+cpu1.system)/1000), disposeMs: Math.round(t2-t1), refreshCount: c, versionChecked: v };
}

const a = await runOnce("cold", 2500);
const b = await runOnce("warm", 700);
console.log(JSON.stringify({cold:a, warm:b}, null, 2));
rmSync(WORK,{recursive:true,force:true});
