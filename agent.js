'use strict';
/* =====================================================
 * 云笺 · 自主工作流（Agent 调度层）
 * 一句话目标 → 自主拆解 → 调用工具 → 观察结果 → 再决策 → 汇总交付
 * 独立文件，不改动 app.js 现有模块；复用其全局函数与状态。
 * ===================================================== */

const AG = {
  running: false,
  controller: null,
  steps: [],
  results: [],
  source: '',
  trialStepCap: 1,   // 免费体验通道：一次目标最多 1 次 AI 调用
  aiUsed: 0,
};

/* ---------- 工具白名单（全部复用云笺已有能力） ---------- */
const AG_TOOLS = {
  slim:       { name: '本地瘦身',   icon: '⚡', ai: false, desc: '去口水词 / 重复，省 token' },
  transcribe: { name: '录音转写',   icon: '🎙️', ai: false, desc: '读取录音转写页已有的转写稿' },
  polish:     { name: '文稿润色',   icon: '✨', ai: true,  desc: '改错别字、顺句式、保留原意' },
  summarize:  { name: '要点提炼',   icon: '📋', ai: true,  desc: '从长文提炼核心结论' },
  mindmap:    { name: '思维导图',   icon: '🧠', ai: true,  desc: '生成可导入 XMind 的大纲' },
  proofread:  { name: '文稿审校',   icon: '✅', ai: true,  desc: '错别字 / 标点 / 语病体检' },
  ppt:        { name: 'PPT 大纲',   icon: '📊', ai: true,  desc: '生成分页大纲 + 演讲备注，可直接导出 pptx' },
  srt:        { name: '字幕拆句',   icon: '🎬', ai: false, desc: '本地断句 + 时间轴，导出 .srt' },
};

const AG_SYS_PPT = (pages) => [
  '你是资深 PPT 策划。请根据用户文稿设计一份 PPT 大纲。',
  '严格只输出一个 JSON 数组，第一个字符是 [，最后一个字符是 ]，不要代码块标记或解释。',
  '每个元素形如 {"title":"页面标题","points":["要点1","要点2"],"notes":"演讲备注，1～2 句"}。',
  `共 ${pages} 页：封面、${pages - 3} 页正文、结束页；每条要点不超过 20 字；备注要口语化。`,
  '所有文字用中文，字段名用英文 title / points / notes。',
].join('\n');

/* ---------- 规划器：本地规则解析目标，输出有序步骤 ---------- */
function agPlan(goal, source) {
  const g = String(goal || '').toLowerCase();
  const steps = [];

  // 素材较长时先本地瘦身（0 消耗），后续所有工具都吃到更干净的输入
  if (source.length > 300) steps.push({ tool: 'slim', why: '素材较长，先本地清理口水词与重复，省 token' });
  if (/录音|转写|语音|音频|whisper|audio/.test(g)) steps.push({ tool: 'transcribe', why: '目标涉及录音，先取回转写稿' });
  if (/润色|改写|美化|优化|流畅|文笔/.test(g)) steps.push({ tool: 'polish', why: '目标要求改善表达' });
  if (/摘要|总结|提炼|要点|概括|精简/.test(g)) steps.push({ tool: 'summarize', why: '目标要求提炼核心信息' });
  if (/思维导图|脑图|大纲|xmind|脉络/.test(g)) steps.push({ tool: 'mindmap', why: '目标要求结构化梳理' });
  if (/审校|错别字|语病|校对|检查|格式/.test(g)) steps.push({ tool: 'proofread', why: '目标要求质量检查' });
  if (/字幕|srt|剪映|时间轴|拆句/.test(g)) steps.push({ tool: 'srt', why: '目标要求生成字幕' });
  if (/ppt|幻灯片|演示|汇报|答辩|课件|slides/.test(g)) steps.push({ tool: 'ppt', why: '目标要求生成演示文稿' });

  if (!steps.length) {
    steps.push({ tool: 'polish', why: '未识别特定意图，默认先优化表达' });
    steps.push({ tool: 'summarize', why: '再给出要点摘要，便于快速核对' });
  }
  return steps.slice(0, 6).map((s, i) => ({ ...s, id: i + 1, status: 'pending' }));
}

/* ---------- 演示模式：本地模拟各工具输出，断网也能完整演示 ---------- */
function agDemo(tool, text) {
  const head = String(text || '').replace(/\s+/g, ' ').slice(0, 42);
  switch (tool) {
    case 'polish': return `**（演示模式）润色结果**\n\n原文「${head}……」经润色后，语句更流畅、用词更准确，错别字与标点已修正，原意与结构完整保留。\n\n- 修正了重复表述与口语化用语\n- 调整了长句的断句与衔接\n- 关键信息、数据与专有名词均未改动`;
    case 'summarize': return `**（演示模式）要点摘要**\n\n- 核心主题：围绕「${head}……」展开\n- 关键信息 1：现状与问题\n- 关键信息 2：方法与论据\n- 结论：给出可执行的下一步`;
    case 'mindmap': return `# 文稿主题\n\n## 背景与问题\n- 行业现状\n- 核心痛点\n\n## 主要观点\n- 观点一：技术驱动\n- 观点二：以人为本\n\n## 结论与建议\n- 三条行动项\n\n（演示模式：接入真实 AI 后按你的文稿生成，可直接导入 XMind / 幕布。）`;
    case 'proofread': return `**（演示模式）审校报告**\n\n总评：整体流畅，发现 3 处待修正。\n\n| 原句 | 问题 | 建议 |\n| :--- | :--- | :--- |\n| 通过这次活动，使同学们深受教育 | 成分残缺 | 删去「使」 |\n| 基本上完全正确 | 用词矛盾 | 二选一 |\n| 研究方法包括问卷、访谈、数据分析…… | 标点误用 | 删去多余逗号 |\n\n**修正后全文**\n\n「${head}……」（演示模式仅示意格式。）`;
    case 'ppt': return JSON.stringify([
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

/* ---------- 单次 AI 调用：复用全站统一端点与双模式 ---------- */
async function agChat(sys, user, signal, onUsage) {
  const limit = AG.modeTag === 'trial' ? 3000 : 6000; // 免费体验后端单次限 4000 字符
  if (settings.demo) {
    await new Promise(r => setTimeout(r, 180));
    return agDemo(AG._demoTool || 'polish', user);
  }
  const raw = await fetchChatText(sys, String(user).slice(0, limit), signal, onUsage);
  if (!raw || !String(raw).trim()) throw new Error('模型没有返回有效内容');
  return raw;
}

/* ---------- 观察器：看结果决定重试 / 继续 / 跳过 ---------- */
function agObserve(step, res) {
  if (!res || res.error) return { decision: 'retry', note: '工具返回错误，自动换一种说法重试' };
  const len = String(res.out || '').replace(/\s/g, '').length;
  if (len < 12) return { decision: 'retry', note: `结果仅 ${len} 字，过短，自动重试` };
  if (step.tool === 'ppt') {
    const slides = safeParseSlides(res.out);
    if (!slides.length) return { decision: 'retry', note: '大纲格式无法解析，自动重试' };
    return { decision: 'continue', note: `通过 · 解析出 ${slides.length} 页大纲`, slides };
  }
  return { decision: 'continue', note: `通过 · ${len} 字，进入下一步` };
}

function safeParseSlides(raw) {
  try { return parseSlidesJSON(raw) || []; } catch (e) { return []; }
}

/* ---------- 工具执行器 ---------- */
async function agExecute(step, ctx, signal, onUsage) {
  const text = ctx.text;
  if (!text && step.tool !== 'transcribe') throw new Error('没有可处理的素材，请先粘贴内容或先完成录音转写');

  switch (step.tool) {
    case 'slim': {
      const r = slimText(text);
      ctx.text = r.out;
      return { out: `已清理 ${r.savedChars} 字（${Math.round(r.savedChars / Math.max(1, text.length) * 100)}%），后续步骤使用瘦身副本`, local: true };
    }
    case 'transcribe': {
      // 没有转写稿不中断流程：直接用素材框文本继续（验收演示常粘贴文本而非音频）
      if (typeof au !== 'undefined' && au.text) {
        ctx.text = au.text;
        return { out: `已取回转写稿（${au.text.replace(/\s/g, '').length} 字）`, local: true };
      }
      return { out: '未检测到录音转写稿，已直接使用粘贴的素材继续后续步骤（如需真实转写，请先到「🎙️ 录音转写」页处理音频）', local: true };
    }
    case 'srt': {
      const cues = localSplitCues(text);
      ctx.srt = buildSrtFromCues(cues);
      return { out: ctx.srt, local: true, download: { text: ctx.srt, name: '云笺_字幕.srt' } };
    }
    case 'ppt': {
      AG._demoTool = 'ppt';
      const sys = AG_SYS_PPT(AG.modeTag === 'trial' ? 5 : 7); // 体验通道 max_tokens=700，页数压小防截断
      const raw = await agChat(sys, `请根据以下文稿生成 PPT 大纲：\n\n${text}`, signal, onUsage);
      return { out: raw, pptRaw: raw };
    }
    case 'polish':
    case 'summarize':
    case 'mindmap':
    case 'proofread': {
      const sysMap = {
        polish: '你是资深中文编辑。请润色用户文稿：修正错别字与标点、让句式流畅自然，严格保留原意、事实、数据与结构。直接输出润色后的完整文本，不要解释。',
        summarize: '你是信息提炼专家。请通读用户文稿，输出 5～8 条核心要点（每条一行、以「- 」开头），保留关键数据与结论，最后给一句话总结。',
        mindmap: '你是结构化梳理专家。请按 Markdown 标题层级（# / ## / -）把用户文稿整理成思维导图大纲，层级清晰、要点精炼，结果要能直接导入 XMind。只输出大纲，不要解释。',
        proofread: '你是中文审校专家。请检查用户文稿的错别字、标点、语病，用表格列出「原句 | 问题 | 建议」，最后给出修正后的完整文本。只输出报告，不要额外解释。',
      };
      AG._demoTool = step.tool;
      const out = await agChat(sysMap[step.tool], String(text).slice(0, 6000), signal, onUsage);
      return { out };
    }
    default: throw new Error(`未知工具：${step.tool}`);
  }
}

/* ---------- UI 渲染 ---------- */
function agEl(id) { return document.getElementById('ag' + id); }

function agRenderPlan() {
  const box = agEl('Plan');
  if (!AG.steps.length) { box.innerHTML = ''; return; }
  const aiCount = AG.steps.filter(s => AG_TOOLS[s.tool].ai).length;
  box.innerHTML = `<div class="ag-plan-head"><span>🧠 自主拆解</span><span class="ag-plan-meta">${AG.steps.length} 步 · 其中 ${aiCount} 步需调用 AI · 预计消耗 ${AG.modeTag === 'trial' ? Math.min(aiCount, AG.trialStepCap) : aiCount} 次</span></div>`
    + `<div class="ag-steps">${AG.steps.map(s => {
      const t = AG_TOOLS[s.tool];
      const badge = s.status === 'done' ? 'done' : s.status === 'running' ? 'running' : s.status === 'failed' ? 'failed' : '';
      const mark = s.status === 'done' ? '✓' : s.status === 'failed' ? '!' : s.status === 'running' ? '◌' : String(s.id);
      return `<div class="ag-step ${badge}"><span class="ag-step-n">${mark}</span><div class="ag-step-main"><div class="ag-step-title">${t.icon} ${t.name}${t.ai ? '<span class="ag-step-ai">AI</span>' : '<span class="ag-step-local">本地</span>'}</div><div class="ag-step-why">${esc(s.why)}</div></div></div>`;
    }).join('')}</div>`;
}

function agLog(icon, title, detail, cls = '') {
  const wrap = agEl('Timeline');
  const item = document.createElement('div');
  item.className = 'ag-log ' + cls;
  item.innerHTML = `<div class="ag-log-head"><span class="ag-log-icon">${icon}</span><b>${esc(title)}</b></div><div class="ag-log-detail">${esc(detail || '')}</div>`;
  wrap.appendChild(item);
  wrap.scrollTop = wrap.scrollHeight;
  return item;
}

function agResultCard(step, res, observe) {
  const wrap = agEl('Timeline');
  const card = document.createElement('details');
  card.className = 'ag-result';
  const tool = AG_TOOLS[step.tool];
  const preview = String(res.out || '').replace(/\s+/g, ' ').slice(0, 90);
  card.innerHTML = `<summary><span class="ag-result-tag">${tool.icon} ${tool.name}</span><span class="ag-observe ${observe.decision === 'continue' ? 'ok' : 'warn'}">${esc(observe.note)}</span><span class="ag-result-preview">${esc(preview)}…</span></summary><div class="ag-result-body"><pre>${esc(res.out || '')}</pre></div>`;
  wrap.appendChild(card);
  if (res.download) {
    const bar = document.createElement('div');
    bar.className = 'ag-result-actions';
    bar.innerHTML = `<button class="ghost-btn small" type="button" data-ag-download="${AG.results.length - 1}">⬇ 下载 .srt</button>`;
    wrap.appendChild(bar);
  }
  wrap.scrollTop = wrap.scrollHeight;
}

function agFinalize() {
  const ok = AG.results.filter(r => r.ok);
  const failed = AG.results.filter(r => !r.ok);
  const box = agEl('Deliver');
  const lines = [
    `# 自主工作流交付报告`,
    ``,
    `- 目标：${agEl('Goal').value.trim() || '（未填写）'}`,
    `- 执行时间：${new Date().toLocaleString('zh-CN')}`,
    `- 完成步骤：${ok.length}/${AG.results.length}${failed.length ? `（跳过 ${failed.length} 步）` : ''}`,
    `- 运行模式：${AG.modeTag === 'demo' ? '演示模式（本地模拟）' : AG.modeTag === 'local' ? '本地离线模型' : AG.modeTag === 'trial' ? '免费体验通道' : '在线 DeepSeek API'}`,
    ``,
    ...ok.map((r, i) => `## ${i + 1}. ${AG_TOOLS[r.step.tool].name}\n\n${r.res.out || ''}`),
  ];
  AG.report = lines.join('\n\n');
  box.classList.remove('hidden');
  agEl('Report').value = AG.report;
  const hasPpt = ok.some(r => r.ppt);
  agEl('ToPpt').classList.toggle('hidden', !hasPpt);
  agLog('📦', '交付完成', `${ok.length} 步成功，报告已生成，可导出 .md${hasPpt ? '；PPT 大纲已写入 PPT 编辑器' : ''}`, 'ag-log-done');
}

/* ---------- 主流程 ---------- */
async function agRun() {
  if (AG.running) return;
  const goal = agEl('Goal').value.trim();
  let source = agEl('Source').value.trim() || inputText.value.trim();
  if (!goal) { toast('请先写下你的目标，例如：把这段录音做成答辩 PPT'); agEl('Goal').focus(); return; }
  if (!source) { toast('请粘贴素材，或先从主输入框带入'); agEl('Source').focus(); return; }

  const notReady = checkAIReady();
  AG.modeTag = settings.demo ? 'demo' : isLocalMode() ? 'local' : (notReady && trialEligible()) ? 'trial' : 'api';
  if (AG.modeTag === 'trial') {
    state.trialActive = true;
    updateStatus();
  } else if (notReady && AG.modeTag !== 'demo') {
    openSettings();
    toast(notReady);
    return;
  }
  if (AG.modeTag === 'api' && !settings.demo && !isLocalMode() && !settings.longTextHintOff
      && source.length >= LOCAL_HINT_MIN_CHARS && state.onlineNoHint !== source.length) {
    openLocalHint(source,
      () => switchToLocalThen(() => agRun()),
      () => { state.onlineNoHint = source.length; agRun(); });
    return;
  }

  AG.source = source;
  AG.steps = agPlan(goal, source);
  AG.results = [];
  AG.aiUsed = 0;
  AG.running = true;
  AG.controller = new AbortController();
  agEl('RunBtn').disabled = true;
  agEl('StopBtn').classList.remove('hidden');
  agEl('Timeline').innerHTML = '';
  agEl('Deliver').classList.add('hidden');
  agRenderPlan();
  agLog('🎯', '收到目标', goal, 'ag-log-goal');

  const ctx = { text: source, srt: '' };
  let aborted = false;

  try {
    for (const step of AG.steps) {
      if (AG.controller.signal.aborted) { aborted = true; break; }
      const tool = AG_TOOLS[step.tool];
      step.status = 'running';
      agRenderPlan();
      agLog('🔧', `调用工具 · ${tool.name}`, `${tool.desc}（${tool.ai ? 'AI 步骤' : '本地步骤'}）`, 'ag-log-tool');

      let res = null, observe = null, attempts = 0;
      while (attempts < 2) {
        attempts++;
        try {
          if (tool.ai) {
            if (AG.modeTag === 'trial' && AG.aiUsed >= AG.trialStepCap) {
              res = { out: '（体验通道次数有限，此步骤已跳过。填入自己的 API Key 或切换本地模型即可完整执行。）', skipped: true };
              observe = { decision: 'continue', note: '体验额度已用完 · 跳过' };
              break;
            }
            AG.aiUsed++;
          }
          res = await agExecute(step, ctx, AG.controller.signal, (u) => {
            if (u) { recordUsage(u); showUsage(u, AG.modeTag === 'demo' || AG.modeTag === 'local'); }
          });
          observe = agObserve(step, res);
          if (observe.decision === 'retry' && attempts < 2) {
            agLog('👀', '观察结果 · 重试', observe.note, 'ag-log-observe');
            continue;
          }
          break;
        } catch (err) {
          if (err.name === 'AbortError') { aborted = true; break; }
          res = { error: err.message || String(err), out: '' };
          observe = { decision: 'retry', note: err.message || '执行失败' };
          if (attempts < 2) {
            agLog('👀', '观察结果 · 重试', observe.note, 'ag-log-observe');
            continue;
          }
        }
      }
      if (aborted) break;

      if (res && res.pptRaw && observe.decision === 'continue') {
        const slides = safeParseSlides(res.pptRaw);
        if (slides.length) {
          PPT.slides = slides;
          renderPptEditor();
          res.ppt = true;
          observe = { decision: 'continue', note: `通过 · 已生成 ${slides.length} 页，可在 PPT 页导出 .pptx` };
        }
      }

      const ok = observe.decision === 'continue';
      step.status = ok ? 'done' : 'failed';
      AG.results.push({ step, res: res || { out: '' }, ok, observe });
      agResultCard(step, res || {}, observe);
      agRenderPlan();
    }
  } finally {
    AG.running = false;
    AG.controller = null;
    agEl('RunBtn').disabled = false;
    agEl('StopBtn').classList.add('hidden');
    if (AG.modeTag === 'trial') { finishTrialMarkUsed(); state.trialActive = false; updateStatus(); }
  }

  if (aborted) { agLog('⏹', '已停止', '工作流已中止，已完成的结果保留在时间线中', 'ag-log-observe'); return; }
  agFinalize();
  toast(AG.results.some(r => !r.ok) ? '工作流已完成，部分步骤被跳过，请查看时间线' : '工作流完成！交付报告已生成');
}

/* ---------- 事件绑定 ---------- */
function agBind() {
  agEl('RunBtn').addEventListener('click', agRun);
  agEl('StopBtn').addEventListener('click', () => {
    if (AG.controller) { AG.controller.abort(); toast('正在停止…'); }
  });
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
    AG.steps = []; AG.results = [];
    agRenderPlan();
  });
  agEl('Download').addEventListener('click', () => {
    if (!AG.report) { toast('请先执行一次工作流'); return; }
    downloadText(AG.report, '云笺_自主工作流报告.md');
  });
  agEl('ToPpt').addEventListener('click', () => { switchTab('ppt'); toast('PPT 大纲已就绪，可逐页编辑后导出 .pptx'); });
  agEl('Timeline').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-ag-download]');
    if (!btn) return;
    const r = AG.results[Number(btn.dataset.agDownload)];
    if (r && r.res.download) downloadText(r.res.download.text, r.res.download.name);
  });
}

agBind();
