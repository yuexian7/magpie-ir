import assert from "node:assert/strict";
import { parseBalance, quotaChoices, collect, emptyIndex } from "../lib/endurance.mjs";

assert.deepEqual(parseBalance("¥4.64"), { left: 4.64, unit: "CNY" }, "人民币余额带币符");
assert.deepEqual(parseBalance("￥0.00"), { left: 0, unit: "CNY" }, "人民币零余额");
assert.deepEqual(parseBalance("US$2.50"), { left: 2.5, unit: "USD" }, "美元带前缀");
assert.deepEqual(parseBalance("$2.50"), { left: 2.5, unit: "USD" }, "美元符");
assert.deepEqual(parseBalance("4.64"), { left: 4.64, unit: "" }, "无单位仍兼容");
assert.deepEqual(parseBalance("4,640.5 灵石"), { left: 4640.5, unit: "灵石" }, "千分位带单位");
assert.equal(parseBalance("余额"), null);

const choices=quotaChoices([], "¥4.64");
assert.equal(choices.length, 1);assert.equal(choices[0].left, 4.64);assert.equal(choices[0].unit, "CNY");assert.equal(choices[0].kind, "balance");
const zero=quotaChoices([], "¥0.00");
assert.equal(zero.length, 1, "零余额是可用余额，不能被丢掉");assert.equal(zero[0].left, 0);
const empty=quotaChoices([], "");
assert.equal(empty.length, 0);

const fixture=balance=>collect({
  nowMs:Date.parse("2026-12-21T00:00:00Z"),
  providersJson:{providers:[{id:"deepseek",models:["m"]}],groups:[]},
  pluginProviders:[{id:"deepseek",name:"DeepSeek",accounts:[{accountId:"a"}],models:[{id:"m",name:"M",rate:1}]}],
  quota:{"deepseek/a":{quota:{balance}}},
  quotaHistory:{},creditsDaily:{},settings:{},ix:emptyIndex(),
  typeOverrides:{"deepseek|a|m":{type:"paid"}},scopes:{},quotaPicks:{},perUnitDefaults:{"deepseek|a":100},
}).rows[0];
const paid=fixture("¥4.64");
assert.equal(paid.totalLeft,4.64);assert.equal(paid.unit,"CNY");
assert.ok(Math.abs(paid.models[0].totalTokens-464)<1e-9,"余额进入收费模型续航");
const exhausted=fixture("¥0.00");
assert.equal(exhausted.totalLeft,0);assert.equal(exhausted.models[0].totalTokens,0);
assert.equal(exhausted.quotas.length,1,"零余额候选保持存在");
console.log("balance parse/collect: currency-prefixed and zero balances PASS");