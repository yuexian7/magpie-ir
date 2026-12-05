import { execFileSync } from "node:child_process";
import fs from "node:fs"; import path from "node:path";
const CHROME="C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const dir=process.cwd();
let base=fs.readFileSync(path.join(dir,"research","preview","index.html"),"utf8").replace(/<pre id="probe-out">[\s\S]*?<\/pre>/g,"");
base=base.replace(/<script>\s*window\.addEventListener\("load", function \(\) \{[\s\S]*?<\/script>/,"");
const probe=fs.readFileSync(path.join(dir,"research","color-probe.js"),"utf8");
for (const theme of ["dark","light"]) {
  const profile=path.join(dir,"research","cp-color-"+theme);
  const page=path.join(dir,"research","preview","color-"+theme+".html");
  const inject='<pre id="probe-out">PENDING</pre><script>window.addEventListener("load",function(){setTimeout(function(){document.documentElement.dataset.theme='+JSON.stringify(theme)+';document.documentElement.style.colorScheme='+JSON.stringify(theme)+';try{document.getElementById("probe-out").textContent='+probe+';}catch(e){document.getElementById("probe-out").textContent="ERR "+e.message;}},600);});<\/script>';
  fs.writeFileSync(page, base.replace("</body>", inject+"</body>"));
  let dom=""; try{dom=execFileSync(CHROME,["--headless=new","--disable-gpu","--no-sandbox","--allow-file-access-from-files","--blink-settings=preferredColorScheme="+(theme==="light"?"1":"2"),"--window-size=1440,900","--user-data-dir="+profile,"--virtual-time-budget=9000","--dump-dom","file:///"+page],{encoding:"utf8",maxBuffer:64*1024*1024,timeout:90000});}catch(e){console.log("fail",theme,e.message.slice(0,100));}
  const m=dom.match(/<pre id="probe-out">([\s\S]*?)<\/pre>/);
  const raw=m?m[1].replace(/&quot;/g,'"').replace(/&amp;/g,"&"):"NOT FOUND";
  console.log("\n===== "+theme+" =====");
  try{console.log(JSON.stringify(JSON.parse(raw.replace(/^PROBE:/,"")),null,1));}catch(e){console.log(raw.slice(0,500));}
}
