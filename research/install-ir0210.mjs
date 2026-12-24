// 把当前仓库（0.20.6）装到本机 magpie 插件目录，带备份与逐文件校验。
// 只复制 git 跟踪的文件；用户的运行时状态（.ir-*、backups、page/data.js）一个都不动。
import { readFile, mkdir, copyFile, writeFile, rename } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, dirname, resolve } from 'node:path';

const root = process.cwd();
const dest = join(process.env.USERPROFILE, '.config', 'magpie', 'plugins', 'node_modules', 'magpie-intelligent-routing');
if (resolve(dest) === resolve(root)) throw Error('source is the install target');

const installed = JSON.parse(await readFile(join(dest, 'package.json'), 'utf8'));
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
if (installed.name !== 'magpie-intelligent-routing' || pkg.name !== installed.name) throw Error('unexpected package: ' + installed.name);
if (!['0.20.3', '0.20.4', '0.20.5', '0.20.6'].includes(installed.version)) throw Error('unexpected installed version: ' + installed.version);
if (pkg.version !== '0.21.0') throw Error('unexpected source version: ' + pkg.version);

// git 跟踪的文件＝应当发布的内容；research/ 下的临时脚本除外。
const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const files = tracked.filter((p) => !/^research\/(?!install-ir).+\.(mjs|md)$/.test(p));

const backup = join(dest, 'backups', 'before-0210-' + Date.now());
const swaps = [];
for (const name of files) {
  const data = await readFile(join(root, name));
  const path = join(dest, name);
  let old = null;
  try { old = await readFile(path); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (old?.equals(data)) continue;
  if (old) { const bak = join(backup, name); await mkdir(dirname(bak), { recursive: true }); await copyFile(path, bak); }
  swaps.push({ name, path, data, old });
}

await mkdir(backup, { recursive: true });
await writeFile(join(backup, 'manifest.json'), JSON.stringify({
  from: installed.version, to: pkg.version, source: root, at: new Date().toISOString(),
  files: swaps.map((s) => ({ name: s.name, existed: !!s.old })),
}, null, 2));

// 逐个原子替换并回读校验：中途失败也不会留下半截文件。
for (const { name, path, data, old } of swaps) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = path + '.ir0210.' + process.pid + '.tmp';
  await writeFile(tmp, data, { flag: 'wx' });
  let current = null;
  try { current = await readFile(path); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (old ? !current?.equals(old) : current !== null) throw Error('concurrent edit: ' + name);
  await rename(tmp, path);
  if (!(await readFile(path)).equals(data)) throw Error('verification failed: ' + name);
}

const check = JSON.parse(await readFile(join(dest, 'package.json'), 'utf8'));
console.log(JSON.stringify({ installed: dest, from: installed.version, to: check.version, replaced: swaps.length, total: files.length, backup }, null, 2));