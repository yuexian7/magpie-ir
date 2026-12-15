// 生成一份可离线截图的预览：真数据 + 假 bridge
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("./research/preview/", import.meta.url));
mkdirSync(join(dir, "_magpie"), { recursive: true });
for (const f of ["app.css", "classification.js", "fp-launch.js", "app.js", "data.js", "data-version.js"]) copyFileSync(join("page", f), join(dir, f));

writeFileSync(join(dir, "_magpie", "bridge.js"), `
window.__OPTS__ = (function () { try { return JSON.parse(localStorage.getItem("preview.opts") || "{}"); } catch (e) { return {}; } })();
window.magpie = {
  ready: Promise.resolve(),
  theme: { dark: true, lang: "zh", tokens: {} },
  context: {},
  onTheme: function () {},
  onAction: function () {},
  options: {
    get: function () { return Promise.resolve(window.__OPTS__); },
    set: function (o) {
      window.__OPTS__ = o;
      try { localStorage.setItem("preview.opts", JSON.stringify(o)); } catch (e) {}
      return Promise.resolve(o);
    }
  },
  read: function () { return Promise.resolve({}); }
};
`, "utf8");

const html = readFileSync(join("page", "index.html"), "utf8")
  .replace('src="_magpie/bridge.js"', 'src="_magpie/bridge.js"')
  .replace("</body>", `<script>
window.addEventListener("load", function () {
  setTimeout(function () {
    var t = new URLSearchParams(location.search);
    var go = t.get("go"); if (go) { var b = document.querySelector('[data-go="' + go + '"]'); if (b) b.click(); }
    var openAll = t.get("expand");
    if (openAll) { document.querySelectorAll(".prow").forEach(function (r, i) { if (i < Number(openAll)) r.click(); }); }
    if (t.get("dark") === "0") { document.documentElement.dataset.theme = "light"; }
  }, 250);
});
</script></body>`);
writeFileSync(join(dir, "index.html"), html, "utf8");
console.log("preview at", dir);
