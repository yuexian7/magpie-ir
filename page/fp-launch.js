// Static plugin page: options are the only command channel. Progress is a file
// from the plugin's own script directory; no page navigation or gateway access.
(() => {
  'use strict';
  let cancelledThrough = 0;
  let active = 0;
  let dialogueToken;
  const expanded = new Set();
  const valid = token => Number.isSafeInteger(token) && token > 0;
  window.IRFingerprintPage = Object.freeze({
    async launch({ request, setOptions }) {
      const token = Number(request?.token);
      if (!valid(token) || token <= cancelledThrough) throw new Error('无效或已取消的测试');
      active = token;
      // The app invokes this only after its in-page quota confirmation.
      await setOptions({ ...request, token, transport: 'page', intent: 'sample-v1' });
    },
    cancel(token = active) {
      if (valid(token)) cancelledThrough = Math.max(cancelledThrough, token);
      if (active === token) active = 0;
    },
    async progress(token, loadScript) {
      token = Number(token);
      if (!valid(token) || token <= cancelledThrough) return null;
      try { await loadScript('fp-progress.js?_=' + Date.now()); } catch { return null; }
      const job = window.__IR_FP_PROGRESS__;
      return token > cancelledThrough && job?.token === token ? job : null;
    },
    renderDialogue(box, job, actualModelName) {
      if (!box) return;
      if (dialogueToken !== job?.token) { expanded.clear(); dialogueToken = job?.token; }
      box.replaceChildren();
      const rows = Array.isArray(job?.dialogue) ? job.dialogue.slice(0, 9) : [];
      if (!rows.length) return;
      const heading = document.createElement('h3');
      heading.textContent = actualModelName ? '当前实际模型设置为：' + actualModelName : '测试对话'; box.append(heading);
      for (const item of rows) {
        const row = document.createElement('details');
        const key = String(item.round) + ":" + String(item.sample);
        row.open = expanded.has(key);
        row.addEventListener('toggle', () => { if (row.open) expanded.add(key); else expanded.delete(key); });
        const title = document.createElement('summary');
        const name = {running:'等待回答',done:'已返回',failed:'未成功',cancelled:'已中断'}[item.state] || '准备中';
        title.textContent = '第 ' + item.round + ' 轮 · 题 ' + item.sample + ' · ' + name;
        const question = document.createElement('p');
        question.textContent = '题目：' + item.question;
        const answer = document.createElement('p');
        answer.textContent = '回答（仅展示数选结果）：' + (item.answer || name);
        row.append(title, question, answer); box.append(row);
      }
    },
  });
})();
