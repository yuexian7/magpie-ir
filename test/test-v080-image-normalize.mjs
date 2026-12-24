// v0.8.0 图片规范化：协议覆盖、默认只修采样异常、原图放行、SHA-256 缓存，
// 以及它与图片去重的交接（先标准化，再按标准化后的真实字节去重）。
// 用例覆盖原 magpie-image-normalize 插件 test/smoke.mjs 的全部可复用检查。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import jpegJs from "../vendor/jpeg-js/index.cjs";
import { createImageNormalizer, DEFAULTS, __internals } from "../lib/image-normalize.mjs";
import { createImageDeduper } from "../lib/image-dedupe.mjs";

const { encode: encodeJpeg, decode: decodeJpeg } = jpegJs;
const { parseDataUri, sniff, jpegFrame, needsReencode, shouldFix, resolveOptions, cachePut, slotsFor, sha256, normalizeJpeg } = __internals;

// 测试素材全部现场生成，不依赖外部文件：codec 自己编出来的就是采样一致的健康 JPEG；
// 把 SOF 里 Cr 的采样字节改成 1x2 就得到线上那种「解码器能读、严格校验拒绝」的坏 JPEG。
// 纯色图用来造坏 JPEG：采样字节改成 1x2 之后它的码流仍能解出来（原插件 smoke 用的就是这种）；
// 渐变图改了同样的字节会让 Huffman 码流错位、解不开，所以渐变只用来当「健康图」。
function flatHealthy(level = 40) {
  return Buffer.from(encodeJpeg({ data: Buffer.alloc(64 * 64 * 4, level), width: 64, height: 64 }, 90).data);
}
// 渐变的好图：纯色图 decode→encode 字节可能完全一样，测不出「确实重编码过」。
function gradientHealthy(level = 40) {
  const data = Buffer.alloc(64 * 64 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const o = (y * 64 + x) * 4;
      data[o] = (x * 4 + level) & 255;
      data[o + 1] = (y * 4 + level) & 255;
      data[o + 2] = ((x + y) * 2 + level) & 255;
      data[o + 3] = 255;
    }
  }
  return Buffer.from(encodeJpeg({ data, width: 64, height: 64 }, 90).data);
}
function badChroma(bytes) {
  const out = Buffer.from(bytes);
  let sof = -1;
  for (let p = 2; p + 3 < out.length; ) {
    if (out[p] !== 0xff) break;
    const marker = out[p + 1];
    if (marker === 0xda) break;
    const len = out.readUInt16BE(p + 2);
    if (marker === 0xc0) { sof = p; break; }
    p += 2 + len;
  }
  if (sof < 0) throw new Error("fixture: no SOF0");
  out[sof + 10 + 2 * 3 + 1] = 0x12; // Cr: 1x1 -> 1x2
  return out;
}
const uriOf = (bytes) => "data:image/jpeg;base64," + bytes.toString("base64");
const healthyBytes = gradientHealthy();
const badBytes = badChroma(flatHealthy(40));
const badBytes2 = badChroma(flatHealthy(80));
const healthyUri = uriOf(healthyBytes);
const badUri = uriOf(badBytes);
const badUri2 = uriOf(badBytes2);
const brokenJpegUri = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString("base64");

const chat = (parts, extra = {}) => ({ model: "group/vision", messages: [{ role: "user", content: parts }], ...extra });
const imageObject = (uri) => ({ type: "image_url", image_url: { url: uri } });
const imageString = (uri) => ({ type: "image_url", image_url: uri });
const textPart = (text) => ({ type: "text", text });

let pass = 0;
const ok = (name, fn) => { fn(); pass += 1; console.log("ok " + name); };

ok("sniff 认四种图片格式", () => {
  assert.equal(sniff(badBytes), "jpeg");
  assert.equal(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])), "png");
  assert.equal(sniff(Buffer.from("GIF89a\x01")), "gif");
  assert.equal(sniff(Buffer.from("RIFF\x00\x00\x00\x00WEBPX")), "webp");
  assert.equal(sniff(Buffer.from("hello world!")), "unknown");
  assert.equal(sniff(null), "unknown");
});

ok("parseDataUri 只认 base64 的 data URI", () => {
  assert.deepEqual(parseDataUri("data:image/jpeg;base64,AAAA"), { mime: "image/jpeg", data: "AAAA" });
  assert.deepEqual(parseDataUri("data:image/png;base64,"), { mime: "image/png", data: "" });
  assert.deepEqual(parseDataUri("data:;base64,AAAA"), { mime: "image/jpeg", data: "AAAA" });
  assert.equal(parseDataUri("data:image/jpeg,AAAA"), null);
  assert.equal(parseDataUri("https://example.test/a.jpg"), null);
  assert.equal(parseDataUri(undefined), null);
  assert.equal(parseDataUri(42), null);
});

ok("jpegFrame 读采样因子，needsReencode 只挑采样异常", () => {
  const good = jpegFrame(healthyBytes);
  assert.deepEqual(good.comps.map((c) => [c.h, c.v]), [[1, 1], [1, 1], [1, 1]]);
  assert.equal(good.progressive, false);
  assert.equal(needsReencode(good), false);
  const bad = jpegFrame(badBytes);
  assert.deepEqual(bad.comps.map((c) => [c.h, c.v]), [[1, 1], [1, 1], [1, 2]]);
  assert.equal(needsReencode(bad), true);
  assert.equal(jpegFrame(Buffer.from("not a jpeg")), null);
  assert.equal(needsReencode(null), false);
  assert.equal(needsReencode({ comps: [{ h: 2, v: 2 }, { h: 1, v: 1 }] }), false);
});

ok("shouldFix 默认只修采样异常 JPEG", () => {
  assert.equal(shouldFix("jpeg", jpegFrame(badBytes), DEFAULTS), true);
  assert.equal(shouldFix("jpeg", jpegFrame(healthyBytes), DEFAULTS), false);
  assert.equal(shouldFix("png", null, DEFAULTS), false);
  assert.equal(shouldFix("unknown", null, DEFAULTS), false);
  assert.equal(shouldFix("unknown", null, { ...DEFAULTS, fixUnknown: true }), true);
  assert.equal(shouldFix("jpeg", jpegFrame(healthyBytes), { ...DEFAULTS, fixAll: true }), true);
  assert.equal(shouldFix("png", null, { ...DEFAULTS, fixAll: true }), false);
});

ok("选项被夹到安全区间", () => {
  const o = resolveOptions({ jpegQuality: 0, maxSide: -5, cacheSize: -1, maxFixBytes: "x", enabled: "false" }, null);
  assert.equal(o.jpegQuality, 1);
  assert.equal(o.maxSide, 0);
  assert.equal(o.cacheSize, 0);
  assert.equal(o.maxFixBytes, DEFAULTS.maxFixBytes);
  assert.equal(o.enabled, false);
  assert.deepEqual(resolveOptions(null, null), { ...DEFAULTS });
  assert.equal(resolveOptions(null, { enabled: true }).enabled, true);
  assert.equal(resolveOptions({ enabled: false }, { enabled: true }).enabled, true);
});

ok("结果缓存有界且按 LRU 淘汰", () => {
  const map = new Map();
  cachePut(map, "a", { bytes: 1 }, 2);
  cachePut(map, "b", { bytes: 1 }, 2);
  cachePut(map, "a", { bytes: 1 }, 2); // 命中提到最新
  cachePut(map, "c", { bytes: 1 }, 2);
  assert.deepEqual([...map.keys()], ["a", "c"]);
  cachePut(map, "d", { bytes: 1 }, 0);
  assert.deepEqual([...map.keys()], ["a", "c"]);
  const budget = new Map();
  cachePut(budget, "x", { bytes: 10 }, 10, 15);
  cachePut(budget, "y", { bytes: 10 }, 10, 15);
  assert.deepEqual([...budget.keys()], ["y"]);
});

ok("缓存键是原始字节的 SHA-256", () => {
  assert.equal(sha256(Buffer.from("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256(Buffer.from("abc")), createHash("sha256").update("abc").digest("hex"));
});

ok("normalizeJpeg 是纯函数，超限/坏数据返回 null", () => {
  const before = Buffer.from(badBytes);
  const out = normalizeJpeg(badBytes, { ...DEFAULTS });
  assert.equal(badBytes.equals(before), true);
  assert.equal(parseDataUri(out.dataUri).mime, "image/jpeg");
  assert.equal(normalizeJpeg(badBytes, { ...DEFAULTS, maxFixBytes: 8 }), null);
  assert.equal(normalizeJpeg(Buffer.from([0xff, 0xd8]), { ...DEFAULTS }), null);
});

ok("enabled=false 时零修改", () => {
  const n = createImageNormalizer({ enabled: false });
  const body = chat([imageObject(badUri)]);
  const snapshot = JSON.stringify(body);
  assert.equal(n.request(body, "chat"), undefined);
  assert.equal(JSON.stringify(body), snapshot);
  assert.equal(n.request(body, "chat", { enabled: false }), undefined);
  assert.equal(JSON.stringify(body), snapshot);
  assert.equal(n.request(body, "chat", { enabled: true }), body);
});

ok("chat：坏 JPEG 被修，好 JPEG 原样", () => {
  const n = createImageNormalizer();
  const body = chat([textPart("看图"), imageObject(badUri), imageObject(healthyUri)]);
  assert.equal(n.request(body, "chat"), body);
  assert.notEqual(body.messages[0].content[1].image_url.url, badUri);
  assert.equal(needsReencode(jpegFrame(Buffer.from(parseDataUri(body.messages[0].content[1].image_url.url).data, "base64"))), false);
  assert.equal(body.messages[0].content[2].image_url.url, healthyUri);
  assert.equal(body.messages[0].content[0].text, "看图");
});

ok("chat：不动 model/stream/tools/tool_choice", () => {
  const n = createImageNormalizer();
  const body = {
    model: "group/kimi-k3.1-pro",
    stream: false,
    max_completion_tokens: 128000,
    tools: [{ type: "function", function: { name: "run_code" } }],
    tool_choice: "auto",
    messages: [{ role: "user", content: [imageObject(badUri)] }],
  };
  const before = {
    model: body.model,
    stream: body.stream,
    mct: body.max_completion_tokens,
    tools: JSON.stringify(body.tools),
    tool_choice: body.tool_choice,
    keys: Object.keys(body).sort(),
  };
  assert.equal(n.request(body, "chat"), body);
  assert.equal(body.model, before.model);
  assert.equal(body.stream, before.stream);
  assert.equal(body.max_completion_tokens, before.mct);
  assert.equal(JSON.stringify(body.tools), before.tools);
  assert.equal(body.tool_choice, before.tool_choice);
  assert.deepEqual(Object.keys(body).sort(), before.keys);
});

ok("image_url 保持客户端原来的形状", () => {
  const n = createImageNormalizer();
  const objPart = { type: "image_url", image_url: { url: badUri, detail: "high" } };
  const strPart = imageString(badUri2);
  const body = chat([objPart, strPart]);
  assert.equal(n.request(body, "chat"), body);
  assert.equal(typeof objPart.image_url, "object");
  assert.equal(objPart.image_url.detail, "high");
  assert.notEqual(objPart.image_url.url, badUri);
  assert.equal(typeof strPart.image_url, "string");
  assert.notEqual(strPart.image_url, badUri2);
});

ok("修过之后再跑一遍不再改动", () => {
  const n = createImageNormalizer();
  const body = chat([imageObject(badUri)]);
  assert.equal(n.request(body, "chat"), body);
  const snapshot = JSON.stringify(body);
  assert.equal(n.request(body, "chat"), undefined);
  assert.equal(JSON.stringify(body), snapshot);
  const fresh = createImageNormalizer();
  assert.equal(fresh.request(body, "chat"), undefined);
});

ok("anthropic：base64 图片被修，形状不变", () => {
  const n = createImageNormalizer();
  const part = { type: "image", source: { type: "base64", media_type: "image/jpeg", data: badBytes.toString("base64") } };
  const body = { messages: [{ role: "user", content: [part] }] };
  assert.equal(n.request(body, "anthropic"), body);
  assert.equal(part.source.type, "base64");
  assert.equal(part.source.media_type, "image/jpeg");
  assert.notEqual(part.source.data, badBytes.toString("base64"));
  assert.equal(needsReencode(jpegFrame(Buffer.from(part.source.data, "base64"))), false);
});

ok("responses：input_image 被修，url 别名不加新字段", () => {
  const n = createImageNormalizer();
  const plain = { type: "input_image", image_url: badUri };
  const alias = { type: "input_image", url: badUri2 };
  const body = { input: [{ role: "user", content: [plain, alias] }] };
  assert.equal(n.request(body, "responses"), body);
  assert.notEqual(plain.image_url, badUri);
  assert.notEqual(alias.url, badUri2);
  assert.equal(Object.prototype.hasOwnProperty.call(alias, "image_url"), false);
});

ok("gemini：inlineData 与 inline_data 都被修", () => {
  const n = createImageNormalizer();
  const camel = { inlineData: { mimeType: "image/jpeg", data: badBytes.toString("base64") } };
  const snake = { inline_data: { mime_type: "image/jpeg", data: badBytes2.toString("base64") } };
  const body = { contents: [{ role: "user", parts: [camel, snake] }] };
  assert.equal(n.request(body, "gemini"), body);
  assert.equal(camel.inlineData.mimeType, "image/jpeg");
  assert.notEqual(camel.inlineData.data, badBytes.toString("base64"));
  assert.equal(snake.inline_data.mime_type, "image/jpeg");
  assert.notEqual(snake.inline_data.data, badBytes2.toString("base64"));
});

ok("非图片 / 非 JPEG / 远程 URL / 坏 JPEG 一律放行", () => {
  const n = createImageNormalizer();
  const pdf = { type: "image_url", image_url: { url: "data:application/pdf;base64,AAAA" } };
  const png = { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" } };
  const remote = { type: "image_url", image_url: { url: "https://example.test/a.jpg" } };
  const broken = { type: "image_url", image_url: { url: brokenJpegUri } };
  const body = chat([pdf, png, remote, broken]);
  const snapshot = JSON.stringify(body);
  assert.equal(n.request(body, "chat"), undefined);
  assert.equal(JSON.stringify(body), snapshot);
});

ok("解不开的图原图放行，同请求其它图照修", () => {
  const n = createImageNormalizer();
  const body = chat([imageObject(brokenJpegUri), imageObject(badUri)]);
  assert.equal(n.request(body, "chat"), body);
  assert.equal(body.messages[0].content[0].image_url.url, brokenJpegUri);
  assert.notEqual(body.messages[0].content[1].image_url.url, badUri);
});

ok("畸形 body / 未知协议不抛错也不改", () => {
  const n = createImageNormalizer();
  const bodies = [null, undefined, [], "x", 42, {}, { messages: "bad" }, { messages: [null, 1, { content: null }] },
    { messages: [{ content: [null, 1, "x", { type: "image_url" }, { type: "image", source: { type: "base64", data: 1 } }] }] }];
  for (const body of bodies) {
    const asText = () => (body === null || typeof body !== "object" ? String(body) : JSON.stringify(body));
    const snapshot = asText();
    assert.equal(n.request(body, "chat"), undefined);
    assert.equal(asText(), snapshot);
  }
  assert.equal(n.request(chat([imageObject(badUri)]), undefined), undefined);
  assert.equal(n.request(chat([imageObject(badUri)]), "embeddings"), undefined);
});

ok("signal 已取消时零修改", () => {
  const n = createImageNormalizer();
  const body = chat([imageObject(badUri)]);
  const snapshot = JSON.stringify(body);
  assert.equal(n.request(body, "chat", { signal: { aborted: true } }), undefined);
  assert.equal(JSON.stringify(body), snapshot);
  assert.equal(n.request(body, "chat", { signal: { aborted: false } }), body);
});

ok("按次 overrides 覆盖实例默认值", () => {
  const n = createImageNormalizer({ maxFixBytes: 16 });
  assert.equal(n.request(chat([imageObject(badUri)]), "chat"), undefined);
  const body = chat([imageObject(badUri)]);
  assert.equal(n.request(body, "chat", { maxFixBytes: 1024 * 1024 }), body);
  assert.notEqual(body.messages[0].content[0].image_url.url, badUri);
  assert.equal(n.request(chat([imageObject(badUri)]), "chat"), undefined);
});

ok("maxSide 在重编码时缩放", () => {
  const n = createImageNormalizer({ maxSide: 32 });
  const body = chat([imageObject(badUri)]);
  assert.equal(n.request(body, "chat"), body);
  const bytes = Buffer.from(parseDataUri(body.messages[0].content[0].image_url.url).data, "base64");
  const dec = decodeJpeg(bytes, { maxMemoryUsageInMB: 256, useTArray: false });
  assert.equal(dec.width, 32);
  assert.equal(dec.height, 32);
});

ok("fixAll 对健康 JPEG 也重编码", () => {
  const n = createImageNormalizer();
  const body = chat([imageObject(healthyUri)]);
  assert.equal(n.request(body, "chat"), undefined);
  assert.equal(n.request(body, "chat", { fixAll: true }), body);
  assert.notEqual(body.messages[0].content[0].image_url.url, healthyUri);
});

ok("cacheSize=0 只是不缓存，仍然修复", () => {
  const n = createImageNormalizer({ cacheSize: 0 });
  const body = chat([imageObject(badUri)]);
  assert.equal(n.request(body, "chat"), body);
  assert.notEqual(body.messages[0].content[0].image_url.url, badUri);
});

ok("同一请求里两张相同的坏图输出完全一致", () => {
  const n = createImageNormalizer();
  const body = chat([imageObject(badUri), imageObject(badUri)]);
  assert.equal(n.request(body, "chat"), body);
  const a = body.messages[0].content[0].image_url.url;
  const b = body.messages[0].content[1].image_url.url;
  assert.equal(a, b);
  assert.notEqual(a, badUri);
});

ok("重编码结果可解码、尺寸不变、采样一致", () => {
  const n = createImageNormalizer();
  const body = chat([imageObject(badUri)]);
  assert.equal(n.request(body, "chat"), body);
  const bytes = Buffer.from(parseDataUri(body.messages[0].content[0].image_url.url).data, "base64");
  const dec = decodeJpeg(bytes, { maxMemoryUsageInMB: 256, useTArray: false });
  assert.equal(dec.width, 64);
  assert.equal(dec.height, 64);
  assert.equal(needsReencode(jpegFrame(bytes)), false);
});

ok("扫描阶段出错：整次放弃，一张都不改", () => {
  const n = createImageNormalizer();
  const first = imageObject(badUri);
  const boom = imageObject(badUri2);
  Object.defineProperty(boom, "image_url", { get() { throw new Error("boom"); }, enumerable: true, configurable: true });
  const body = chat([first, boom]);
  assert.equal(n.request(body, "chat"), undefined);
  assert.equal(first.image_url.url, badUri);
});

ok("写入阶段出错：回滚已改的位置，仍然原图放行", () => {
  const n = createImageNormalizer();
  const first = imageObject(badUri);
  const locked = { type: "image_url", image_url: badUri2 };
  Object.defineProperty(locked, "image_url", { value: badUri2, writable: false, enumerable: true, configurable: false });
  const body = chat([first, locked]);
  assert.equal(n.request(body, "chat"), undefined);
  assert.equal(first.image_url.url, badUri);
  assert.equal(locked.image_url, badUri2);
});

ok("slotsFor 按协议找到所有内联图片位置", () => {
  const mixed = chat([imageObject(badUri), imageString(healthyUri),
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AA" } },
    imageObject("https://example.test/a.jpg")]);
  assert.equal(slotsFor("chat", mixed).length, 3);
  assert.equal(slotsFor("anthropic", mixed).length, 3);
  assert.equal(slotsFor("responses", mixed).length, 3);
  assert.equal(slotsFor("gemini", mixed).length, 0);
  const gemini = { contents: [{ parts: [{ inlineData: { mimeType: "image/jpeg", data: "AA" } }, { inline_data: { data: "BB" } }] }] };
  assert.equal(slotsFor("gemini", gemini).length, 2);
  assert.equal(slotsFor(undefined, mixed).length, 0);
});

ok("与图片去重配合：先标准化，再按标准化后的真实字节去重", () => {
  const normalizer = createImageNormalizer();
  const deduper = createImageDeduper();
  const first = chat([imageObject(badUri)]);
  assert.equal(normalizer.request(first, "chat"), first);
  const normalizedOnce = first.messages[0].content[0].image_url.url;
  deduper.request(first, "session-1");
  deduper.response("session-1");
  // 下一轮客户端又发原始坏字节：换一个没有缓存的新实例，也必须得到同一份输出字节。
  const fresh = createImageNormalizer();
  const second = chat([imageObject(badUri)]);
  assert.equal(fresh.request(second, "chat"), second);
  assert.equal(second.messages[0].content[0].image_url.url, normalizedOnce);
  assert.equal(deduper.request(second, "session-1"), second);
  assert.equal(second.messages[0].content.length, 0);
});

console.log("\nimage normalize ok:", pass, "pass");
