// Host lifecycle acceptance for the DIC-driven fingerprint test:
// the host only dispatches and follows the job; the bridge service owns the
// execution state and the reference bank.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const WORK = join(tmpdir(), 'ir-v073-dic-' + Date.now());
const CFG = join(WORK, 'cfg');
mkdirSync(CFG, { recursive: true });
cpSync('host.js', join(WORK, 'host.js'));
cpSync('routing-core.mjs', join(WORK, 'routing-core.mjs'));
for (const d of ['lib', 'page', 'vendor']) cpSync(d, join(WORK, d), { recursive: true });
for (const f of ['providers.json', 'quotas.json', 'quota-history.json', 'credits-daily.json', 'settings.json']) writeFileSync(join(CFG, f), JSON.stringify(f === 'providers.json' ? { providers: [{ id: 'p', models: ['m'] }], groups: [] } : {}));

const waitFor = async (fn, ms = 30000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 25)); }
  return null;
};
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const jobsOf = () => readJson(join(WORK, '.ir-jobs.json')) || {};

// The host must not open a chat frame or drive a browser any more.
const hostText = readFileSync('host.js', 'utf8');
assert.equal(/managePageFingerprint|runPageWorker/.test(hostText), false, '旧的发题流程已移除');
assert.ok(hostText.includes('runFingerprintJob'), '宿主改为跟进常驻 bridge 里的任务');
assert.ok(hostText.includes('mod.fpStart('), '宿主把请求交给本机桥接服务');

// Without a reachable bridge the host reports a clear error and finishes.
{
  const options = { disableModelLibrary: true, manualPollMs: 20, quotaPollMs: 60000, irRefreshAt: 0,
    irFingerprint: { token: 7100000001, provider: 'magpie', model: 'group/ir-all', reasoningEffort: 'high', rounds: 1 },
    schemes: [{ id: 'builtin-endurance', name: 'Smart', builtin: true, enabled: true, steps: [] }] };
  writeFileSync(join(CFG, 'plugins.json'), JSON.stringify({ plugins: [{ spec: WORK, options }] }));
  const plugin = (await import(pathToFileURL(join(WORK, 'host.js')).href)).default({ directory: CFG }, options);
  const job = await waitFor(() => { const j = jobsOf().fingerprint; return j && j.token === 7100000001 && (j.phase === 'error' || j.phase === 'done') ? j : null; });
  assert.ok(job, '没有桥接服务时也要有结论');
  assert.ok(/DIC|IR连接|桥接/.test(job.error || ''), '错误要说明是本机 DIC 没连上：' + (job.error || ''));
  await plugin.dispose();
}

console.log('fingerprint DIC lifecycle ok');
