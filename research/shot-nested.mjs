// 拍「识图」这个嵌套路由组的预览：确认子组里的模型被铺平并标出「经由 <子组名>」。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dir = process.cwd();
const CHROME = process.env.IR_CHROME || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const src = path.join(dir, "research", "ui-preview-interaction", "index.html");
const outDir = path.join(dir, "research", "test-logs");
const w = 1600, h = 920;
const profile = path.join(dir, "research", "ce-nest");
fs.rmSync(profile, { recursive: true, force: true });

const steps = [
  // 1) 切到「路由规则」
  'var tab=document.querySelector(\'#tabs [data-tab="rules"]\');if(tab)tab.click();',
  // 2) 点第一个方案卡片上的「预览路由顺序」
  'var btn=document.querySelector(\'[data-act="preview"]\');if(!btn)return;btn.click();',
  // 3) 找一个含子组模型的组并点开
  'var items=document.querySelectorAll("#rpList [data-rp]");',
  'for(var i=0;i<items.length;i++){var id=items[i].getAttribute("data-rp");',
  'var g=(window.__IR_DATA__.routePreview||[]).filter(function(x){return x.id===id;})[0];',
  'if(g&&g.models.some(function(m){return m.via;})){items[i].click();break;}}',
];
const inject = '<script>window.addEventListener("load",function(){setTimeout(function(){try{'
  + steps.join("") + '}catch(e){document.title="ERR "+e.message;}},900);});<' + '/script>';

const page = path.join(dir, "research", "ui-preview-interaction", "nest.html");
fs.writeFileSync(page, fs.readFileSync(src, "utf8").replace("</body>", inject + "</body>"));
const out = path.join(outDir, "route-preview-nested.png");
try {
  execFileSync(CHROME, ["--headless=new", "--disable-gpu", "--no-sandbox", "--allow-file-access-from-files",
    "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=" + w + "," + h,
    "--user-data-dir=" + profile, "--virtual-time-budget=9000", "--screenshot=" + out, "file:///" + page.replace(/\\/g, "/")],
    { encoding: "utf8", timeout: 120000 });
} catch (e) { console.log("fail", String(e.message).slice(0, 120)); }
console.log(out, fs.existsSync(out) ? fs.statSync(out).size : "MISSING");
