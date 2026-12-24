// Exercise what a first install generates; never import a previous live cache.
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { auditTree, auditSource } from '../lib/middleware-audit.mjs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root=dirname(dirname(fileURLToPath(import.meta.url))), work=mkdtempSync(join(tmpdir(),'ir-middleware-'));
const cfg=join(work,'cfg');mkdirSync(cfg);mkdirSync(join(work,'page'));
for(const name of ['host.js','package.json','routing-core.mjs','lib'])cpSync(join(root,name),join(work,name),{recursive:true});
const ids=['workbuddy','trae-cn','modelscope-cn'],members=ids.map(id=>id+'/sample');
const options={disableModelLibrary:true,schemes:[{id:'builtin-endurance',builtin:true,enabled:true,name:'Smart',steps:[]},{id:'sample',enabled:true,name:'fixture-route',steps:[{main:'order'}]}]};
writeFileSync(join(cfg,'providers.json'),JSON.stringify({providers:ids.map(id=>({id,models:['sample']})),groups:[{id:'x',routing:'order',members,placed:members}]}));
writeFileSync(join(cfg,'plugins.json'),JSON.stringify({plugins:[{spec:work,options}]}));
const app=(await import(pathToFileURL(join(work,'host.js')))).default({directory:cfg},options);
let strategies;
try {
  const deadline=Date.now()+8000;
  while(!existsSync(join(work,'page','data-version.js')) && Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
  const problems = await auditTree({root:work, entry:join(work,'routing.mjs'), readFile:file=>readFile(file,'utf8')});
  assert.deepEqual(problems, [], 'generated middleware must load in the moejs sandbox');
  assert.ok(auditSource('import {readFile} from "node:fs/promises";').length);
  assert.ok(auditSource('import {x} from "./lib/avoid-journal.mjs";').length === 0);
  const data = 'const DATA = ' + JSON.stringify({keywords:['fetch(', 'process.env', 'example: import "node:fs"']}) + ';';
  assert.deepEqual(auditSource(data), []);
  assert.ok(auditSource(data + '\nfetch("x");').length);
  const badGraph = await auditTree({root:work,entry:join(work,'routing.mjs'),source:'import "./lib/avoid-journal.mjs";',readFile:f=>readFile(f,'utf8')});
  assert.ok(badGraph.some(reason => reason.includes('node:fs/promises')), 'reject transitive Node imports');
  ({strategies}=await import(pathToFileURL(join(work,'routing.mjs'))));
  if(typeof strategies.smart!=='function'||typeof strategies['fixture-route']!=='function')throw new Error('generated strategies are incomplete');
} finally {await app.dispose();}
const names = Object.keys(strategies);
console.log("strategies:", names.length, names);
let bad = 0;
for (const [n, f] of Object.entries(strategies)) {
  if (typeof f !== "function") { console.log("NOT FN", n); bad++; continue; }
  // 用真实池子里的 key 做一次排列校验
  const seats = [{ key: "workbuddy" }, { key: "trae-cn" }, { key: "modelscope-cn" }];
  const out = f("group/x", seats);
  const ok = Array.isArray(out) && out.length === 3 && out.slice().sort((a,b)=>a-b).join() === "0,1,2";
  if (!ok) { console.log("BAD ORDER", n, out); bad++; }
}
// 每个启用的方案名都必须是 magpie 允许的 ASCII
for (const n of names) if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(n)) { console.log("BAD NAME", n); bad++; }
console.log(bad ? "FAILURES: " + bad : "all strategies valid");
process.exit(bad ? 1 : 0);
