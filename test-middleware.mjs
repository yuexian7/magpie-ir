import { strategies } from "./routing.mjs";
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
