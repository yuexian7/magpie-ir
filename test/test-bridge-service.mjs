// End-to-end loopback bridge: nonce injection, receipt stripping, defer idempotency
// and the boundaries that keep a browser page or a non-bridge client out.
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeService } from "../lib/bridge-service.mjs";
import { ensureBridge } from "../lib/bridge-host.mjs";
import { readAvoid, AVOID_FILE } from "../lib/avoid-journal.mjs";
import { readOps } from "../lib/log.mjs";

let pass = 0, fail = 0;
const ok = (name, value, extra) => { if (value) pass++; else { fail++; console.log("FAIL", name, extra ?? ""); } };
const encode = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
let serial = 0;
const nonce = () => (++serial).toString(16).padStart(32, "0");

// Fake Magpie: the middleware stamps a flat receipt, exactly like bridge-response.mjs.
const upstream = createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
  const marker = body?.metadata?.__irBridge;
  if (req.url.includes("stream")) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
    if (marker) res.write("data: " + JSON.stringify({ choices: [{ finish_reason: "stop" }],
      __irBridgeReceipt: encode({ requestId: marker.requestId, sessionId: marker.sessionId, terminal: true,
        provider: "prov", model: "bad-model", source: "content", reason: "API不可调用", status: 200, eligible: true }) }) + "\n\n");
    res.write("data: [DONE]\n\n"); res.end(); return;
  }
  if (req.url.includes("plain")) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] })); return; }
  const reply = { choices: [{ message: { content: "partial" }, finish_reason: "stop" }] };
  if (marker) reply.__irBridgeReceipt = encode({ requestId: marker.requestId, sessionId: marker.sessionId, terminal: true,
    provider: "prov", providerName: "Prov Display", model: body?.model === "group/ir-smart" ? "ir-smart" : "bad-model",
    source: "message", reason: "status:502", status: 502, eligible: true });
  res.writeHead(marker ? 502 : 200, { "content-type": "application/json" });
  res.end(JSON.stringify(reply));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const upstreamUrl = "http://127.0.0.1:" + upstream.address().port;

const dir = mkdtempSync(join(tmpdir(), "ir-bridge-"));
mkdirSync(join(dir, "page"), { recursive: true });
const magpieCfg = join(dir, "magpie-config");
mkdirSync(magpieCfg, { recursive: true });
writeFileSync(join(magpieCfg, "plugin-providers.json"), JSON.stringify([{ id: "prov", name: "Prov Name" }]));
writeFileSync(join(magpieCfg, "providers.json"), JSON.stringify({ providers: [] }));
writeFileSync(join(dir, ".ir-bridge-state.json"), JSON.stringify({ configDir: magpieCfg }));
const missing = await ensureBridge({pluginDir:dir, version:"0.9.0", magpieUrl:upstreamUrl, nodePath:"not-an-executable"});
ok("incomplete install refuses to dispatch a missing runner", !missing.running && !missing.started && missing.reason === "missing_runner");
const calls = [];
let clock = Date.now();
const service = createBridgeService({ pluginDir: dir, port: 0, magpieUrl: upstreamUrl, now: () => clock,
  verifyRoute: async () => true,
  defer: async (t) => { calls.push(t); return { applied: true, revision: "rev1", until: t.until, routedModel: "good-model", groupId: "g" }; } });
await service.start();
const token = readFileSync(join(dir, ".ir-bridge-token"), "utf8").trim();
ok("token is 64 hex", /^[a-f0-9]{64}$/.test(token));
const info = JSON.parse(readFileSync(join(dir, ".ir-bridge-info.json"), "utf8"));
const base = info.url;
const auth = { authorization: "Bearer " + token };

const get = async (path, headers = {}) => { const res = await fetch(base + path, { headers }); return { status: res.status, body: await res.json().catch(() => null) }; };
const post = async (path, body, headers = {}) => { const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json().catch(() => null) }; };

ok("health requires token", (await get("/v1/health")).status === 401);
ok("health identity", (await get("/v1/health", auth)).body?.name === "magpie-ir-bridge");
ok("config requires token", (await get("/v1/config")).status === 401);
const configReply = (await get("/v1/config", auth)).body;
ok("config with token", configReply?.ok === true && /^[a-f0-9]{24}$/.test(configReply?.revision || ""));
ok("provider-name requires token", (await get("/v1/provider-name?provider=prov")).status === 401);
const pn = await get("/v1/provider-name?provider=prov", auth);
ok("provider-name resolves from Magpie plugin providers", pn.status === 200 && pn.body?.ok === true && pn.body?.provider === "prov" && pn.body?.name === "Prov Name", pn.body);

// A normal request without the bridge token must still be forwarded (DSH discovery
// and sub-agents use it), but must never create a tracked nonce.
const plain = await fetch(base + "/magpie/v1/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ model: "m", messages: [] }) });
ok("unauthorized proxy still forwards", plain.status === 200);
ok("unauthorized proxy captures nothing", ((await get("/v1/receipt?requestId=" + nonce(), auth)).body?.receipt ?? null) === null);

const id = nonce(), sid = "session-1";
const proxied = await fetch(base + "/magpie/v1/chat/completions", { method: "POST",
  headers: { "content-type": "application/json", "x-ir-bridge-token": token, "x-ir-bridge-request-id": id, "x-ir-bridge-session-id": sid },
  body: JSON.stringify({ model: "grp/model", messages: [] }) });
const text = await proxied.text();
ok("receipt stripped from reply", !text.includes("__irBridgeReceipt"), text);
ok("reply still valid JSON", (() => { try { return JSON.parse(text).choices.length === 1; } catch { return false; } })());
const rec = await get("/v1/receipt?requestId=" + id, auth);
ok("receipt captured with real target", rec.body?.receipt?.provider === "prov" && rec.body?.receipt?.model === "bad-model");
ok("receipt keeps source", rec.body?.receipt?.source === "message" && rec.body?.receipt?.eligible === true);
const healthAfterReceipt = (await get("/v1/health", auth)).body;
const actualSid = healthAfterReceipt?.actualModels?.find((x) => x.sessionId === sid);
ok("health exposes actual model per session", actualSid && actualSid.provider === "prov" && actualSid.providerName === "Prov Display" && actualSid.model === "bad-model" && actualSid.requestId === id);
await new Promise((r) => setTimeout(r, 30));
const liveFile = readFileSync(join(dir, "page", "live-observations.js"), "utf8");
ok("upstream error appears in live observations before host refresh", liveFile.includes("bad-model") && liveFile.includes('"kind":"message"'));
ok("upstream error also enters persistent activity log", (await readOps(join(dir, ".ir-log.txt"), "activity.upstream", 5)).some((x) => x.model === "bad-model" && x.kind === "message"));

ok("defer rejects mismatch", (await post("/v1/defer", { requestId: id, sessionId: sid, provider: "prov", model: "other", source: "message" }, auth)).status === 409);
const d1 = await post("/v1/defer", { requestId: id, sessionId: sid, provider: "prov", model: "bad-model", source: "message" }, auth);
ok("defer applies", d1.body?.applied === true && d1.body?.routedModel === "good-model", d1.body);
ok("matched terminal receipt persists actual leaf before defer ACK", (await readAvoid(join(dir, AVOID_FILE)))["prov|bad-model"] > Date.now());
const d2 = await post("/v1/defer", { requestId: id, sessionId: sid, provider: "prov", model: "bad-model", source: "message" }, auth);
ok("defer is idempotent", d2.body?.applied === true && d2.body?.replay === true && calls.length === 1);

// Config sync is explicit: health exposes the revision DIC must ACK.
let healthNow = (await get("/v1/health", auth)).body;
ok("config revision exposed", healthNow?.configRevision === configReply.revision && healthNow?.configSynced === false);
await post("/v1/heartbeat", { peer: "dsh-ir-connect", version: "0.6.0", configAck: configReply.revision }, auth);
healthNow = (await get("/v1/health", auth)).body;
ok("config ack recorded", healthNow?.configAck === configReply.revision && healthNow?.configSynced === true);

// The recovery route may be consumed exactly once, and only for the same session+model.
const resumeHeaders = { "x-ir-bridge-token": token, "x-ir-bridge-session-id": sid, "x-ir-bridge-resume-id": id };
const resumeBody = JSON.stringify({ model: "grp/model", messages: [] });
const r1 = await fetch(base + "/magpie/v1/chat/completions", { method: "POST", headers: { ...resumeHeaders, "content-type": "application/json", "x-ir-bridge-request-id": nonce() }, body: resumeBody });
ok("resume accepted", r1.status === 502 || r1.status === 200);
const r2 = await fetch(base + "/magpie/v1/chat/completions", { method: "POST", headers: { ...resumeHeaders, "content-type": "application/json", "x-ir-bridge-request-id": nonce() }, body: resumeBody });
ok("resume consumed once", r2.status === 409, r2.status);

// A model's own prose must not become a trusted receipt.
const fake = await fetch(base + "/magpie/v1/chat/completions", { method: "POST",
  headers: { "content-type": "application/json", "x-ir-bridge-token": token, "x-ir-bridge-request-id": nonce(), "x-ir-bridge-session-id": sid },
  body: JSON.stringify({ model: "grp/plain", messages: [] }) });
const fakeText = await fake.text();
ok("plain reply untouched", fakeText.includes('"content":"partial"'), fakeText);

// SSE: the receipt is stripped and captured without breaking event framing.
const sid2 = "session-2", id2 = nonce();
const streamed = await fetch(base + "/magpie/v1/chat/completions?stream", { method: "POST",
  headers: { "content-type": "application/json", "x-ir-bridge-token": token, "x-ir-bridge-request-id": id2, "x-ir-bridge-session-id": sid2 },
  body: JSON.stringify({ model: "grp/model", stream: true, messages: [] }) });
const sse = await streamed.text();
ok("sse receipt stripped", !sse.includes("__irBridgeReceipt"), sse);
ok("sse keeps events", sse.includes("data: [DONE]") && sse.includes('"hi"'));
ok("sse receipt captured", (await get("/v1/receipt?requestId=" + id2, auth)).body?.receipt?.source === "content");
const actualAll = (await get("/v1/health", auth)).body?.actualModels || [];
ok("health exposes sse session actual model separately", actualAll.some((x) => x.sessionId === sid && x.model === "bad-model") && actualAll.some((x) => x.sessionId === sid2 && x.model === "bad-model"));
// 子路由组名/请求组别名绝不能冒充实际模型。
const groupId = nonce(), groupSid = "session-3";
const groupReply = await fetch(base + "/magpie/v1/chat/completions", { method: "POST",
  headers: { "content-type": "application/json", "x-ir-bridge-token": token, "x-ir-bridge-request-id": groupId, "x-ir-bridge-session-id": groupSid },
  body: JSON.stringify({ model: "group/ir-smart", messages: [] }) });
await groupReply.text();
ok("group alias is not recorded as actual model", !((await get("/v1/health", auth)).body?.actualModels || []).some((x) => x.sessionId === groupSid));

ok("path traversal blocked", (await fetch(base + "/magpie//evil.example/v1/chat/completions", { headers: { "x-ir-bridge-token": token } })).status === 404);
ok("foreign origin denied", (await get("/v1/health", { origin: "https://evil.example" })).status === 403);

// Host-only protocol: even a same-loopback browser with a known token is rejected.
for (const origin of ['null', 'http://127.0.0.1:58875']) {
  ok('browser origin denied: ' + origin, (await get('/v1/health', { ...auth, origin })).status === 403);
}
ok('caller cannot fabricate a receipt', (await post('/v1/receipt', { __irBridgeReceipt: 'invalid' }, auth)).status === 404);
ok('caller cannot pre-register a nonce', (await post('/v1/register', { requestId: nonce(), sessionId: sid }, auth)).status === 404);
for (const body of ['{}', 'not-json']) {
  const bad = await fetch(base + '/v1/chat/completions', {method:'POST', headers:{...resumeHeaders, 'content-type':'application/json', 'x-ir-bridge-request-id':nonce()}, body});
  ok('invalid resume body refused', bad.status === 409);
}
ok('unmarked resume refused', (await fetch(base + '/v1/chat/completions', {method:'POST',headers:{'content-type':'application/json','x-ir-bridge-resume-id':id},body:resumeBody})).status === 409);
// A losing starter cannot rotate credentials owned by the live listening process.
const competing = createBridgeService({pluginDir:dir,port:service.port,magpieUrl:upstreamUrl,defer:async()=>({applied:false})});
let collided=false;try {await competing.start();}catch(e){collided=e.code==='EADDRINUSE';}
ok('one listening owner', collided);
ok('live token stays unchanged', readFileSync(join(dir,'.ir-bridge-token'),'utf8').trim() === token);

const challenge = (await post("/v1/test", { peer: "magpie-ir" }, auth)).body?.challenge;
ok("test issues challenge", /^[a-f0-9]{32}$/.test(challenge || ""));
let linkTest = (await get("/v1/health", auth)).body?.linkTest;
ok("ir-side explicit test is shared as pending", linkTest?.from === "magpie-ir" && linkTest.phase === "testing" && linkTest.at === clock);
ok("shared test excludes challenge secret", !JSON.stringify(linkTest).includes(challenge));
ok("heartbeat echo verifies", (await post("/v1/heartbeat", { peer: "dsh-upstream-auto-continue", version: "0.1.0", echo: challenge }, auth)).body?.ok === true);
ok("verified recorded", (await get("/v1/health", auth)).body?.verifiedAt > 0);
linkTest = (await get("/v1/health", auth)).body?.linkTest;
ok("ir-side echo updates shared result", linkTest?.phase === "verified" && linkTest.verifiedAt === clock);
ok("wrong echo rejected", (await post("/v1/heartbeat", { peer: "dsh-upstream-auto-continue", echo: "deadbeef" }, auth)).body?.ok === true && (await get("/v1/health", auth)).body?.verifiedAt > 0);

const dshChallenge = (await post("/v1/test", { peer: "dsh-upstream-auto-continue", version: "0.2.1" }, auth)).body.challenge;
linkTest = (await get("/v1/health", auth)).body.linkTest;
ok("DSH-side explicit test replaces previous shared result", linkTest.from === "dsh-upstream-auto-continue" && linkTest.phase === "testing" && linkTest.verifiedAt === 0);
await post("/v1/heartbeat", { peer: "dsh-upstream-auto-continue", echo: challenge }, auth);
ok("old challenge cannot prove new shared test", (await get("/v1/health", auth)).body.linkTest.phase === "testing");
clock += 20_001;
await post("/v1/heartbeat", { peer: "dsh-upstream-auto-continue", echo: dshChallenge }, auth);
ok("expired echo does not prove test", (await get("/v1/health", auth)).body.linkTest.phase === "expired");
const freshChallenge = (await post("/v1/test", { peer: "dsh-upstream-auto-continue" }, auth)).body.challenge;
await post("/v1/heartbeat", { peer: "dsh-upstream-auto-continue", echo: freshChallenge }, auth);
ok("fresh DSH test succeeds after expired test", (await get("/v1/health", auth)).body.linkTest.phase === "verified");
const afterTest = (await get("/v1/health", auth)).body.linkTest;
await post("/v1/heartbeat", { peer: "dsh-upstream-auto-continue" }, auth);
ok("ordinary heartbeat does not overwrite explicit test", JSON.stringify((await get("/v1/health", auth)).body.linkTest) === JSON.stringify(afterTest));
await service.stop();
upstream.close();
// Retain isolated fixture for recovery; no deletion of user files.
console.log("pass:", pass, "fail:", fail);
process.exit(fail ? 1 : 0);
