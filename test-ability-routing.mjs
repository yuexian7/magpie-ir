import assert from "node:assert/strict";
import { readFileSync, cpSync, mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
import { make } from "./routing-core.mjs";
import { ABILITY_SOURCES, abilityValue } from "./lib/ability-sources.mjs";
import { normalizeScheme, normalizeSchemes, validateScheme, BUILTIN } from "./lib/schemes.mjs";
import { auditTree } from "./lib/middleware-audit.mjs";

const step = (account = "any", sort = "smartest") => ({ billing: "any", account, filter: "any", sort });
const scheme = (slug, abilitySource, account) => ({ slug, name: slug, enabled: true, abilitySource, steps: [step(account)] });
const scores = (coding) => ({ coding });
const infos = [
  { intelligence: 99, abilityScores: scores(30), abilityRanks: { abilityIndex: 2, coding: 41 }, account: "a", model: "old", releasedAt: 1 },
  { intelligence: 50, abilityScores: scores(90), abilityRanks: { abilityIndex: 4, coding: 20 }, account: "a", model: "new", releasedAt: 2 },
  { intelligence: 100, abilityScores: scores(null), account: "b", model: "missing" },
  { intelligence: 0, abilityScores: scores(0), abilityRanks: { abilityIndex: 5, coding: 42 }, account: "b", model: "zero" },
  { intelligence: 70, abilityScores: scores(75), abilityRanks: { abilityIndex: 3, coding: 21 }, account: "c", model: "mid" },
];
const seats = infos.map((x, i) => ({ key: String(i), model: x.model }));
const pools = { p: Object.fromEntries(infos.map((x, i) => [String(i), x])) };
const before = JSON.stringify(infos);
const strategies = make({ pools, schemes: [scheme("total"), scheme("code", "coding"), scheme("account", "coding", "accountSmartest")] });
assert.deepEqual(strategies.total("p", seats), [0, 4, 1, 3, 2]);
assert.deepEqual(strategies.code("p", seats), [1, 4, 0, 3, 2]);
assert.deepEqual(strategies.account("p", seats), [1, 4, 3, 0, 2]);
for (const key of ["total", "code", "account"]) assert.deepEqual(strategies[key].explain("p", seats).seq, strategies[key]("p", seats));
assert.deepEqual(strategies.total("p", seats), [0, 4, 1, 3, 2], "a second scheme must not mutate totals");
assert.equal(JSON.stringify(infos), before);
const expected = { keepStrong: [1], dropStrong: [4, 0, 3], keepMidAbility: [4], dropMidAbility: [1, 0, 3], keepWeak: [0, 3], dropWeak: [1, 4] };
for (const [rule, selected] of Object.entries(expected)) {
  const strategy = make({ pools, schemes: [scheme("test", "coding", rule)] }).test;
  const report = strategy.explain("p", seats);
  assert.deepEqual(report.rules[0].selected, selected, rule);
  assert.deepEqual(report.seq, strategy("p", seats));
  assert.ok(!report.rules[0].selected.includes(2), "missing dimension cannot pass keep/drop");
}
for (const source of Object.keys(ABILITY_SOURCES)) {
  const info = { intelligence: 55, abilityScores: { [source]: 0 } };
  assert.equal(abilityValue(info, source), source === "abilityIndex" ? 55 : 0);
  assert.equal(abilityValue({ intelligence: 99 }, source), source === "abilityIndex" ? 99 : null);
  const data = { pools: { p: { a: { intelligence: 99, abilityScores: { [source]: 90 }, abilityRanks: { [source]: 2 } }, b: { intelligence: 1, abilityScores: { [source]: 10 }, abilityRanks: { [source]: 1 } } } }, schemes: [scheme("test", source)] };
  assert.deepEqual(make(data).test("p", [{ key: "a" }, { key: "b" }]), [1, 0], "ranks, not manual or dimension scores, control routing");
}
const unknown = { pools: { p: { a: { intelligence: 99, account: "a", releasedAt: 1 }, b: { intelligence: 1, account: "a", releasedAt: 2 } } }, schemes: [scheme("fallback", "coding", "accountSmartest")] };
assert.deepEqual(make(unknown).fallback("p", [{ key: "a" }, { key: "b" }]), [1, 0], "all missing retains released-date representative fallback");
assert.equal(normalizeScheme({ id: "old", name: "old", steps: [{ main: "paid", sub: "speed" }] }).abilitySource, "abilityIndex");
assert.equal(normalizeScheme({ ...BUILTIN, abilitySource: "reasoning" }).abilitySource, "reasoning");
assert.equal(normalizeScheme({ id: "copy", name: "copy", abilitySource: "coding" }).abilitySource, "coding");
assert.equal(normalizeSchemes([{ ...BUILTIN, abilitySource: "coding" }])[0].abilitySource, "coding");
assert.equal(normalizeScheme({ name: "bad", abilitySource: "bogus" }).abilitySource, "abilityIndex");
assert.ok(validateScheme({ name: "bad", abilitySource: "bogus", steps: [step()] }).length);
assert.ok(validateScheme({ name: "bad", abilitySource: ["coding"], steps: [step()] }).length);
const boundaryPools = { p: { a: { intelligence: 99, abilityRanks: { coding: 20 } }, b: { intelligence: 99, abilityRanks: { coding: 40 } } } };
const boundarySeats = [{ key: "a" }, { key: "b" }];
const boundaryData = { pools: boundaryPools, classification: { abilityMode: "rank", strong: 20, weak: 40, strongEqual: false, weakEqual: true }, schemes: [scheme("strong", "coding", "keepStrong"), scheme("weak", "coding", "keepWeak")] };
assert.deepEqual(make(boundaryData).strong.explain("p", boundarySeats).rules[0].selected, []);
assert.deepEqual(make(boundaryData).weak.explain("p", boundarySeats).rules[0].selected, [1]);
assert.equal(validateScheme({ name: "old", steps: [step()] }).length, 0);
assert.deepEqual(await auditTree({ root: resolve("."), entry: resolve("routing-core.mjs"), readFile: file => readFileSync(file, "utf8") }), []);

// First-install isolated host: test serialized pools, modelInfo, provider data and generated module graph.
const root = resolve("."), work = mkdtempSync(join(tmpdir(), "ir-ability-routing-")), cfg = join(work, "cfg");
mkdirSync(cfg); mkdirSync(join(work, "page"));
for (const name of ["host.js", "routing-core.mjs", "package.json", "lib"]) cpSync(join(root, name), join(work, name), { recursive: true });
const write = (name, data) => writeFileSync(join(cfg, name), JSON.stringify(data));
write("providers.json", { providers: [{ id: "p", models: ["m"] }, { id: "q", models: ["n"] }, ...["r", "s"].map(id => ({ id, models: ["gpt-5-fast"] }))], groups: [{ id: "g", placed: ["p/m", "q/n"], members: ["p/m", "q/n"] }, { id: "variants", placed: ["r/gpt-5-fast", "s/gpt-5-fast"], members: ["r/gpt-5-fast", "s/gpt-5-fast"] }] });
write("plugin-providers.json", [{ id: "p", accounts: [{ accountId: "a" }], models: [{ id: "m", name: "m", rate: 1 }] }, { id: "q", accounts: [{ accountId: "a" }], models: [{ id: "n", name: "n", rate: 1 }] }, ...["r", "s"].map(id => ({ id, accounts: [{ accountId: "a" }], models: [{ id: "gpt-5-fast", name: "GPT 5 Fast", rate: 1 }] }))]);
for (const name of ["quotas.json", "quota-history.json", "credits-daily.json", "settings.json"]) write(name, {});
writeFileSync(join(cfg, "usage.jsonl"), "");
writeFileSync(join(work, ".ir-model-library.json"), JSON.stringify({ fetchedAt: Date.now(), models: [{ id: "m", abilityIndex: 90, intelligenceScore: 80, productivityScore: 70, dimensions: { intellect: { coding: 10 } } }, { id: "n", abilityIndex: 20, dimensions: { intellect: { coding: 95 } } }, { id: "gpt-5", name: "GPT 5", abilityIndex: 0 }] }));
const options = { disableModelLibrary: true, schemes: [{ id: "code", name: "code", enabled: true, abilitySource: "coding", steps: [step()] }, { id: "total", name: "total", enabled: true, steps: [step()] }], abilityScores: { "p|m": { value: 100 }, "q|n": { value: 0 } }, actualModels: { "s||gpt-5-fast": { id: "gpt-5", name: "GPT 5" } } };
write("plugins.json", { plugins: [{ spec: work, options }] });
const app = (await import(pathToFileURL(join(work, "host.js")))).default({ directory: cfg }, options);
try {
  const deadline = Date.now() + 8000;
  while (!existsSync(join(work, "page", "data-version.js")) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  const text = readFileSync(join(work, "page", "data.js"), "utf8");
  const data = JSON.parse(text.slice(text.indexOf(" = ") + 3).trim().replace(/;$/, ""));
  assert.deepEqual(data.abilitySources, ABILITY_SOURCES);
  assert.equal(data.routingData.schemes.find(s => s.slug === "code").abilitySource, "coding");
  assert.equal(data.routingData.schemes.find(s => s.slug === "total").abilitySource, "abilityIndex");
  for (const info of [data.routingData.modelInfo["p|m"], data.routingData.pools["group/g"].p, data.routingData.providers.p]) {
    assert.equal(info.abilityScores.coding, 10);
    assert.equal(Object.keys(info.abilityScores).length, 15);
    assert.equal(info.intelligence, 100, "manual score remains available for display and endurance");
    assert.equal(info.abilityRanks.coding, 2);
    assert.equal(info.abilityRanks.abilityIndex, 1);
  }
  assert.equal(data.rows.find(r => r.providerId === "q").models[0].intelligence, 0);
  assert.equal(data.routingData.modelInfo["q|n"].abilityScores.coding, 95);
  assert.equal(data.routingData.modelInfo["q|n"].abilityRanks.coding, 1);
  assert.equal(data.rows.find(r => r.providerId === "q").models[0].abilityRanks.abilityIndex, 2);
  const automaticVariant = data.rows.find(r => r.providerId === "r").models[0];
  assert.equal(automaticVariant.realModel.id, "gpt-5");
  assert.deepEqual(automaticVariant.abilityRanks, {}, "host automatic raw variant must not borrow base rank");
  assert.equal(automaticVariant.intelligence, 0, "host preserves zero endurance index");
  for (const info of [data.routingData.modelInfo["r|gpt-5-fast"], data.routingData.pools["group/variants"].r, data.routingData.providers.r]) assert.deepEqual(info.abilityRanks, {});
  for (const info of [data.routingData.modelInfo["s|gpt-5-fast"], data.routingData.pools["group/variants"].s, data.routingData.providers.s]) assert.equal(info.abilityRanks.abilityIndex, 3, "serialized explicit actual base rank");
  assert.deepEqual(await auditTree({ root: work, entry: join(work, "routing.mjs"), readFile: file => readFileSync(file, "utf8") }), []);
  const generated = await import(pathToFileURL(join(work, "routing.mjs")));
  assert.deepEqual(generated.strategies.code("group/g", [{ key: "p" }, { key: "q" }]), [1, 0]);
  assert.deepEqual(generated.strategies.total("group/g", [{ key: "p" }, { key: "q" }]), [0, 1]);
  assert.deepEqual(generated.strategies.total("group/variants", [{ key: "r" }, { key: "s" }]), [1, 0]);
} finally {
  await app.dispose();
  assert.ok(work.startsWith(join(tmpdir(), "ir-ability-routing-")));
  rmSync(work, { recursive: true, force: true });
}
console.log("ability routing: 15 sources, filters, representatives, isolation, migration, generated middleware and host data ok");
