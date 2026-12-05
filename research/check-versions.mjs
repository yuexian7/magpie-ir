import { readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const host = readFileSync("host.js", "utf8").match(/const VERSION = "([^"]+)"/)[1];
const data = readFileSync("page/data.js", "utf8");
const parsed = JSON.parse(data.slice(data.indexOf("=") + 1).trim().slice(0, -1));
console.log(JSON.stringify({ package: pkg.version, host, dataVersion: parsed.v, consistent: pkg.version === host && host === parsed.v, schemes: parsed.schemes.map((s) => s.name), rules: parsed.schemes[0].steps.length, library: parsed.modelLibrary?.count, groups: parsed.currentGroups.length }, null, 2));
