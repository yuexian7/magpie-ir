
import { execFileSync } from "node:child_process";
import fs from "node:fs"; import path from "node:path";
const CHROME="C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir=process.cwd();
let base=fs.readFileSync(path.join(dir,"research","preview","index.html"),"utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>/g,"");
// strip the auto-expand/dark block so it does not interfere
base=base.replace(/<script>\s*window\.addEventListener\("load", function \(\) \{[\s\S]*?<\/script>/,"");
const probe=fs.readFileSync(path.join(dir,"research","diag-probe.js"),"utf8");
for (const w of (process.env.WIDTHS||"1440,980,760").split(",").map(Number)) {
  const theme=process.env.DARK==="0"?"light":"dark";
  const profile=path.join(dir,"research","dq-"+w+"-"+theme);
  const page=path.join(dir,"research","preview","diag2-"+w+".html");
  fs.writeFileSync(page, base.replace("</body>",'<pre id="probe-out">PENDING</pre><script>window.addEventListener("load",function(){setTimeout(function(){document.documentElement.dataset.theme="'+theme+'";try{document.getElementById("probe-out").textContent='+probe+';}catch(e){document.getElementById("probe-out").textContent="ERR "+e.message;}},600);});<\/script></body>'));
  let dom=""; try{dom=execFileSync(CHROME,["--headless=new","--disable-gpu","--no-sandbox","--allow-file-access-from-files","--window-size="+w+",900","--user-data-dir="+profile,"--virtual-time-budget=9000","--dump-dom","file:///"+page],{encoding:"utf8",maxBuffer:64*1024*1024,timeout:90000});}catch(e){console.log("fail",w,e.message.slice(0,100));}
  const m=dom.match(/<pre id="probe-out">([\s\S]*?)<\/pre>/);
  const raw=m?m[1].replace(/&quot;/g,'"').replace(/&amp;/g,"&"):"NOT FOUND";
  console.log("\n===== "+w+" "+theme+" =====");
  try{console.log(JSON.stringify(JSON.parse(raw.replace(/^PROBE:/,"")),null,1));}catch(e){console.log(raw.slice(0,400));}
}
