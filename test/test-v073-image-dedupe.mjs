import assert from "node:assert/strict";
import { createImageDeduper } from "../lib/image-dedupe.mjs";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const other = "AAECAwQFBgcICQoLDA0ODw==";
const chat = (parts) => ({ model: "g", messages: [{ role: "user", content: parts }] });
const image = (bytes = png) => ({ type: "image_url", image_url: { url: "data:image/png;base64," + bytes } });
const text = (value) => ({ type: "text", text: value });
let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("ok", name); };

ok("no session is fail-open", () => {
  const d = createImageDeduper(), b = chat([image()]);
  assert.equal(d.request(b, ""), undefined);
  assert.equal(b.messages[0].content.length, 1);
});
ok("first image and first request stay byte-for-byte intact", () => {
  const d = createImageDeduper(), b = chat([text("look"), image()]);
  assert.equal(d.request(b, "s1"), undefined);
  assert.deepEqual(b, chat([text("look"), image()]));
});
ok("same request keeps only the last duplicate and all text", () => {
  const d = createImageDeduper();
  const b = { messages: [
    { role: "user", content: [text("old"), image()] },
    { role: "user", content: [text("new"), image()] },
  ] };
  assert.equal(d.request(b, "s2"), b);
  assert.deepEqual(b.messages[0].content, [text("old")]);
  assert.deepEqual(b.messages[1].content, [text("new"), image()]);
});
ok("completed prior image is removed next turn without replacement text", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "s3"); d.response("s3");
  const b = { messages: [
    { role: "user", content: [text("first"), image()] },
    { role: "assistant", content: "seen" },
    { role: "user", content: [text("next")] },
  ] };
  assert.equal(d.request(b, "s3"), b);
  assert.deepEqual(b.messages[0].content, [text("first")]);
  assert.equal(JSON.stringify(b).includes("图片内容"), false);
  assert.equal(b.messages[1].content, "seen");
});
ok("unfinished request does not mark an image as seen", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "s4");
  const b = chat([image()]);
  assert.equal(d.request(b, "s4"), undefined);
  assert.equal(b.messages[0].content.length, 1);
});
ok("new image survives while old image is removed", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "s5"); d.response("s5");
  const b = chat([image(), image(other)]);
  assert.equal(d.request(b, "s5"), b);
  assert.equal(b.messages[0].content.length, 1);
  assert.equal(b.messages[0].content[0].image_url.url.endsWith(other), true);
});
ok("sessions are isolated", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "a"); d.response("a");
  const b = chat([image()]);
  assert.equal(d.request(b, "b"), undefined);
  assert.equal(b.messages[0].content.length, 1);
});
ok("same bytes with another media type are duplicates", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "s6"); d.response("s6");
  const b = chat([{ type: "image_url", image_url: "data:image/jpeg;base64,  " + png }]);
  assert.equal(d.request(b, "s6"), b);
  assert.equal(b.messages[0].content.length, 0);
});
ok("remote URLs are never deduplicated", () => {
  const d = createImageDeduper(), part = { type: "image_url", image_url: "https://example.test/a.png" };
  d.request(chat([part]), "s7"); d.response("s7");
  const b = chat([part]);
  assert.equal(d.request(b, "s7"), undefined);
  assert.equal(b.messages[0].content.length, 1);
});
ok("anthropic base64 images dedupe", () => {
  const d = createImageDeduper();
  const part = { type: "image", source: { type: "base64", media_type: "image/png", data: png } };
  d.request({ messages: [{ role: "user", content: [part] }] }, "s8"); d.response("s8");
  const b = { messages: [{ role: "user", content: [part, { type: "text", text: "again" }] }] };
  assert.equal(d.request(b, "s8"), b);
  assert.deepEqual(b.messages[0].content, [{ type: "text", text: "again" }]);
});
ok("responses input images dedupe", () => {
  const d = createImageDeduper(), part = { type: "input_image", image_url: "data:image/png;base64," + png };
  d.request({ input: [{ role: "user", content: [part] }] }, "s9"); d.response("s9");
  const b = { input: [{ role: "user", content: [part] }] };
  assert.equal(d.request(b, "s9"), b);
  assert.equal(b.input[0].content.length, 0);
});
ok("gemini inline images dedupe", () => {
  const d = createImageDeduper(), part = { inlineData: { mimeType: "image/png", data: png } };
  d.request({ contents: [{ role: "user", parts: [part] }] }, "s10"); d.response("s10");
  const b = { contents: [{ role: "user", parts: [part] }] };
  assert.equal(d.request(b, "s10"), b);
  assert.equal(b.contents[0].parts.length, 0);
});
ok("malformed and empty bodies are ignored", () => {
  const d = createImageDeduper();
  for (const b of [null, {}, { messages: "bad" }, { messages: [{ content: null }] }]) assert.equal(d.request(b, "s11"), undefined);
});

// 走真实 Bun 钩子：失败响应不能把未完成的图片提交成“已见过”。
{
  const hooks = await import("../hooks.mjs");
  const sid = "hook-" + Date.now();
  const options = { settings: {} };
  await hooks.onRequest(chat([image()]), { session: sid, options });
  await hooks.onResponse({ error: { message: "upstream failed" } }, { session: sid, options, status: 500 });
  const retry = chat([image()]);
  await hooks.onRequest(retry, { session: sid, options });
  assert.equal(retry.messages[0].content.length, 1);
  await hooks.onResponse({ choices: [{ message: { content: "ok" } }] }, { session: sid, options, status: 200 });
  const next = chat([image()]);
  await hooks.onRequest(next, { session: sid, options });
  assert.equal(next.messages[0].content.length, 0);
  pass++; console.log("ok failed responses do not commit image hashes");
}
ok("same old image output stays stable after first removal; new image changes again", () => {
  const d = createImageDeduper();
  d.request(chat([text("A"), image()]), "stable"); d.response("stable");
  const r2 = chat([text("A"), image()]); d.request(r2, "stable"); d.response("stable");
  const r3 = chat([text("A"), image()]); d.request(r3, "stable"); d.response("stable");
  assert.deepEqual(r3, r2);
  const r4 = chat([text("A"), image(), text("B"), image(other)]);
  d.request(r4, "stable"); d.response("stable");
  assert.equal(r4.messages[0].content.length, 3);
  const r5 = chat([text("A"), image(), text("B"), image(other)]);
  d.request(r5, "stable"); d.response("stable");
  assert.equal(r5.messages[0].content.length, 2);
});
ok("failed image then successful text cannot mark failed image as seen", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "failure"); d.response("failure", {success:false});
  d.request(chat([text("next")]), "failure"); d.response("failure");
  const b = chat([image()]); d.request(b, "failure");
  assert.equal(b.messages[0].content.length, 1);
});
ok("overlapping same-session completions commit neither image", () => {
  const d = createImageDeduper();
  d.request(chat([image()]), "overlap"); d.request(chat([image(other)]), "overlap");
  d.response("overlap"); d.response("overlap", {success:false});
  const b = chat([image(), image(other)]); d.request(b, "overlap");
  assert.equal(b.messages[0].content.length, 2);
});
ok("Gemini audio inline data must never be removed", () => {
  const d = createImageDeduper(), part = {inlineData:{mimeType:"audio/wav",data:png}};
  const b = () => ({contents:[{role:"user",parts:[part]}]});
  d.request(b(), "audio"); d.response("audio");
  const next = b(); assert.equal(d.request(next, "audio"), undefined);
  assert.equal(next.contents[0].parts.length, 1);
});
console.log("image dedupe ok:", pass, "pass");
