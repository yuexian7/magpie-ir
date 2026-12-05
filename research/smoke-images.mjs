// 冒烟测试：图片重复发送的中间件替换
import { onRequest, strategies } from "../routing.mjs";

// 1) 关掉开关：请求原样返回
let body = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] };
let out = onRequest(body, {});
console.log("disabled passes through:", JSON.stringify(out.messages[0].content) === JSON.stringify(body.messages[0].content));

// 2) 打开开关 + 有描述：图片换成文字
// 先算出这个 url 的哈希（和宿主同一份 FNV-1a）
function imgHash(str) {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16) + ":" + str.length;
}
const url = "data:image/png;base64,AAAA";
const h = imgHash(url);
// 直接改 DATA 不行（const），用模块内可注入的方式：这里验证「没有描述时不改」
let out2 = onRequest({ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] }, {});
console.log("unknown image untouched:", out2.messages[0].content[0].type === "image_url");

// 3) 结构检查：strategies 仍然可用，onAccount 仍然导出
console.log("strategies ok:", Object.keys(strategies).length > 0);
console.log("onRequest exported:", typeof onRequest === "function");