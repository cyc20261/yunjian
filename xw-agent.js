'use strict';
/* =====================================================
 * 云笺 · 小云 ⇄ 工具调用桥接
 * 让小云接受用户的想法，自己决定调用云笺里的功能并交付结果。
 * 复用 agent.js 的决策器与工具执行器，不改动 app.js 原有问答逻辑。
 *
 * 入口：
 *  1) 小云头部「🛠️ 工具模式」开关：开启后所有输入都走工具循环
 *  2) 自动识别执行意图：如「帮我把这段润色成 PPT」「审校一下」等直接走工具循环
 *  3) 普通提问（怎么写 / 是什么）仍走原来的小云问答
 * ===================================================== */

const XW = {
  busy: false,
  toolMode: false,
  ctrl: null,
  trace: [],
  ctx: { text: '', srt: '' },
  modeTag: '',
  lastReport: '',
};

/* ---------- 意图识别：判断是不是「让我干活」而不是「问我问题」 ---------- */
const XW_ACTION_RE = /(帮我|请帮|麻烦|给我|把我|把这段|处理一下|做一个|生成|润色|精简|扩写|摘要|提炼|总结|审校|检查|校对|降重|查重|思维导图|脑图|大纲|PPT|ppt|幻灯片|字幕|srt|分镜|笔记|转成|改成|整理成|写成|做成|导出|执行|开始做|来一份)/;
const XW_QUESTION_RE = /^(怎么|如何|什么|为什么|能不能|可以吗|请问|小云|你是|有没有|是否|告诉我|解释一下|举个例子)/;

function xwIsTask(q) {
  if (XW.toolMode) return true;
  if (!XW_ACTION_RE.test(q)) return false;
  if (XW_QUESTION_RE.test(q) && q.length < 40) return false;
  return true;
}

/* ---------- 小云面板内输出 ---------- */
function xwSay(html, cls = '') {
  const bubble = addAiMsg('ai', html);
  if (cls) bubble.classList.add(cls);
  return bubble;
}

function xwSayTool(icon, title, detail) {
  return xwSay(`<div class="xw-tool-msg"><div class="xw-tool-title">${icon} ${esc(title)}</div><div class="xw-tool-detail">${esc(detail || '')}</div></div>`);
}

/* ---------- 找素材：主输入框 > 消息里的正文 > 整句话 ----------
 * 关键：不能再因为「消息太短」就停住——用户说一句想法也要能跑起来。
 * 演示/体验模式下短文本同样能走完整工具链。 */
function xwFindSource(q) {
  const main = (inputText.value || '').trim();
  if (main) return { goal: q, source: main };

  // 消息里带「：/:\n」分隔时，取分隔符之后的正文当素材
  const m = q.match(/[:：]\s*([\s\S]{6,})/);
  if (m) return { goal: q.slice(0, m.index), source: m[1].trim() };

  // 消息里的换行正文（多行粘贴）
  const lines = q.split('\n').filter(l => l.trim());
  if (lines.length > 1 && q.replace(/\s/g, '').length > 20) {
    return { goal: lines[0].slice(0, 80), source: lines.slice(1).join('\n') };
  }

  // 整句话当素材：去掉开头的命令性前缀，剩下的就是可处理文本
  let body = q.replace(/^(帮我|请帮|麻烦|给我|请|帮我|你帮我|小云)[，,\s]*/, '')
    .replace(/^(把|将)(这段|这|下面)?/, '')
    .trim();
  if (!body) body = q;
  return { goal: q, source: body };
}

/* ---------- 工具任务主循环 ---------- */
async function xwRunToolTask(q) {
  if (XW.busy) return;
  const { goal, source } = xwFindSource(q);

  if (!source) {
    xwSay('收到～不过我还没看到要处理的文稿呢 🥺 你可以把内容粘贴到左边主输入框，或者直接把文字跟这句话一起发给我，我就能动手啦！');
    return;
  }

  const notReady = checkAIReady();
  XW.modeTag = settings.demo ? 'demo' : isLocalMode() ? 'local' : (notReady && trialEligible()) ? 'trial' : 'api';
  if (XW.modeTag === 'trial') { state.trialActive = true; updateStatus(); }
  else if (notReady && XW.modeTag !== 'demo') { openSettings(); toast(notReady); return; }

  XW.busy = true;
  XW.trace = [];
  XW.ctx = { text: source, srt: '' };
  XW.lastReport = '';
  XW.ctrl = new AbortController();
  $('aiSend').disabled = true;
  if (goal && agEl('Goal')) agEl('Goal').value = goal; // 供报告生成读取目标

  // 共享给 agent.js 的决策/执行器（同一时刻只跑一个任务）
  const prevMode = AG.modeTag, prevCtx = AG.ctx, prevTrace = AG.trace;
  AG.modeTag = XW.modeTag;
  AG.ctx = XW.ctx;
  AG.trace = XW.trace;

  xwSayTool('🎯', '收到，开工！', `目标：${goal}｜素材 ${source.length} 字。我来决定该调用哪些功能～`);

  const messages = [{ role: 'user', content: `目标：${goal}\n\n当前工作文本（${source.length} 字）：\n${source.slice(0, 3000)}` }];
  let finished = false, aborted = false;

  try {
    for (let round = 1; round <= AG.maxRounds; round++) {
      if (XW.ctrl.signal.aborted) { aborted = true; break; }

      let decision;
      try {
        decision = await agDecide(messages, XW.ctrl.signal, (u) => {
          if (u) { recordUsage(u); showUsage(u, settings.demo || isLocalMode()); }
        });
      } catch (err) {
        if (err.name === 'AbortError') { aborted = true; break; }
        xwSayTool('⚠️', '决策失败', err.message);
        break;
      }

      if (!AG_TOOL_META[decision.tool]) {
        xwSayTool('⚠️', '模型给了个不存在的工具', String(decision.tool));
        messages.push({ role: 'user', content: `【工具观察】工具 ${decision.tool} 不存在，请重新输出 JSON。` });
        continue;
      }

      const meta = AG_TOOL_META[decision.tool];
      xwSayTool('🧠', `第 ${round} 轮 · 我决定调用「${meta.name}」`, decision.thought || '（没写理由，但我知道该用它）');

      let res;
      try {
        AG._demoTool = decision.tool;
        res = await agInvoke(decision.tool, decision.args || {}, XW.ctx, XW.ctrl.signal, (u) => {
          if (u) { recordUsage(u); showUsage(u, settings.demo || isLocalMode()); }
        });
      } catch (err) {
        if (err.name === 'AbortError') { aborted = true; break; }
        res = { error: err.message || String(err), out: '' };
      }

      const observe = agObserve(decision, res);
      XW.trace.push({ round, decision, result: res, observe });

      // 工具结果在小云里以可折叠卡片呈现，长结果不刷屏
      const preview = String(res.out || res.error || '').replace(/\s+/g, ' ').slice(0, 120);
      xwSay(`<details class="xw-tool-result"><summary><b>${meta.icon} ${meta.name}</b> · ${esc(observe.note || '')}<span class="xw-res-preview">${esc(preview)}…</span></summary><pre>${esc(res.out || res.error || '')}</pre></details>`);

      if (observe.decision === 'finish') {
        XW.lastReport = res.out || agAutoReport(XW.ctx);
        finished = true;
        break;
      }

      messages.push({ role: 'assistant', content: JSON.stringify(decision) });
      messages.push({ role: 'user', content: `【工具 ${decision.tool}】执行结果：\n${String(res.out || res.error || '').slice(0, 4000)}\n\n观察：${observe.note}\n当前工作文本长度：${XW.ctx.text.length} 字。请输出下一轮 JSON 决策。` });
    }
  } finally {
    AG.modeTag = prevMode;
    AG.ctx = prevCtx;
    AG.trace = prevTrace;
    XW.busy = false;
    XW.ctrl = null;
    $('aiSend').disabled = false;
    if (XW.modeTag === 'trial') { finishTrialMarkUsed(); state.trialActive = false; updateStatus(); }
  }

  if (aborted) { xwSayTool('⏹', '已停止', '前面完成的结果还在，需要的话让我继续～'); return; }

  const report = XW.lastReport || agAutoReport(XW.ctx);
  const calls = XW.trace.filter(t => t.decision.tool !== 'finish').length;
  const hasPpt = XW.trace.some(t => t.result?.pptRaw);
  const summary = String(report).replace(/^#.*$/gm, '').replace(/\s+/g, ' ').trim().slice(0, 220);

  xwSay(`<div class="xw-final"><div class="xw-final-title">✅ 全部搞定啦！</div><div class="xw-final-body">${esc(summary)}…</div><div class="xw-final-meta">共调用 ${calls} 次工具${hasPpt ? ' · PPT 已生成，可去 PPT 页导出 .pptx' : ''}</div><div class="xw-final-acts"><button class="ghost-btn small" data-xw-apply>📥 结果送回工作台</button><button class="ghost-btn small" data-xw-copy>📋 复制完整报告</button>${hasPpt ? '<button class="ghost-btn small" data-xw-ppt>📊 打开 PPT</button>' : ''}</div></div>`);
  xwTalking(true);
  setTimeout(() => xwTalking(false), 1600);
}

/* ---------- 拦截小云输入（capture 阶段先于 app.js 的绑定） ---------- */
function xwIntercept(e) {
  const isSend = e.type === 'click' && e.target.closest('#aiSend');
  const isEnter = e.type === 'keydown' && e.target.id === 'aiInput' && e.key === 'Enter';
  if (!isSend && !isEnter) return;
  const q = ($('aiInput').value || '').trim();
  if (!q || XW.busy) return;
  if (!xwIsTask(q)) return; // 普通聊天交给原来的 aiAsk
  e.preventDefault();
  e.stopImmediatePropagation();
  $('aiInput').value = '';
  addAiMsg('user', renderMarkdown(q));
  aiHistory.push({ role: 'user', content: q });
  xwRunToolTask(q);
}

document.addEventListener('click', xwIntercept, true);
document.addEventListener('keydown', xwIntercept, true);

/* ---------- 结果操作按钮 ---------- */
document.addEventListener('click', (e) => {
  const apply = e.target.closest('[data-xw-apply]');
  if (apply) {
    if (!XW.lastReport) { toast('还没有可应用的结果'); return; }
    inputText.value = XW.lastReport;
    updateCharCount();
    switchTab('polish');
    toast('结果已送回工作台，可以继续编辑');
    return;
  }
  const copy = e.target.closest('[data-xw-copy]');
  if (copy) {
    if (!XW.lastReport) { toast('还没有可复制的结果'); return; }
    navigator.clipboard?.writeText(XW.lastReport).then(() => toast('完整报告已复制')).catch(() => toast('复制失败，请手动选择'));
    return;
  }
  const ppt = e.target.closest('[data-xw-ppt]');
  if (ppt) { switchTab('ppt'); toast('PPT 大纲已就绪，可逐页编辑后导出 .pptx'); }
});

/* ---------- 工具模式开关（注入到小云头部） ---------- */
function xwInitToggle() {
  const acts = document.querySelector('.ai-head-acts');
  if (!acts || $('xwToolToggle')) return;
  const btn = document.createElement('button');
  btn.id = 'xwToolToggle';
  btn.className = 'ai-head-btn';
  btn.type = 'button';
  btn.textContent = '🛠️ 工具模式：关';
  btn.title = '开启后，小云会把你说的每句话当作任务，自己决定调用云笺里的功能去执行';
  btn.addEventListener('click', () => {
    XW.toolMode = !XW.toolMode;
    btn.textContent = `🛠️ 工具模式：${XW.toolMode ? '开' : '关'}`;
    btn.classList.toggle('on', XW.toolMode);
    const sub = document.querySelector('.ai-sub');
    if (sub) sub.textContent = XW.toolMode ? '工具模式已开 · 说句话我就去调功能干活' : '你的元气写作搭子 · 随时找我聊';
    toast(XW.toolMode ? '工具模式已开启：小云会自己调用功能执行你的想法' : '工具模式已关闭：回到聊天问答');
  });
  acts.appendChild(btn);
  const hint = document.createElement('div');
  hint.className = 'xw-mode-hint';
  hint.textContent = '小云现在能直接调用工具干活：试试「帮我把左边这段润色后生成 PPT」';
  $('aiPanel').insertBefore(hint, $('aiChat'));
}
xwInitToggle();
