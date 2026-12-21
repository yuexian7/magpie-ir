import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const app = readFileSync("page/app.js", "utf8");
const host = readFileSync("host.js", "utf8");
assert.ok(!app.includes('data-set="retryRoute"'), "不能呈现失效的自动重发开关");
assert.ok(host.includes("enabled: false"));
// 指纹不再按 magpie 账号选择，改为选择 DSH 模型与思考档位。
assert.equal(app.includes("fpState.effectiveAccount"), false, "不再有账号回退逻辑");
assert.ok(app.includes('if (state.jobs?.fingerprint?.phase === "running") fpCancel();'));
assert.ok(!app.split("\n").some(line => line.includes("set-group-body") && line.includes("imgOn?")), "JPEG 控件不受去重开关父级禁用影响");
console.log("v0.8.1 safety UI contracts ok");
