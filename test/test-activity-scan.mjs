// lib/activity-scan.mjs 的离线单元测试。
// 只用 os.tmpdir() 下的临时目录：不读真实 magpie 配置、不发网络请求、
// 不碰 C:\Users\10975\.config\magpie，也不依赖仓库里的任何数据文件。
// 运行：node test-activity-scan.mjs；有用例失败时 process.exitCode = 1。

import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVITY_FEATURES,
  readActivityCursor,
  writeActivityCursor,
  scanActivity,
} from "../lib/activity-scan.mjs";

const ROOT = await mkdtemp(join(tmpdir(), "ir-activity-scan-"));
let dirSeq = 0;
let total = 0;
let failed = 0;

async function test(name, fn) {
  total++;
  try {
    await fn();
    console.log("PASS " + name);
  } catch (err) {
    failed++;
    console.log("FAIL " + name + " :: " + (err && err.message ? err.message : String(err)));
  }
}

// 每个用例一个独立归档目录，互不影响。
async function archiveDir() {
  const dir = join(ROOT, "case-" + (++dirSeq));
  await mkdir(dir, { recursive: true });
  return dir;
}

function makeArchive(options = {}) {
  const {
    provider = "p1", model = "m1", status = 200,
    time = "2026-12-11T10:10:59.000Z",
    request = {}, response = {}, responseBody,
  } = options;
  return {
    id: "",
    call: { provider, model, status, time },
    request: { body: typeof request === "string" ? request : JSON.stringify(request) },
    response: {
      status,
      body: responseBody !== undefined ? responseBody
        : typeof response === "string" ? response : JSON.stringify(response),
    },
  };
}

// 写入 archiveDir/YYYY-MM-DD/<name>.json，返回归档 id（也就是 cursor 的形态）。
async function putArchive(dir, day, name, archive) {
  await mkdir(join(dir, day), { recursive: true });
  const text = typeof archive === "string" ? archive : JSON.stringify(archive);
  await writeFile(join(dir, day, name + ".json"), text, "utf8");
  return day + "/" + name;
}

function sse(chunks) {
  return chunks.map((c) => "data: " + (typeof c === "string" ? c : JSON.stringify(c))).join("\n\n")
    + "\n\ndata: [DONE]\n\n";
}

function delta(content) {
  return { choices: [{ index: 0, delta: { content } }] };
}

const COMPRESS = { settings: { compressOn: true }, compressGroup: "ir-compress" };

await test("导出名与 ACTIVITY_FEATURES 内容", async () => {
  assert.deepEqual(ACTIVITY_FEATURES, ["chatLimit", "compress", "upstream", "image"]);
  assert.equal(typeof scanActivity, "function");
  assert.equal(typeof readActivityCursor, "function");
  assert.equal(typeof writeActivityCursor, "function");
});

await test("compress 命中：改写后的 model 等于压缩组", async () => {
  const dir = await archiveDir();
  const id = await putArchive(dir, "2026-12-11", "101059-aaaa", makeArchive({
    provider: "provA", model: "deepseek-chat",
    request: { model: "group/ir-compress", messages: [] },
  }));
  const { events, cursor } = await scanActivity({ archiveDir: dir, ...COMPRESS });
  assert.equal(events.length, 1);
  const ev = events[0];
  assert.equal(ev.feature, "compress");
  assert.equal(ev.provider, "provA");
  assert.equal(ev.model, "deepseek-chat");
  assert.equal(ev.detail, "压缩请求改走 ir-compress，实际用 deepseek-chat");
  assert.equal(ev.ref, id);
  assert.equal(ev.at, Date.parse("2026-12-11T10:10:59.000Z"));
  assert.equal(cursor, id);
});

await test("compress 未命中：走的是别的组", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-bbbb", makeArchive({
    request: { model: "group/other-group" },
  }));
  const { events } = await scanActivity({ archiveDir: dir, ...COMPRESS });
  assert.equal(events.length, 0);
});

await test("compress 未命中：compressOn 关闭", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-cccc", makeArchive({
    request: { model: "group/ir-compress" },
  }));
  const { events } = await scanActivity({
    archiveDir: dir, settings: { compressOn: false }, compressGroup: "ir-compress",
  });
  assert.equal(events.length, 0);
});

await test("upstream message：默认状态表命中 403", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-dddd", makeArchive({ status: 403 }));
  const { events } = await scanActivity({ archiveDir: dir, settings: { messageGuard: true } });
  assert.equal(events.length, 1);
  assert.equal(events[0].feature, "upstream");
  assert.equal(events[0].kind, "message");
  assert.equal(events[0].detail, "HTTP 403");
});

await test("upstream message：自定义 messageStatuses 生效", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-eeee", makeArchive({ status: 500 }));
  await putArchive(dir, "2026-12-11", "101060-ffff", makeArchive({ status: 403 }));
  const { events } = await scanActivity({
    archiveDir: dir, settings: { messageGuard: true, messageStatuses: [500] },
  });
  // 自定义表只有 500：500 命中，默认表里的 403 反而不再算。
  assert.equal(events.length, 1);
  assert.equal(events[0].detail, "HTTP 500");
});

await test("upstream message：messageGuard 关闭不产生事件", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-gggg", makeArchive({ status: 401 }));
  const { events } = await scanActivity({ archiveDir: dir, settings: { messageGuard: false } });
  assert.equal(events.length, 0);
});

await test("upstream content：SSE 正文命中关键词且无工具调用", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-hhhh", makeArchive({
    responseBody: sse([delta("上游返回："), delta("API不可调用，请稍后再试")]),
  }));
  const { events } = await scanActivity({ archiveDir: dir, settings: { upstreamGuard: true } });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "content");
  assert.equal(events[0].detail, "命中「API不可调用」");
  // detail 不允许带回复原文。
  assert.ok(!events[0].detail.includes("请稍后再试"));
});

await test("upstream content：取命中最长的关键词", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-iiii", makeArchive({
    responseBody: sse([delta("API不可调用")]),
  }));
  const { events } = await scanActivity({
    archiveDir: dir,
    settings: { upstreamGuard: true, upstreamKeywords: ["不可调用", "API不可调用"] },
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].detail, "命中「API不可调用」");
});

await test("upstream content：命中但有工具调用，不产生事件", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-jjjj", makeArchive({
    responseBody: sse([
      { choices: [{ delta: { tool_calls: [{ id: "call1", type: "function", function: { name: "f", arguments: "" } }] } }] },
      delta("API不可调用"),
    ]),
  }));
  await putArchive(dir, "2026-12-11", "101060-kkkk", makeArchive({
    responseBody: sse([delta("API不可调用"), { choices: [{ delta: { function_call: { name: "f" } } }] }]),
  }));
  const { events } = await scanActivity({ archiveDir: dir, settings: { upstreamGuard: true } });
  assert.equal(events.length, 0);
});

await test("upstream content：非 200 不做正文判定，upstreamGuard 关闭不做判定", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-llll", makeArchive({
    status: 500, responseBody: sse([delta("API不可调用")]),
  }));
  await putArchive(dir, "2026-12-11", "101060-mmmm", makeArchive({
    responseBody: sse([delta("API不可调用")]),
  }));
  const first = await scanActivity({ archiveDir: dir, settings: { upstreamGuard: true } });
  assert.equal(first.events.length, 1); // 只有第二个文件（200）命中
  const off = await scanActivity({ archiveDir: dir, settings: { upstreamGuard: false } });
  assert.equal(off.events.length, 0);
});

await test("upstream content：非 SSE 整段 JSON 也能解析", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-nnnn", makeArchive({
    responseBody: JSON.stringify({ choices: [{ message: { content: "API不可调用" } }] }, null, 2),
  }));
  const { events } = await scanActivity({ archiveDir: dir, settings: { upstreamGuard: true } });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "content");
});

await test("upstream content：兼容 Anthropic 与 Responses 的流式格式", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101058-oooo0", makeArchive({
    responseBody: "event: content_block_start\n"
      + 'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"f","input":{}}}\n\n'
      + "event: content_block_delta\n"
      + 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"API不可调用"}}\n\n'
      + "data: [DONE]\n\n",
  }));
  await putArchive(dir, "2026-12-11", "101059-oooo", makeArchive({
    responseBody: "event: content_block_delta\n"
      + 'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"API不可调用"}}\n\n'
      + "data: [DONE]\n\n",
  }));
  await putArchive(dir, "2026-12-11", "101060-pppp", makeArchive({
    responseBody: sse([{ type: "response.output_text.delta", delta: "API不可调用" }]),
  }));
  await putArchive(dir, "2026-12-11", "101061-qqqq", makeArchive({
    responseBody: sse([
      { type: "response.output_text.delta", delta: "API不可调用" },
      { type: "response.function_call_arguments.delta", delta: "{}" },
    ]),
  }));
  const { events } = await scanActivity({ archiveDir: dir, settings: { upstreamGuard: true } });
  // Anthropic 纯文本 + Responses 纯文本各一条；带 tool_use / function_call 的两条不算。
  assert.equal(events.length, 2);
  assert.deepEqual(events.map((e) => e.kind), ["content", "content"]);
  assert.deepEqual(events.map((e) => e.ref), ["2026-12-11/101059-oooo", "2026-12-11/101060-pppp"]);
});

await test("chatLimit：只消费当前标准名单，记录配置匹配而非执行", async () => {
  const dir = await archiveDir();
  const id = await putArchive(dir, "2026-12-11", "101059-rrrr", makeArchive({
    provider: "provB", model: "actual-model",
    request: { model: "group/g1", tools: [{ type: "function", function: { name: "f" } }] },
  }));
  const { events } = await scanActivity({
    archiveDir: dir,
    chatOnlyByGroup: { g1: ["p1|api-a", "p3|api-c"] },
    groups: { g1: { members: ["p2/wrong"] } },
    callLimits: { "p2|wrong": { limit: "chat" } },
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].feature, "chatLimit");
  assert.equal(events[0].provider, "provB");
  assert.equal(events[0].model, "actual-model");
  assert.equal(events[0].kind, "configured-match");
  assert.equal(events[0].ref, id);
  assert.equal(events[0].at, Date.parse("2026-12-11T10:10:59.000Z"));
  assert.equal(events[0].detail, "按当前配置匹配 2 个仅聊天模型：p1/api-a、p3/api-c；不代表历史请求已置后或跳过");
});

await test("chatLimit：名单去重、同名不同供应商区分、超过两个引用省略", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-ssss", makeArchive({
    request: { model: "group/g1", tools: [{}] },
  }));
  const { events } = await scanActivity({
    archiveDir: dir,
    chatOnlyByGroup: { g1: ["p1|a", "p1|a", " p1|a ", "p2|a", "p1|c", null, {}, 1, "", "p1/invalid", "|bad", "p1|"] },
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "configured-match");
  assert.equal(events[0].detail, "按当前配置匹配 3 个仅聊天模型：p1/a、p2/a…；不代表历史请求已置后或跳过");
});

await test("chatLimit：不再读取旧 groups 和 callLimits，也不展开嵌套组", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-tttt", makeArchive({
    request: { model: "group/outer", tools: [{}] },
  }));
  const legacy = {
    archiveDir: dir,
    groups: { outer: { members: ["group/inner"] }, inner: { members: ["group/outer", "p9/only-chat"] } },
    callLimits: { "p9|only-chat": { limit: "chat" } },
  };
  assert.deepEqual((await scanActivity(legacy)).events, []);
  assert.deepEqual((await scanActivity({ ...legacy, chatOnlyByGroup: { inner: ["p9|only-chat"] } })).events, []);
  const { events } = await scanActivity({ ...legacy, chatOnlyByGroup: { outer: ["p9|only-chat"] } });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "configured-match");
  assert.equal(events[0].detail, "按当前配置匹配 1 个仅聊天模型：p9/only-chat；不代表历史请求已置后或跳过");
});

await test("chatLimit 未命中：无工具 / 非组模型 / 空工具 / 未列出的组", async () => {
  const dir = await archiveDir();
  for (const [name, request] of [
    ["101059-uuuu", { model: "group/g1" }],
    ["101060-vvvv", { model: "p1/api-a", tools: [{}] }],
    ["101061-wwww", { model: "group/g1", tools: [], tool_choice: "none" }],
    ["101062-xxxx", { model: "group/unlisted", tools: [{}] }],
  ]) await putArchive(dir, "2026-12-11", name, makeArchive({ request }));
  const { events } = await scanActivity({ archiveDir: dir, chatOnlyByGroup: { g1: ["p1|api-a"] } });
  assert.equal(events.length, 0);
});

await test("chatLimit：tool_choice 与旧 functions 定义也标记配置匹配", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-choice", makeArchive({
    request: { model: "group/g1", tool_choice: { type: "function", function: { name: "f" } } },
  }));
  await putArchive(dir, "2026-12-11", "101060-functions", makeArchive({
    request: { model: "group/g1", functions: [{ name: "f" }] },
  }));
  const { events } = await scanActivity({ archiveDir: dir, chatOnlyByGroup: { g1: ["p1|api-a"] } });
  assert.deepEqual(events.map((e) => e.kind), ["configured-match", "configured-match"]);
});

await test("chatLimit：缺失或畸形名单不命中、不抛出", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-invalid", makeArchive({
    request: { model: "group/g1", tools: [{}] },
  }));
  for (const chatOnlyByGroup of [undefined, null, [], "invalid", { g1: null }, { g1: "p1|a" }, { g1: [null, 1, {}, "invalid"] }]) {
    assert.deepEqual((await scanActivity({ archiveDir: dir, chatOnlyByGroup })).events, []);
  }
});
await test("image：开启 imageDedupe/imageNormalize 也不产生事件", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-xxxx", makeArchive({
    request: {
      model: "p1/m1",
      messages: [{ role: "user", content: [
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      ] }],
    },
  }));
  const { events } = await scanActivity({
    archiveDir: dir, settings: { imageDedupe: true, imageNormalize: true },
  });
  assert.equal(events.length, 0);
});

await test("同一归档可产生多条事件（chatLimit + compress + message）", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-11", "101059-yyyy", makeArchive({
    status: 400,
    request: { model: "group/ir-compress", tools: [{}] },
  }));
  const { events } = await scanActivity({
    archiveDir: dir,
    settings: { compressOn: true, messageGuard: true },
    compressGroup: "ir-compress",
    chatOnlyByGroup: { "ir-compress": ["p1|api-a"] },
  });
  assert.deepEqual(events.map((e) => e.feature).sort(), ["chatLimit", "compress", "upstream"]);
});

await test("cursor 跳过已处理的文件", async () => {
  const dir = await archiveDir();
  const first = await putArchive(dir, "2026-12-10", "235959-0001", makeArchive({
    request: { model: "group/ir-compress" },
  }));
  const second = await putArchive(dir, "2026-12-11", "101059-0002", makeArchive({
    request: { model: "group/ir-compress" },
  }));
  const third = await putArchive(dir, "2026-12-11", "101100-0003", makeArchive({
    request: { model: "group/ir-compress" },
  }));
  const { events, cursor } = await scanActivity({ archiveDir: dir, cursor: first, ...COMPRESS });
  assert.deepEqual(events.map((e) => e.ref), [second, third]);
  assert.equal(cursor, third);
  // 再扫一次：没有新文件，events 为空，cursor 不动。
  const again = await scanActivity({ archiveDir: dir, cursor, ...COMPRESS });
  assert.equal(again.events.length, 0);
  assert.equal(again.cursor, third);
});

await test("cap 截断：cursor 只推进到已处理处，下轮接着扫", async () => {
  const dir = await archiveDir();
  const ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await putArchive(dir, "2026-12-11", "10105" + i + "-cap" + i, makeArchive({
      request: { model: "group/ir-compress" },
    })));
  }
  const one = await scanActivity({ archiveDir: dir, cap: 2, ...COMPRESS });
  assert.equal(one.events.length, 2);
  assert.equal(one.cursor, ids[1]);
  const two = await scanActivity({ archiveDir: dir, cursor: one.cursor, cap: 2, ...COMPRESS });
  assert.deepEqual(two.events.map((e) => e.ref), [ids[2], ids[3]]);
  assert.equal(two.cursor, ids[3]);
  const three = await scanActivity({ archiveDir: dir, cursor: two.cursor, cap: 2, ...COMPRESS });
  assert.deepEqual(three.events.map((e) => e.ref), [ids[4]]);
  assert.equal(three.cursor, ids[4]);
});

await test("cap 上限 200、events 最旧→最新", async () => {
  const dir = await archiveDir();
  const ids = [];
  for (const [day, name] of [["2026-12-11", "101100-b"], ["2026-12-10", "235959-a"], ["2026-12-11", "101059-c"]]) {
    ids.push(await putArchive(dir, day, name, makeArchive({
      time: "", // 顺便验证：call.time 缺失时退回归档 id 里的 UTC 时间
      request: { model: "group/ir-compress" },
    })));
  }
  const { events } = await scanActivity({ archiveDir: dir, cap: 99999, ...COMPRESS });
  assert.deepEqual(events.map((e) => e.ref), [ids[1], ids[2], ids[0]]);
  assert.equal(events[1].at, Date.UTC(2026, 11, 11, 10, 10, 59));
});

await test("坏文件、超大文件、字段缺失都不中断扫描", async () => {
  const dir = await archiveDir();
  const bad = await putArchive(dir, "2026-12-11", "101059-bad0", "{ 这不是 JSON");
  const noCall = await putArchive(dir, "2026-12-11", "101100-bad1", JSON.stringify({ request: {} }));
  const noRequestBody = await putArchive(dir, "2026-12-11", "101101-bad2", JSON.stringify({
    call: { provider: "p", model: "m", status: 200 }, request: {}, response: { body: "{}" },
  }));
  const noResponseBody = await putArchive(dir, "2026-12-11", "101102-bad3", JSON.stringify({
    call: { provider: "p", model: "m", status: 200 }, request: { body: "{}" }, response: {},
  }));
  const noProvider = await putArchive(dir, "2026-12-11", "101103-bad4", JSON.stringify({
    call: { model: "m", status: 200 }, request: { body: "{}" }, response: { body: "{}" },
  }));
  const big = await putArchive(dir, "2026-12-11", "101104-big0",
    JSON.stringify({ call: { provider: "p", model: "m", status: 200 }, pad: "x".repeat(4 * 1024 * 1024 + 16) }));
  const good = await putArchive(dir, "2026-12-11", "101105-good", makeArchive({
    request: { model: "group/ir-compress" },
  }));
  const { events, cursor } = await scanActivity({ archiveDir: dir, ...COMPRESS });
  assert.equal(events.length, 1);
  assert.equal(events[0].ref, good);
  // 坏文件也算处理过：cursor 推进到最后一个好文件，不会每轮重扫。
  assert.equal(cursor, good);
  assert.ok([bad, noCall, noRequestBody, noResponseBody, noProvider, big].includes(cursor) === false);
});

await test("归档目录不存在 / 参数为空：不抛异常，cursor 原样返回", async () => {
  const missing = await scanActivity({ archiveDir: join(ROOT, "no-such-dir"), cursor: "keep/me", ...COMPRESS });
  assert.deepEqual(missing, { events: [], cursor: "keep/me" });
  const empty = await scanActivity();
  assert.deepEqual(empty, { events: [], cursor: "" });
  const junk = await scanActivity({ archiveDir: 123, settings: null, chatOnlyByGroup: null, cap: "x" });
  assert.deepEqual(junk, { events: [], cursor: "" });
});

await test("状态文件：写入后能读回，内容就是 {cursor}", async () => {
  const file = join(ROOT, "state", "activity.json");
  assert.equal(await readActivityCursor(file), ""); // 不存在
  assert.equal(await writeActivityCursor(file, "2026-12-11/101059-zzzz"), true);
  assert.equal(await readActivityCursor(file), "2026-12-11/101059-zzzz");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { cursor: "2026-12-11/101059-zzzz" });
  // 覆盖写也是原子的，读到的永远是完整 JSON。
  assert.equal(await writeActivityCursor(file, "2026-12-12/000000-next"), true);
  assert.equal(await readActivityCursor(file), "2026-12-12/000000-next");
});

await test("状态文件：损坏或字段不对返回空串", async () => {
  const dir = await archiveDir();
  const file = join(dir, "cursor.json");
  await writeFile(file, "{ 不是 JSON", "utf8");
  assert.equal(await readActivityCursor(file), "");
  await writeFile(file, JSON.stringify({ cursor: 123 }), "utf8");
  assert.equal(await readActivityCursor(file), "");
  await writeFile(file, JSON.stringify(["no cursor"]), "utf8");
  assert.equal(await readActivityCursor(file), "");
});

await test("状态文件：写入失败不抛异常，返回 false", async () => {
  const blocker = join(ROOT, "blocker");
  await writeFile(blocker, "我是个普通文件", "utf8");
  // 父路径是普通文件，mkdir/writeFile 必然失败；失败也不许抛给宿主。
  assert.equal(await writeActivityCursor(join(blocker, "sub", "cursor.json"), "x"), false);
  assert.equal(await writeActivityCursor("", "x"), false);
});

await test("latest 模式只读取新增尾部，游标直达最新，不逐页补采旧积压", async () => {
  const dir = await archiveDir();
  const ids = [];
  for (let i = 0; i < 8; i++) ids.push(await putArchive(dir, "2026-12-16", "01060" + i + "-latest", makeArchive({
    time: "2026-12-16T01:06:0" + i + ".000Z", status: 400,
  })));
  const res = await scanActivity({ archiveDir: dir, latest: true, cap: 3, settings: { messageGuard: true } });
  assert.deepEqual(res.events.map(e => e.ref), ids.slice(-3));
  assert.equal(res.cursor, ids.at(-1));
  assert.equal(res.events[0].at, Date.parse("2026-12-16T01:06:05.000Z"));
  assert.deepEqual((await scanActivity({ archiveDir: dir, cursor: res.cursor, latest: true, settings: { messageGuard: true } })).events, []);
});
await test("文件名顺序不替代 call.time：真实事件时间排序", async () => {
  const dir = await archiveDir();
  await putArchive(dir, "2026-12-16", "010600-a", makeArchive({ time: "2026-12-16T02:00:00.000Z", status: 400 }));
  await putArchive(dir, "2026-12-16", "010601-b", makeArchive({ time: "2026-12-16T01:00:00.000Z", status: 400 }));
  const res = await scanActivity({ archiveDir: dir, settings: { messageGuard: true } });
  assert.deepEqual(res.events.map(e => e.at), [Date.parse("2026-12-16T01:00:00.000Z"), Date.parse("2026-12-16T02:00:00.000Z")]);
  assert.equal(res.cursor, "2026-12-16/010601-b");
});
console.log("SUMMARY " + total + " failed=" + failed);
if (failed > 0) process.exitCode = 1;

// 保留临时夹具供复核；不执行删除。
console.log("FIXTURES retained at " + ROOT);
