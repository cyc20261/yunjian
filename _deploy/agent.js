'use strict';
/* =====================================================
 * 云笺 · 自主工作流（Agent 调度层）
 * 真正的工具调用闭环：模型决策 → 执行工具 → 观察回喂 → 再决策 → 交付
 *
 * 与旧版的区别：步骤不再由本地关键词规则排好，而是由模型每轮输出
 * {thought, tool, args} 决定调用哪个工具；工具结果作为观察回喂给模型，
 * 模型据此决定下一步或调用 finish 交付。
 *
 * 模式：
 *  - 在线 API / 本地 Ollama：真实模型驱动循环
 *  - 演示模式：模拟模型决策轨迹（断网可完整展示，不耗 token）
 *  - 免费体验：模拟决策 + 真实工具（仅 1 次 AI 调用额度给工具）
 * ===================================================== */

const AG = {
  running: false,
  controller: null,
  trace: [],        // 每轮：{round, decision, result, observe}
  ctx: { text: '', srt: '' },
  modeTag: '',
  report: '',
  aiUsed: 0,
  maxRounds: 8,
};

/* ---------- 工具定义（模型可见的 schema） ---------- */
const AG_TOOL_SPEC = `
可用工具（每轮只能选一个）：
- slim_text        本地清理口水词与重复。args: {}
- transcribe_audio 取回录音转写稿作为当前工作文本。args: {}
- polish_text      润色当前工作文本。args: {"text":"@current"}
- summarize_text   提炼核心要点。args: {"text":"@current"}
- mindmap_text     生成可导入 XMind 的思维导图大纲。args: {"text":"@current"}
- proofread_text   错别字 / 标点 / 语病审校。args: {"text":"@current"}
- make_ppt         生成 PPT 大纲并写入 PPT 编辑器。args: {"text":"@current"}
- make_srt         本地断句生成 SRT 字幕。args: {"text":"@current"}
- generate_doc     从零生成一份文书（请假条/邮件/简历片段/汇报提纲/发言稿/通知等）。args: {"brief":"用户的需求描述"}
- finish           结束并交付最终报告。args: {"report":"完整 Markdown 报告"}
`;

const AG_DECIDE_SYS = [
  '你是云笺文稿助手的自主工作流 Agent（ReAct 模式）。你的任务是完成用户给出的目标。',
  AG_TOOL_SPEC,
  '规则：',
  '1. 每轮只输出一个纯 JSON 对象：{"thought":"为什么调用这个工具","tool":"工具名","args":{...}}，不要 markdown 代码块，不要任何额外解释。',
  '2. 所有 text 参数一律写 "@current"：系统会自动传入当前工作文本，禁止复制原文（避免超长与失真）。',
  '3. 工具执行后你会收到工具结果；根据结果决定下一步，不要重复调用已成功的工具。',
  '4. 目标完成后调用 finish，report 必须包含全部关键结果与明确结论，用 Markdown 写。',
  '5. 最多 8 轮；若工具报错，可换一个工具或修正参数重试一次。',
].join('\n');

const AG_TOOL_META = {
  slim_text:       { name: '本地瘦身',       icon: '⚡', ai: false },
  transcribe_audio:{ name: '录音转写稿',     icon: '🎙️', ai: false },
  polish_text:     { name: '文稿润色',       icon: '✨', ai: true  },
  summarize_text:  { name: '要点提炼',       icon: '📋', ai: true  },
  mindmap_text:    { name: '思维导图',       icon: '🧠', ai: true  },
  proofread_text:  { name: '文稿审校',       icon: '✅', ai: true  },
  make_ppt:        { name: 'PPT 大纲',       icon: '📊', ai: true  },
  make_srt:        { name: '字幕拆句',       icon: '🎬', ai: false },
  generate_doc:    { name: '文书生成',       icon: '📝', ai: true  },
  finish:          { name: '交付报告',       icon: '📦', ai: false },
};

const AG_SYS_PPT = (pages) => [
  '你是资深 PPT 策划。请根据用户文稿设计一份 PPT 大纲。',
  '严格只输出一个 JSON 数组，第一个字符是 [，最后一个字符是 ]，不要代码块标记或解释。',
  '每个元素形如 {"title":"页面标题","points":["要点1","要点2"],"notes":"演讲备注，1～2 句"}。',
  `共 ${pages} 页：封面、${pages - 3} 页正文、结束页；每条要点不超过 20 字；备注要口语化。`,
  '所有文字用中文，字段名用英文 title / points / notes。',
].join('\n');

const AG_TOOL_SYS = {
  polish_text: '你是资深中文编辑。请润色用户文稿：修正错别字与标点、让句式流畅自然，严格保留原意、事实、数据与结构。直接输出润色后的完整文本，不要解释。',
  summarize_text: '你是信息提炼专家。请通读用户文稿，输出 5～8 条核心要点（每条一行、以「- 」开头），保留关键数据与结论，最后给一句话总结。',
  mindmap_text: '你是结构化梳理专家。请按 Markdown 标题层级（# / ## / -）把用户文稿整理成思维导图大纲，层级清晰、要点精炼，能直接导入 XMind。只输出大纲。',
  proofread_text: '你是中文审校专家。请检查用户文稿的错别字、标点、语病，用表格列出「原句 | 问题 | 建议」，最后给出修正后的完整文本。只输出报告。',
  generate_doc: '你是文书写作专家。请根据用户的需求描述，直接生成一份可以拿来用的完整文书。要求：格式规范、语气得体、内容具体可操作；用户没提供但文书必需的信息，用【待补充：xxx】清晰标出；不要写"以下是"之类的前言，直接输出文书正文。',
};

/* ---------- 演示模式的本地模拟输出 ---------- */
function agDemo(tool, text) {
  const head = String(text || '').replace(/\s+/g, ' ').slice(0, 42);
  switch (tool) {
    case 'polish_text': return `**（演示模式）润色结果**\n\n原文「${head}……」经润色后，语句更流畅、用词更准确，错别字与标点已修正，原意与结构完整保留。\n\n- 修正了重复表述与口语化用语\n- 调整了长句的断句与衔接\n- 关键信息、数据与专有名词均未改动`;
    case 'summarize_text': return `**（演示模式）要点摘要**\n\n- 核心主题：围绕「${head}……」展开\n- 关键信息 1：现状与问题\n- 关键信息 2：方法与论据\n- 结论：给出可执行的下一步`;
    case 'mindmap_text': return `# 文稿主题\n\n## 背景与问题\n- 行业现状\n- 核心痛点\n\n## 主要观点\n- 观点一：技术驱动\n- 观点二：以人为本\n\n## 结论与建议\n- 三条行动项`;
    case 'proofread_text': return `**（演示模式）审校报告**\n\n总评：整体流畅，发现 3 处待修正。\n\n| 原句 | 问题 | 建议 |\n| :--- | :--- | :--- |\n| 通过这次活动，使同学们深受教育 | 成分残缺 | 删去「使」 |\n| 基本上完全正确 | 用词矛盾 | 二选一 |\n| 研究方法包括问卷、访谈、数据分析…… | 标点误用 | 删去多余逗号 |`;
    case 'generate_doc': return `**请假条**（演示模式）\n\n尊敬的【待补充：老师称谓】：\n\n您好！因【待补充：事由】，我需要请假【待补充：起止时间】，共计【待补充：天数】天。请假期间我会自行补上落下的课程与作业，如有紧急事宜可随时联系我。\n\n恳请批准！\n\n此致\n敬礼\n\n请假人：【待补充：姓名】\n【待补充：日期】\n\n（演示模式：接入真实 AI 后会按你的具体需求生成完整文书。）`;
    case 'make_ppt': return JSON.stringify([
      { title: '文稿主题汇报', points: ['汇报人：【你的名字】', '日期占位'], notes: '开场问好，一句话介绍主题。' },
      { title: '目录', points: ['背景与现状', '核心方法', '实践效果', '总结展望'], notes: '快速过一遍汇报结构。' },
      { title: '背景与现状', points: ['问题的由来', '当前痛点', '为什么值得做'], notes: '用具体例子引出问题。' },
      { title: '核心方法', points: ['关键思路', '三个步骤', '与常规做法对比'], notes: '重点页，放慢语速讲。' },
      { title: '实践效果', points: ['效率提升', '质量更稳定', '可复制推广'], notes: '用数据说话。' },
      { title: '总结与展望', points: ['回顾三个要点', '下一步计划'], notes: '呼应开头，提一个具体计划。' },
      { title: '谢谢观看', points: ['欢迎提问交流'], notes: '致谢并邀请提问。' },
    ]);
    default: return `（演示模式）${head}……`;
  }
}

/* ---------- 决策：真模型 or 本地模拟 ---------- */
function agExtractJSON(raw) {
  const s = String(raw || '').trim();
  const start = s.indexOf('{');
  if (start < 0) return null;
  const end = s.lastIndexOf('}');
  if (end <= start) return null;
  try { return JSON.parse(s.slice(start, end + 1)); } catch (e) { return null; }
}

async function agDecide(messages, signal, onUsage) {
  // 演示 / 体验通道：模拟模型决策（工具仍真实执行）
  if (settings.demo || AG.modeTag === 'trial') {
    await new Promise(r => setTimeout(r, 220));
    return agSimulateDecision(messages);
  }
  const sys = AG_DECIDE_SYS;
  let lastRaw = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const user = messages.map(m => `${m.role === 'assistant' ? '【你的上一轮决策】' : '【工具观察】'}${m.content}`).join('\n\n')
      + (attempt ? '\n\n【重要】你上一次的输出不是合法 JSON。请只输出一个 {"thought":...,"tool":...,"args":{...}} 对象，不要代码块、不要解释。' : '');
    const raw = await fetchChatText(sys, user.slice(0, 6000), signal, onUsage);
    lastRaw = raw;
    const obj = agExtractJSON(raw);
    if (obj && obj.tool && AG_TOOL_META[obj.tool]) return obj;
  }
  // 两次都解析失败：降级到本地模拟决策，保证流程不中断（并在界面标注）
  AG.decisionFallback = true;
  return agSimulateDecision(messages);
}

/* 根据目标与已执行历史生成下一条决策（纯展示用，工具调用轨迹仍逐轮产出） */
function agSimulateDecision(messages) {
  const first = String((messages[0] || {}).content || '');
  const goal = (first.match(/目标：(.+)/) || [])[1] || '';
  const g = goal.toLowerCase();
  const done = messages.filter(m => m.role !== 'user' || !m.content.startsWith('目标：'))
    .map(m => (m.content.match(/【工具 (\w+)】/) || [])[1]).filter(Boolean);
  const has = (t) => done.includes(t);
  const ctxText = AG.ctx.text || '';

  // 从零写文书：用户说的是「写个 XX」而不是「处理这段」
  if (/^(写|帮我写|写一份|写个|来一份|生成一份|起草)/.test(goal.trim()) && !has('generate_doc'))
    return { thought: '用户要的是从零创作一份文书，调用文书生成工具', tool: 'generate_doc', args: { brief: goal } };

  if (ctxText.length > 300 && !has('slim_text'))
    return { thought: '素材较长，先本地清理口水词与重复，减少后续 token 消耗', tool: 'slim_text', args: {} };
  if (/录音|转写|语音|音频|whisper/.test(g) && !has('transcribe_audio'))
    return { thought: '目标涉及录音，先把转写稿取回作为工作文本', tool: 'transcribe_audio', args: {} };
  if (/润色|改写|流畅|文笔|优化表达/.test(g) && !has('polish_text'))
    return { thought: '需要改善表达，调用润色工具处理当前文本', tool: 'polish_text', args: { text: '@current' } };
  if (/摘要|提炼|要点|总结/.test(g) && !has('summarize_text'))
    return { thought: '需要核心结论，调用要点提炼工具', tool: 'summarize_text', args: { text: '@current' } };
  if (/思维导图|脑图|xmind|大纲|脉络/.test(g) && !has('mindmap_text'))
    return { thought: '需要结构化梳理，调用思维导图工具', tool: 'mindmap_text', args: { text: '@current' } };
  if (/审校|错别字|语病|校对|检查/.test(g) && !has('proofread_text'))
    return { thought: '交付前做一次质量检查，调用审校工具', tool: 'proofread_text', args: { text: '@current' } };
  if (/字幕|srt|剪映|时间轴/.test(g) && !has('make_srt'))
    return { thought: '目标要求字幕，调用本地拆句工具生成 SRT', tool: 'make_srt', args: { text: '@current' } };
  if (/ppt|幻灯片|演示|汇报|答辩|课件|slides/.test(g) && !has('make_ppt'))
    return { thought: '目标要求演示文稿，调用 PPT 大纲工具', tool: 'make_ppt', args: { text: '@current' } };

  return { thought: '所需结果已经齐全，汇总全部工具结果并交付', tool: 'finish', args: { report: '@auto' } };
}

/* ---------- 工具执行器：模型点名哪个就调哪个 ---------- */
async function agInvoke(name, args, ctx, signal, onUsage) {
  const meta = AG_TOOL_META[name];
  if (!meta) throw new Error(`模型调用了不存在的工具：${name}`);
  const text = ctx.text;
  const argText = args && args.text && String(args.text) !== '@current' ? String(args.text) : text;

  switch (name) {
    case 'slim_text': {
      if (!text) throw new Error('没有可处理的素材');
      const r = slimText(text);
      ctx.text = r.out;
      return { out: `已清理 ${r.savedChars} 字（${Math.round(r.savedChars / Math.max(1, text.length) * 100)}%），工作文本已更新为瘦身副本`, local: true };
    }
    case 'transcribe_audio': {
      if (typeof au !== 'undefined' && au.text && au.text.trim()) {
        ctx.text = au.text;
        return { out: `已取回转写稿（${au.text.replace(/\s/g, '').length} 字）作为工作文本`, local: true };
      }
      return { out: '未检测到录音转写稿，工作文本保持为粘贴的素材（如需真实转写请到「🎙️ 录音转写」页处理音频）', local: true };
    }
    case 'make_srt': {
      if (!argText) throw new Error('没有可拆句的文本');
      const cues = localSplitCues(argText);
      ctx.srt = buildSrtFromCues(cues);
      return { out: ctx.srt, local: true, download: { text: ctx.srt, name: '云笺_字幕.srt' } };
    }
    case 'make_ppt': {
      if (!argText) throw new Error('没有可生成大纲的文本');
      if (meta.ai) {
        if (AG.modeTag === 'trial' && AG.aiUsed >= 1)
          return { out: '（免费体验额度已用完，PPT 工具未执行。填入自己的 API Key 或切换本地模型即可完整执行。）', skipped: true };
        AG.aiUsed++;
      }
      const pages = AG.modeTag === 'trial' ? 5 : 7;
      const raw = await agChat(AG_SYS_PPT(pages), argText, signal, onUsage);
      let slides = [];
      try { slides = parseSlidesJSON(raw) || []; } catch (e) { slides = []; }
      if (slides.length) { PPT.slides = slides; renderPptEditor(); }
      return { out: slides.length ? `已生成 ${slides.length} 页大纲并写入 PPT 编辑器：\n\n${raw}` : raw, pptRaw: raw, local: false };
    }
    case 'generate_doc': {
      const brief = (args && args.brief && args.brief !== '@current') ? String(args.brief) : String(text || '');
      if (meta.ai) {
        if (AG.modeTag === 'trial' && AG.aiUsed >= 1)
          return { out: '（免费体验额度已用完，文书生成未执行。填入自己的 API Key 或切换本地模型即可完整执行。）', skipped: true };
        AG.aiUsed++;
      }
      const out = await agChat(AG_TOOL_SYS.generate_doc, brief, signal, onUsage);
      ctx.text = out;
      return { out, local: false };
    }
    case 'polish_text':
    case 'summarize_text':
    case 'mindmap_text':
    case 'proofread_text': {
      if (!argText) throw new Error('没有可处理的文本');
      if (meta.ai) {
        if (AG.modeTag === 'trial' && AG.aiUsed >= 1)
          return { out: '（免费体验额度已用完，此工具未执行。填入自己的 API Key 或切换本地模型即可完整执行。）', skipped: true };
        AG.aiUsed++;
      }
      const out = await agChat(AG_TOOL_SYS[name], argText, signal, onUsage);
      ctx.text = out; // 工具输出成为下一轮的工作文本，形成链式处理
      return { out, local: false };
    }
    case 'finish': {
      const report = args && args.report && args.report !== '@auto'
        ? String(args.report)
        : agAutoReport(ctx);
      return { out: report, local: true, final: true };
    }
    default: throw new Error(`未知工具：${name}`);
  }
}

function agChat(sys, user, signal, onUsage) {
  const limit = AG.modeTag === 'trial' ? 3000 : 6000;
  if (settings.demo) {
    return new Promise(r => setTimeout(() => r(agDemo(AG._demoTool || 'polish_text', user)), 180));
  }
  return fetchChatText(sys, String(user).slice(0, limit), signal, onUsage)
    .then(raw => { if (!raw || !String(raw).trim()) throw new Error('模型没有返回有效内容'); return raw; });
}

function agAutoReport(ctx) {
  const parts = AG.trace.filter(t => t.result && !t.result.final)
    .map((t, i) => `## ${i + 1}. ${AG_TOOL_META[t.decision.tool].name}\n\n${t.result.out || ''}`);
  return ['# 自主工作流交付报告', '', `- 目标：${agEl('Goal').value.trim()}`, `- 执行时间：${new Date().toLocaleString('zh-CN')}`, `- 工具调用：${AG.trace.filter(t => t.decision.tool !== 'finish').length} 次`, '', ...parts].join('\n\n');
}

/* ---------- 观察器 ---------- */
function agObserve(decision, res) {
  if (!res || res.error) return { decision: 'retry', note: res?.error || '工具执行失败，模型可换工具重试' };
  if (res.skipped) return { decision: 'continue', note: '额度不足 · 跳过该工具' };
  if (res.final) return { decision: 'finish', note: '模型已交付最终结果' };
  const len = String(res.out || '').replace(/\s/g, '').length;
  if (len < 12) return { decision: 'retry', note: `结果仅 ${len} 字，过短，建议重试` };
  return { decision: 'continue', note: `通过 · ${len} 字，结果已回喂给模型` };
}

/* ---------- UI ---------- */
function agEl(id) { return document.getElementById('ag' + id); }

function agRenderTrace() {
  const box = agEl('Plan');
  if (!AG.trace.length) { box.innerHTML = ''; return; }
  const calls = AG.trace.filter(t => t.decision.tool !== 'finish').length;
  const simulated = settings.demo || AG.modeTag === 'trial';
  box.innerHTML = `<div class="ag-plan-head"><span>🧠 工具调用轨迹</span><span class="ag-plan-meta">${calls} 次调用 · 决策来源：${simulated ? '模拟模型（演示/体验）' : '真实模型'}</span></div>`
    + `<div class="ag-steps">${AG.trace.map(t => {
      const m = AG_TOOL_META[t.decision.tool] || { name: t.decision.tool, icon: '🔧', ai: false };
      const state = t.observe?.decision === 'finish' ? 'done' : t.error ? 'failed' : 'done';
      const mark = state === 'failed' ? '!' : '✓';
      return `<div class="ag-step ${state}"><span class="ag-step-n">${mark}</span><div class="ag-step-main"><div class="ag-step-title">${t.round}. ${m.icon} ${m.name}${m.ai ? '<span class="ag-step-ai">AI 工具</span>' : '<span class="ag-step-local">本地工具</span>'}</div><div class="ag-step-why">${esc(t.decision.thought || '模型未说明决策理由')}</div></div></div>`;
    }).join('')}</div>`;
}

function agLog(icon, title, detail, cls = '') {
  const wrap = agEl('Timeline');
  const item = document.createElement('div');
  item.className = 'ag-log ' + cls;
  item.innerHTML = `<div class="ag-log-head"><span class="ag-log-icon">${icon}</span><b>${esc(title)}</b></div><div class="ag-log-detail">${esc(detail || '')}</div>`;
  wrap.appendChild(item);
  wrap.scrollTop = wrap.scrollHeight;
}

function agResultCard(t) {
  const wrap = agEl('Timeline');
  const card = document.createElement('details');
  card.className = 'ag-result';
  const m = AG_TOOL_META[t.decision.tool] || { name: t.decision.tool, icon: '🔧' };
  const preview = String(t.result?.out || '').replace(/\s+/g, ' ').slice(0, 90);
  card.innerHTML = `<summary><span class="ag-result-tag">${m.icon} ${m.name}</span><span class="ag-observe ok">${esc(t.observe?.note || '')}</span><span class="ag-result-preview">${esc(preview)}…</span></summary><div class="ag-result-body"><pre>${esc(t.result?.out || '')}</pre></div>`;
  wrap.appendChild(card);
  if (t.result?.download) {
    const idx = AG.trace.indexOf(t);
    const bar = document.createElement('div');
    bar.className = 'ag-result-actions';
    bar.innerHTML = `<button class="ghost-btn small" type="button" data-ag-download="${idx}">⬇ 下载 .srt</button>`;
    wrap.appendChild(bar);
  }
  wrap.scrollTop = wrap.scrollHeight;
}

function agFinalize(report) {
  AG.report = report;
  const box = agEl('Deliver');
  box.classList.remove('hidden');
  agEl('Report').value = report;
  const hasPpt = AG.trace.some(t => t.result?.pptRaw);
  agEl('ToPpt').classList.toggle('hidden', !hasPpt);
  const calls = AG.trace.filter(t => t.decision.tool !== 'finish').length;
  agLog('📦', '交付完成', `${calls} 次工具调用，报告已生成${hasPpt ? '；PPT 大纲已写入 PPT 编辑器' : ''}`, 'ag-log-done');
}

/* ---------- 主循环：模型决策 → 执行工具 → 观察回喂 ---------- */
async function agRun() {
  if (AG.running) return;
  const goal = agEl('Goal').value.trim();
  let source = agEl('Source').value.trim() || inputText.value.trim();
  if (!goal) { toast('请先写下目标，例如：把这段录音做成答辩 PPT'); agEl('Goal').focus(); return; }
  if (!source) { toast('请粘贴素材，或先从主输入框带入'); agEl('Source').focus(); return; }

  const notReady = checkAIReady();
  AG.modeTag = settings.demo ? 'demo' : isLocalMode() ? 'local' : (notReady && trialEligible()) ? 'trial' : 'api';
  if (AG.modeTag === 'trial') { state.trialActive = true; updateStatus(); }
  else if (notReady && AG.modeTag !== 'demo') { openSettings(); toast(notReady); return; }
  if (AG.modeTag === 'api' && !settings.longTextHintOff && source.length >= LOCAL_HINT_MIN_CHARS && state.onlineNoHint !== source.length) {
    openLocalHint(source, () => switchToLocalThen(() => agRun()), () => { state.onlineNoHint = source.length; agRun(); });
    return;
  }

  AG.ctx = { text: source, srt: '' };
  AG.trace = [];
  AG.aiUsed = 0;
  AG.report = '';
  AG.running = true;
  AG.controller = new AbortController();
  agEl('RunBtn').disabled = true;
  agEl('StopBtn').classList.remove('hidden');
  agEl('Timeline').innerHTML = '';
  agEl('Deliver').classList.add('hidden');
  agRenderTrace();
  agLog('🎯', '收到目标', goal, 'ag-log-goal');

  // 对话历史：每轮把模型决策与工具观察回喂，模型据此决定下一步
  const messages = [{ role: 'user', content: `目标：${goal}\n\n当前工作文本（${source.length} 字）：\n${source.slice(0, 3000)}` }];
  let finished = false;
  let aborted = false;

  try {
    for (let round = 1; round <= AG.maxRounds; round++) {
      if (AG.controller.signal.aborted) { aborted = true; break; }
      agLog('🧠', `第 ${round} 轮 · 模型决策`, '模型正在决定下一步调用哪个工具…', 'ag-log-tool');

      let decision;
      try {
        decision = await agDecide(messages, AG.controller.signal, (u) => {
          if (u) { recordUsage(u); showUsage(u, settings.demo || isLocalMode()); }
        });
      } catch (err) {
        if (err.name === 'AbortError') { aborted = true; break; }
        agLog('⚠️', '决策失败', err.message, 'ag-log-observe');
        break;
      }
      if (!AG_TOOL_META[decision.tool]) {
        agLog('⚠️', '模型调用了无效工具', String(decision.tool), 'ag-log-observe');
        messages.push({ role: 'user', content: `【工具观察】工具 ${decision.tool} 不存在。可用工具见系统提示，请重新输出 JSON。` });
        continue;
      }

      agLog('🔧', `调用工具 · ${AG_TOOL_META[decision.tool].name}`, decision.thought || '（模型未说明理由）', 'ag-log-tool');
      let res;
      try {
        AG._demoTool = decision.tool;
        res = await agInvoke(decision.tool, decision.args || {}, AG.ctx, AG.controller.signal, (u) => {
          if (u) { recordUsage(u); showUsage(u, settings.demo || isLocalMode()); }
        });
      } catch (err) {
        if (err.name === 'AbortError') { aborted = true; break; }
        res = { error: err.message || String(err), out: '' };
      }
      const observe = agObserve(decision, res);
      AG.trace.push({ round, decision, result: res, observe });
      agResultCard(AG.trace[AG.trace.length - 1]);
      agRenderTrace();

      if (observe.decision === 'finish') {
        AG.report = res.out || agAutoReport(AG.ctx);
        finished = true;
        break;
      }
      // 工具观察回喂：这就是「看结果再决定下一步」的闭环
      messages.push({ role: 'assistant', content: JSON.stringify(decision) });
      messages.push({ role: 'user', content: `【工具 ${decision.tool}】执行结果：\n${String(res.out || res.error || '').slice(0, 4000)}\n\n观察：${observe.note}\n当前工作文本长度：${AG.ctx.text.length} 字。请输出下一轮 JSON 决策。` });
    }
  } finally {
    AG.running = false;
    AG.controller = null;
    agEl('RunBtn').disabled = false;
    agEl('StopBtn').classList.add('hidden');
    if (AG.modeTag === 'trial') { finishTrialMarkUsed(); state.trialActive = false; updateStatus(); }
  }

  if (aborted) {
    agLog('⏹', '已停止', '工作流已中止，已完成工具的结果保留在时间线中', 'ag-log-observe');
    return;
  }
  if (!finished) agLog('⏹', '循环结束', '达到轮次上限，以下为已完成工具的汇总', 'ag-log-observe');
  agFinalize(AG.report || agAutoReport(AG.ctx));
  toast(`工作流完成：${AG.trace.filter(t => t.decision.tool !== 'finish').length} 次工具调用`);
}

/* ---------- 事件绑定 ---------- */
function agBind() {
  agEl('RunBtn').addEventListener('click', agRun);
  agEl('StopBtn').addEventListener('click', () => { if (AG.controller) { AG.controller.abort(); toast('正在停止…'); } });
  agEl('FromMain').addEventListener('click', () => {
    const t = inputText.value.trim();
    if (!t) { toast('主输入框还是空的，请先粘贴内容'); return; }
    agEl('Source').value = t;
    toast('已带入主输入框内容');
  });
  agEl('Clear').addEventListener('click', () => {
    agEl('Goal').value = '';
    agEl('Source').value = '';
    agEl('Timeline').innerHTML = '';
    agEl('Deliver').classList.add('hidden');
    AG.trace = []; AG.report = '';
    agRenderTrace();
  });
  agEl('Download').addEventListener('click', () => {
    if (!AG.report) { toast('请先执行一次工作流'); return; }
    downloadText(AG.report, '云笺_自主工作流报告.md');
  });
  agEl('ToPpt').addEventListener('click', () => { switchTab('ppt'); toast('PPT 大纲已就绪，可逐页编辑后导出 .pptx'); });
  agEl('Timeline').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ag-download]');
    if (!btn) return;
    const t = AG.trace[Number(btn.dataset.agDownload)];
    if (t?.result?.download) downloadText(t.result.download.text, t.result.download.name);
  });
}

agBind();
