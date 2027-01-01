// 模块 9：墨境工坊内置 AI 问答助手（查人物出场章节、剧情回顾、伏笔梳理、界面与功能设置指引）
// 只读设计：绝不修改小说正文、人物卡或磁盘存档，直接复用当前连接的写作模型（G4 本地大模型或已配云端接口）
(function () {
  const MAX_HISTORY_MSGS = 16;

  const APP_SETTINGS_MANUAL = `【墨境工坊（Novel Studio）真实界面与设置速查手册（严格按此回答，严禁编造不存在的菜单或按钮）】
1. 字体大小与阅读模式：
   - 写作区标题栏右侧直接有「A-」/「18px」/「A+」按钮，实时调节**正文输入框**和阅读模式的字号（支持 14px~28px，会自动保存）。
   - 点「⛶ 全屏阅读」进入全屏沉浸阅读（Esc 或「✕ 退出全屏」回到直接可编辑的正文框，←/→ 切换上下章）。
   - 全站亮色/暗色皮肤：页面最顶部栏右侧点击「☀️ 亮色」/「🌙 暗色」切换。
2. 本章节奏档位与精简写作控制台：
   - 章节标题下方工具栏左侧提供「🎚️ 节奏档位」下拉菜单（🤖 自动 / 🌿 日常铺垫 / 🎭 悬疑张力 / ⚡ 冲突升温 / 🎬 电影细写）、「🎬 电影分镜风」开关和目标字数输入框；右侧提供「🪄 润色」「🧠 提取记忆」「👁 记忆」以及「A- / A+ / ⛶ 全屏阅读」。
   - 底部剧情指令框右侧并列放置「➡️ 生成下一章 / ✨ 生成本章」与「🔄 重写」两个按钮；重写会优先按指令框内容（留空则沿用本章保存的原提示词）重新生成。
   - 每章写完后会自动提取记忆 + 深度体检 + 构思「💡 下章剧情建议」（点击「🔄 换一批」会自动记下已否决路线、切换新创意套路并鼓励引入新人物与新地点）。
3. 每章纠错与一键修复：
   - 正文标题行右侧会显示体检徽章（如「⚠️ 发现 X 处疑点」），有异常时会自动展开问题清单；可点单条「🔧 修复此项 / 🔧 秒修档案」，或点「🔧 一键修复全部」一次性修完并同步复查。
   - 修复完成后自动弹出绿色对比条（红删线=改前原文，绿高亮=改后新文），可点「📍 定位下一处」「👁 隐藏原文」「✕ 清除高亮」。
4. 人物档案与全局统一画风：
   - 点击写作区上方「👤 人物档案」页签，右侧采用精简三栏纯写作视图（基本设定与外貌 / 性格与羁绊关系 / 当前状态与经历），左侧保留立绘参考图预览；右上角提供「+ 添加人物」「⏮ 初始状态」「✨ AI 一键生成」。
   - 全站统一由页面顶部栏下方的「🎨 全局画风」总开关控制（写小说/本章画面、人物立绘、独立「🎨 生图」页和「🎲 随机角色灵感」均统一遵循该画风）。
   - 全站大图预览：在「📚 资料库」「🎨 生图·最近作品」「👤 人物档案」以及 RPG 图片中，直接点击任意缩略图即可打开全屏大图灯箱（支持放大、左右切换、下载与关闭）。
5. 模型切换、显卡控制台、额度与导出：
   - 页面最顶部中央可随时下拉切换写作模型与生图模型（主力引擎：MOSS-Image BF16 + SnapRef v4、Qwen-Image 2.1、FLUX.1-dev BF16、Illustrious-XL v2.0），点「⚡ 载入」载入显存；生图页还提供「画质」三档开关（⚡ 1K 标准 / ✨ 高清 1080p+ 默认推荐 / 💎 2K 满血超清），电脑端列表直接显示无损高清原图；顶部右侧「☁️ 显卡」打开 Colab 云端显卡开关。
   - 顶部最右侧「⋯」更多菜单内含：「📚 打开资料库」「📖 大纲与伏笔」「📱 手机端扫码连接」「⚙ 模型设置」「📊 额度」「💾 网盘模型库」「🔔 完成提醒」「导出本书 .txt / .md」。
6. 备份、回收站与手机端：
   - 左侧章节栏顶部「📦 备份」：一键导出/导入整书含图 .zip 备份包，及查看最近 7 天每日自动快照。
   - 左侧章节栏底部「🗑 章节回收站」：可一键恢复误删或重写时退回的旧章节。
   - 电脑端顶部「📱 手机端」：扫码即可在手机局域网或外网远程同步访问同一套墨境工坊。`;

  let hooks = {
    getBook: () => null,
    getCurrentChapter: () => null,
    getAliases: null,
    selectChapter: null,
    streamChatCompletion: null,
    isWritingBusy: () => false,
    showToast: (_msg, _type) => {},
  };

  const historyByBookId = new Map();
  let activeAbort = null;
  let isOpen = false;
  let domReady = false;

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function cnNumToInt(raw) {
    const s = String(raw || '').trim();
    if (!s) return NaN;
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const map = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    if (s === '十') return 10;
    let total = 0;
    let cur = 0;
    for (const ch of s) {
      if (ch === '百') {
        total += (cur || 1) * 100;
        cur = 0;
      } else if (ch === '十') {
        total += (cur || 1) * 10;
        cur = 0;
      } else if (map[ch] !== undefined) {
        cur = map[ch];
      }
    }
    total += cur;
    return total > 0 ? total : NaN;
  }

  function parseChapterNumbersFromQuery(question, sortedChapters, curCh) {
    const q = String(question || '');
    const picked = new Set();
    const re = /第\s*([0-9零〇一二两三四五六七八九十百]+)\s*章/g;
    let m;
    while ((m = re.exec(q)) !== null) {
      const n = cnNumToInt(m[1]);
      if (Number.isFinite(n) && n >= 1) picked.add(n);
    }
    const curOrder = Number(curCh?.order || 0);
    if (/(?:这一章|这章|本章|当前章|当前这章|现在这章)/.test(q) && curOrder > 0) {
      picked.add(curOrder);
    }
    if (/(?:上一章|上章|前一章)/.test(q) && curOrder > 1) {
      picked.add(curOrder - 1);
    }
    if (/(?:最新一章|最新章|最后一章)/.test(q) && sortedChapters.length > 0) {
      picked.add(Number(sortedChapters[sortedChapters.length - 1].order || sortedChapters.length));
    }
    return [...picked].sort((a, b) => a - b);
  }

  function getCharAliasesSafe(char, allChars) {
    if (typeof hooks.getAliases === 'function') {
      try {
        const res = hooks.getAliases(char, allChars);
        if (Array.isArray(res) && res.length > 0) return res;
      } catch {}
    }
    const nm = String(char?.name || '').trim();
    return nm ? [nm] : [];
  }

  function countSubstringOccurrences(haystack, needle) {
    if (!haystack || !needle) return 0;
    let count = 0;
    let pos = 0;
    while (true) {
      const idx = haystack.indexOf(needle, pos);
      if (idx < 0) break;
      count += 1;
      pos = idx + needle.length;
    }
    return count;
  }

  function buildCharacterAppearanceIndex(book, sortedChapters) {
    const chars = Array.isArray(book?.characters) ? book.characters : [];
    const lines = [];
    for (const c of chars) {
      const nm = String(c?.name || '').trim();
      if (!nm) continue;
      const aliases = getCharAliasesSafe(c, chars);
      const appeared = [];
      for (const ch of sortedChapters) {
        const text = `${ch.title || ''}\n${ch.content || ''}`;
        let hits = 0;
        for (const al of aliases) {
          if (al && al.length >= 2) hits += countSubstringOccurrences(text, al);
        }
        if (hits > 0) {
          appeared.push({ order: Number(ch.order || 0), title: ch.title || `第${ch.order}章`, hits });
        }
      }
      const firstInfo = appeared.length > 0
        ? `首次出场：第${appeared[0].order}章《${appeared[0].title}》，共出场 ${appeared.length} 章（${appeared.map((a) => `第${a.order}章`).join('、')}）`
        : '正文暂未检索到出场记录';
      const ip = c.intimateProfile || {};
      const ipItems = Array.isArray(ip.items)
        ? ip.items.filter((x) => (Number(x?.count) || 0) > 0).map((x) => `${x.name}×${x.count}`).join('、')
        : '';
      const sp = c.structuredProfile || {};
      const metrics = [sp.height, sp.weight, sp.keySize].filter(Boolean).join('/');
      const rels = Array.isArray(c.relationships)
        ? c.relationships.filter((r) => r?.target && r?.relation).map((r) => `${r.target}:${r.relation}`).slice(0, 4).join('；')
        : '';
      const detailParts = [
        `${nm}（${c.role || '角色'}${c.genderAge ? `｜${c.genderAge}` : ''}${metrics ? `｜${metrics}` : ''}）`,
        firstInfo,
        c.background ? `背景：${String(c.background).slice(0, 90)}` : '',
        c.currentOutfit ? `最新衣着：${c.currentOutfit}` : '',
        c.status ? `当前状态：${c.status}` : '',
        ip.status || ipItems ? `关系档案：${ip.status || '未记录'}${ipItems ? `（${ipItems}）` : ''}` : '',
        rels ? `关系：${rels}` : '',
      ].filter(Boolean);
      lines.push(`- ${detailParts.join('｜')}`);
    }
    return lines.join('\n');
  }

  function extractSearchTokens(question) {
    const stop = new Set([
      '请问', '怎么', '哪里', '在哪', '什么', '哪些', '几章', '第几章', '出现', '出场', '首次', '第一次',
      '大概', '写了', '讲了', '一下', '帮我', '查一下', '告诉我', '现在', '目前', '这个', '那个', '这一章',
      '这章', '本章', '人物', '角色', '小说', '设置', '界面', '怎么改', '如何', '有没有', '是不是', '可以',
    ]);
    const cleaned = String(question || '')
      .replace(/第\s*[0-9零〇一二两三四五六七八九十百]+\s*章/g, ' ')
      .replace(/[，。！？、；：""''（）()《》【】\[\]\s?？!！,.\-]+/g, ' ')
      .trim();
    const rawTokens = cleaned.split(/\s+/).filter(Boolean);
    const out = [];
    for (const tok of rawTokens) {
      if (tok.length >= 2 && tok.length <= 8 && !stop.has(tok) && !out.includes(tok)) {
        out.push(tok);
      }
      // 对较长中文短语提取 2~4 字片段辅助检索
      if (/^[\u4e00-\u9fa5]{5,}$/.test(tok)) {
        for (const sub of tok.match(/[\u4e00-\u9fa5]{2,4}/g) || []) {
          if (!stop.has(sub) && !out.includes(sub)) out.push(sub);
        }
      }
    }
    return out.slice(0, 8);
  }

  function buildAssistantMessages(book, curCh, question, history = []) {
    const sortedChapters = [...(book?.chapters || [])].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    const blocks = [];

    if (book) {
      blocks.push(`【当前打开作品】《${book.title || '未命名'}》${book.genre ? `（题材：${book.genre}）` : ''}，共 ${sortedChapters.length} 章，${(book.characters || []).length} 位人物。`);
      if (curCh) {
        blocks.push(`【用户当前所在章节】第${curCh.order}章《${curCh.title || '未命名'}》（${String(curCh.content || '').replace(/\s+/g, '').length} 字）`);
      }
      if (book.outline) {
        blocks.push(`【故事背景】\n${String(book.outline).slice(0, 1400)}`);
      }

      const charIdx = buildCharacterAppearanceIndex(book, sortedChapters);
      if (charIdx) {
        blocks.push(`【全书人物精确出场章节索引与核心档案（由程序逐章精确统计，100%准确，回答“第几章出现”必须严格以此为准！）】\n${charIdx}`);
      }

      if (sortedChapters.length > 0) {
        const chLines = sortedChapters.map((ch) => {
          const isCur = curCh && ch.id === curCh.id;
          const kws = Array.isArray(book.chapterKeywords?.[ch.id]) ? book.chapterKeywords[ch.id].join('、') : '';
          const wc = String(ch.content || '').replace(/\s+/g, '').length;
          const sum = String(ch.summary || '').trim() ||
            (String(ch.content || '').trim()
              ? `${String(ch.content).trim().slice(0, 200)}…`
              : '（暂无正文）');
          return `- 第${ch.order}章《${ch.title || ''}》${isCur ? ' [★当前查看]' : ''}（${wc}字${kws ? `｜关键词：${kws}` : ''}）：${sum}`;
        });
        blocks.push(`【全书逐章目录与梗概】\n${chLines.join('\n')}`);
      }

      const fsh = Array.isArray(book.foreshadowing) ? book.foreshadowing : [];
      if (fsh.length > 0) {
        const fLines = fsh.map((f) => `- [${f.status === 'recovered' ? '已回收' : '未回收'}] ${f.title || '未命名'}：${f.detail || ''}`);
        blocks.push(`【全书伏笔表】\n${fLines.join('\n')}`);
      }

      // 按问题提到的章节号动态附带对应正文（最多 2 章，避免爆上下文）
      const targetOrders = parseChapterNumbersFromQuery(question, sortedChapters, curCh).slice(0, 2);
      for (const ord of targetOrders) {
        const hitCh = sortedChapters.find((c) => Number(c.order) === ord);
        const body = String(hitCh?.content || '').trim();
        if (!body) continue;
        const snippet = body.length <= 4200
          ? body
          : `${body.slice(0, 2400)}\n…（中段省略）…\n${body.slice(-1700)}`;
        blocks.push(`【第${hitCh.order}章《${hitCh.title}》正文原文摘录】\n${snippet}`);
      }

      // 若问题未指定具体章节、且包含特定实体/剧情关键词，全书检索高命中段落摘录
      const isUiOnlyQuestion = /(?:字体|字号|画风|按钮|在哪|怎么改|设置|导出|备份|手机|显卡|回收站|亮色|暗色|质检|LoRA|视角|一键修复)/.test(question) &&
        !/(?:第.*章|哪一章|哪章|出现|出场|写了什么|剧情|人物|伏笔)/.test(question);
      if (!isUiOnlyQuestion && targetOrders.length === 0) {
        const tokens = extractSearchTokens(question);
        if (tokens.length > 0) {
          const hits = [];
          for (const ch of sortedChapters) {
            const paras = String(ch.content || '').split(/\n+/).map((s) => s.trim()).filter(Boolean);
            for (const p of paras) {
              const score = tokens.reduce((acc, t) => acc + (p.includes(t) ? 1 : 0), 0);
              if (score > 0) {
                hits.push({ score, order: ch.order, title: ch.title, text: p.slice(0, 180) });
              }
            }
          }
          hits.sort((a, b) => b.score - a.score || a.order - b.order);
          const pickedHits = [];
          const perCh = new Map();
          for (const h of hits) {
            if (pickedHits.length >= 6) break;
            const cCnt = perCh.get(h.order) || 0;
            if (cCnt >= 2) continue;
            perCh.set(h.order, cCnt + 1);
            pickedHits.push(`[第${h.order}章《${h.title}》] ${h.text}`);
          }
          if (pickedHits.length > 0) {
            blocks.push(`【全书正文关键词检索命中片段】\n${pickedHits.join('\n')}`);
          }
        }
      }
    } else {
      blocks.push('【当前状态】用户暂未打开小说，仅可回答墨境工坊功能与通用问题。');
    }

    const sysPrompt = `你是「墨境工坊（Novel Studio）」内置的随身智能创作问答助手。
你的职责只有两件事：
1. 帮作者快速查询当前小说里的一切信息（某人物首次/全部出场章节、某章写了什么、人物当前衣着/外貌/关系进展、未回收伏笔、前后剧情核对等）。
2. 帮作者解答墨境工坊的界面与功能使用问题（比如字体大小怎么改、画风/视角/LoRA/质检/一键修复/备份/手机端/显卡在哪操作）。

【回答铁律】
- 必须严格依据下方提供的【精确人物出场章节索引】【全书逐章目录与梗概】【原文摘录】与【墨境工坊真实界面速查手册】作答，严禁瞎编章节号、剧情细节或不存在的按钮！
- 回答要简明直接、分点清晰、说人话，不要长篇大论。提到章节时请用“第X章”格式方便作者一键跳转。
- 紧扣作品设定直接作答，保持客观、简明、专业。

${APP_SETTINGS_MANUAL}

================ 当前作品实时资料库 ================
${blocks.join('\n\n')}`;

    const recentHistory = (Array.isArray(history) ? history : [])
      .slice(-10)
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') }));

    return [
      { role: 'system', content: sysPrompt },
      ...recentHistory,
      { role: 'user', content: String(question || '').trim() },
    ];
  }

  function formatReplyHtml(rawText) {
    let html = escapeHtml(String(rawText || '').trim());
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    html = html.replace(/\n/g, '<br />');
    return html;
  }

  function extractReferencedChapters(text, book) {
    const chapters = [...(book?.chapters || [])].sort((a, b) => (Number(a.order) || 0) - (Number(b.order) || 0));
    if (chapters.length === 0) return [];
    const found = [];
    const seen = new Set();
    const re = /第\s*([0-9零〇一二两三四五六七八九十百]+)\s*章/g;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
      const ord = cnNumToInt(m[1]);
      if (!Number.isFinite(ord) || seen.has(ord)) continue;
      const hit = chapters.find((c) => Number(c.order) === ord);
      if (hit) {
        seen.add(ord);
        found.push(hit);
      }
      if (found.length >= 6) break;
    }
    return found;
  }

  function getCurrentHistory() {
    const bid = hooks.getBook?.()?.id || '__global__';
    if (!historyByBookId.has(bid)) historyByBookId.set(bid, []);
    return historyByBookId.get(bid);
  }

  function buildDynamicQuickPrompts() {
    const book = hooks.getBook?.();
    const curCh = hooks.getCurrentChapter?.();
    const chars = (book?.characters || []).filter((c) => String(c?.name || '').trim());
    const sideChar = chars.length >= 3 ? chars[chars.length - 1] : chars[0];
    const q1 = sideChar
      ? `${sideChar.name}在第几章首次出现？共出场过哪几章？`
      : '目前有哪些出场人物？各自在第几章出现？';
    const q2 = curCh
      ? `当前「${curCh.title || `第${curCh.order}章`}」大概写了什么？`
      : '全书前几章大概写了什么？';
    return [
      { label: `👤 ${sideChar ? `${sideChar.name}第几章出现` : '查人物出场章节'}`, text: q1 },
      { label: '📖 这一章大概写了什么', text: q2 },
      { label: '🔗 关系进展与未回收伏笔', text: '汇总一下主要人物目前的关系进展、最新衣着，以及还有哪些未回收的伏笔？' },
      { label: '⚙️ 字体大小和设置在哪改', text: '字体和字体大小在哪里改？还有画风、节奏档位和视觉质检在哪里设置？' },
    ];
  }

  function renderDrawerContent() {
    const drawer = document.getElementById('bookAssistantDrawer');
    if (!drawer) return;
    const book = hooks.getBook?.();
    const curCh = hooks.getCurrentChapter?.();
    const titleEl = drawer.querySelector('#bookAssistantContextBadge');
    if (titleEl) {
      titleEl.textContent = book
        ? `《${book.title || '未命名'}》· ${(book.chapters || []).length}章${curCh ? ` · 当前第${curCh.order}章` : ''}`
        : '未打开作品（可问软件设置）';
    }

    const msgList = drawer.querySelector('#bookAssistantMessages');
    if (!msgList) return;
    const hist = getCurrentHistory();
    msgList.innerHTML = '';

    if (hist.length === 0) {
      const welcome = document.createElement('div');
      welcome.className = 'assistant-welcome';
      welcome.innerHTML = `
        <div class="assistant-welcome-title">👋 我是墨境工坊随身问答助手</div>
        <div class="assistant-welcome-desc">直接复用你当前连好的云端大模型，随时查<strong>人物第几章出现、某章写了什么、关系进展/伏笔</strong>，也能问<strong>字体大小、画风、一键修复等界面设置</strong>（纯问答，不会改动你的小说）。</div>
      `;
      const chipsWrap = document.createElement('div');
      chipsWrap.className = 'assistant-quick-chips';
      for (const qp of buildDynamicQuickPrompts()) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'assistant-quick-chip';
        btn.textContent = qp.label;
        btn.addEventListener('click', () => void sendQuestion(qp.text));
        chipsWrap.appendChild(btn);
      }
      welcome.appendChild(chipsWrap);
      msgList.appendChild(welcome);
      return;
    }

    for (const m of hist) {
      const bubble = document.createElement('div');
      bubble.className = `assistant-msg is-${m.role === 'user' ? 'user' : 'ai'}`;
      const body = document.createElement('div');
      body.className = 'assistant-msg-body';
      if (m.role === 'user') {
        body.textContent = m.content;
      } else {
        body.innerHTML = m.content ? formatReplyHtml(m.content) : '<span class="assistant-typing">正在思考查询中…</span>';
      }
      bubble.appendChild(body);

      if (m.role === 'assistant' && m.content && !m.streaming) {
        const refChs = extractReferencedChapters(m.content, book);
        if (refChs.length > 0 && typeof hooks.selectChapter === 'function') {
          const jumpRow = document.createElement('div');
          jumpRow.className = 'assistant-jump-row';
          for (const rc of refChs) {
            const jBtn = document.createElement('button');
            jBtn.type = 'button';
            jBtn.className = 'assistant-jump-pill';
            jBtn.textContent = `📖 打开第${rc.order}章`;
            jBtn.title = rc.title || `第${rc.order}章`;
            jBtn.addEventListener('click', () => {
              hooks.selectChapter(rc.id);
              if (window.innerWidth <= 900) close();
            });
            jumpRow.appendChild(jBtn);
          }
          bubble.appendChild(jumpRow);
        }
      }
      msgList.appendChild(bubble);
    }
    msgList.scrollTop = msgList.scrollHeight;
  }

  function syncSendBtnState() {
    const sendBtn = document.getElementById('bookAssistantSendBtn');
    const stopBtn = document.getElementById('bookAssistantStopBtn');
    const busy = Boolean(activeAbort);
    if (sendBtn) sendBtn.classList.toggle('hidden', busy);
    if (stopBtn) stopBtn.classList.toggle('hidden', !busy);
  }

  async function sendQuestion(explicitText = null) {
    const input = document.getElementById('bookAssistantInput');
    const q = String(explicitText !== null ? explicitText : input?.value || '').trim();
    if (!q) return;
    if (activeAbort) {
      hooks.showToast?.('上一条回答正在生成中，可点「停止」后再提问', 'info');
      return;
    }
    if (hooks.isWritingBusy?.()) {
      hooks.showToast?.('当前显卡正在写小说，请等本章写完再提问（避免单卡排队卡顿）', 'info');
      return;
    }
    if (typeof hooks.streamChatCompletion !== 'function') {
      hooks.showToast?.('问答引擎尚未就绪', 'error');
      return;
    }

    if (input && explicitText === null) {
      input.value = '';
      input.style.height = 'auto';
    }

    const book = hooks.getBook?.();
    const requestBookId = book?.id || '__global__';
    const curCh = hooks.getCurrentChapter?.();
    const hist = getCurrentHistory();
    const priorForLlm = hist.filter((m) => !m.streaming && m.content).slice(-10);

    hist.push({ role: 'user', content: q });
    const aiMsg = { role: 'assistant', content: '', streaming: true };
    hist.push(aiMsg);
    while (hist.length > MAX_HISTORY_MSGS) hist.shift();

    renderDrawerContent();

    const ctrl = new AbortController();
    activeAbort = ctrl;
    syncSendBtnState();

    const messages = buildAssistantMessages(book, curCh, q, priorForLlm);

    try {
      await hooks.streamChatCompletion({
        signal: ctrl.signal,
        messages,
        temperature: 0.25,
        maxTokens: 2048,
        enableThinking: false,
        taskLabel: '随身问答助手',
        onProse: (chunk) => {
          aiMsg.content += chunk;
          const activeBookId = hooks.getBook?.()?.id || '__global__';
          if (activeBookId !== requestBookId) return;
          const curHist = getCurrentHistory();
          if (!curHist.includes(aiMsg)) return;
          const msgList = document.getElementById('bookAssistantMessages');
          const lastBody = msgList?.lastElementChild?.querySelector('.assistant-msg-body');
          if (lastBody) {
            lastBody.innerHTML = formatReplyHtml(aiMsg.content);
            msgList.scrollTop = msgList.scrollHeight;
          }
        },
      });
      if (!aiMsg.content.trim()) {
        aiMsg.content = '（模型未返回内容，请检查顶部写作模型是否已连接载入）';
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        aiMsg.content = aiMsg.content ? `${aiMsg.content}\n（已手动停止）` : '（已手动停止）';
      } else {
        aiMsg.content = `⚠️ 查询失败：${err?.message || '未知错误'}`;
      }
    } finally {
      aiMsg.streaming = false;
      if (activeAbort === ctrl) activeAbort = null;
      syncSendBtnState();
      renderDrawerContent();
    }
  }

  function open() {
    const drawer = document.getElementById('bookAssistantDrawer');
    const trigger = document.getElementById('openBookAssistantBtn');
    if (!drawer) return;
    isOpen = true;
    drawer.classList.remove('hidden');
    trigger?.classList.add('active');
    renderDrawerContent();
    setTimeout(() => document.getElementById('bookAssistantInput')?.focus(), 40);
  }

  function close() {
    const drawer = document.getElementById('bookAssistantDrawer');
    const trigger = document.getElementById('openBookAssistantBtn');
    if (!drawer) return;
    isOpen = false;
    drawer.classList.add('hidden');
    trigger?.classList.remove('active');
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  function init(opts = {}) {
    hooks = { ...hooks, ...opts };
    if (domReady) return;
    domReady = true;

    document.getElementById('openBookAssistantBtn')?.addEventListener('click', toggle);
    document.getElementById('closeBookAssistantBtn')?.addEventListener('click', close);
    document.getElementById('clearBookAssistantBtn')?.addEventListener('click', () => {
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
        activeAbort = null;
      }
      const bid = hooks.getBook?.()?.id || '__global__';
      historyByBookId.set(bid, []);
      syncSendBtnState();
      renderDrawerContent();
    });
    document.getElementById('bookAssistantSendBtn')?.addEventListener('click', () => void sendQuestion());
    document.getElementById('bookAssistantStopBtn')?.addEventListener('click', () => {
      if (activeAbort) {
        try { activeAbort.abort(); } catch {}
      }
    });

    const input = document.getElementById('bookAssistantInput');
    if (input) {
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          void sendQuestion();
        }
      });
      input.addEventListener('input', () => {
        input.style.height = 'auto';
        input.style.height = `${Math.min(120, Math.max(38, input.scrollHeight))}px`;
      });
    }

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && isOpen) {
        close();
      }
    });
  }

  window.NovelBookAssistant = {
    init,
    open,
    close,
    toggle,
    refreshContext: () => {
      if (isOpen) renderDrawerContent();
    },
    // Export helpers for automated testing
    buildAssistantMessages,
    buildCharacterAppearanceIndex,
    parseChapterNumbersFromQuery,
    extractReferencedChapters,
    APP_SETTINGS_MANUAL,
  };
})();
