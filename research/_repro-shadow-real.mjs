import fs from 'node:fs';
import { ruleTargetShadowing } from '../lib/route-preview.mjs';
const installed = 'C:/Users/10975/.config/magpie/plugins/node_modules/magpie-intelligent-routing';
const src = fs.readFileSync(installed + '/page/data.js','utf8');
const payload = JSON.parse(src.slice(src.indexOf('=')+1).trim().replace(/;\s*$/,''));
const cfg = JSON.parse(fs.readFileSync('C:/Users/10975/.config/magpie/providers.json','utf8'));
const res = ruleTargetShadowing(cfg.groups, payload.rows);
for (const x of res) console.log('parent', x.id, 'rule', x.rule, x.use, 'target', x.target, 'shadowed', x.shadowed.length, '/', x.members.length);