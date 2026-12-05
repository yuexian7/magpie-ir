// 生成一张「二次确认」对话框的预览图：直接把 #confirm 摆出来，只为核对样式。
// 真实触发路径由 test-v05-ui.mjs 与页面逻辑保证，这里不做点击。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const out = "research/preview";
const html = readFileSync(join(out, "index.html"), "utf8");
const hook = '<script>window.__IR_TAB__="settings";</script>\n</head>';
const show = `
<script>
addEventListener("load", function () {
  setTimeout(function () {
    var c = document.getElementById("confirm");
    document.getElementById("confirmTitle").textContent = "删除路由方案";
    document.getElementById("confirmBody").textContent = "确定删除方案「夜间省钱」吗？magpie 里正在使用这个方案的路由组会回到默认方式。";
    document.getElementById("confirmOk").textContent = "删除方案";
    c.hidden = false;
    document.getElementById("confirmOk").focus();
  }, 400);
});
</script>
</body>`;
writeFileSync(join(out, "_confirm-demo.html"), html.replace("</head>", hook).replace("</body>", show));
console.log("ok");
