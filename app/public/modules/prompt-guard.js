// 模块 1：章节叙事节奏与电影分镜风格动态守卫（严格聚焦剧情张力、不抢跑越界）
(function () {
  const TENSION_INSTRUCTION_RE =
    /紧张|对峙|冲突|悬疑|追踪|潜入|危机|摊牌|质问|秘密|试探|交锋|博弈|反转|暗流/;

  const CLIMAX_INSTRUCTION_RE =
    /高潮|决战|爆发|对决|营救|逃亡|破局|崩塌|终极|反转|觉醒|牺牲|审判|揭晓/;

  function isDramaticInstruction(instruction) {
    const raw = String(instruction || '');
    return CLIMAX_INSTRUCTION_RE.test(raw) || TENSION_INSTRUCTION_RE.test(raw);
  }

  function classifyAutoPacingScope(instruction) {
    const raw = String(instruction || '');
    if (CLIMAX_INSTRUCTION_RE.test(raw)) return 'cinematic';
    if (TENSION_INSTRUCTION_RE.test(raw)) return 'suspense';
    return 'daily';
  }

  const CLEAN_NOVEL_SYSTEM_PROMPT = `你是一位文笔老辣、极富画面感与人物张力的中文长篇小说主笔作家。请严格依据【小说圣经】（大纲、世界观、文风、出场人物卡、未回收伏笔、前情梗概与上章结尾）进行创作，确保长篇连贯、人设不崩、伏笔不断线。

【核心笔法与去 AI 味铁律】
1. 刀锋白描、戒掉虚弱缓冲词：紧贴视角人物当下的所见、所听、所触，直接用精准动词、具体物件、光影与肢体微反应落笔；极力少用“有点、有些、稍微、似乎、不禁、忍不住”等软弱词；指代在场人物一律用自然亲近简称或“他/她”（严禁每段机械连刷全名或公文腔）。
2. 活人对话与潜台词：现实中说话有停顿、打断、答非所问与半截话；绝不把【本轮创作指令】原句或设定表塞进角色嘴里当台词念。对话标签尽量只用“说/问”或用具体伴随动作（放下杯子、别开眼）带出语气。
3. 节奏凌厉与干净收尾：长短句交替，把同一动作与画面的句子自然合在一段里；避免“不是X而是Y”辩论句、三连排比与章末鸡汤升华；章末停在一个具体动作、画面或半句话上；直接输出正文，不输出标题或任何元话语。
4. 设定与细节零误差：严格遵守【人物卡】中的身高、外貌、衣着、性格底色与关系阶段，聚焦故事冲突、冒险探索、情感成长与鲜活日常。`;

  const CINEMATIC_STYLE_DIRECTIVE = [
    '',
    '【文风覆写：🎬 电影分镜节奏】',
    '1. 高纯度单幕推进：紧扣本轮指令的 1~2 个核心现场与戏剧冲突充分铺陈写透，把神态动作、光影氛围与心理暗涌展开写饱满，砍掉无关流水账，精准守住剧情边界不透支下一章。',
    '2. 短句重击 × 饱满中段交替：在关键视觉冲击或情绪转折处用 1 句独立短行定格，其余动作与场景描写以 3~5 句流畅中段展开，保持电影画面连贯性。',
    '3. 活人对话与心理张力：对话精炼有力、富潜台词，允许在关键拐点自然融入角色内心的动摇、胜负欲、羁绊或成长震动（严禁使用括号旁白标签）；只输出纯正文，不输出标题或文末推荐列表。',
  ].join('\n');

  const PACING_MODE_SPECS = {
    daily: {
      label: '🌿 日常铺垫',
      directive: '\n【本章节奏：🌿 日常铺垫】聚焦生活细节、人物对话、世界观展示与伏笔埋设，节奏自然克制。',
    },
    suspense: {
      label: '🎭 悬疑张力',
      directive: '\n【本章节奏：🎭 悬疑张力】放大环境细节、眼神试探、信息差与潜台词博弈，维持紧绷悬念感。',
    },
    climax_build: {
      label: '⚡ 冲突升温',
      directive: '\n【本章节奏：⚡ 冲突升温】压缩冗余铺陈，层层叠加危机与选择压力，把情绪推至临界点。',
    },
    cinematic: {
      label: '🎬 电影细写',
      directive: '\n【本章节奏：🎬 电影细写】强化镜头调度、光影质感、动作分解与感官层次，完整呈现核心高潮场。',
    },
  };

  function adaptBasePromptForCinema(base) {
    return String(base || '').replace(
      /把同一动作与画面的句子自然合在一段里；/g,
      '在视觉冲击与心理转折点可果断用 1 句独立短行定格，动作与场景描写则用 3~5 句流畅中段展开；'
    );
  }

  function buildDepthZeroAuthorsNote(resolvedMode = 'default', cinemaOn = false, targetWords = null) {
    const mode = String(resolvedMode || 'default').trim().toLowerCase();
    const tw = Number(targetWords);
    const hasCustomWords = Number.isFinite(tw) && tw > 0;
    const lenHint = (defaultRange) =>
      hasCustomWords ? `目标约 ${Math.round(tw)} 字` : `建议 ${defaultRange} 字`;
    const formatLock = '【格式】直接从核心现场起笔，仅输出规范中文标点的纯正文（无标题、无括号旁白、无推荐列表）。';

    if (mode === 'cinematic') {
      return `【落笔锚点：电影细写】强化光影动作细节与镜头层次。${cinemaOn ? `🎬 ${lenHint('2200~3600')}。` : ''}${formatLock}`;
    }
    if (mode === 'climax_build') {
      return `【落笔锚点：冲突升温】层层加码危机与情绪张力，不抢跑透支下章。${cinemaOn ? `🎬 ${lenHint('2000~3200')}。` : ''}${formatLock}`;
    }
    if (mode === 'suspense') {
      return `【落笔锚点：悬疑张力】聚焦眼神试探、线索细节与潜台词博弈。${cinemaOn ? `🎬 ${lenHint('2400~3600')}。` : ''}${formatLock}`;
    }
    return `【落笔锚点：日常铺垫】聚焦人物关系与伏笔推进，画面自然克制。${cinemaOn ? `🎬 ${lenHint('2500~3600')}。` : ''}${formatLock}`;
  }

  function buildEffectiveChapterSystemPrompt(rawSystemPrompt, instruction, pacingMode = 'auto', opts = {}) {
    const rawBase = String(rawSystemPrompt || '').trim() || CLEAN_NOVEL_SYSTEM_PROMPT;
    const instr = String(instruction || '').trim();
    const modeKey = String(pacingMode || 'auto').trim().toLowerCase();
    const cinemaOn = Boolean(opts && opts.grokStyle);
    const base = cinemaOn ? adaptBasePromptForCinema(rawBase) : rawBase;
    const cinemaSuffix = cinemaOn ? `\n${CINEMATIC_STYLE_DIRECTIVE}` : '';
    const cinemaTag = cinemaOn ? ' + 🎬 电影分镜风' : '';

    if (modeKey && modeKey !== 'auto' && PACING_MODE_SPECS[modeKey]) {
      const spec = PACING_MODE_SPECS[modeKey];
      return {
        prompt: `${base}\n${spec.directive}${cinemaSuffix}`,
        mode: modeKey,
        grokStyle: cinemaOn,
        label: `${spec.label}${cinemaTag}`,
      };
    }

    const autoScope = instr ? classifyAutoPacingScope(instr) : 'daily';
    const spec = PACING_MODE_SPECS[autoScope] || PACING_MODE_SPECS.daily;
    return {
      prompt: `${base}\n${spec.directive}${cinemaSuffix}`,
      mode: autoScope,
      grokStyle: cinemaOn,
      label: `${spec.label}（自动匹配）${cinemaTag}`,
    };
  }

  window.NovelPromptGuard = {
    HEAT_MODE_SPECS: PACING_MODE_SPECS,
    PACING_MODE_SPECS,
    GROK_STYLE_DIRECTIVE: CINEMATIC_STYLE_DIRECTIVE,
    isIntimateInstruction: isDramaticInstruction,
    classifyAutoIntimateScope: classifyAutoPacingScope,
    buildEffectiveChapterSystemPrompt,
    buildDepthZeroAuthorsNote,
  };
})();
