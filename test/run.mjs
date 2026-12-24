#!/usr/bin/env node
// IR 测试入口：在仓库根目录运行。
// 用法：node test/run.mjs [关键字 ...] [--bail]
import { readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const args = process.argv.slice(2);
const bail = args.includes('--bail');
const filters = args.filter((arg) => !arg.startsWith('--'));
let files = readdirSync(HERE).filter((name) => /^test-.*\.mjs$/.test(name)).sort();
if (filters.length) files = files.filter((name) => filters.some((filter) => name.toLowerCase().includes(filter.toLowerCase())));
if (!files.length) {
  console.error(filters.length ? `没有匹配的测试：${filters.join(', ')}` : 'test/ 下没有测试文件');
  process.exit(1);
}

let failed = 0;
const failures = [];
const started = Date.now();
for (let index = 0; index < files.length; index++) {
  const name = files[index];
  const t0 = Date.now();
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(HERE, name)], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
    child.on('error', (error) => resolve({ code: 'ERROR', error: error.message }));
    child.on('close', (code, signal) => resolve({ code: code === null ? String(signal || 'SIGNAL') : code }));
  });
  const seconds = ((Date.now() - t0) / 1000).toFixed(1);
  const ok = result.code === 0;
  if (!ok) { failed++; failures.push(name); }
  console.log(`\n${ok ? 'PASS' : 'FAIL'} ${name} (${seconds}s)`);
  if (!ok && result.error) console.error(result.error);
  if (!ok && bail) break;
}

const seconds = ((Date.now() - started) / 1000).toFixed(1);
console.log(`\n测试完成：${files.length - failed}/${files.length} 通过，用时 ${seconds}s`);
if (failures.length) {
  console.log('未通过：');
  for (const name of failures) console.log(` - ${name}`);
  process.exit(1);
}
