// 验证「开关打开 + 图片已识别 → 请求里换成文字」的完整路径
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

function imgHash(str) {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16) + ":" + str.length;
}

const src = readFileSync(new URL("../routing.mjs", import.meta.url), "utf8");
const url = "data:image/png;base64,AAAA";
const h = imgHash(url);
const patched = src.replace(
  /"images":\s*\{"enabled":(?:true|false),"descs":\{\}\}/,
  '"images":{"enabled":true,"descs":{"' + h + '":"一只橘猫坐在窗台上，看着外面的雨。"}}'
);
if (patched === src) throw new Error("DATA.images 注入失败：找不到占位符");
const tmp = new URL("../.ir-image-test.mjs", import.meta.url);
writeFileSync(tmp, patched, "utf8");
const mod = await import(tmp.href);
const body = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }, { type: "text", text: "你好" }] }] };
const out = mod.onRequest(JSON.parse(JSON.stringify(body), null), {});
const c = out.messages[0].content;
console.log("replaced:", c[0].type === "text" && c[0].text.includes("橘猫"));
console.log("text kept:", c[1].type === "text" && c[1].text === "你好");
// 未知图片仍然保持原样
const out2 = mod.onRequest({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,BBBB" } }] }] }, {});
console.log("unknown untouched:", out2.messages[0].content[0].type === "image_url");
unlinkSync(tmp);