import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
// 专项回归：模型库下载进程死掉时，页面上要能看见真正的原因。
// 2026-12-22 用户看到的只有「下载进程 pid=23860 已退出，已 6 秒没有进度」，
// 真正的「fetch failed · UND_ERR_CONNECT_TIMEOUT」只在 .ir-library-worker-<token>.log 里。
const host=readFileSync("host.js","utf8");
const start=host.indexOf("async function readLibraryWorkerNote(");
const end=host.indexOf("async function manageModelLibrary(");
assert.ok(start>0&&end>start,"宿主里必须有 readLibraryWorkerNote 并把失败原因带进错误文案");
assert.ok(host.includes("；worker 记录："),"判死文案要拼接 worker 记录");
const slice=host.slice(start,end)+";this.readNote=readLibraryWorkerNote";
function harness(files){
  const ctx={DIR:"root",join:(...a)=>a.join("/"),readFile:async file=>{const text=files[file];if(text==null)throw Object.assign(new Error("ENOENT"),{code:"ENOENT"});return text;}};
  vm.runInNewContext(slice,ctx);
  return ctx;
}

// 一、worker 自己写的失败行：取冒号后的原因，去掉噪音前缀。
{
  const ctx=harness({"root/.ir-library-worker-1797953608631.log":"[library-worker] 下载失败：模型库更新失败：fetch failed · UND_ERR_CONNECT_TIMEOUT\n"});
  const note=await ctx.readNote(1797953608631);
  assert.match(note,/fetch failed/);
  assert.match(note,/UND_ERR_CONNECT_TIMEOUT/);
  assert.equal(note.includes("[library-worker]"),false,"前缀不该出现在给用户的文案里");
}

// 二、多行时取最后一行：最后一条才是真正的退出原因。
{
  const ctx=harness({"root/.ir-library-worker-7.log":"[library-worker] 转储旧数据：磁盘繁忙\n[library-worker] 下载失败：模型库更新失败：fetch failed · ETIMEDOUT\n\n"});
  assert.match(await ctx.readNote(7),/ETIMEDOUT/);
}

// 三、日志为空（进程被外部杀掉、没有任何输出）：返回空串，判死文案退回原来的说法。
{
  const ctx=harness({"root/.ir-library-worker-8.log":""});
  assert.equal(await ctx.readNote(8),"");
}

// 四、日志文件不存在：不能因为读不到原因就把判死流程也搞崩。
{
  const ctx=harness({});
  assert.equal(await ctx.readNote(9),"");
}

// 五、超长原因要截断，别把整段 stderr 塞进状态文件。
{
  const long="[library-worker] 下载失败：" + "x".repeat(600);
  const ctx=harness({"root/.ir-library-worker-10.log":long});
  const note=await ctx.readNote(10);
  assert.ok(note.length<=200,"原因最长 200 字");
}
console.log("library worker note: real reason surfaced, last line wins, empty/missing/short-clipped PASS");