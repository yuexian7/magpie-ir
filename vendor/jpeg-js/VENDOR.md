# vendored jpeg-js

纯 JS 的 JPEG 编解码，给 `lib/image-normalize.mjs` 用。无原生依赖、无网络。

- 来源：magpie-image-normalize 插件里 vendored 的 jpeg-js（BSD-3-Clause，版权与全文见同目录 `LICENSE`）。
  未记录上游版本号；含 `maxResolutionInMP` / `maxMemoryUsageInMB` 选项。
- 文件内容与上游一致，只把扩展名从 `.js` 改成 `.cjs`：IR 的 `package.json` 是 `"type": "module"`，
  上游是 CommonJS（`require` / `module.exports`），用 `.cjs` 才能在 Node 与 Bun 下都被当作 CJS 加载。
- `index.cjs` 里的 `require` 路径相应改成 `./lib/encoder.cjs` / `./lib/decoder.cjs`，其余不动。
- 引入方式：`import jpegJs from "../vendor/jpeg-js/index.cjs"`，默认导出即 `{ encode, decode }`。
- `index.d.ts` 是上游的类型声明，原样保留（IR 不用 TypeScript，仅供参考）。
