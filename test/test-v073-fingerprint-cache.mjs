// 0.7.3 参考库缓存回归（全部离线）：
//   * 普通加载只读本地缓存，缓存再旧也零网络；
//   * 同一 cacheFile/mtime 复用已解析的 detector；
//   * 文件时间变化或显式更新后，绝不复用旧 detector；
//   * 无缓存才调用下载加载器，显式更新仍以 ttl: 0 下载。
import { mkdtempSync, writeFileSync, utimesSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadFpDetector, refreshFpBank } from "../lib/fingerprint.mjs";

let pass = 0, fail = 0;
function ok(name, value) { if (value) pass++; else { fail++; console.log("FAIL", name); } }
function eq(name, got, want) {
  const same = JSON.stringify(got) === JSON.stringify(want);
  if (same) pass++; else { fail++; console.log("FAIL", name, "got", JSON.stringify(got), "want", JSON.stringify(want)); }
}

// 最小但结构完整的参考库缓存：空模型库 + 空 detector。
// SDK 对空库直接跳过评分结构校验，因此测试不必携带 6.7MB 真库。
function cacheBytes(builtAt) {
  const bank = Buffer.from(JSON.stringify({
    schema: "lmfpd-data-v1",
    detector_schema: "shared-detector-v2",
    built_at: builtAt,
    models: [],
    files: { "shared_detector.bin": { sha256: "fixture-" + builtAt, parts: [] } },
  }));
  const header = Buffer.from(JSON.stringify({
    schema: "shared-detector-v2",
    bank_built_at: builtAt,
    model_ids: [],
    response_counts: [],
  }));
  const detector = Buffer.alloc(Math.ceil((4 + header.length) / 4) * 4);
  detector.writeUInt32LE(header.length, 0);
  header.copy(detector, 4);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bank.length, 0);
  return Buffer.concat([length, bank, detector]);
}

const DIR = mkdtempSync(join(tmpdir(), "ir-v073-cache-"));
const CACHE = join(DIR, "data.bin");
const OLD_AT = "2025-01-02T03:04:05.000Z";
const NEW_AT = "2027-02-03T04:05:06.000Z";
const OLD_MTIME = new Date("2020-01-01T00:00:00.000Z");
const TOUCHED_MTIME = new Date("2021-01-01T00:00:00.000Z");
let staleDetector = null;

try {
  // ---------- 1. 旧缓存零网络 ----------
  writeFileSync(CACHE, cacheBytes(OLD_AT));
  utimesSync(CACHE, OLD_MTIME, OLD_MTIME);

  const realFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url) => {
    fetchCalls.push(String(url));
    throw new Error("测试期间不允许联网");
  };
  try {
    const first = await loadFpDetector(CACHE);
    eq("旧缓存可直接加载", first.builtAt, OLD_AT);
    eq("旧缓存加载零网络", fetchCalls, []);
    ok("返回可用的 detector", first.detector && typeof first.detector.analyze === "function");

    // ---------- 2. 同文件、同 mtime 进程内复用 ----------
    const second = await loadFpDetector(CACHE);
    ok("同文件同 mtime 复用 detector", first.detector === second.detector);
    eq("复用不改 builtAt", second.builtAt, OLD_AT);

    // ---------- 3. 文件时间变化后不得复用旧对象 ----------
    utimesSync(CACHE, TOUCHED_MTIME, TOUCHED_MTIME);
    const touched = await loadFpDetector(CACHE);
    ok("mtime 变化后重新加载 detector", touched.detector !== second.detector);
    eq("重新读取仍零网络", fetchCalls, []);
    staleDetector = touched.detector;
  } finally {
    globalThis.fetch = realFetch;
  }

  // ---------- 4. 无缓存才调用加载器；ttl 必须是 Infinity ----------
  const MISSING = join(DIR, "missing.bin");
  let loaderCalls = 0;
  let loaderOptions = null;
  const fakeDetector = { builtAt: "2026-06-01T00:00:00.000Z", analyze: () => null };
  const fakeLoader = async (options) => {
    loaderCalls++;
    loaderOptions = options;
    writeFileSync(options.cache, cacheBytes(fakeDetector.builtAt));
    return fakeDetector;
  };
  const downloaded = await loadFpDetector(MISSING, { loader: fakeLoader });
  eq("无缓存才调用一次加载器", loaderCalls, 1);
  eq("普通加载要求缓存优先", loaderOptions && loaderOptions.ttl, Infinity);
  eq("无缓存加载返回新库", downloaded.builtAt, fakeDetector.builtAt);
  const reused = await loadFpDetector(MISSING, { loader: fakeLoader });
  eq("下载后的缓存可直接复用", [loaderCalls, reused.detector === fakeDetector], [1, true]);

  // ---------- 5. 显式更新仍 ttl: 0 下载，并让普通加载换上新库 ----------
  let refreshOptions = null;
  const refreshed = await refreshFpBank(CACHE, {
    loader: async (options) => {
      refreshOptions = options;
      writeFileSync(options.cache, cacheBytes(NEW_AT));
      return { builtAt: NEW_AT };
    },
  });
  eq("显式更新成功", [refreshed.ok, refreshed.builtAt], [true, NEW_AT]);
  eq("显式更新仍强制下载", refreshOptions && refreshOptions.ttl, 0);
  const afterUpdate = await loadFpDetector(CACHE);
  eq("更新后读到新库", afterUpdate.builtAt, NEW_AT);
  ok("更新后不复用旧 detector", afterUpdate.detector !== staleDetector);

  // 更新后的缓存同样可以直接复用。
  const afterUpdateAgain = await loadFpDetector(CACHE);
  ok("更新后的同版本仍可复用", afterUpdate.detector === afterUpdateAgain.detector);

  // 写盘内容确实是新库（防止仅缓存对象自己改了 builtAt）。
  const bytes = readFileSync(CACHE);
  const bundleLength = bytes.readUInt32LE(0);
  const bundle = JSON.parse(bytes.subarray(4, 4 + bundleLength).toString("utf8"));
  eq("磁盘缓存也已替换", bundle.built_at, NEW_AT);
} finally {
  rmSync(DIR, { recursive: true, force: true });
}

console.log(pass + " pass / " + fail + " fail");
process.exit(fail ? 1 : 0);
