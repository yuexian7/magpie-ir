import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 更新插件会替换整个 node_modules/<包名> 目录。状态必须迁到 configDir/ir，
// 否则 0.22.9 及更早的路由组选择、过滤、能力来源会被更新清空。
const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
const WORK = mkdtempSync(join(tmpdir(), 'ir-state-persist-'));
const CFG = join(WORK, 'cfg');
const PKG = join(CFG, 'plugins', 'node_modules', 'magpie-intelligent-routing');
mkdirSync(PKG, { recursive: true });
for (const f of ['host.js', 'routing-core.mjs', 'package.json']) cpSync(join(SRC, f), join(PKG, f));
cpSync(join(SRC, 'lib'), join(PKG, 'lib'), { recursive: true });
mkdirSync(join(CFG, 'backups'), { recursive: true });
writeFileSync(join(CFG, 'settings.json'), JSON.stringify({ chineseUnits: true, currency: 'cny' }));
writeFileSync(join(CFG, 'providers.json'), JSON.stringify({ providers: [{ id: 'p1', models: ['m1'] }], groups: [{ id: 'ir-one', placed: ['p1/m1'] }] }));
writeFileSync(join(CFG, 'plugin-providers.json'), JSON.stringify([{ id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1', rate: 1 }], accounts: [{ accountId: 'a1', key: 'k1' }] }]));
for (const f of ['quotas.json', 'quota-history.json', 'credits-daily.json']) writeFileSync(join(CFG, f), '{}');
writeFileSync(join(CFG, 'usage.jsonl'), '');
const saved = { firstSeen: 1, groupModelSelections: { 'ir-one': ['m1'] }, groupModelFilters: { 'ir-one': { noChat: true, imageOnly: false, filter: false } }, groupAbilitySources: { 'ir-one': 'coding' }, lastGroupEdit: 42 };
writeFileSync(join(PKG, '.ir-state.json'), JSON.stringify(saved));
mkdirSync(join(PKG, 'backups'), { recursive: true });
writeFileSync(join(PKG, 'backups', 'providers-old.json'), '{"kept":true}');
const plugin = (await import(pathToFileURL(join(PKG, 'host.js')).href + '?v=' + Date.now())).default;
const opts = { irRefreshAt: 1, schemes: [], manualPollMs: 100000, slowMs: 100000, disableModelLibrary: true };
const p1 = plugin({ directory: CFG }, { ...opts });
const durable = join(CFG, 'ir', '.ir-state.json');
assert.ok(existsSync(durable), '旧状态已迁移到持久目录');
const first = JSON.parse(readFileSync(durable, 'utf8'));
assert.deepEqual(first.groupModelSelections, saved.groupModelSelections, '路由组选择保留');
assert.deepEqual(first.groupModelFilters, saved.groupModelFilters, '过滤设置保留');
assert.equal(first.groupAbilitySources['ir-one'], 'coding', '能力来源保留');
assert.ok(existsSync(join(CFG, 'ir', 'backups', 'providers-old.json')), '旧备份一并迁移');
await p1.dispose();

// 模拟更新：旧包目录被整个替换，只剩新包（没有 .ir-state.json）。
unlinkSync(join(PKG, '.ir-state.json'));
rmSync(join(PKG, 'backups'), { recursive: true, force: true });
const p2 = plugin({ directory: CFG }, { ...opts });
const second = JSON.parse(readFileSync(durable, 'utf8'));
assert.deepEqual(second.groupModelSelections, saved.groupModelSelections, '更新后仍读取持久状态');
await p2.dispose();

// 新包若带来新的默认键，只补入持久状态，不能覆盖用户的路由组配置。
writeFileSync(join(PKG, '.ir-state.json'), JSON.stringify({ firstSeen: 999, newDefault: 'kept' }));
const p3 = plugin({ directory: CFG }, { ...opts });
const third = JSON.parse(readFileSync(durable, 'utf8'));
assert.equal(third.newDefault, 'kept', '新版本新增键被合并');
assert.deepEqual(third.groupModelSelections, saved.groupModelSelections, '新包默认状态不能覆盖用户配置');
await p3.dispose();
rmSync(WORK, { recursive: true, force: true });
console.log('state persistence: migration, update survival, new-key merge ok');