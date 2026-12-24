// usage 索引：增量、缓存、半行、截断重建。全部在临时目录里跑。
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUsageIndex, resetUsageIndexCache, RECENT_LIMIT } from "../lib/endurance.mjs";
import { quotaUsageCounters } from "../lib/quota-learning.mjs";

const WORK = mkdtempSync(join(tmpdir(), "ir-idx-"));
const USAGE = join(WORK, "usage.jsonl");
const IDX = join(WORK, "index.json");
const accountOf = () => "";
let pass = 0, fail = 0;
const eq = (n, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); ok ? pass++ : (fail++, console.log("FAIL", n, "got", JSON.stringify(g), "want", JSON.stringify(w))); };
const row = (p, m, t, n) => JSON.stringify({ provider: p, providerAccount: "", served: m, t, in: n, out: 0, cache_read: 0, cache_write: 0, ms: 1, ttft_ms: 1 }) + "\n";

let lines = "";
for (let i = 0; i < 100; i++) lines += row("p1", "m1", "2026-01-02T10:00:00Z", 10);
for (let i = 0; i < 50; i++) lines += row("p2", "m2", "2026-01-03T10:00:00Z", 20);
writeFileSync(USAGE, lines);

resetUsageIndexCache();
const ix1 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000 });
eq("p1 reqs", ix1.days["2026-01-02"]["p1||m1"].reqs, 100);
eq("p2 reqs", ix1.days["2026-01-03"]["p2||m2"].reqs, 50);
eq("offset = size", ix1.offset, Buffer.byteLength(lines));

const t0 = Date.now();
const ix2 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
const ms = Date.now() - t0;
eq("no new data returns same object", ix2 === ix1, true);
eq("no new data is fast", ms < 50, true);

appendFileSync(USAGE, row("p1", "m1", "2026-01-02T11:00:00Z", 10));
const ix3 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("incremental add", ix3.days["2026-01-02"]["p1||m1"].reqs, 101);

appendFileSync(USAGE, JSON.stringify({ provider: "p1", providerAccount: "", served: "m1", t: "2026-01-02T12:00:00Z", in: 10 }));
const ix4 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("partial line not counted", ix4.days["2026-01-02"]["p1||m1"].reqs, 101);
appendFileSync(USAGE, "\n");
const ix5 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("partial line counted after newline", ix5.days["2026-01-02"]["p1||m1"].reqs, 102);

writeFileSync(USAGE, row("p3", "m3", "2026-01-04T10:00:00Z", 5));
const ix6 = await readUsageIndex(IDX, USAGE, accountOf, { keepDays: 100000, forceSave: true });
eq("truncated file resets", ix6.days["2026-01-04"] && ix6.days["2026-01-04"]["p3||m3"].reqs, 1);
eq("truncated file clears old days", !!ix6.days["2026-01-02"], false);

// v1 indexes must rebuild: they lack tokens paired with real credits.
writeFileSync(USAGE, JSON.stringify({provider:"p",providerAccount:"",served:"m",t:"2026-01-04T10:00:00Z",in:100,credits:10})+"\n" + JSON.stringify({provider:"p",providerAccount:"",served:"m",t:"2026-01-04T11:00:00Z",in:10000})+"\n");
writeFileSync(IDX,JSON.stringify({offset:999999,days:{},all:{}}));
resetUsageIndexCache();
const ix7=await readUsageIndex(IDX,USAGE,accountOf,{keepDays:100000,forceSave:true});
eq("index schema upgraded",ix7.version,3);
eq("credit paired tokens",ix7.all["p||m"].creditIn,100);
eq("full tokens remain separate",ix7.all["p||m"].in,10100);
// Timestamp counters include requests at the quota read and subtract later ones.
const base=Date.parse("2026-02-01T00:00:00Z");
const times=[base+1000,base+3000,base+5000];
writeFileSync(USAGE,times.map((ms,i)=>JSON.stringify({provider:"p",providerAccount:"a",served:"B",t:new Date(ms).toISOString(),in:i===1?200:100,out:10,cache_read:5,cache_write:2})).join("\n")+"\n");
writeFileSync(IDX,"{}"); resetUsageIndexCache();
const ix8=await readUsageIndex(IDX,USAGE,accountOf,{keepDays:100000,forceSave:true});
eq("v3 recent rows",ix8.recent.length,3);
eq("at exact includes row",quotaUsageCounters(ix8,"p","a",base+1000).B,{reqs:1,in:100,out:10,cr:5,cw:2,last:base+1000});
eq("between excludes later",quotaUsageCounters(ix8,"p","a",base+2000).B,{reqs:1,in:100,out:10,cr:5,cw:2,last:base+1000});
eq("all reached",quotaUsageCounters(ix8,"p","a",base+5000).B,{reqs:3,in:400,out:30,cr:15,cw:6,last:base+5000});
eq("before first",quotaUsageCounters(ix8,"p","a",base+999).B,{reqs:0,in:0,out:0,cr:0,cw:0,last:0});
eq("missing at fails closed",quotaUsageCounters(ix8,"p","a"),null);
// Out-of-order append is subtracted by real timestamps, not insertion order.
appendFileSync(USAGE,JSON.stringify({provider:"p",providerAccount:"a",served:"B",t:new Date(base+2000).toISOString(),in:50,out:0,cache_read:0,cache_write:0})+"\n");
const ix9=await readUsageIndex(IDX,USAGE,accountOf,{keepDays:100000,forceSave:true});
eq("out of order as-of",quotaUsageCounters(ix9,"p","a",base+2000).B,{reqs:2,in:150,out:10,cr:5,cw:2,last:base+2000});
eq("out of order latest",quotaUsageCounters(ix9,"p","a",base+5000).B.reqs,4);
// A bounded tail rejects past times older than evicted rows; exact boundary works.
let bulk="";
for(let i=0;i<RECENT_LIMIT+1;i++) bulk+=JSON.stringify({provider:"p",providerAccount:"a",served:"B",t:new Date(base+i*10000).toISOString(),in:1,out:0,cache_read:0,cache_write:0})+"\n";
writeFileSync(USAGE,bulk); writeFileSync(IDX,"{}"); resetUsageIndexCache();
const ix10=await readUsageIndex(IDX,USAGE,accountOf,{keepDays:100000,forceSave:true});
eq("recent remains bounded",ix10.recent.length<=RECENT_LIMIT,true);
eq("eviction floor retained",Number.isFinite(ix10.recentFloor),true);
eq("older than floor unknown",quotaUsageCounters(ix10,"p","a",ix10.recentFloor-1),null);
eq("floor boundary exact",quotaUsageCounters(ix10,"p","a",ix10.recentFloor).B.reqs,1000);
eq("latest total exact",quotaUsageCounters(ix10,"p","a",base+RECENT_LIMIT*10000).B.reqs,RECENT_LIMIT+1);
rmSync(WORK, { recursive: true, force: true });
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
