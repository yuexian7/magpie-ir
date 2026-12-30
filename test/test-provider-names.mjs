// 供应商显示名从 Magpie 自身配置推导，不按 ID 写死，也不读真实用户配置。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProviderNames, providerDisplayName } from "../lib/provider-names.mjs";

assert.equal(providerDisplayName("google", {}, [{ id: "google", name: "Google Gemini" }]), "Google Gemini");
assert.equal(providerDisplayName("qoder-plugin", {}, [{ id: "qoder", name: "Qoder" }]), "Qoder");
assert.equal(providerDisplayName("zcode", { providers: [{ id: "zcode", name: "智谱" }] }, []), "智谱");
assert.equal(providerDisplayName("unknown", {}, []), "unknown");

const root = mkdtempSync(join(tmpdir(), "ir-provider-names-"));
try {
  mkdirSync(join(root, "cfg"));
  writeFileSync(join(root, ".ir-bridge-state.json"), JSON.stringify({ configDir: join(root, "cfg") }));
  writeFileSync(join(root, "cfg", "plugin-providers.json"), JSON.stringify([{ id: "google", name: "Google Gemini" }, { id: "qoder", name: "Qoder" }]));
  writeFileSync(join(root, "cfg", "providers.json"), JSON.stringify({ providers: [{ id: "zcode", name: "智谱" }] }));
  const names = createProviderNames(root);
  await names.refresh();
  assert.equal(names.nameOf("google"), "Google Gemini");
  assert.equal(names.nameOf("qoder-plugin"), "qoder-plugin");
  assert.equal(names.nameOf("zcode"), "智谱");
  assert.equal(names.nameOf("prov", "OnProvider Name"), "OnProvider Name");
  assert.equal(names.nameOf("prov"), "prov");
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log("provider names: OK");