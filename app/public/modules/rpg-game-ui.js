// 模块：墨境工坊 · 互动 RPG（沉浸式文字互动剧场 + PNG/JSON 角色卡 & 世界书导入）
(function () {
  const HEAT_OPTIONS = [
    { key: 'auto', label: '🤖 自动' },
    { key: 'daily', label: '📖 日常' },
    { key: 'suspense', label: '🎭 悬疑' },
    { key: 'climax_build', label: '⚡ 升温' },
    { key: 'cinematic', label: '🎬 电影' },
  ];

  const rpgState = {
    ctx: null,
    root: null,
    sessions: [],
    currentSession: null,
    libraryCards: [],
    libraryLoaded: false,
    lobbyTab: 'saves',
    lobbyTabTouched: false,
    saveQuery: '',
    libRating: 'all',
    libCategory: '全部题材',
    libQuery: '',
    editingTurnId: null,
    sidebarOpen: (() => {
      try {
        const v = localStorage.getItem('novelStudio_rpgSidebarOpen');
        if (v === '0') return false;
        if (v === '1') return true;
      } catch {}
      return typeof window !== 'undefined' ? window.innerWidth > 1024 : true;
    })(),
    storyFontSize: (() => {
      try {
        const n = Number(localStorage.getItem('novelStudio_rpgFontSize'));
        if (Number.isFinite(n) && n >= 13 && n <= 22) return Math.round(n);
      } catch {}
      return 16;
    })(),
    enterToSend: (() => {
      try {
        return localStorage.getItem('novelStudio_rpgEnterSend') === '1';
      } catch {}
      return false;
    })(),
    streamingAbort: null,
    streamingTurnId: null,
    panelExpanded: false,
    modalMode: null,
    importedCard: null,
    lastDeltaMap: {},
    memoryBusy: false,
  };

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function clampStat(val, fallback = 50) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function thumbUrl(url, w = 160) {
    const s = String(url || '').trim();
    if (!s) return '';
    if (s.startsWith('/media/') && !s.includes('thumb=')) {
      return `${s}${s.includes('?') ? '&' : '?'}thumb=1&w=${w}`;
    }
    return s;
  }

  function pickCharAvatar(c) {
    if (!c) return '';
    return c.avatarUrl || c.refSlots?.portrait || c.portraitUrl || c.avatar || '';
  }

  function replaceCardMacros(text, charName, playerName) {
    return String(text || '')
      .replace(/\{\{user\}\}/gi, playerName || '我')
      .replace(/\{\{char\}\}/gi, charName || '角色');
  }

  function normalizeCharNameKey(rawName) {
    return String(rawName || '')
      .replace(/（[^）]*）|\([^)]*\)|【[^】]*】|\[[^\]]*\]/g, '')
      .replace(/\bRPG\b|世界引擎|游戏系统|旁白|系统提示/gi, '')
      .replace(/[·\s]+/g, '')
      .trim()
      .toLowerCase();
  }

  function cleanDisplayCharName(rawName) {
    const cleaned = String(rawName || '')
      .replace(/（[^）]*）|\([^)]*\)|【[^】]*】|\[[^\]]*\]/g, '')
      .trim();
    return cleaned || String(rawName || '').trim();
  }

  function isWorldPlaceholderChar(c, sessionTitle = '') {
    if (!c) return false;
    const n = String(c.name || '').trim();
    const r = String(c.role || '').trim();
    if (/世界引擎/.test(r) || /世界引擎/.test(n)) return true;
    const titleKey = normalizeCharNameKey(sessionTitle);
    const charKey = normalizeCharNameKey(n);
    if (titleKey && charKey && (titleKey === charKey || titleKey.includes(charKey)) && /RPG|系统|模拟器|大冒险|世界|学院|沙盒|史诗|公馆|公寓/i.test(sessionTitle)) {
      return true;
    }
    return false;
  }

  function findMatchedChar(characters, rawName) {
    const target = String(rawName || '').trim();
    const targetKey = normalizeCharNameKey(target);
    if (!target || !Array.isArray(characters)) return null;
    let found = characters.find((c) => c && String(c.name || '').trim() === target);
    if (found) return found;
    if (targetKey) {
      found = characters.find((c) => c && normalizeCharNameKey(c.name) === targetKey);
      if (found) return found;
      const variantRe = /^(?:异色|普通|野生|黑化|暗黑|幼年|成年|超级|巨化)/;
      found = characters.find((c) => {
        const k = normalizeCharNameKey(c?.name);
        if (!k || Math.min(k.length, targetKey.length) < 2) return false;
        if (variantRe.test(k) !== variantRe.test(targetKey)) return false;
        // Merge 3-char Chinese full name with 2-char given name (e.g. 林渊 <-> 渊)
        return Math.abs(k.length - targetKey.length) === 1 && (k.endsWith(targetKey) || targetKey.endsWith(k));
      });
    }
    return found || null;
  }

  function dedupeSessionCharacters(session) {
    if (!session || !Array.isArray(session.characters)) return false;
    let changed = false;
    const merged = [];
    const byKey = new Map();
    for (const c of session.characters) {
      if (!c || !c.name) { changed = true; continue; }
      const key = normalizeCharNameKey(c.name) || String(c.name).trim().toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        const cleanName = isWorldPlaceholderChar(c, session.title) ? c.name : cleanDisplayCharName(c.name);
        if (cleanName && cleanName !== c.name) { c.name = cleanName; changed = true; }
        byKey.set(key, c);
        merged.push(c);
      } else {
        changed = true;
        if (!existing.avatarUrl && c.avatarUrl) existing.avatarUrl = c.avatarUrl;
        if ((!existing.profile || existing.profile.length < (c.profile || '').length) && c.profile) existing.profile = c.profile;
        if (c.mood && c.mood !== '初始状态') existing.mood = c.mood;
        if (c.outfit && c.outfit !== '默认装扮' && c.outfit !== '随剧情动态变化') existing.outfit = c.outfit;
        if (c.location && c.location !== '初始场景') existing.location = c.location;
        if (c.thought) existing.thought = c.thought;
        if (typeof c.present === 'boolean') existing.present = c.present;
        if (Number.isFinite(Number(c.affinity)) && Number(c.affinity) !== 50) existing.affinity = clampStat(c.affinity, existing.affinity);
        if (Number.isFinite(Number(c.shyness)) && Number(c.shyness) !== 30 && Number(c.shyness) !== 25) existing.shyness = clampStat(c.shyness, existing.shyness);
      }
    }
    const realChars = merged.filter((c) => !isWorldPlaceholderChar(c, session.title));
    const finalChars = realChars.length > 0 ? realChars : merged;
    if (finalChars.length !== session.characters.length) changed = true;
    session.characters = finalChars;
    return changed;
  }

  function formatRelativeTime(isoStr) {
    if (!isoStr) return '';
    const ts = Date.parse(isoStr);
    if (!Number.isFinite(ts)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) return '刚刚';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}分钟前`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}小时前`;
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay === 1) return '昨天';
    if (diffDay < 7) return `${diffDay}天前`;
    const d = new Date(ts);
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${mm}-${dd}`;
  }

  async function renameSessionById(id, currentTitle) {
    if (!id || !rpgState.ctx) return;
    const nextRaw = window.prompt('输入新的存档名称：', String(currentTitle || '').trim());
    if (nextRaw === null) return;
    const nextTitle = nextRaw.trim();
    if (!nextTitle) {
      rpgState.ctx.showToast('存档名称不能为空', 'info');
      return;
    }
    if (nextTitle === String(currentTitle || '').trim()) return;
    try {
      const res = await rpgState.ctx.apiJson(`/api/rpg/sessions/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ title: nextTitle }),
      });
      const updatedTitle = res?.session?.title || nextTitle;
      const updatedAt = res?.session?.updatedAt || new Date().toISOString();
      const target = rpgState.sessions.find((x) => x.id === id);
      if (target) {
        target.title = updatedTitle;
        target.updatedAt = updatedAt;
      }
      if (rpgState.currentSession?.id === id) {
        rpgState.currentSession.title = updatedTitle;
        rpgState.currentSession.updatedAt = updatedAt;
      }
      renderRpgRoot();
      rpgState.ctx.showToast(`✏️ 已重命名为「${updatedTitle}」`, 'success');
    } catch (err) {
      rpgState.ctx.showToast(`重命名失败：${err.message}`, 'error');
    }
  }

  async function deleteSessionById(id, title) {
    if (!id || !rpgState.ctx) return;
    if (!window.confirm(`确定删除 RPG 存档「${title || '未命名存档'}」吗？此操作不可撤销。`)) return;
    try {
      await rpgState.ctx.apiJson(`/api/rpg/sessions/${id}`, { method: 'DELETE' });
      if (rpgState.currentSession?.id === id) {
        rpgState.currentSession = null;
        rpgState.editingTurnId = null;
      }
      await refreshSessionList(false);
      rpgState.ctx.showToast('🗑 已删除该 RPG 存档', 'info');
    } catch (err) {
      rpgState.ctx.showToast(`删除失败：${err.message}`, 'error');
    }
  }

  async function saveEditedTurn(turnId, newText) {
    const s = rpgState.currentSession;
    if (!s || !turnId) return;
    const trimmed = String(newText || '').trim();
    if (!trimmed) {
      rpgState.ctx?.showToast('回合内容不能为空', 'info');
      return;
    }
    const turn = (s.turns || []).find((x) => x.id === turnId);
    if (!turn) return;
    turn.content = trimmed;
    rpgState.editingTurnId = null;
    await saveCurrentSession(true);
    renderRpgRoot();
    rpgState.ctx?.showToast('💾 已保存本回合修改', 'success');
  }

  function stripVisibleStreamText(raw) {
    let text = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
    // Hide partial or complete <rpg_state> / ```rpg_state / ```json state block during streaming
    const stateIdx = text.search(/(?:<rpg_state\b|```(?:rpg_state|json)\s*\{\s*"(?:time|location|characters|options)")/i);
    const hasStateStart = stateIdx >= 0;
    if (hasStateStart) {
      text = text.slice(0, stateIdx);
    }
    // Trim dangling partial opening tag like "<rpg_"
    text = text.replace(/<rpg_[a-z_]*$/i, '').trim();
    return { prose: text, syncingState: hasStateStart };
  }

  function parseRpgAssistantOutput(raw) {
    const cleaned = String(raw || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    let jsonStr = '';
    let prose = cleaned;

    const tagMatch = cleaned.match(/<rpg_state\b[^>]*>([\s\S]*?)(?:<\/rpg_state>|$)/i);
    if (tagMatch) {
      prose = cleaned.slice(0, tagMatch.index).trim();
      jsonStr = String(tagMatch[1] || '').trim();
    } else {
      const fenceMatch = cleaned.match(/```(?:rpg_state|json)\s*(\{[\s\S]*?\})\s*```/i);
      if (fenceMatch) {
        prose = cleaned.slice(0, fenceMatch.index).trim();
        jsonStr = String(fenceMatch[1] || '').trim();
      }
    }

    prose = prose
      .replace(/^\s*(?:\*{1,2}|#+)?\s*(?:第[一二三四五六七八九十\d]+[章幕回合][：:\s]*[^\n]*)\n+/u, '')
      .replace(/\n+(?:\*{1,2}|#+)?\s*接下来的剧情发展(?:推荐|建议)[\s\S]*$/u, '')
      .trim();

    let stateObj = null;
    if (jsonStr) {
      const strippedFence = jsonStr.replace(/^```(?:json|rpg_state)?\s*/i, '').replace(/```\s*$/i, '').trim();
      const firstBrace = strippedFence.indexOf('{');
      const lastBrace = strippedFence.lastIndexOf('}');
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        const candidate = strippedFence
          .slice(firstBrace, lastBrace + 1)
          .replace(/,\s*([}\]])/g, '$1');
        try {
          stateObj = JSON.parse(candidate);
        } catch {
          // Try recovering truncated JSON if model hit token limit inside options
          try {
            const fixed = candidate.replace(/,\s*$/, '') + (candidate.endsWith('}') ? '' : '}');
            stateObj = JSON.parse(fixed);
          } catch {}
        }
      }
    }
    return { prose: prose || cleaned, stateObj };
  }

  function inferHpFromHint(hintText) {
    const s = String(hintText || '');
    const frac = s.match(/(\d+)\s*\/\s*(\d+)/);
    if (frac && Number(frac[2]) > 0) {
      return clampStat(Math.round((Number(frac[1]) / Number(frac[2])) * 100), 100);
    }
    const pct = s.match(/(?:hp|血量|生命)?[:：\s]*(\d+)\s*%/i);
    if (pct) return clampStat(Number(pct[1]), 100);
    const hpNum = s.match(/hp[:：\s]*(\d+)/i);
    if (hpNum) return clampStat(Number(hpNum[1]), 100);
    if (/濒死|昏迷|倒下|失去战斗能力|垂危/.test(s)) return 5;
    if (/重伤|残血|半残|危急|焦黑|断针|严重受伤/.test(s)) return 18;
    if (/中伤|受伤|流血|负伤/.test(s)) return 42;
    if (/轻伤|略疲|疲惫|体力消耗|虚弱|气喘/.test(s)) return 62;
    return null;
  }

  function resolvePartyHp(rawHp, textHint, prevHp = null) {
    const hintHp = inferHpFromHint(textHint);
    if (rawHp !== undefined && rawHp !== null && rawHp !== '') {
      if (typeof rawHp === 'string') {
        const parsedStr = inferHpFromHint(rawHp);
        if (parsedStr !== null) return parsedStr;
      }
      const n = Number(rawHp);
      if (Number.isFinite(n)) {
        const clamped = clampStat(n, 100);
        // Guard against LLM carelessly leaving hp=100 while writing 重伤/濒死/轻伤 in name/note
        if (clamped >= 95 && hintHp !== null && hintHp < 80) return hintHp;
        return clamped;
      }
    }
    if (hintHp !== null) return hintHp;
    if (Number.isFinite(Number(prevHp))) return clampStat(prevHp, 100);
    return 100;
  }

  function applyStateUpdate(session, stateObj) {
    if (!session || !stateObj || typeof stateObj !== 'object') return {};
    const ws = session.worldState || (session.worldState = {});
    if (stateObj.time) ws.time = String(stateObj.time).trim().slice(0, 48);
    if (stateObj.location) ws.location = String(stateObj.location).trim().slice(0, 60);
    if (stateObj.atmosphere) ws.atmosphere = String(stateObj.atmosphere).trim().slice(0, 40);
    if (stateObj.money !== undefined && stateObj.money !== '') ws.money = String(stateObj.money).trim().slice(0, 32);
    if (stateObj.stamina !== undefined && Number.isFinite(Number(stateObj.stamina))) {
      ws.stamina = clampStat(stateObj.stamina, ws.stamina ?? 100);
    }
    if (stateObj.summary) ws.summary = String(stateObj.summary).trim().slice(0, 300);

    const deltas = {};
    if (Array.isArray(stateObj.characters)) {
      if (!Array.isArray(session.characters)) session.characters = [];
      for (const patch of stateObj.characters) {
        if (!patch || !patch.name) continue;
        const cleanName = cleanDisplayCharName(patch.name);
        if (!cleanName || isWorldPlaceholderChar({ name: patch.name, role: '' }, session.title)) continue;
        let ch = findMatchedChar(session.characters, cleanName);
        if (!ch) {
          ch = {
            id: `rpgc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            name: cleanName,
            role: String(patch.role || '登场角色').trim().slice(0, 32),
            avatarUrl: '',
            profile: String(patch.profile || '').trim().slice(0, 600),
            present: true,
            location: ws.location || '',
            outfit: '',
            mood: '平静',
            affinity: 50,
            shyness: 25,
            intimateStatus: '',
            thought: '',
          };
          session.characters.push(ch);
        } else {
          if (patch.role && (!ch.role || ch.role === '登场角色')) ch.role = String(patch.role).trim().slice(0, 32);
          if (patch.profile && (!ch.profile || ch.profile.length < String(patch.profile).length)) ch.profile = String(patch.profile).trim().slice(0, 600);
        }
        const prevAff = clampStat(ch.affinity, 50);
        const prevShy = clampStat(ch.shyness, 25);
        if (typeof patch.present === 'boolean') ch.present = patch.present;
        if (patch.location) ch.location = String(patch.location).trim().slice(0, 48);
        if (patch.outfit) ch.outfit = String(patch.outfit).trim().slice(0, 100);
        if (patch.mood) ch.mood = String(patch.mood).trim().slice(0, 32);
        if (patch.affinity !== undefined) ch.affinity = clampStat(patch.affinity, prevAff);
        if (patch.shyness !== undefined) ch.shyness = clampStat(patch.shyness, prevShy);
        if (patch.thought) ch.thought = String(patch.thought).trim().slice(0, 140);
        if (patch.intimateStatus) ch.intimateStatus = String(patch.intimateStatus).trim().slice(0, 80);

        const dAff = ch.affinity - prevAff;
        const dShy = ch.shyness - prevShy;
        if (dAff !== 0 || dShy !== 0) {
          deltas[ch.id] = { affinity: dAff, shyness: dShy };
        }
      }
      dedupeSessionCharacters(session);
    }

    if (stateObj.panel && typeof stateObj.panel === 'object') {
      const p = stateObj.panel;
      const curPanel = ws.panel && typeof ws.panel === 'object' ? ws.panel : { title: '背包 / 队伍 / 任务', items: [], quests: [], party: [] };
      if (p.title) curPanel.title = String(p.title).trim().slice(0, 32);
      if (Array.isArray(p.items)) {
        curPanel.items = p.items.map((x) => String(x || '').trim().slice(0, 48)).filter(Boolean).slice(0, 20);
      }
      if (Array.isArray(p.quests)) {
        curPanel.quests = p.quests.map((x) => String(x || '').trim().slice(0, 80)).filter(Boolean).slice(0, 10);
      }
      if (Array.isArray(p.party)) {
        const prevMap = new Map((curPanel.party || []).map((pm) => [normalizeCharNameKey(pm?.name), pm?.hp]));
        curPanel.party = p.party
          .map((m) => {
            if (typeof m === 'string') {
              const str = m.trim().slice(0, 44);
              const prevHp = prevMap.get(normalizeCharNameKey(str));
              return { name: str, sub: '', hp: resolvePartyHp(null, str, prevHp), note: '' };
            }
            if (!m || typeof m !== 'object' || !m.name) return null;
            const name = String(m.name).trim().slice(0, 32);
            const sub = String(m.sub || m.level || '').trim().slice(0, 32);
            const note = String(m.note || m.skills || m.status || '').trim().slice(0, 60);
            const prevHp = prevMap.get(normalizeCharNameKey(name));
            return {
              name,
              sub,
              hp: resolvePartyHp(m.hp, `${name} ${sub} ${note}`, prevHp),
              note,
            };
          })
          .filter(Boolean)
          .slice(0, 8);
      }
      ws.panel = curPanel;
    }

    if (Array.isArray(stateObj.options) && stateObj.options.length > 0) {
      session.nextOptions = stateObj.options
        .map((o) => {
          if (typeof o === 'string') return { tag: '行动', text: o.trim() };
          if (!o || typeof o !== 'object') return null;
          const text = String(o.text || o.action || o.label || '').trim();
          if (!text) return null;
          return { tag: String(o.tag || '行动').trim().slice(0, 10), text: text.slice(0, 120) };
        })
        .filter(Boolean)
        .slice(0, 4);
    }
    return deltas;
  }

  function matchLorebookEntries(session, queryText) {
    const entries = Array.isArray(session?.lorebook) ? session.lorebook : [];
    const active = entries.filter((e) => e && e.enabled !== false && e.content);
    if (active.length === 0) return [];
    const hay = String(queryText || '').toLowerCase();
    const matched = [];
    for (const e of active) {
      if (e.constant) {
        matched.push(e);
        continue;
      }
      const keys = Array.isArray(e.keys) ? e.keys : [];
      if (keys.some((k) => k && hay.includes(String(k).toLowerCase()))) {
        matched.push(e);
      }
    }
    return matched.slice(0, 8);
  }

  const DIRECTOR_PRESETS = [
    { label: '🚫 严禁放水', text: '保持真实硬核难度，允许玩家捕捉失败、吃瘪、受伤、被拒绝或遭遇意外反击，严禁强行偏袒主角百发百中。' },
    { label: '⚡ 加快节奏', text: '大幅精简过渡水话，直接推进到核心冲突、道馆战、关键邂逅或重要剧情转折点。' },
    { label: '🔥 突发危机', text: '下一幕安排反派搅局、强敌突袭或棘手的突发意外，制造紧迫感与悬念。' },
    { label: '🍃 细腻慢热', text: '放慢剧情推进节奏，多刻画环境光影、微表情、人物心理博弈与细腻日常互动。' },
  ];

  function trueRandomInt(min, max) {
    const span = max - min + 1;
    if (window.crypto?.getRandomValues) {
      const arr = new Uint32Array(1);
      window.crypto.getRandomValues(arr);
      return min + (arr[0] % span);
    }
    return min + Math.floor(Math.random() * span);
  }

  function rollFateDice(spec = '1d100') {
    const m = String(spec || '1d100').trim().match(/^(\d{1,2})?[dD](\d{1,4})$/);
    const count = Math.max(1, Math.min(10, Number(m?.[1] || 1)));
    const sides = Math.max(2, Math.min(1000, Number(m?.[2] || 100)));
    let total = 0;
    for (let i = 0; i < count; i++) total += trueRandomInt(1, sides);
    const maxVal = count * sides;
    const pct = Math.round((total / maxVal) * 100);
    let tierKey = 'success';
    let tierLabel = '✅ 成功';
    let rule = '行动按合理逻辑顺利推进或惊险达成，保留真实细节与体力/道具消耗。';
    if (pct <= 10) {
      tierKey = 'crit_fail';
      tierLabel = '💀 大失败';
      rule = '本次高风险行动必须遭遇明显失手、精灵球弹开逃跑/暴怒反击、计划暴露、炼丹失败或被彻底拒绝，严禁强行成功！';
    } else if (pct <= 40) {
      tierKey = 'fail';
      tierLabel = '❌ 失败/受挫';
      rule = '本次高风险尝试未能直接达成目标（如精灵球摇两下挣脱、攻击被闪避、交涉遇阻或付出额外代价），绝不可百发百中放水！';
    } else if (pct > 85) {
      tierKey = 'crit_success';
      tierLabel = '🌟 大成功';
      rule = '触发绝佳运气、会心捕捉、关键暴击、好感大幅飙升或意外稀有收获！';
    }
    return { spec: `${count}d${sides}`, roll: total, max: maxVal, pct, tierKey, tierLabel, rule };
  }

  function buildRpgMessages(session, userActionText, opts = {}) {
    const playerName = session.playerName || '我';
    const ws = session.worldState || {};
    const chars = Array.isArray(session.characters) ? session.characters : [];
    const settings = session.settings || {};
    const pacingMode = String(settings.pacingMode || settings.pacingMode || 'auto');
    const grokOn = settings.grokStyle !== false;
    const wechatOn = Boolean(settings.wechatUi);

    const recentTurns = (Array.isArray(session.turns) ? session.turns : []).slice(-16);
    const recentText = `${userActionText || ''}\n${recentTurns.slice(-3).map((t) => t.content || '').join('\n')}`;
    const matchedLore = matchLorebookEntries(session, recentText);

    const panel = ws.panel && typeof ws.panel === 'object' ? ws.panel : null;
    const panelBlock = panel && ((panel.items || []).length || (panel.party || []).length || (panel.quests || []).length)
      ? [
          `【当前游戏面板：${panel.title || '背包/队伍/任务'}】`,
          (panel.items || []).length ? `- 背包物品：${panel.items.join('、')}` : '',
          (panel.party || []).length ? `- 队伍/境界：${panel.party.map((m) => `${m.name}${m.sub ? `(${m.sub})` : ''}[HP:${m.hp}%${m.note ? `·${m.note}` : ''}]`).join('；')}` : '',
          (panel.quests || []).length ? `- 当前任务：${panel.quests.join('；')}` : '',
        ].filter(Boolean).join('\n')
      : '';

    const wechatDirective = wechatOn
      ? [
          '【📱 仿真微信 / 朋友圈 UI 渲染协议（已开启）】',
          '当剧情中出现手机聊天、发微信、转账、语音或刷朋友圈时，请直接使用以下标签块，前端会自动渲染成逼真的微信界面：',
          '<rpg_wechat chat="对方昵称" status="在线">',
          '[时间] 22:15',
          '[左|对方昵称] 发来的文字内容',
          '[右|我] 我回复的内容',
          '[转账|左|对方昵称|52.00|转账备注]',
          '[语音|左|对方昵称|6"|语音转文字内容]',
          '</rpg_wechat>',
          '刷朋友圈时可用：<rpg_moments author="昵称" time="刚刚" likes="A, B">动态正文\\n[评论|评论者] 评论内容</rpg_moments>',
        ].join('\n')
      : '';

    const isDailyClean = pacingMode === 'daily';
    const secondStatLabel = isDailyClean ? '信赖羁绊' : '士气默契';

    const charBlock = chars
      .map((c) => {
        const parts = [
          `- ${c.name}（${c.role || 'NPC'}｜${c.present ? '当前在场' : `不在场·${c.location || '别处'}`}）`,
          c.profile ? `设定：${c.profile}` : '',
          c.outfit ? `当前衣着：${c.outfit}` : '',
          `当前状态：情绪=${c.mood || '平静'}｜好感=${clampStat(c.affinity, 50)}/100｜${secondStatLabel}=${clampStat(c.shyness, 30)}/100${c.bondStatus ? `｜关系=${c.bondStatus}` : ''}`,
          c.thought ? `上回合内心：${c.thought}` : '',
        ].filter(Boolean);
        return parts.join('\n  ');
      })
      .join('\n');

    const loreBlock = matchedLore.length > 0
      ? `\n【触发的世界书 / 场景规则】\n${matchedLore.map((e) => `- [${e.title}] ${e.content}`).join('\n')}`
      : '';

    const memoryLog = Array.isArray(ws.memoryLog) ? ws.memoryLog.filter((m) => m?.summary) : [];
    const memoryBlock = memoryLog.length > 0
      ? `【🧠 长期记忆大事记（早期已发生的关键剧情、人物约定与伏笔，严禁遗忘或吃书）】\n${memoryLog.map((m) => `- [${m.rangeLabel || '前情'}] ${m.summary}`).join('\n')}`
      : '';

    const heatHints = {
      daily: '本回合聚焦冒险探索、角色对话、世界观展示与鲜活日常，画面生动自然。',
      suspense: '本回合聚焦线索搜集、眼神试探、信息差与悬疑心理博弈。',
      climax_build: '本回合层层叠加危机与选择压力，放大环境压迫感与情绪张力。',
      cinematic: '本回合启用电影镜头细写，完整呈现动作调度、光影层次与感官氛围。',
      auto: '根据玩家当前行动与角色好感/关系自然匹配日常、悬疑或高潮节奏；角色严格遵守性格设定，绝不 OOC 或跳过玩家行动。',
    };

    const grokDirective = grokOn
      ? (isDailyClean
          ? '【⚡ 电影分镜风格】文风干练有画面感、去水戏与客套，叙述自然简称角色名（禁每段连刷全名，禁用公文词“对方”与虚弱词“有点/有些/稍微/似乎/忍不住”）；在关键转折或悬念点用短句重击，对话鲜活接地气。'
          : '【⚡ 电影分镜风加持】文风干练利落、去水戏与客套（拒绝千篇一律的套路化台词），叙述自然简称角色名（禁每段连刷全名，禁用公文词“对方”与虚弱词“有点/有些/稍微/似乎/忍不住”）；在视觉冲击或心理刺痛点偶用短句重击，允许自然呈现角色的动摇、权衡与心理反差。')
      : '【写实细腻风格】紧贴感官与动作微细节，自然简称角色名，禁用“对方”与陈词滥调，台词鲜活符合人物性格。';

    const sysPrompt = [
      isDailyClean
        ? '你是一款高自由度中文沉浸式文字冒险 / 角色扮演 RPG 引擎（世界导演 + 全部 NPC 扮演者）。'
        : '你是一款高自由度中文沉浸式文字恋爱 / 养成 RPG 引擎（世界导演 + 全部 NPC 扮演者）。',
      `【玩家扮演主角】${playerName}${session.playerProfile ? `（${session.playerProfile}）` : ''}`,
      session.worldview ? `【世界观与背景】\n${session.worldview}` : '',
      session.scenario ? `【当前剧本与场景设定】\n${session.scenario}` : '',
      session.systemPromptExtra ? `【角色卡专属规则】\n${replaceCardMacros(session.systemPromptExtra, chars[0]?.name || '', playerName)}` : '',
      `【当前世界状态】时间：${ws.time || '未定'} ｜ 地点：${ws.location || '未定'} ｜ 氛围：${ws.atmosphere || '平静'} ｜ 资源/金钱：${ws.money || '¥500'} ｜ 主角体力：${ws.stamina ?? 100}/100`,
      memoryBlock,
      panelBlock,
      charBlock ? `【核心角色档案与实时面板】\n${charBlock}` : '',
      loreBlock,
      wechatDirective,
      '【RPG 核心运行铁律（必须严格遵守）】',
      `1. 严禁代打（Anti-Godmodding）：你只负责描写环境变化、NPC 的语言/神态/微动作/身体反应与当下局势演变；**严禁替玩家「${playerName}」决定下一步行动、替玩家说后续长台词或擅自快进跳过玩家的选择！**`,
      '2. 单回合高纯度篇幅：每次回复只演当前这一回合的即时互动（约 **350~800 字**），演到自然抛球给玩家做决定时干净停住；绝不一口气替玩家把整晚或后面几幕演完！',
      `3. 叙事节奏：${heatHints[pacingMode] || heatHints.auto}`,
      `4. ${grokDirective}`,
      '5. 语言铁律：无论原角色卡、世界书或开场白使用中文还是英文，你必须**始终使用地道流畅的中文**描写剧情、对话并输出状态栏！',
      '6. 【强制状态同步块（每回合结尾必须输出，绝不可漏！）】：',
      '正文写完空一行后，**必须**输出 `<rpg_state>...</rpg_state>` 包裹纯 JSON：`characters[].name` 只写干净简短人名/伙伴名（严禁加括号备注，绝不把游戏标题或系统当成角色）；若涉及道具消耗、队伍/境界变化或新任务请同步更新 `panel`；`options` **必须紧贴本回合最后两句最新悬念给出 3~4 个具体行动选项**：',
      '<rpg_state>',
      '{"time":"当前推进后的时间","location":"当前地点","atmosphere":"2~6字氛围","money":"金钱/资源","stamina":85,"characters":[{"name":"简短角色名","present":true,"location":"所在位置","outfit":"最新衣着","mood":"2~6字情绪","affinity":65,"shyness":40,"thought":"角色此刻一句真实心里话"}],"panel":{"title":"背包/队伍/任务","items":["物品×数量"],"party":[{"name":"伙伴或自身境界","sub":"等级/属性","hp":90,"note":"技能或状态"}],"quests":["当前目标"]},"options":[{"tag":"2字标签","text":"紧贴本幕最新结尾的具体行动1"},{"tag":"2字标签","text":"具体行动2"},{"tag":"2字标签","text":"具体行动3"}]}',
      '</rpg_state>',
    ].filter(Boolean).join('\n\n');

    const messages = [{ role: 'system', content: sysPrompt }];
    const assistIndices = recentTurns.map((t, i) => (t?.role === 'assistant' ? i : -1)).filter((i) => i >= 0);
    const keepStateSet = new Set(assistIndices.slice(-2));
    for (let i = 0; i < recentTurns.length; i++) {
      const t = recentTurns[i];
      if (!t?.content) continue;
      if (t.role === 'user') {
        messages.push({ role: 'user', content: `【${playerName}的行动】\n${t.content}` });
      } else if (t.role === 'assistant') {
        let aContent = t.content;
        if (keepStateSet.has(i) && t.stateSnapshot) {
          const snapWs = t.stateSnapshot.worldState || {};
          const snapChars = (t.stateSnapshot.characters || [])
            .filter((c) => !isWorldPlaceholderChar(c, session.title))
            .slice(0, 6)
            .map((c) => ({
              name: cleanDisplayCharName(c.name),
              present: Boolean(c.present),
              mood: c.mood || '平静',
              affinity: clampStat(c.affinity, 50),
              shyness: clampStat(c.shyness, 25),
            }));
          const snapOpts = (t.stateSnapshot.nextOptions || []).slice(0, 3);
          aContent = `${t.content}\n\n<rpg_state>\n${JSON.stringify({ time: snapWs.time || '', location: snapWs.location || '', money: snapWs.money || '', characters: snapChars, options: snapOpts })}\n</rpg_state>`;
        }
        messages.push({ role: 'assistant', content: aContent });
      }
    }

    const authorNote = String(ws.authorNote || '').trim();
    const authorNoteLine = authorNote ? `\n[🎬 导演后台指令（最高优先级，本回合必须贯彻）：${authorNote}]` : '';
    const diceRoll = opts.diceRoll || null;
    const diceLine = diceRoll
      ? `\n[🎲 真随机命运判定：掷出 ${diceRoll.roll}/${diceRoll.max}（${diceRoll.tierLabel}）— ${diceRoll.rule} 若本回合只是纯日常闲聊无成败风险，则仅表现为小插曲或气氛变化；若是捕捉、战斗、潜行、交涉、炼丹、攻略试探等有成败风险的行动，必须严格照此点数判定！]`
      : '';

    if (opts.isOpening) {
      messages.push({
        role: 'user',
        content: `【开局指令】请以极具画面感和代入感的 350~650 字写出本局 RPG 的开场第一幕（当前时间：${ws.time || '傍晚'}，地点：${ws.location || '起点'}），展现出场角色的当下衣着、神态与第一句对话/动作，停在等待「${playerName}」做出第一个选择的悬念点，并在末尾附带合法的 <rpg_state> JSON！${authorNoteLine}`,
      });
    } else {
      messages.push({
        role: 'user',
        content: `【${playerName}的行动】\n${userActionText}${diceLine}${authorNoteLine}\n\n[提醒：仅回应此行动的即时反应与场景推进（350~800字），严禁代打玩家后续行动；末尾必须输出合法的 <rpg_state>...</rpg_state> 更新世界状态、所有在场角色面板，并紧贴本回合最新结尾重新生成 3~4 个全新的下回合快捷选项（绝不沿用上回合旧选项）！]`,
      });
    }
    return messages;
  }

  async function saveCurrentSession(silent = true) {
    const s = rpgState.currentSession;
    if (!s?.id || !rpgState.ctx) return;
    try {
      const res = await rpgState.ctx.apiJson(`/api/rpg/sessions/${s.id}`, {
        method: 'PUT',
        body: JSON.stringify({
          title: s.title,
          coverAvatar: s.coverAvatar,
          playerName: s.playerName,
          playerProfile: s.playerProfile,
          worldview: s.worldview,
          scenario: s.scenario,
          systemPromptExtra: s.systemPromptExtra,
          worldState: s.worldState,
          characters: s.characters,
          lorebook: s.lorebook,
          turns: s.turns,
          nextOptions: s.nextOptions,
          settings: s.settings,
        }),
      });
      if (res?.session?.updatedAt) s.updatedAt = res.session.updatedAt;
      await refreshSessionList(false);
    } catch (err) {
      if (!silent) rpgState.ctx.showToast(`存档保存失败：${err.message}`, 'error');
    }
  }

  async function refreshLibraryCards(force = false) {
    if (!rpgState.ctx) return;
    if (rpgState.libraryLoaded && !force) return;
    try {
      const [data, metaRes] = await Promise.all([
        rpgState.ctx.apiJson('/api/rpg/library'),
        Promise.resolve(null),
      ]);
      const metaByFile = new Map();
      for (const m of (metaRes?.cards || [])) {
        if (m?.fileName) metaByFile.set(m.fileName, m);
      }
      const rawCards = Array.isArray(data?.cards) ? data.cards : [];
      rpgState.libraryCards = rawCards.map((c) => {
        const m = metaByFile.get(c.fileName);
        if (!m) return c;
        return {
          ...c,
          displayTitle: m.displayTitle || c.displayTitle,
          tagline: m.tagline || c.tagline,
          isGeneral: typeof m.isGeneral === 'boolean' ? m.isGeneral : c.isGeneral,
          origLang: m.origLang || c.origLang || 'zh',
          zhGreetings: Array.isArray(m.zhGreetings) ? m.zhGreetings : (c.zhGreetings || []),
        };
      });
      rpgState.libraryLoaded = true;
      renderRpgRoot();
    } catch (err) {
      console.warn('load rpg library failed:', err);
    }
  }

  async function refreshSessionList(autoOpenFirst = false) {
    if (!rpgState.ctx) return;
    try {
      const data = await rpgState.ctx.apiJson('/api/rpg/sessions');
      rpgState.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      if (autoOpenFirst && !rpgState.currentSession && rpgState.sessions.length > 0) {
        await loadSessionById(rpgState.sessions[0].id);
        return;
      }
      renderRpgRoot();
    } catch (err) {
      console.warn('load rpg sessions failed:', err);
      renderRpgRoot();
    }
  }

  async function loadSessionById(id) {
    if (!id || !rpgState.ctx) return;
    try {
      const data = await rpgState.ctx.apiJson(`/api/rpg/sessions/${id}`);
      if (data?.session) {
        rpgState.currentSession = data.session;
        rpgState.editingTurnId = null;
        const deduped = dedupeSessionCharacters(rpgState.currentSession);
        rpgState.lastDeltaMap = {};
        const gp = data.session.worldState?.panel;
        const hasPanelItems = Boolean(gp && ((gp.items || []).length > 0 || (gp.party || []).length > 0 || (gp.quests || []).length > 0));
        rpgState.panelExpanded = hasPanelItems;
        if (deduped) void saveCurrentSession(true);
        renderRpgRoot();
        scrollStageToBottom();
      }
    } catch (err) {
      rpgState.ctx.showToast(`读取 RPG 存档失败：${err.message}`, 'error');
    }
  }

  function scrollStageToBottom(smooth = false) {
    const stage = rpgState.root?.querySelector('#rpgStageFeed');
    if (!stage) return;
    requestAnimationFrame(() => {
      if (window.innerWidth <= 900) {
        const composer = rpgState.root?.querySelector('.rpg-composer');
        if (composer) {
          composer.scrollIntoView({ behavior: smooth ? 'smooth' : 'instant', block: 'end' });
        }
      } else {
        stage.scrollTo({ top: stage.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
      }
    });
  }

  function scrollTurnIntoView(turnId) {
    if (!turnId) return;
    requestAnimationFrame(() => {
      const stage = rpgState.root?.querySelector('#rpgStageFeed');
      const el = rpgState.root?.querySelector(`[data-turn-id="${turnId}"]`);
      if (!el) return;
      if (window.innerWidth <= 900) {
        el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (stage) {
        const targetTop = Math.max(0, el.offsetTop - stage.offsetTop - 12);
        stage.scrollTo({ top: targetTop, behavior: 'smooth' });
      }
    });
  }

  function isSafeImageUrl(url) {
    const s = String(url || '').trim();
    return /^https?:\/\/[^\s"'<>]+$/i.test(s) || /^\/media\/[^\s"'<>]+$/i.test(s);
  }

  function renderWechatBlockHtml(attrsStr, innerBody, characters) {
    const chatMatch = attrsStr.match(/(?:chat|title|name)=["']([^"']+)["']/i);
    const statusMatch = attrsStr.match(/status=["']([^"']+)["']/i);
    const chatTitle = chatMatch ? chatMatch[1].trim() : '微信聊天';
    const statusText = statusMatch ? statusMatch[1].trim() : '';
    const lines = String(innerBody || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

    const getSenderAvatar = (sender) => {
      const m = findMatchedChar(characters, sender);
      const u = m?.avatarUrl ? thumbUrl(m.avatarUrl, 96) : '';
      return u ? `<img src="${esc(u)}" class="rpg-wx-av" alt="" />` : `<div class="rpg-wx-av-ph">${esc((sender || '?').slice(0, 1))}</div>`;
    };

    const rowsHtml = lines.map((line) => {
      // [时间] 22:15
      const timeM = line.match(/^\[(?:时间|time)\]\s*(.+)$/i);
      if (timeM) return `<div class="rpg-wx-time"><span>${esc(timeM[1].trim())}</span></div>`;

      // [系统] 撤回消息 / 提示
      const sysM = line.match(/^\[(?:系统|sys)\]\s*(.+)$/i);
      if (sysM) return `<div class="rpg-wx-time"><span>${esc(sysM[1].trim())}</span></div>`;

      // [转账|左/右|发信人|金额|备注]
      const trM = line.match(/^\[(?:转账|红包)\|([^|\]]+)\|([^|\]]+)\|([^|\]]+)(?:\|([^\]]*))?\]$/i);
      if (trM) {
        const isRight = /右|我|right|me/i.test(trM[1]);
        const sender = trM[2].trim();
        const amount = trM[3].trim();
        const note = (trM[4] || '微信转账').trim();
        return `
          <div class="rpg-wx-row ${isRight ? 'is-right' : 'is-left'}">
            ${!isRight ? getSenderAvatar(sender) : ''}
            <div class="rpg-wx-transfer">
              <div class="rpg-wx-transfer-top">
                <span class="rpg-wx-transfer-ic">¥</span>
                <div>
                  <div class="rpg-wx-transfer-amt">¥${esc(amount.replace(/^[¥￥]/, ''))}</div>
                  <div class="rpg-wx-transfer-note">${esc(note)}</div>
                </div>
              </div>
              <div class="rpg-wx-transfer-foot">微信转账</div>
            </div>
            ${isRight ? `<div class="rpg-wx-av-ph is-me">我</div>` : ''}
          </div>
        `;
      }

      // [语音|左/右|发信人|时长|转文字]
      const voM = line.match(/^\[(?:语音|voice)\|([^|\]]+)\|([^|\]]+)\|([^|\]]+)(?:\|([^\]]*))?\]$/i);
      if (voM) {
        const isRight = /右|我|right|me/i.test(voM[1]);
        const sender = voM[2].trim();
        const dur = voM[3].trim();
        const text = (voM[4] || '').trim();
        return `
          <div class="rpg-wx-row ${isRight ? 'is-right' : 'is-left'}">
            ${!isRight ? getSenderAvatar(sender) : ''}
            <div class="rpg-wx-voice-wrap">
              <button type="button" class="rpg-wx-bubble rpg-wx-voice" data-wx-voice>
                <span>${isRight ? `${esc(dur)} 🔊` : `🔊 ${esc(dur)}`}</span>
                ${text ? '<span class="rpg-wx-voice-hint">点开转文字</span>' : ''}
              </button>
              ${text ? `<div class="rpg-wx-voice-text hidden">${esc(text)}</div>` : ''}
            </div>
            ${isRight ? `<div class="rpg-wx-av-ph is-me">我</div>` : ''}
          </div>
        `;
      }

      // [左/右|发信人|可选时间] 消息
      const msgM = line.match(/^\[(左|右|left|right|me|我)(?:\|([^|\]]+))?(?:\|([^\]]+))?\]\s*(.+)$/i);
      if (msgM) {
        const isRight = /右|right|me|我/i.test(msgM[1]);
        const sender = (msgM[2] || (isRight ? '我' : chatTitle)).trim();
        const ts = (msgM[3] || '').trim();
        const body = msgM[4].trim();
        return `
          ${ts ? `<div class="rpg-wx-time"><span>${esc(ts)}</span></div>` : ''}
          <div class="rpg-wx-row ${isRight ? 'is-right' : 'is-left'}">
            ${!isRight ? getSenderAvatar(sender) : ''}
            <div class="rpg-wx-bubble">${esc(body)}</div>
            ${isRight ? `<div class="rpg-wx-av-ph is-me">我</div>` : ''}
          </div>
        `;
      }

      // Fallback plain line inside WeChat block
      return `
        <div class="rpg-wx-row is-left">
          ${getSenderAvatar(chatTitle)}
          <div class="rpg-wx-bubble">${esc(line)}</div>
        </div>
      `;
    }).join('');

    return `
      <div class="rpg-wx-card">
        <div class="rpg-wx-head">
          <span class="rpg-wx-back">‹</span>
          <div class="rpg-wx-head-mid">
            <span class="rpg-wx-title">${esc(chatTitle)}</span>
            ${statusText ? `<span class="rpg-wx-status">${esc(statusText)}</span>` : ''}
          </div>
          <span class="rpg-wx-more">···</span>
        </div>
        <div class="rpg-wx-body">${rowsHtml}</div>
        <div class="rpg-wx-foot"><span>🎙</span><span class="rpg-wx-input-mock">微信聊天中…</span><span>😊</span><span>⊕</span></div>
      </div>
    `;
  }

  function renderMomentsBlockHtml(attrsStr, innerBody, characters) {
    const authorM = attrsStr.match(/(?:author|user|name)=["']([^"']+)["']/i);
    const timeM = attrsStr.match(/time=["']([^"']+)["']/i);
    const likesM = attrsStr.match(/likes=["']([^"']+)["']/i);
    const author = authorM ? authorM[1].trim() : '好友动态';
    const timeStr = timeM ? timeM[1].trim() : '刚刚';
    const likes = likesM ? likesM[1].trim() : '';
    const lines = String(innerBody || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const postLines = [];
    const comments = [];
    for (const l of lines) {
      const cm = l.match(/^\[(?:评论|comment)\|([^\]]+)\]\s*(.+)$/i);
      if (cm) comments.push({ who: cm[1].trim(), text: cm[2].trim() });
      else postLines.push(l);
    }
    const mChar = findMatchedChar(characters, author);
    const avHtml = mChar?.avatarUrl
      ? `<img src="${esc(thumbUrl(mChar.avatarUrl, 96))}" class="rpg-wx-av" alt="" />`
      : `<div class="rpg-wx-av-ph">${esc(author.slice(0, 1))}</div>`;
    return `
      <div class="rpg-moments-card">
        <div class="rpg-moments-top">
          ${avHtml}
          <div class="rpg-moments-main">
            <div class="rpg-moments-author">${esc(author)}</div>
            <div class="rpg-moments-text">${postLines.map((p) => esc(p)).join('<br />')}</div>
            <div class="rpg-moments-meta"><span>${esc(timeStr)}</span><span>朋友圈 · ··</span></div>
            ${(likes || comments.length > 0) ? `
              <div class="rpg-moments-interact">
                ${likes ? `<div class="rpg-moments-likes">♡ ${esc(likes)}</div>` : ''}
                ${comments.map((c) => `<div class="rpg-moments-cmt"><strong>${esc(c.who)}</strong>：${esc(c.text)}</div>`).join('')}
              </div>
            ` : ''}
          </div>
        </div>
      </div>
    `;
  }

  function buildSandboxedHtmlIframe(rawHtml) {
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const safeHtml = String(rawHtml || '').replace(/<script\b[\s\S]*?<\/script>/gi, '');
    const doc = `<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:0;padding:12px;font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif;font-size:13.5px;line-height:1.6;background:${isLight ? '#ffffff' : '#181c24'};color:${isLight ? '#18181b' : '#f1f5f9'};overflow-x:auto;}
      img{max-width:100%;border-radius:8px;}
      table{border-collapse:collapse;width:100%;}
      th,td{border:1px solid ${isLight ? '#dcd7cb' : '#334155'};padding:6px 8px;text-align:left;}
    </style></head><body>${safeHtml}</body></html>`;
    return `<div class="rpg-html-sandbox-wrap"><div class="rpg-html-sandbox-bar">🧩 社区卡原生前端面板（安全沙箱）</div><iframe class="rpg-html-sandbox" sandbox="" srcdoc="${esc(doc)}"></iframe></div>`;
  }

  function formatProseHtml(prose, characters) {
    const names = (characters || [])
      .flatMap((c) => {
        const n = String(c?.name || '').trim();
        if (!n) return [];
        const short = n.length >= 3 && /^[\u4e00-\u9fa5]+$/.test(n) ? n.slice(-2) : '';
        return short ? [n, short] : [n];
      })
      .filter((v, i, a) => a.indexOf(v) === i)
      .sort((a, b) => b.length - a.length);
    const nameRe = names.length > 0
      ? new RegExp(`(${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g')
      : null;

    const decorateInline = (rawLine, allowCharHighlight = true) => {
      // Extract safe inline markdown images ![alt](url) before escaping
      const imgs = [];
      let work = String(rawLine || '').replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
        if (!isSafeImageUrl(url)) return '';
        const tok = `__RPGIMG_${imgs.length}__`;
        imgs.push(`<figure class="rpg-inline-img-wrap"><img src="${esc(url)}" class="rpg-inline-img" loading="lazy" alt="${esc(alt)}" />${alt ? `<figcaption>${esc(alt)}</figcaption>` : ''}</figure>`);
        return tok;
      });
      work = work.replace(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi, (m, url) => {
        if (!isSafeImageUrl(url)) return '';
        const tok = `__RPGIMG_${imgs.length}__`;
        imgs.push(`<figure class="rpg-inline-img-wrap"><img src="${esc(url)}" class="rpg-inline-img" loading="lazy" alt="" /></figure>`);
        return tok;
      });

      let html = esc(work);
      html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      html = html.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em class="rpg-action-em">$2</em>');
      html = html.replace(/“([^”]+)”/g, '<span class="rpg-quote">“$1”</span>');
      if (allowCharHighlight && nameRe) {
        html = html.replace(nameRe, '<span class="rpg-char-mention">$1</span>');
      }
      for (let i = 0; i < imgs.length; i++) {
        html = html.replace(`__RPGIMG_${i}__`, imgs[i]);
      }
      return html;
    };

    // Extract special rich UI blocks BEFORE stripping generic wrapper tags
    const widgets = [];
    let raw = String(prose || '');
    raw = raw.replace(/<rpg_wechat\b([^>]*)>([\s\S]*?)<\/rpg_wechat>/gi, (m, attrs, body) => {
      const key = `__RPGWIDGET_${widgets.length}__`;
      widgets.push(renderWechatBlockHtml(attrs || '', body || '', characters));
      return `\n${key}\n`;
    });
    raw = raw.replace(/<rpg_moments\b([^>]*)>([\s\S]*?)<\/rpg_moments>/gi, (m, attrs, body) => {
      const key = `__RPGWIDGET_${widgets.length}__`;
      widgets.push(renderMomentsBlockHtml(attrs || '', body || '', characters));
      return `\n${key}\n`;
    });
    raw = raw.replace(/<rpg_html\b[^>]*>([\s\S]*?)<\/rpg_html>/gi, (m, body) => {
      const key = `__RPGWIDGET_${widgets.length}__`;
      widgets.push(buildSandboxedHtmlIframe(body));
      return `\n${key}\n`;
    });
    raw = raw.replace(/```html\s*\n?([\s\S]*?)```/gi, (m, body) => {
      const key = `__RPGWIDGET_${widgets.length}__`;
      widgets.push(buildSandboxedHtmlIframe(body));
      return `\n${key}\n`;
    });
    // Also catch community CharacterCard cards embedding <style>...</style> + <div>...</div> frontend widgets
    raw = raw.replace(/(<style\b[^>]*>[\s\S]*?<\/style>\s*<(?:div|section|table)\b[\s\S]*?<\/(?:div|section|table)>)/gi, (m, block) => {
      const key = `__RPGWIDGET_${widgets.length}__`;
      widgets.push(buildSandboxedHtmlIframe(block));
      return `\n${key}\n`;
    });

    // Clean common CharacterCard wrapper tags (<plot>, <center>, <details>, <summary>, <status>, <br>, etc.)
    const cleaned = raw
      .replace(/<\/?(?:plot|content|center|details|summary|status|scene|narrative|div|span|font|p)\b[^>]*>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<hr\s*\/?>/gi, '\n---\n');

    // Split out fenced code blocks (often used by CharacterCard RPG cards for status panels!)
    const segments = [];
    const fenceRe = /```[a-zA-Z0-9_-]*\n?([\s\S]*?)```/g;
    let lastIdx = 0;
    let m;
    while ((m = fenceRe.exec(cleaned)) !== null) {
      if (m.index > lastIdx) segments.push({ type: 'text', body: cleaned.slice(lastIdx, m.index) });
      const codeBody = String(m[1] || '').trim();
      if (codeBody) segments.push({ type: 'panel', body: codeBody });
      lastIdx = fenceRe.lastIndex;
    }
    if (lastIdx < cleaned.length) segments.push({ type: 'text', body: cleaned.slice(lastIdx) });

    const out = [];
    for (const seg of segments) {
      if (seg.type === 'panel') {
        const panelLines = seg.body
          .split(/\r?\n/)
          .map((l) => l.trimEnd())
          .filter((l) => l.trim().length > 0)
          .map((l) => `<div class="rpg-card-panel-line">${decorateInline(l, false)}</div>`)
          .join('');
        out.push(`<div class="rpg-card-panel">${panelLines}</div>`);
        continue;
      }

      const subParts = seg.body.split(/(<small\b[^>]*>[\s\S]*?<\/small>)/gi);
      for (const part of subParts) {
        if (!part || !part.trim()) continue;
        const smallMatch = part.match(/^<small\b[^>]*>([\s\S]*?)<\/small>$/i);
        if (smallMatch) {
          const inner = String(smallMatch[1] || '').replace(/<\/?[a-z][^>]*>/gi, '').trim();
          if (inner) out.push(`<div class="rpg-small-note">${decorateInline(inner, false)}</div>`);
          continue;
        }
        const lines = part.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        for (const line of lines) {
          const wMatch = line.match(/^__RPGWIDGET_(\d+)__$/);
          if (wMatch) {
            out.push(widgets[Number(wMatch[1])] || '');
          } else if (/^-{3,}$|^\*{3,}$|^_{3,}$/.test(line)) {
            out.push('<hr class="rpg-divider" />');
          } else if (/^#{1,4}\s+/.test(line)) {
            out.push(`<div class="rpg-subheading">${decorateInline(line.replace(/^#{1,4}\s+/, ''), false)}</div>`);
          } else if (/^>\s*/.test(line)) {
            const qText = line.replace(/^>\s*/, '').trim();
            if (qText) out.push(`<div class="rpg-blockquote">${decorateInline(qText, false)}</div>`);
          } else if (/^```/.test(line)) {
            // Skip stray unclosed triple backticks
          } else {
            out.push(`<p>${decorateInline(line, true)}</p>`);
          }
        }
      }
    }
    return out.join('');
  }

  async function syncMissingRpgState(session, latestProse, signal) {
    const ctx = rpgState.ctx;
    if (!ctx || !latestProse) return null;
    const ws = session.worldState || {};
    const charNames = (session.characters || []).filter((c) => !isWorldPlaceholderChar(c, session.title)).map((c) => c.name).join('、') || '暂无';
    const prompt = [
      '你是 RPG 状态栏与选项提取器。请严格根据下方刚刚发生的一幕剧情，只输出一个合法的 <rpg_state>...</rpg_state> JSON 块，不要输出任何额外解释！',
      `当前状态：时间=${ws.time || ''}｜地点=${ws.location || ''}｜金钱=${ws.money || ''}｜已有角色=${charNames}`,
      `【本幕最新剧情】\n${String(latestProse).slice(-1000)}`,
      '要求：',
      '1. characters[].name 只写简洁人名/精灵名（不带括号备注，不把游戏标题当角色）。',
      '2. 若本幕出现道具增减、队伍伙伴血量/伤势变化或新任务，同步输出 panel 字段；panel.party 每项必须是对象，hp 必须严格对应正文伤势（满血100、轻伤/疲惫50~70、重伤/残血10~25、濒死1~5，绝不可把重伤写成100）！',
      '3. atmosphere 只写 2~6 字短氛围词（勿写整句）；options 必须紧扣本幕最后两句最新局势给出 3~4 个具体、各有风格的下回合行动建议（每个不超过26字）。',
      '格式：<rpg_state>{"time":"...","location":"...","atmosphere":"2~6字","money":"...","stamina":85,"characters":[{"name":"...","present":true,"mood":"...","affinity":60,"shyness":25,"thought":"..."}],"panel":{"title":"背包/队伍/任务","items":["物品×数量"],"party":[{"name":"伙伴名","sub":"Lv.5 属性","hp":65,"note":"当前状态或技能"}],"quests":["当前目标"]},"options":[{"tag":"2字","text":"具体行动1"},{"tag":"2字","text":"具体行动2"},{"tag":"2字","text":"具体行动3"}]}</rpg_state>',
    ].join('\n\n');

    let buf = '';
    try {
      await ctx.streamChatCompletion({
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.35,
        maxTokens: 1200,
        minP: 0.05,
        enableThinking: false,
        signal,
        onThink: () => {},
        onProse: (chunk) => { buf += chunk; },
      });
      const parsed = parseRpgAssistantOutput(buf);
      if (parsed.stateObj) return parsed.stateObj;
      // Fallback: extract bare JSON object even if model omitted <rpg_state> wrapper
      const cleanBuf = String(buf || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      const fb = cleanBuf.indexOf('{');
      const lb = cleanBuf.lastIndexOf('}');
      if (fb >= 0 && lb > fb) {
        try {
          return JSON.parse(cleanBuf.slice(fb, lb + 1).replace(/,\s*([}\]])/g, '$1'));
        } catch {}
      }
      return null;
    } catch {
      return null;
    }
  }

  async function summarizeEarlyMemory(session, opts = {}) {
    const ctx = rpgState.ctx;
    if (!session || !ctx || rpgState.memoryBusy) return false;
    const ws = session.worldState || (session.worldState = {});
    const turns = Array.isArray(session.turns) ? session.turns : [];
    const startIdx = Math.max(0, Number(ws.summarizedTurnCount || 0));
    const keepRecent = opts.manual ? 4 : 12;
    const endIdx = turns.length - keepRecent;
    if (endIdx <= startIdx + 1) {
      if (!opts.silent) ctx.showToast('当前早期对话都在实时记忆窗口内，暂时不需要压缩总结', 'info');
      return false;
    }

    const slice = turns.slice(startIdx, endIdx);
    const transcript = slice
      .map((t) => `${t.role === 'user' ? `【${session.playerName || '我'}】` : '【剧情】'}${String(t.content || '').replace(/\s+/g, ' ').slice(0, 260)}`)
      .join('\n')
      .slice(0, 5200);
    const startAct = Math.max(1, Math.ceil((startIdx + 1) / 2));
    const endAct = Math.max(startAct, Math.ceil(endIdx / 2));
    const rangeLabel = `第${startAct}~${endAct}幕`;

    rpgState.memoryBusy = true;
    try {
      let sumBuf = '';
      await ctx.streamChatCompletion({
        messages: [
          {
            role: 'user',
            content: `请把下方 RPG 早期剧情（${rangeLabel}）精炼成 1 段不超过 220 字的高密度「长期记忆大事记」：只保留关键事件、重要获得/失去的伙伴与物品、NPC 关系变化、许下的承诺与未解伏笔，直接输出纯中文要点，不要标题和废话：\n\n${transcript}`,
          },
        ],
        temperature: 0.25,
        maxTokens: 600,
        minP: 0.05,
        enableThinking: false,
        onThink: () => {},
        onProse: (c) => { sumBuf += c; },
      });
      const cleanSum = String(sumBuf || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
      if (!cleanSum) return false;
      if (!Array.isArray(ws.memoryLog)) ws.memoryLog = [];
      ws.memoryLog.push({
        id: `mem_${Date.now()}`,
        rangeLabel,
        summary: cleanSum.slice(0, 380),
        updatedAt: new Date().toISOString(),
      });
      ws.summarizedTurnCount = endIdx;
      await saveCurrentSession(true);
      if (!opts.silent) ctx.showToast(`🧠 已将 ${rangeLabel} 提炼存入长期记忆大事记`, 'success');
      return true;
    } catch (err) {
      if (!opts.silent) ctx.showToast(`记忆提炼失败：${err.message || '请检查模型连接'}`, 'error');
      return false;
    } finally {
      rpgState.memoryBusy = false;
    }
  }

  async function sendRpgTurn(actionText, opts = {}) {
    const s = rpgState.currentSession;
    const ctx = rpgState.ctx;
    if (!s || !ctx) return;
    if (rpgState.streamingAbort) {
      ctx.showToast('当前回合正在演进中，请稍候或先点击停止', 'info');
      return;
    }
    if (ctx.isWritingBusy?.()) {
      ctx.showToast('当前有写作任务正在使用大模型，请稍候片刻再发行动', 'info');
      return;
    }
    let trimmed = String(actionText || '').trim();
    if (!opts.isOpening && !trimmed) {
      ctx.showToast('请输入你的行动或点选下方的快捷选项', 'info');
      return;
    }

    // Support manual /roll [1d100] [optional action text]
    let diceRoll = null;
    if (!opts.isOpening) {
      const rollCmd = trimmed.match(/^\/roll(?:\s+(\d{1,2}[dD]\d{1,4}))?(?:\s+([\s\S]+))?$/i);
      if (rollCmd) {
        diceRoll = rollFateDice(rollCmd[1] || '1d100');
        const rest = String(rollCmd[2] || '').trim();
        if (!rest) {
          ctx.showToast(`🎲 手动掷骰 (${diceRoll.spec})：${diceRoll.roll}/${diceRoll.max} · ${diceRoll.tierLabel}`, 'info');
          const inp = rpgState.root?.querySelector('#rpgActionInput');
          if (inp) inp.value = `[掷骰 ${diceRoll.spec}=${diceRoll.roll}/${diceRoll.max} ${diceRoll.tierLabel}] `;
          return;
        }
        trimmed = rest;
      } else if (s.settings?.diceMode) {
        diceRoll = rollFateDice('1d100');
      }
    }

    const gen = ctx.getEffectiveGenerationConfig?.() || {};
    const grokOn = s.settings?.grokStyle !== false;
    const messages = buildRpgMessages(s, trimmed, { isOpening: Boolean(opts.isOpening), diceRoll });

    let pushedUserTurnId = '';
    if (!opts.isOpening && !opts.skipPushUser) {
      pushedUserTurnId = `t_u_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`;
      s.turns.push({
        id: pushedUserTurnId,
        role: 'user',
        content: trimmed,
        diceRoll,
        timestamp: new Date().toISOString(),
        stateSnapshot: JSON.parse(JSON.stringify({ worldState: s.worldState, characters: s.characters })),
      });
    }

    const assistantTurn = {
      id: `t_a_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      role: 'assistant',
      content: '',
      raw: '',
      timestamp: new Date().toISOString(),
      stateSnapshot: null,
    };
    s.turns.push(assistantTurn);

    const abortController = new AbortController();
    rpgState.streamingAbort = abortController;
    rpgState.streamingTurnId = assistantTurn.id;
    renderRpgRoot();
    // 只在发出行动瞬间定位到本回合开头，生成过程中完全锁定屏幕不追尾滚动
    scrollTurnIntoView(pushedUserTurnId || assistantTurn.id);

    const inputEl = rpgState.root?.querySelector('#rpgActionInput');
    if (inputEl && !opts.isOpening) inputEl.value = '';

    let rawAccum = '';
    try {
      await ctx.streamChatCompletion({
        messages,
        temperature: grokOn ? Math.min(0.95, Number(gen.temperature ?? 0.85) + 0.05) : Number(gen.temperature ?? 0.85),
        maxTokens: Math.min(8192, Math.max(4096, Number(gen.maxTokens || 4096))),
        minP: Number(grokOn ? Math.max(0.06, gen.minP ?? 0.05) : (gen.minP ?? 0.05)),
        presencePenalty: Number(gen.presencePenalty ?? 0.18),
        frequencyPenalty: Number(gen.frequencyPenalty ?? 0.0),
        dryMultiplier: Number(grokOn ? Math.max(0.72, gen.dryMultiplier ?? 0.7) : (gen.dryMultiplier ?? 0.7)),
        dryBase: Number(gen.dryBase ?? 1.75),
        dryAllowedLength: Number(gen.dryAllowedLength ?? 2),
        dryPenaltyLastN: Number(gen.dryPenaltyLastN ?? 2048),
        xtcProbability: 0,
        signal: abortController.signal,
        onThink: () => {},
        onProse: (chunk) => {
          rawAccum += chunk;
          const { prose, syncingState } = stripVisibleStreamText(rawAccum);
          assistantTurn.content = prose;
          const bodyEl = rpgState.root?.querySelector(`[data-rpg-turn-body="${assistantTurn.id}"]`);
          if (bodyEl) {
            bodyEl.innerHTML =
              (prose ? formatProseHtml(prose, s.characters) : '<p class="rpg-typing-hint">🎬 正在演进本回合剧情…</p>') +
              (syncingState ? '<div class="rpg-sync-pill">⚡ 正在刷新状态栏与下回合选项…</div>' : '');
          }
        },
      });

      const parsed = parseRpgAssistantOutput(rawAccum);
      assistantTurn.content = parsed.prose || assistantTurn.content;
      assistantTurn.raw = rawAccum;
      let stateObj = parsed.stateObj;
      let hadNewOpts = Array.isArray(stateObj?.options) && stateObj.options.length > 0;
      if (!hadNewOpts && assistantTurn.content) {
        const bodyEl = rpgState.root?.querySelector(`[data-rpg-turn-body="${assistantTurn.id}"]`);
        if (bodyEl) {
          bodyEl.innerHTML =
            formatProseHtml(assistantTurn.content, s.characters) +
            '<div class="rpg-sync-pill">⚡ 正在紧贴本幕剧情精准同步状态栏与选项…</div>';
        }
        const repaired = await syncMissingRpgState(s, assistantTurn.content, abortController.signal);
        if (repaired) {
          stateObj = repaired;
          hadNewOpts = Array.isArray(repaired.options) && repaired.options.length > 0;
        }
      }
      const deltas = stateObj ? applyStateUpdate(s, stateObj) : {};
      if (!hadNewOpts) {
        s.nextOptions = [
          { tag: '继续', text: '顺着眼前最新局势继续推进' },
          { tag: '对话', text: '与眼前人物继续交流' },
          { tag: '观察', text: '仔细观察周围与随身物品' },
        ];
      }
      rpgState.lastDeltaMap = deltas;
      assistantTurn.stateSnapshot = JSON.parse(JSON.stringify({ worldState: s.worldState, characters: s.characters, nextOptions: s.nextOptions }));
      await saveCurrentSession(true);
      // 自动归档即将滑出 16 幕窗口的早期剧情，确保玩 100 幕也不失忆
      const unsummarized = (s.turns || []).length - Number(s.worldState?.summarizedTurnCount || 0);
      if (unsummarized >= 20 && !rpgState.memoryBusy) {
        void summarizeEarlyMemory(s, { silent: true }).then((ok) => {
          if (ok) renderRpgRoot();
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        const parsed = parseRpgAssistantOutput(rawAccum);
        if (parsed.prose) {
          assistantTurn.content = parsed.prose;
          await saveCurrentSession(true);
        } else {
          s.turns = s.turns.filter((t) => t.id !== assistantTurn.id);
        }
        ctx.showToast('已停止当前回合演进', 'info');
      } else {
        if (!rawAccum.trim()) {
          s.turns = s.turns.filter((t) => t.id !== assistantTurn.id);
        }
        const errMsg = String(err?.message || '');
        if (/\b429\b|TooManyRequests|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(errMsg)) {
          ctx.showToast('⏳ 当前免费 Gemini 模型次数已满！点顶栏模型下拉，一键切下一个免费模型（如 Gemini 3.8 Flash / 3.5 Flash Lite）就能立刻继续玩！', 'info');
        } else {
          ctx.showToast(`互动 RPG 生成失败：${errMsg || '请确认云端 G4 或大模型已连接'}`, 'error');
        }
      }
    } finally {
      if (rpgState.streamingAbort === abortController) {
        rpgState.streamingAbort = null;
        rpgState.streamingTurnId = null;
      }
      renderRpgRoot();
    }
  }

  async function rerollAssistantTurn(turnId) {
    const s = rpgState.currentSession;
    if (!s || rpgState.streamingAbort) return;
    const idx = s.turns.findIndex((t) => t.id === turnId);
    if (idx < 0) return;

    // Restore snapshot from previous turn before rerolling
    const prevTurn = idx > 0 ? s.turns[idx - 1] : null;
    if (prevTurn?.stateSnapshot) {
      s.worldState = JSON.parse(JSON.stringify(prevTurn.stateSnapshot.worldState || s.worldState));
      s.characters = JSON.parse(JSON.stringify(prevTurn.stateSnapshot.characters || s.characters));
    }
    const isOpening = idx === 0 && s.turns[idx].role === 'assistant';
    const userAction = prevTurn && prevTurn.role === 'user' ? prevTurn.content : '';
    s.turns = s.turns.slice(0, idx);
    await saveCurrentSession(true);
    await sendRpgTurn(userAction, { isOpening, skipPushUser: true });
  }

  async function rewindToTurn(turnId) {
    const s = rpgState.currentSession;
    if (!s || rpgState.streamingAbort) return;
    const idx = s.turns.findIndex((t) => t.id === turnId);
    if (idx < 0) return;
    const target = s.turns[idx];
    s.turns = s.turns.slice(0, idx + 1);
    if (target.stateSnapshot) {
      if (target.stateSnapshot.worldState) s.worldState = JSON.parse(JSON.stringify(target.stateSnapshot.worldState));
      if (target.stateSnapshot.characters) s.characters = JSON.parse(JSON.stringify(target.stateSnapshot.characters));
      if (target.stateSnapshot.nextOptions) s.nextOptions = JSON.parse(JSON.stringify(target.stateSnapshot.nextOptions));
    }
    rpgState.lastDeltaMap = {};
    await saveCurrentSession(true);
    renderRpgRoot();
    rpgState.ctx?.showToast('↩️ 已回溯到该回合状态（SL 读档完成）', 'success');
  }

  function buildBookInitialSessionDraft(book, opts = {}) {
    const useInitial = opts.useInitial !== false && Boolean(book?.initialBibleSnapshot);
    const src = useInitial ? book.initialBibleSnapshot : book;
    const rawChars = Array.isArray(src?.characters) && src.characters.length > 0 ? src.characters : (book?.characters || []);
    // Also merge missing supporting chars from book.characters (with initial clean stats) so the player can meet them!
    const mergedChars = [...rawChars];
    for (const bc of (book?.characters || [])) {
      if (!bc?.name) continue;
      if (!mergedChars.some((x) => x?.name === bc.name)) {
        mergedChars.push({
          ...bc,
          status: '',
          intimateStatus: '',
        });
      }
    }
    const playAsId = opts.playAsCharId || '';
    const playedChar = mergedChars.find((c) => c.id === playAsId || c.name === playAsId) || null;
    const playerName = playedChar ? playedChar.name : (String(opts.customPlayerName || '我').trim() || '我');
    const playerProfile = playedChar
      ? [playedChar.genderAge, playedChar.background, playedChar.appearanceFace, playedChar.personality].filter(Boolean).join('；')
      : String(opts.customPlayerProfile || '刚入住公寓的新角色').trim();

    const selectedNpcNames = Array.isArray(opts.selectedNpcNames) ? opts.selectedNpcNames : null;
    const npcs = mergedChars
      .filter((c) => !playedChar || c.name !== playedChar.name)
      .filter((c) => !selectedNpcNames || selectedNpcNames.includes(c.name))
      .map((c, idx) => {
        const liveMatch = (book?.characters || []).find((x) => x.name === c.name) || c;
        const relStr = (c.relationships || []).map((r) => `${r.target}:${r.relation}`).join('、');
        const profile = [
          c.genderAge,
          c.background,
          c.appearanceFace,
          c.traits ? `外貌特征：${c.traits}` : '',
          c.personality ? `性格：${c.personality}` : '',
          c.speechStyle ? `语气：${c.speechStyle}` : '',
          relStr ? `关系：${relStr}` : '',
        ].filter(Boolean).join('｜');
        const isMain = idx === 0 || /女主|主角/.test(c.role || '');
        return {
          id: c.id || `rpgc_${idx}`,
          name: c.name,
          role: c.role || '角色',
          avatarUrl: pickCharAvatar(liveMatch),
          profile,
          present: isMain,
          location: isMain ? (opts.startLocation || '201 室客厅') : '隔壁 202 室 / 校园',
          outfit: c.currentOutfit || (c.structuredProfile?.primaryOutfit || '日常舒适穿搭'),
          mood: isMain ? '微羞期待' : '平静',
          affinity: isMain ? 72 : 52,
          shyness: isMain ? 38 : 20,
          intimateStatus: c.intimateProfile?.status || c.intimateStatus || '',
          thought: isMain ? `今天刚刚和${playerName}在一起，心里还有点紧张……` : '',
        };
      });

    const startTime = String(opts.startTime || '第1天 晚上 20:00').trim();
    const startLocation = String(opts.startLocation || '201 公寓客厅').trim();
    const firstNpc = npcs[0];
    const openingProse = String(opts.openingText || '').trim() || (
      firstNpc
        ? `温暖的书房台灯亮着，窗外晚风轻轻掀起窗帘一角。${firstNpc.name}穿着${firstNpc.outfit}坐在沙发边，手里翻着刚整理的档案，抬头看了${playerName}一眼：“……线索差不多齐了，今晚我们打算从哪一步开始？”`
        : `新的故事在${startLocation}拉开帷幕。四周安静而充满未知，一切都等待${playerName}迈出第一步。`
    );

    const worldState = {
      time: startTime,
      location: startLocation,
      atmosphere: '灯火微暖',
      money: '¥500',
      stamina: 95,
      summary: '',
    };
    const nextOptions = firstNpc
      ? [
          { tag: '温柔', text: `坐到${firstNpc.name}身边，轻声问她今天习不习惯这里` },
          { tag: '互动', text: `递给${firstNpc.name}一杯热茶，聊聊接下来的计划` },
          { tag: '探索', text: '起身去阳台透气，顺便看看隔壁邻居有没有动静' },
        ]
      : [
          { tag: '探索', text: '环顾四周环境，寻找线索或搭话对象' },
          { tag: '行动', text: '推开门出去走走，触发新的邂逅' },
        ];

    return {
      title: String(opts.title || `${book?.title || '我的小说'} · RPG存档`).trim(),
      sourceType: 'book',
      bookId: book?.id || '',
      coverAvatar: firstNpc?.avatarUrl || '',
      playerName,
      playerProfile,
      worldview: [src?.worldview || book?.worldview, src?.outline || book?.outline].filter(Boolean).join('\n'),
      scenario: `基于小说《${book?.title || '未命名'}》展开的自由互动 RPG。当前起始地点：${startLocation}。`,
      systemPromptExtra: '',
      worldState,
      characters: npcs,
      lorebook: (book?.foreshadowing || [])
        .filter((f) => f && f.title)
        .map((f, i) => ({
          id: `lore_fsh_${i}`,
          title: f.title,
          keys: [f.title.slice(0, 4)],
          content: f.detail || f.title,
          constant: false,
          enabled: true,
        })),
      turns: [
        {
          id: `t_open_${Date.now()}`,
          role: 'assistant',
          content: openingProse,
          timestamp: new Date().toISOString(),
          stateSnapshot: JSON.parse(JSON.stringify({ worldState, characters: npcs, nextOptions })),
        },
      ],
      nextOptions,
      settings: { pacingMode: opts.isGeneral ? 'daily' : 'auto', grokStyle: true, showThoughts: true },
    };
  }

  function stripCardPreviewTags(rawText) {
    return String(rawText || '')
      .replace(/<rpg_state\b[^>]*>[\s\S]*?(?:<\/rpg_state>|$)/gi, '')
      .replace(/<rpg_wechat\b[^>]*>([\s\S]*?)<\/rpg_wechat>/gi, '\n[📱 微信消息]\n$1\n')
      .replace(/<rpg_moments\b[^>]*>([\s\S]*?)<\/rpg_moments>/gi, '\n[📱 朋友圈]\n$1\n')
      .trim();
  }

  function buildCardSessionDraft(card, opts = {}) {
    const playerName = String(opts.playerName || '我').trim() || '我';
    const greetingIdx = Number(opts.greetingIdx || 0);
    const greetings = [card.firstMes, ...(card.alternateGreetings || [])].filter(Boolean);
    const rawGreeting = opts.overrideGreeting ? String(opts.overrideGreeting) : (greetings[greetingIdx] || greetings[0] || `你遇见了${card.name}。`);
    const chosenGreeting = replaceCardMacros(rawGreeting, opts.displayTitle || card.name, playerName);
    const fullDesc = replaceCardMacros([card.description, card.personality ? `性格：${card.personality}` : ''].filter(Boolean).join('\n'), card.name, playerName);
    const isWorldCard = /系统|模拟器|大冒险|自由都市|修仙|仙侠|公馆|公寓|房东|传说|租客|租户|问道|葬星|遮天|秘境|凡人|RPG|史诗|学院|地下城|沙盒|世界|长安|清河|守密人|唐门|斗罗|升级|宝可梦|海贼王|JOJO|创世/i.test(`${card.name || ''} ${opts.displayTitle || ''}`);

    const hasEmbeddedState = /<rpg_state\b/i.test(chosenGreeting);
    const parsedOpen = hasEmbeddedState ? parseRpgAssistantOutput(chosenGreeting) : { prose: chosenGreeting, stateObj: null };
    const openingProse = parsedOpen.prose || chosenGreeting;
    const autoWechatUi = /<rpg_(?:wechat|moments)\b/i.test(chosenGreeting)
      || (Array.isArray(card.tags) && card.tags.some((t) => /微信|手机互动|wechat/i.test(String(t || ''))));

    const npc = {
      id: `rpgc_card_${Date.now()}`,
      name: (opts.origLang === 'en' && opts.displayTitle) ? opts.displayTitle.replace(/（[^）]*）/g, '').trim() : (card.name || '角色'),
      role: isWorldCard ? '世界引擎 / 核心人物' : ((card.tags || []).slice(0, 2).join(' · ') || 'RPG 角色卡'),
      avatarUrl: card.avatarUrl || '',
      profile: isWorldCard ? fullDesc.slice(0, 2800) : fullDesc.slice(0, 8000),
      present: true,
      location: '初始场景',
      outfit: isWorldCard ? '随剧情动态变化' : '默认装扮',
      mood: '初始状态',
      affinity: 50,
      shyness: 25,
      intimateStatus: '',
      thought: '',
    };

    const worldState = {
      time: '第1天',
      location: '开场现场',
      atmosphere: '初启',
      money: isWorldCard ? '初始资源' : '—',
      stamina: 100,
      summary: '',
    };
    const nextOptions = isWorldCard
      ? [
          { tag: '探索', text: '查看当前自身处境、四周环境与可互动人物' },
          { tag: '行动', text: '顺着开场局势迈出第一步，触发核心事件' },
          { tag: '对话', text: '主动与眼前最引人注目的人物搭话试探' },
        ]
      : [
          { tag: '搭话', text: `顺着${npc.name}的话自然回应并拉近距离` },
          { tag: '观察', text: `仔细打量四周环境和${npc.name}的神态细节` },
          { tag: '试探', text: `主动迈进一步，试探${npc.name}的反应` },
        ];

    const draft = {
      title: String(opts.title || `${opts.displayTitle || card.name} · RPG`).trim(),
      sourceType: 'card',
      bookId: '',
      coverAvatar: card.avatarUrl || '',
      playerName,
      playerProfile: String(opts.playerProfile || '').trim(),
      worldview: isWorldCard ? fullDesc.slice(0, 14000) : '',
      scenario: replaceCardMacros(card.scenario || '', card.name, playerName).slice(0, 4000),
      systemPromptExtra: replaceCardMacros([card.systemPrompt, card.postHistory].filter(Boolean).join('\n'), card.name, playerName).slice(0, 4000),
      worldState,
      characters: [npc],
      lorebook: Array.isArray(card.lorebook) ? card.lorebook : [],
      turns: [
        {
          id: `t_open_${Date.now()}`,
          role: 'assistant',
          content: openingProse,
          timestamp: new Date().toISOString(),
          stateSnapshot: null,
        },
      ],
      nextOptions,
      settings: { pacingMode: opts.isGeneral ? 'daily' : 'auto', grokStyle: true, showThoughts: true, wechatUi: autoWechatUi },
    };

    if (parsedOpen.stateObj && typeof parsedOpen.stateObj === 'object') {
      if (Array.isArray(parsedOpen.stateObj.characters) && parsedOpen.stateObj.characters.length === 0) {
        draft.characters = [];
      }
      applyStateUpdate(draft, parsedOpen.stateObj);
    }
    draft.turns[0].stateSnapshot = JSON.parse(JSON.stringify({
      worldState: draft.worldState,
      characters: draft.characters,
      nextOptions: draft.nextOptions,
    }));
    return draft;
  }

  async function openLibraryCardPreviewModal(cardSummary) {
    const modal = rpgState.root?.querySelector('#rpgModalHost');
    if (!modal || !cardSummary?.fileName) return;
    rpgState.modalMode = 'lib-preview';
    modal.classList.remove('hidden');
    modal.innerHTML = `
      <div class="rpg-modal-card">
        <div class="rpg-modal-head">
          <h3>🃏 正在载入「${esc(cardSummary.displayTitle || cardSummary.name)}」…</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-rpg-close-modal>✕</button>
        </div>
        <div class="rpg-modal-body"><p class="pane-hint">正在解析 PNG 内嵌设定、多分支开场白与世界书，请稍候…</p></div>
      </div>
    `;
    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-rpg-close-modal]')) closeRpgModal();
    };

    try {
      const parsed = await rpgState.ctx.apiJson('/api/rpg/library/load', {
        method: 'POST',
        body: JSON.stringify({ fileName: cardSummary.fileName }),
      });
      const rawGreetings = [parsed.firstMes, ...(parsed.alternateGreetings || [])].filter(Boolean);
      const zhList = Array.isArray(cardSummary.zhGreetings) ? cardSummary.zhGreetings.filter(Boolean) : [];
      const greetings = zhList.length > 0
        ? [
            ...zhList.map((text, idx) => ({ text, label: `🌐 中文汉化开场 #${idx + 1}` })),
            ...rawGreetings.map((text, idx) => ({ text, label: `原版英文开场 #${idx + 1}` })),
          ]
        : rawGreetings.map((text, idx) => ({ text, label: `开场白 #${idx + 1}` }));
      const displayTitle = cardSummary.displayTitle || parsed.name || cardSummary.fileName;
      const gOpts = greetings.map((g, i) => {
        const clean = stripCardPreviewTags(g.text || '').replace(/\s+/g, ' ').trim();
        return `<option value="${i}">${esc(g.label)}：${esc(clean.slice(0, 32))}${clean.length > 32 ? '…' : ''}</option>`;
      }).join('');
      const tagsHtml = (cardSummary.tags || parsed.tags || []).slice(0, 6).map((t) => `<span class="rpg-lib-tag">${esc(t)}</span>`).join('');
      const isGeneralBadge = cardSummary.isGeneral
        ? '<span class="rpg-lib-pill is-general">🌿 全年龄</span>'
        : '<span class="rpg-lib-pill is-general">📖 剧情向</span>';
      const detailSummary = cardSummary.tagline || String(parsed.description || parsed.scenario || '无简介').slice(0, 260);

      modal.innerHTML = `
        <div class="rpg-modal-card rpg-modal-lg">
          <div class="rpg-modal-head">
            <h3>🃏 ${esc(displayTitle)}</h3>
            <button type="button" class="btn btn-ghost btn-xs" data-rpg-close-modal>✕</button>
          </div>
          <div class="rpg-modal-body">
            <div class="rpg-lib-detail-top">
              ${parsed.avatarUrl ? `<img src="${esc(thumbUrl(parsed.avatarUrl, 320))}" class="rpg-lib-detail-cover" alt="" />` : '<div class="rpg-lib-detail-cover-ph">🃏</div>'}
              <div class="rpg-lib-detail-meta">
                <div class="rpg-lib-detail-badges">
                  ${isGeneralBadge}
                  ${cardSummary.stars ? `<span class="rpg-star-badge">★ ${cardSummary.stars}</span>` : ''}
                  <span class="rpg-cat-badge">${esc(cardSummary.category || '社区成品卡')}</span>
                  ${zhList.length > 0 ? '<span class="rpg-lib-pill is-zh-loc">🌐 已汉化中文开场</span>' : ''}
                  <span class="rpg-meta-pill">📚 世界书 ${(parsed.lorebook || []).length} 条</span>
                  <span class="rpg-meta-pill">💬 开场白 ${rawGreetings.length} 个</span>
                </div>
                <div class="rpg-lib-detail-tags">${tagsHtml}</div>
                <div class="rpg-lib-detail-desc">${esc(detailSummary)}</div>
              </div>
            </div>

            <div class="rpg-form-grid-2">
              <div class="rpg-form-row">
                <label>你扮演的主角名（自动替换 {{user}}）</label>
                <input id="rpgLibPlayerName" class="text-input" value="${window.NovelI18n?.getLang?.() === 'ja' ? '主人公' : '我'}" />
              </div>
              <div class="rpg-form-row">
                <label>存档名称</label>
                <input id="rpgLibSessionTitle" class="text-input" value="${esc(`${displayTitle} · RPG`)}" />
              </div>
            </div>

            ${greetings.length > 1 ? `
              <div class="rpg-form-row">
                <label>选择开场白分支（${zhList.length > 0 ? '默认已选中汉化中文开场' : `共 ${greetings.length} 个预设开局`}）</label>
                <select id="rpgLibGreetingPick" class="select-input">${gOpts}</select>
              </div>
            ` : ''}

            <div class="rpg-form-row">
              <label>开场白预览</label>
              <div id="rpgLibGreetingPreview" class="rpg-greeting-preview">${esc(stripCardPreviewTags(replaceCardMacros(greetings[0]?.text || '', displayTitle, '我')).slice(0, 560))}${stripCardPreviewTags(greetings[0]?.text || '').length > 560 ? '…' : ''}</div>
            </div>

            <div class="rpg-modal-foot">
              <button type="button" class="btn btn-ghost btn-sm" data-rpg-close-modal>返回挑卡</button>
              <button type="button" id="rpgConfirmLibStart" class="btn btn-primary btn-sm">🚀 立即用这张卡开玩</button>
            </div>
          </div>
        </div>
      `;

      const gPick = modal.querySelector('#rpgLibGreetingPick');
      const gPreview = modal.querySelector('#rpgLibGreetingPreview');
      const pInput = modal.querySelector('#rpgLibPlayerName');
      const refreshPreview = () => {
        const idx = Number(gPick?.value || 0);
        const pName = pInput?.value.trim() || '我';
        const txt = stripCardPreviewTags(replaceCardMacros(greetings[idx]?.text || greetings[0]?.text || '', displayTitle, pName));
        if (gPreview) gPreview.textContent = txt.slice(0, 560) + (txt.length > 560 ? '…' : '');
      };
      gPick?.addEventListener('change', refreshPreview);
      pInput?.addEventListener('input', refreshPreview);

      modal.querySelector('#rpgConfirmLibStart')?.addEventListener('click', async () => {
        const isGeneralFlag =
          Boolean(cardSummary.isGeneral) ||
          ['魔幻奇幻', '科幻末世', '武侠古风', '悬疑跑团'].includes(cardSummary.category) ||
          ['仙侠模拟器', '人生重开模拟器', '金钱返现系统（都市爽文模拟）', '世界调制模式（中文万能同人系统）', '斗罗大陆 2（纯中文魂师冒险）'].includes(cardSummary.displayTitle);
        const pickedIdx = Number(gPick?.value || 0);
        const pickedText = greetings[pickedIdx]?.text || greetings[0]?.text || '';
        const draft = buildCardSessionDraft(parsed, {
          displayTitle,
          isGeneral: isGeneralFlag,
          origLang: cardSummary.origLang || 'zh',
          overrideGreeting: pickedText,
          title: modal.querySelector('#rpgLibSessionTitle')?.value,
          playerName: pInput?.value,
          greetingIdx: pickedIdx,
        });
        await createSessionFromPayload(draft);
      });
    } catch (err) {
      rpgState.ctx?.showToast(`读取成品卡失败：${err.message}`, 'error');
      closeRpgModal();
    }
  }

  async function createSessionFromPayload(payload) {
    const res = await rpgState.ctx.apiJson('/api/rpg/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res?.session) {
      rpgState.currentSession = res.session;
      rpgState.lastDeltaMap = {};
      const hasPanel = Boolean(res.session.worldState?.panel && ((res.session.worldState.panel.party || []).length > 0 || (res.session.worldState.panel.items || []).length > 0));
      if (hasPanel && (!Array.isArray(res.session.characters) || res.session.characters.length === 0)) {
        rpgState.panelExpanded = true;
      }
      closeRpgModal();
      await refreshSessionList(false);
      renderRpgRoot();
      scrollStageToBottom();
      rpgState.ctx.showToast(`🎮 已开启新存档「${res.session.title}」`, 'success');
    }
  }

  function closeRpgModal() {
    rpgState.modalMode = null;
    const modal = rpgState.root?.querySelector('#rpgModalHost');
    if (modal) {
      modal.innerHTML = '';
      modal.classList.add('hidden');
    }
  }

  function openNewSessionModal(defaultTab = 'book') {
    rpgState.modalMode = 'new';
    rpgState.importedCard = null;
    const modal = rpgState.root?.querySelector('#rpgModalHost');
    if (!modal) return;
    const books = rpgState.ctx?.getBooks?.() || [];
    const curBook = rpgState.ctx?.getCurrentBook?.() || null;

    modal.classList.remove('hidden');
    modal.innerHTML = `
      <div class="rpg-modal-card">
        <div class="rpg-modal-head">
          <h3>🎮 新建互动 RPG 存档</h3>
          <button type="button" class="btn btn-ghost btn-xs" data-rpg-close-modal>✕</button>
        </div>
        <div class="rpg-modal-tabs">
          <button type="button" class="rpg-tab-btn ${defaultTab === 'book' ? 'active' : ''}" data-rpg-new-tab="book">📚 从我的小说开局</button>
          <button type="button" class="rpg-tab-btn ${defaultTab === 'card' ? 'active' : ''}" data-rpg-new-tab="card">🃏 导入角色卡 (PNG/JSON)</button>
          <button type="button" class="rpg-tab-btn ${defaultTab === 'custom' ? 'active' : ''}" data-rpg-new-tab="custom">✨ 自定义自由剧本</button>
        </div>
        <div id="rpgNewModalBody" class="rpg-modal-body"></div>
      </div>
    `;

    const renderTabBody = (tabKey) => {
      modal.querySelectorAll('.rpg-tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.rpgNewTab === tabKey));
      const body = modal.querySelector('#rpgNewModalBody');
      if (!body) return;

      if (tabKey === 'book') {
        const bookOpts = books.map((b) => `<option value="${esc(b.id)}" ${curBook && b.id === curBook.id ? 'selected' : ''}>《${esc(b.title)}》(${b.chapterCount || 0}章)</option>`).join('');
        const chars = curBook?.characters || [];
        const playAsOpts = [
          ...chars.map((c) => `<option value="${esc(c.id)}" ${/男主/.test(c.role || '') ? 'selected' : ''}>扮演「${esc(c.name)}」（${esc(c.role || '角色')}）</option>`),
          '<option value="__custom__">扮演全新自定义主角（如：转学生 / 我自己）</option>',
        ].join('');
        body.innerHTML = `
          <div class="rpg-form-row">
            <label>选择小说世界观</label>
            <select id="rpgBookPick" class="select-input">${bookOpts || '<option value="">暂无小说</option>'}</select>
          </div>
          <div class="rpg-form-grid-2">
            <div class="rpg-form-row">
              <label>存档名称</label>
              <input id="rpgBookSessionTitle" class="text-input" value="${esc(curBook ? `${curBook.title} · 互动RPG` : '校园公寓 RPG')}" />
            </div>
            <div class="rpg-form-row">
              <label>剧情起点状态</label>
              <select id="rpgBookStateOrigin" class="select-input">
                <option value="initial" selected>🌱 第1章初始设定（推荐从头体验）</option>
                <option value="current">🔥 当前最新进度设定</option>
              </select>
            </div>
          </div>
          <div class="rpg-form-row">
            <label>你要亲自扮演谁？</label>
            <select id="rpgPlayAsPick" class="select-input">${playAsOpts}</select>
          </div>
          <div id="rpgCustomPlayerRow" class="rpg-form-grid-2 hidden">
            <div class="rpg-form-row">
              <label>自定义主角名字</label>
              <input id="rpgCustomPlayerName" class="text-input" value="林阳" placeholder="输入主角名" />
            </div>
            <div class="rpg-form-row">
              <label>自定义身份简介</label>
              <input id="rpgCustomPlayerProfile" class="text-input" value="刚搬进同一栋公寓的大学新生" />
            </div>
          </div>
          <div class="rpg-form-grid-2">
            <div class="rpg-form-row">
              <label>开局时间</label>
              <input id="rpgStartTime" class="text-input" value="第1天 晚上 20:00" />
            </div>
            <div class="rpg-form-row">
              <label>开局地点</label>
              <input id="rpgStartLoc" class="text-input" value="201 公寓客厅" />
            </div>
          </div>
          <div class="rpg-form-row">
            <label>开场白（留空自动生成，也可自己写第一幕情境）</label>
            <textarea id="rpgOpeningInput" class="textarea-input" rows="2" placeholder="留空则按角色人设自动布置开局第一幕..."></textarea>
          </div>
          <div class="rpg-modal-foot">
            <button type="button" class="btn btn-ghost btn-sm" data-rpg-close-modal>取消</button>
            <button type="button" id="rpgConfirmBookStart" class="btn btn-primary btn-sm">🚀 进入互动 RPG</button>
          </div>
        `;
        const playPick = body.querySelector('#rpgPlayAsPick');
        const customRow = body.querySelector('#rpgCustomPlayerRow');
        const bookPick = body.querySelector('#rpgBookPick');
        const titleInput = body.querySelector('#rpgBookSessionTitle');
        playPick?.addEventListener('change', () => {
          customRow?.classList.toggle('hidden', playPick.value !== '__custom__');
        });
        bookPick?.addEventListener('change', async () => {
          const bid = bookPick.value;
          if (!bid) return;
          try {
            const bData = curBook && curBook.id === bid ? curBook : await rpgState.ctx.apiJson(`/api/books/${bid}`);
            if (!bData) return;
            if (titleInput) titleInput.value = `${bData.title || '我的小说'} · 互动RPG`;
            const bChars = bData.characters || [];
            if (playPick) {
              playPick.innerHTML = [
                ...bChars.map((c) => `<option value="${esc(c.id)}" ${/男主/.test(c.role || '') ? 'selected' : ''}>扮演「${esc(c.name)}」（${esc(c.role || '角色')}）</option>`),
                '<option value="__custom__">扮演全新自定义主角（如：转学生 / 我自己）</option>',
              ].join('');
              customRow?.classList.toggle('hidden', playPick.value !== '__custom__');
            }
          } catch {}
        });
        body.querySelector('#rpgConfirmBookStart')?.addEventListener('click', async () => {
          const pickedBookId = body.querySelector('#rpgBookPick')?.value || curBook?.id;
          let targetBook = curBook;
          if (pickedBookId && (!targetBook || targetBook.id !== pickedBookId)) {
            targetBook = await rpgState.ctx.apiJson(`/api/books/${pickedBookId}`);
          }
          if (!targetBook) {
            rpgState.ctx.showToast('请先在写小说模块创建一本书，或切换到自定义/导入卡开局', 'error');
            return;
          }
          const playAsVal = body.querySelector('#rpgPlayAsPick')?.value || '';
          const draft = buildBookInitialSessionDraft(targetBook, {
            title: body.querySelector('#rpgBookSessionTitle')?.value,
            useInitial: body.querySelector('#rpgBookStateOrigin')?.value !== 'current',
            playAsCharId: playAsVal === '__custom__' ? '' : playAsVal,
            customPlayerName: body.querySelector('#rpgCustomPlayerName')?.value,
            customPlayerProfile: body.querySelector('#rpgCustomPlayerProfile')?.value,
            startTime: body.querySelector('#rpgStartTime')?.value,
            startLocation: body.querySelector('#rpgStartLoc')?.value,
            openingText: body.querySelector('#rpgOpeningInput')?.value,
          });
          await createSessionFromPayload(draft);
        });
        return;
      }

      if (tabKey === 'card') {
        body.innerHTML = `
          <div class="rpg-dropzone" id="rpgCardDropzone">
            <input type="file" id="rpgCardFileInput" accept=".png,.json,image/png,application/json" hidden />
            <div class="rpg-dropzone-icon">🃏</div>
            <div class="rpg-dropzone-title">点击选择RPG 角色卡（支持 PNG 图片卡 / JSON 卡 / 世界书）</div>
            <div class="rpg-dropzone-sub">自动提取人物设定、开场白、多分支问候、封面头像与内嵌世界书（Lorebook）</div>
          </div>
          <div id="rpgCardPreviewBox" class="rpg-card-preview hidden"></div>
          <div class="rpg-modal-foot">
            <button type="button" class="btn btn-ghost btn-sm" data-rpg-close-modal>取消</button>
            <button type="button" id="rpgConfirmCardStart" class="btn btn-primary btn-sm" disabled>🚀 用这张卡开始游戏</button>
          </div>
        `;
        const dz = body.querySelector('#rpgCardDropzone');
        const fileInput = body.querySelector('#rpgCardFileInput');
        const previewBox = body.querySelector('#rpgCardPreviewBox');
        const startBtn = body.querySelector('#rpgConfirmCardStart');
        dz?.addEventListener('click', () => fileInput?.click());
        fileInput?.addEventListener('change', async () => {
          const file = fileInput.files?.[0];
          if (!file) return;
          dz.querySelector('.rpg-dropzone-title').textContent = `⏳ 正在解析「${file.name}」…`;
          try {
            const b64 = await new Promise((resolve, reject) => {
              const r = new FileReader();
              r.onload = () => resolve(String(r.result || ''));
              r.onerror = () => reject(new Error('读取文件失败'));
              r.readAsDataURL(file);
            });
            const parsed = await rpgState.ctx.apiJson('/api/rpg/parse-card', {
              method: 'POST',
              body: JSON.stringify({ fileName: file.name, base64: b64 }),
            });
            if (parsed.kind === 'lorebook') {
              if (rpgState.currentSession) {
                rpgState.currentSession.lorebook = [...(rpgState.currentSession.lorebook || []), ...parsed.lorebook];
                await saveCurrentSession(true);
                closeRpgModal();
                renderRpgRoot();
                rpgState.ctx.showToast(`📖 已将 ${parsed.lorebook.length} 条世界书导入当前 RPG 存档！`, 'success');
              } else {
                rpgState.ctx.showToast('这是一个纯世界书文件，请先打开一个 RPG 存档后再在「📖 世界书」里导入', 'info');
              }
              return;
            }
            rpgState.importedCard = parsed;
            const greetings = [parsed.firstMes, ...(parsed.alternateGreetings || [])].filter(Boolean);
            const gOpts = greetings.map((g, i) => `<option value="${i}">开场白 #${i + 1}：${esc(stripCardPreviewTags(g).replace(/\s+/g, ' ').slice(0, 34))}…</option>`).join('');
            previewBox.classList.remove('hidden');
            previewBox.innerHTML = `
              <div class="rpg-card-preview-head">
                ${parsed.avatarUrl ? `<img src="${esc(thumbUrl(parsed.avatarUrl, 160))}" class="rpg-preview-avatar" alt="" />` : '<div class="rpg-preview-avatar-ph">🎭</div>'}
                <div>
                  <div class="rpg-preview-name">${esc(parsed.name)}</div>
                  <div class="rpg-preview-meta">格式：${esc(parsed.spec)} · 内嵌世界书：${(parsed.lorebook || []).length} 条 · 开场白：${greetings.length} 个</div>
                </div>
              </div>
              <div class="rpg-form-grid-2">
                <div class="rpg-form-row">
                  <label>你扮演的主角名（替换 {{user}}）</label>
                  <input id="rpgCardPlayerName" class="text-input" value="${window.NovelI18n?.getLang?.() === 'ja' ? '主人公' : '我'}" />
                </div>
                <div class="rpg-form-row">
                  <label>存档名称</label>
                  <input id="rpgCardSessionTitle" class="text-input" value="${esc(`${parsed.name} · RPG`)}" />
                </div>
              </div>
              ${greetings.length > 1 ? `<div class="rpg-form-row"><label>选择开场白分支</label><select id="rpgCardGreetingPick" class="select-input">${gOpts}</select></div>` : ''}
            `;
            dz.querySelector('.rpg-dropzone-title').textContent = `✅ 已解析「${parsed.name}」（可重新点此换卡）`;
            startBtn.disabled = false;
          } catch (err) {
            dz.querySelector('.rpg-dropzone-title').textContent = '❌ 解析失败，点击重试选择文件';
            rpgState.ctx.showToast(err.message || '解析角色卡失败', 'error');
          }
        });
        startBtn?.addEventListener('click', async () => {
          if (!rpgState.importedCard) return;
          const draft = buildCardSessionDraft(rpgState.importedCard, {
            title: body.querySelector('#rpgCardSessionTitle')?.value,
            playerName: body.querySelector('#rpgCardPlayerName')?.value,
            greetingIdx: Number(body.querySelector('#rpgCardGreetingPick')?.value || 0),
          });
          await createSessionFromPayload(draft);
        });
        return;
      }

      // Custom RPG tab
      body.innerHTML = `
        <div class="rpg-form-grid-2">
          <div class="rpg-form-row">
            <label>剧本 / 存档名称</label>
            <input id="rpgCustomTitle" class="text-input" placeholder="例如：星际侦探悬疑 / 东方奇幻冒险" />
          </div>
          <div class="rpg-form-row">
            <label>你扮演的主角名</label>
            <input id="rpgCustomPlayer" class="text-input" value="${window.NovelI18n?.getLang?.() === 'ja' ? '主人公' : '我'}" />
          </div>
        </div>
        <div class="rpg-form-row">
          <label>世界观与开局场景</label>
          <textarea id="rpgCustomWorld" class="textarea-input" rows="2" placeholder="描述地点、背景、氛围与规则..."></textarea>
        </div>
        <div class="rpg-form-grid-2">
          <div class="rpg-form-row">
            <label>核心互动角色名</label>
            <input id="rpgCustomNpcName" class="text-input" placeholder="例如：苏晚晴" />
          </div>
          <div class="rpg-form-row">
            <label>角色初始衣着</label>
            <input id="rpgCustomNpcOutfit" class="text-input" placeholder="例如：白色针织衫配短裙" />
          </div>
        </div>
        <div class="rpg-form-row">
          <label>角色外貌、性格与关系设定</label>
          <textarea id="rpgCustomNpcProfile" class="textarea-input" rows="3" placeholder="写明外貌身材、性格底色、与你的关系和初始好感边界..."></textarea>
        </div>
        <div class="rpg-modal-foot">
          <button type="button" class="btn btn-ghost btn-sm" data-rpg-close-modal>取消</button>
          <button type="button" id="rpgConfirmCustomStart" class="btn btn-primary btn-sm">🚀 创建并开玩</button>
        </div>
      `;
      body.querySelector('#rpgConfirmCustomStart')?.addEventListener('click', async () => {
        const title = body.querySelector('#rpgCustomTitle')?.value.trim() || '自定义互动 RPG';
        const playerName = body.querySelector('#rpgCustomPlayer')?.value.trim() || '我';
        const world = body.querySelector('#rpgCustomWorld')?.value.trim() || '现代都市日常公寓';
        const npcName = body.querySelector('#rpgCustomNpcName')?.value.trim() || '搭档';
        const npcOutfit = body.querySelector('#rpgCustomNpcOutfit')?.value.trim() || '日常穿搭';
        const npcProfile = body.querySelector('#rpgCustomNpcProfile')?.value.trim() || '性格鲜明、慢热真实';
        const npc = {
          id: `rpgc_${Date.now()}`,
          name: npcName,
          role: '核心角色',
          avatarUrl: '',
          profile: npcProfile,
          present: true,
          location: '开场地点',
          outfit: npcOutfit,
          mood: '好奇',
          affinity: 55,
          shyness: 25,
          intimateStatus: '',
          thought: '',
        };
        const worldState = { time: '第1天 傍晚', location: '开场地点', atmosphere: '初遇', money: '¥500', stamina: 100, summary: '' };
        const nextOptions = [
          { tag: '搭话', text: `主动向${npcName}打招呼开启对话` },
          { tag: '观察', text: `打量四周环境与${npcName}的神态细节` },
        ];
        await createSessionFromPayload({
          title,
          sourceType: 'custom',
          playerName,
          worldview: world,
          scenario: world,
          worldState,
          characters: [npc],
          lorebook: [],
          turns: [
            {
              id: `t_open_${Date.now()}`,
              role: 'assistant',
              content: `故事在${world.slice(0, 40)}拉开序幕。${npcName}穿着${npcOutfit}出现在你面前，目光轻轻落在你身上，等待着你的下一步反应。`,
              timestamp: new Date().toISOString(),
              stateSnapshot: JSON.parse(JSON.stringify({ worldState, characters: [npc], nextOptions })),
            },
          ],
          nextOptions,
          settings: { pacingMode: 'auto', grokStyle: true, showThoughts: true },
        });
      });
    };

    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-rpg-close-modal]')) {
        closeRpgModal();
        return;
      }
      const tabBtn = e.target.closest('[data-rpg-new-tab]');
      if (tabBtn) renderTabBody(tabBtn.dataset.rpgNewTab);
    };
    renderTabBody(defaultTab);
  }

  function openLoreAndStateModal() {
    const s = rpgState.currentSession;
    const modal = rpgState.root?.querySelector('#rpgModalHost');
    if (!s || !modal) return;
    rpgState.modalMode = 'lore';
    modal.classList.remove('hidden');

    const renderBody = () => {
      const ws = s.worldState || {};
      const chars = s.characters || [];
      const lore = s.lorebook || [];
      modal.innerHTML = `
        <div class="rpg-modal-card rpg-modal-lg">
          <div class="rpg-modal-head">
            <h3>📖 世界书 & 角色数值面板编辑</h3>
            <button type="button" class="btn btn-ghost btn-xs" data-rpg-close-modal>✕</button>
          </div>
          <div class="rpg-modal-body">
            <div class="rpg-section-title">🌍 当前世界状态（可随时手动微调）</div>
            <div class="rpg-form-grid-3">
              <div class="rpg-form-row"><label>时间</label><input id="rpgEditTime" class="text-input" value="${esc(ws.time || '')}" /></div>
              <div class="rpg-form-row"><label>地点</label><input id="rpgEditLoc" class="text-input" value="${esc(ws.location || '')}" /></div>
              <div class="rpg-form-row"><label>金钱/资源</label><input id="rpgEditMoney" class="text-input" value="${esc(ws.money || '')}" /></div>
            </div>

            <div class="rpg-section-title" style="margin-top:12px;">👥 角色实时面板（好感 / 默契 / 衣着 / 在场）</div>
            <div class="rpg-edit-char-list">
              ${chars.map((c, idx) => `
                <div class="rpg-edit-char-row" data-char-idx="${idx}">
                  <div class="rpg-edit-char-top">
                    <strong>${esc(c.name)}</strong>
                    <label class="rpg-inline-check"><input type="checkbox" data-cfield="present" ${c.present ? 'checked' : ''} /> 在场</label>
                    <label class="rpg-inline-num">❤️好感 <input type="number" min="0" max="100" data-cfield="affinity" value="${clampStat(c.affinity, 50)}" /></label>
                    <label class="rpg-inline-num">⚡默契 <input type="number" min="0" max="100" data-cfield="shyness" value="${clampStat(c.shyness, 30)}" /></label>
                  </div>
                  <div class="rpg-form-grid-2">
                    <input class="text-input" data-cfield="outfit" placeholder="当前衣着" value="${esc(c.outfit || '')}" />
                    <input class="text-input" data-cfield="mood" placeholder="当前情绪" value="${esc(c.mood || '')}" />
                  </div>
                </div>
              `).join('')}
            </div>

            <div class="rpg-section-title-row" style="margin-top:14px;">
              <span class="rpg-section-title">📚 世界书 Lorebook（共 ${lore.length} 条 · 命中关键词自动注入）</span>
              <div style="display:flex;gap:6px;">
                <input type="file" id="rpgImportLoreInput" accept=".json,application/json" hidden />
                <button type="button" id="rpgImportLoreBtn" class="btn btn-secondary btn-xs">📥 导入RPG 世界书 JSON</button>
                <button type="button" id="rpgAddLoreBtn" class="btn btn-primary btn-xs">+ 新增条目</button>
              </div>
            </div>
            <div class="rpg-lore-list">
              ${lore.length === 0 ? '<div class="pane-hint">暂无世界书条目。可点右上角新增，或导入RPG .json 世界书。</div>' : lore.map((e, i) => `
                <div class="rpg-lore-item" data-lore-idx="${i}">
                  <div class="rpg-lore-item-head">
                    <label class="rpg-inline-check"><input type="checkbox" data-lfield="enabled" ${e.enabled !== false ? 'checked' : ''} /> <strong>${esc(e.title)}</strong></label>
                    <span class="rpg-lore-keys">${e.constant ? '常驻生效' : `触发词：${esc((e.keys || []).join('、') || '无')}`}</span>
                    <button type="button" class="btn btn-ghost btn-xs" data-del-lore="${i}">🗑</button>
                  </div>
                  <div class="rpg-lore-content">${esc(e.content.slice(0, 180))}${e.content.length > 180 ? '…' : ''}</div>
                </div>
              `).join('')}
            </div>

            <div class="rpg-modal-foot">
              <button type="button" class="btn btn-ghost btn-sm" data-rpg-close-modal>关闭</button>
              <button type="button" id="rpgSaveLoreStateBtn" class="btn btn-primary btn-sm">💾 保存修改</button>
            </div>
          </div>
        </div>
      `;

      modal.querySelector('#rpgImportLoreBtn')?.addEventListener('click', () => modal.querySelector('#rpgImportLoreInput')?.click());
      modal.querySelector('#rpgImportLoreInput')?.addEventListener('change', async (ev) => {
        const f = ev.target.files?.[0];
        if (!f) return;
        try {
          const text = await f.text();
          const parsed = await rpgState.ctx.apiJson('/api/rpg/parse-card', {
            method: 'POST',
            body: JSON.stringify({ fileName: f.name, text }),
          });
          const entries = parsed.lorebook || [];
          if (entries.length === 0) throw new Error('未检测到有效世界书条目');
          s.lorebook = [...(s.lorebook || []), ...entries];
          await saveCurrentSession(true);
          rpgState.ctx.showToast(`📖 成功导入 ${entries.length} 条世界书`, 'success');
          renderBody();
        } catch (err) {
          rpgState.ctx.showToast(err.message || '导入世界书失败', 'error');
        }
      });

      modal.querySelector('#rpgAddLoreBtn')?.addEventListener('click', async () => {
        const title = window.prompt('输入世界书条目标题（如：202室规则 / 摄影社）：');
        if (!title) return;
        const keysRaw = window.prompt('输入触发关键词（用逗号分隔；留空则每回合常驻生效）：', title) || '';
        const content = window.prompt('输入该条目的详细设定内容：');
        if (!content) return;
        const keys = keysRaw.split(/[,，]/).map((k) => k.trim()).filter(Boolean);
        s.lorebook = [
          ...(s.lorebook || []),
          { id: `lore_${Date.now()}`, title: title.trim(), keys, content: content.trim(), constant: keys.length === 0, enabled: true },
        ];
        await saveCurrentSession(true);
        renderBody();
      });

      modal.querySelectorAll('[data-del-lore]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const idx = Number(btn.dataset.delLore);
          s.lorebook.splice(idx, 1);
          await saveCurrentSession(true);
          renderBody();
        });
      });

      modal.querySelector('#rpgSaveLoreStateBtn')?.addEventListener('click', async () => {
        s.worldState.time = modal.querySelector('#rpgEditTime')?.value.trim() || s.worldState.time;
        s.worldState.location = modal.querySelector('#rpgEditLoc')?.value.trim() || s.worldState.location;
        s.worldState.money = modal.querySelector('#rpgEditMoney')?.value.trim() || s.worldState.money;
        modal.querySelectorAll('.rpg-edit-char-row').forEach((row) => {
          const idx = Number(row.dataset.charIdx);
          const c = s.characters[idx];
          if (!c) return;
          c.present = Boolean(row.querySelector('[data-cfield="present"]')?.checked);
          c.affinity = clampStat(row.querySelector('[data-cfield="affinity"]')?.value, c.affinity);
          c.shyness = clampStat(row.querySelector('[data-cfield="shyness"]')?.value, c.shyness);
          c.outfit = row.querySelector('[data-cfield="outfit"]')?.value.trim() || c.outfit;
          c.mood = row.querySelector('[data-cfield="mood"]')?.value.trim() || c.mood;
        });
        modal.querySelectorAll('.rpg-lore-item').forEach((row) => {
          const idx = Number(row.dataset.loreIdx);
          if (s.lorebook[idx]) {
            s.lorebook[idx].enabled = Boolean(row.querySelector('[data-lfield="enabled"]')?.checked);
          }
        });
        await saveCurrentSession(true);
        closeRpgModal();
        renderRpgRoot();
        rpgState.ctx.showToast('✅ 已更新 RPG 世界书与角色数值', 'success');
      });
    };

    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-rpg-close-modal]')) closeRpgModal();
    };
    renderBody();
  }

  function openDirectorAndMemoryModal() {
    const s = rpgState.currentSession;
    const modal = rpgState.root?.querySelector('#rpgModalHost');
    if (!s || !modal) return;
    rpgState.modalMode = 'director';
    modal.classList.remove('hidden');

    const syncDirectorBtnBadge = () => {
      const btn = rpgState.root?.querySelector('#rpgDirectorBtn');
      if (!btn) return;
      const ws = s.worldState || {};
      const cnt = (ws.authorNote ? 1 : 0) + (Array.isArray(ws.memoryLog) ? ws.memoryLog.length : 0);
      btn.classList.toggle('active', cnt > 0);
      btn.textContent = `🎬 导演/记忆${cnt > 0 ? ` (${cnt})` : ''}`;
    };

    let draftNote = String(s.worldState?.authorNote || '');

    const renderBody = () => {
      const ws = s.worldState || (s.worldState = {});
      const note = draftNote;
      const mems = Array.isArray(ws.memoryLog) ? ws.memoryLog : [];
      const sumTurns = Number(ws.summarizedTurnCount || 0);
      const totalTurns = (s.turns || []).length;
      const totalActs = Math.ceil(totalTurns / 2);
      const sumActs = Math.floor(sumTurns / 2);

      modal.innerHTML = `
        <div class="rpg-modal-card rpg-modal-lg">
          <div class="rpg-modal-head">
            <h3>🎬 导演小纸条（Author's Note） & 🧠 长期记忆大事记</h3>
            <button type="button" class="btn btn-ghost btn-xs" data-rpg-close-modal>✕</button>
          </div>
          <div class="rpg-modal-body">
            <div class="rpg-section-title-row">
              <span class="rpg-section-title">🎬 导演小纸条（最高权重常驻指令 · 随时控场纠偏）</span>
              <button type="button" id="rpgClearAuthorNoteBtn" class="btn btn-ghost btn-xs">清空纸条</button>
            </div>
            <div class="rpg-director-presets">
              ${DIRECTOR_PRESETS.map((p, i) => `<button type="button" class="rpg-mode-pill" data-dir-preset="${i}">${esc(p.label)}</button>`).join('')}
            </div>
            <textarea id="rpgAuthorNoteInput" class="textarea-input" rows="3" placeholder="例如：接下来安排火箭队出场抢夺宝可梦；严禁放水让主角轻松获胜；或者写想调整的文风与节奏…">${esc(note)}</textarea>

            <div class="rpg-section-title-row" style="margin-top:14px;">
              <span class="rpg-section-title">🧠 长期记忆大事记（共 ${mems.length} 条 · 已归档前 ${sumActs} 幕 / 当前共 ${totalActs} 幕）</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" id="rpgSummarizeNowBtn" class="btn btn-primary btn-xs" ${rpgState.memoryBusy ? 'disabled' : ''}>${rpgState.memoryBusy ? '⏳ 提炼中…' : '✨ 立即提炼早期记忆'}</button>
                <button type="button" id="rpgAddMemManualBtn" class="btn btn-secondary btn-xs">+ 手动补记</button>
              </div>
            </div>
            <div class="pane-hint" style="margin:0;">超过 16 幕的早期对话会自动压缩成大事记常驻喂给大模型，玩上百幕也不忘开头约定与伏笔。</div>
            <div class="rpg-lore-list">
              ${mems.length === 0
                ? '<div class="pane-hint">暂无长期记忆大事记。你也可以点右上角「✨ 立即提炼早期记忆」立刻归档前面的剧情。</div>'
                : mems.map((m, i) => `
                  <div class="rpg-lore-item" data-mem-idx="${i}">
                    <div class="rpg-lore-item-head">
                      <strong>📌 ${esc(m.rangeLabel || `大事记 #${i + 1}`)}</strong>
                      <button type="button" class="btn btn-ghost btn-xs" style="margin-left:auto;" data-del-mem="${i}">🗑</button>
                    </div>
                    <textarea class="textarea-input rpg-mem-textarea" rows="2" data-mem-text="${i}">${esc(m.summary || '')}</textarea>
                  </div>
                `).join('')}
            </div>

            <div class="rpg-modal-foot">
              <button type="button" class="btn btn-ghost btn-sm" data-rpg-close-modal>关闭</button>
              <button type="button" id="rpgSaveDirectorBtn" class="btn btn-primary btn-sm">💾 保存导演纸条与记忆</button>
            </div>
          </div>
        </div>
      `;

      const noteInput = modal.querySelector('#rpgAuthorNoteInput');
      noteInput?.addEventListener('input', () => {
        draftNote = noteInput.value;
      });
      modal.querySelectorAll('[data-dir-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = DIRECTOR_PRESETS[Number(btn.dataset.dirPreset)];
          const ta = modal.querySelector('#rpgAuthorNoteInput');
          if (!p || !ta) return;
          const cur = ta.value.trim();
          ta.value = cur ? `${cur}\n${p.text}` : p.text;
          draftNote = ta.value;
          ta.focus();
        });
      });
      modal.querySelector('#rpgClearAuthorNoteBtn')?.addEventListener('click', () => {
        const ta = modal.querySelector('#rpgAuthorNoteInput');
        if (ta) {
          ta.value = '';
          draftNote = '';
        }
      });
      modal.querySelector('#rpgSummarizeNowBtn')?.addEventListener('click', async () => {
        const btn = modal.querySelector('#rpgSummarizeNowBtn');
        if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在提炼早期记忆…'; }
        const ok = await summarizeEarlyMemory(s, { manual: true, silent: false });
        renderBody();
        if (ok) syncDirectorBtnBadge();
      });
      modal.querySelector('#rpgAddMemManualBtn')?.addEventListener('click', async () => {
        const label = window.prompt('输入阶段标题（如：真新镇启程 / 重要约定）：', '手动记忆');
        if (!label) return;
        const summary = window.prompt('输入必须让 AI 牢记的关键剧情或设定：');
        if (!summary) return;
        if (!Array.isArray(ws.memoryLog)) ws.memoryLog = [];
        ws.memoryLog.push({ id: `mem_${Date.now()}`, rangeLabel: label.trim(), summary: summary.trim(), updatedAt: new Date().toISOString() });
        await saveCurrentSession(true);
        syncDirectorBtnBadge();
        renderBody();
      });
      modal.querySelectorAll('[data-del-mem]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const idx = Number(btn.dataset.delMem);
          if (Array.isArray(ws.memoryLog)) ws.memoryLog.splice(idx, 1);
          await saveCurrentSession(true);
          syncDirectorBtnBadge();
          renderBody();
        });
      });
      modal.querySelector('#rpgSaveDirectorBtn')?.addEventListener('click', async () => {
        ws.authorNote = modal.querySelector('#rpgAuthorNoteInput')?.value.trim() || '';
        if (Array.isArray(ws.memoryLog)) {
          modal.querySelectorAll('[data-mem-text]').forEach((ta) => {
            const idx = Number(ta.dataset.memText);
            if (ws.memoryLog[idx]) ws.memoryLog[idx].summary = ta.value.trim();
          });
          ws.memoryLog = ws.memoryLog.filter((m) => m.summary);
        }
        await saveCurrentSession(true);
        closeRpgModal();
        renderRpgRoot();
        rpgState.ctx?.showToast('✅ 已保存导演小纸条与长期记忆', 'success');
      });
    };

    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-rpg-close-modal]')) closeRpgModal();
    };
    renderBody();
  }

  function renderRpgRoot() {
    const root = rpgState.root;
    if (!root) return;
    const s = rpgState.currentSession;
    const isStreaming = Boolean(rpgState.streamingAbort);
    const curBook = rpgState.ctx?.getCurrentBook?.();

    // 完整保留当前滚动位置与草稿，确保生成完毕或切换开关时绝不跳屏
    const prevStage = root.querySelector('#rpgStageFeed');
    const prevSessionId = prevStage?.getAttribute('data-session-id') || '';
    const prevStageScroll = prevStage ? prevStage.scrollTop : null;
    const prevWinY = window.scrollY;
    const prevInputDraft = !isStreaming ? (root.querySelector('#rpgActionInput')?.value || '') : '';

    if (!s) {
      const isGeneralCard = (c) =>
        typeof c?.isGeneral === 'boolean'
          ? c.isGeneral
          : (['魔幻奇幻', '科幻末世', '武侠古风', '悬疑跑团'].includes(c?.category) ||
             ['仙侠模拟器', '人生重开模拟器', '金钱返现系统（都市爽文模拟）', '世界调制模式（中文万能同人系统）', '斗罗大陆 2（纯中文魂师冒险）'].includes(c?.displayTitle));
      const allLib = (rpgState.libraryCards || []).map((c) => ({ ...c, isGeneral: isGeneralCard(c) }));
      const sfwCount = allLib.filter((c) => c.isGeneral).length;
      const generalExtraCount = allLib.length - sfwCount;
      const activeRating = 'all';

      const activeLobbyTab = (!rpgState.lobbyTabTouched && rpgState.sessions.length === 0)
        ? 'library'
        : (rpgState.lobbyTab === 'library' ? 'library' : 'saves');

      const topBarHtml = `
        <div class="rpg-topbar is-lobby">
          <div class="rpg-topbar-left">
            <div class="rpg-lobby-tabs" role="tablist" aria-label="互动RPG大厅切换">
              <button type="button" role="tab" aria-selected="${activeLobbyTab === 'saves'}" class="rpg-lobby-tab ${activeLobbyTab === 'saves' ? 'active' : ''}" data-lobby-tab="saves">💾 我的存档 (${rpgState.sessions.length})</button>
              <button type="button" role="tab" aria-selected="${activeLobbyTab === 'library'}" class="rpg-lobby-tab ${activeLobbyTab === 'library' ? 'active' : ''}" data-lobby-tab="library">🃏 精选剧本库 (${allLib.length})</button>
            </div>
          </div>
          <div class="rpg-topbar-actions">
            <button type="button" class="btn btn-primary btn-xs" data-launch-tab="book" title="载入当前小说《${esc(curBook?.title || '我的小说')}》的人物设定与世界观直接开玩">📚 用当前小说开局</button>
            <button type="button" class="btn btn-secondary btn-xs" data-launch-tab="card" title="导入 标准 V1/V2/V3 PNG/JSON 角色卡与世界书">📥 导入本地卡</button>
            <button type="button" class="btn btn-secondary btn-xs" data-launch-tab="custom" title="自定义自由世界与开场剧本">✨ 自定义剧本</button>
          </div>
        </div>
      `;

      let lobbyBodyHtml = '';
      if (activeLobbyTab === 'saves') {
        const latest = rpgState.sessions[0] || null;
        const saveQ = String(rpgState.saveQuery || '').trim().toLowerCase();
        const filteredSaves = saveQ
          ? rpgState.sessions.filter((item) =>
              `${item.title || ''} ${item.location || ''} ${item.time || ''} ${item.playerName || ''}`.toLowerCase().includes(saveQ)
            )
          : rpgState.sessions;

        if (rpgState.sessions.length === 0) {
          lobbyBodyHtml = `
            <div class="rpg-empty-state">
              <div class="rpg-empty-icon">🎮</div>
              <h3>还没有互动 RPG 存档</h3>
              <p>你可以用当前正在写的小说一键开局、导入本地RPG 角色卡，或直接去「精选剧本库」挑张成品卡开玩。</p>
              <div class="rpg-empty-actions">
                <button type="button" class="btn btn-primary btn-sm" data-launch-tab="book">📚 用《${esc(curBook?.title || '我的小说')}》开局</button>
                <button type="button" class="btn btn-secondary btn-sm" data-lobby-tab="library">🃏 浏览精选剧本库 (${allLib.length})</button>
                <button type="button" class="btn btn-secondary btn-sm" data-launch-tab="card">📥 导入本地卡</button>
              </div>
            </div>
          `;
        } else {
          const latestRel = formatRelativeTime(latest.updatedAt);
          const resumeBannerHtml = latest
            ? `
              <div class="rpg-resume-banner" data-open-rpg="${esc(latest.id)}" role="button" tabindex="0">
                ${latest.avatarUrl ? `<img src="${esc(thumbUrl(latest.avatarUrl, 120))}" class="rpg-resume-av" alt="" />` : '<div class="rpg-resume-av-ph">🎮</div>'}
                <div class="rpg-resume-info">
                  <div class="rpg-resume-kicker">上次游玩${latestRel ? ` · ${esc(latestRel)}` : ''}</div>
                  <div class="rpg-resume-title">${esc(latest.title)}</div>
                  <div class="rpg-resume-meta">${esc(latest.time || '')}${latest.location ? ` · ${esc(latest.location)}` : ''} · <strong>${latest.turnCount} 回合</strong></div>
                </div>
                <div class="rpg-resume-cta">
                  <button type="button" class="btn btn-primary btn-sm" data-open-rpg="${esc(latest.id)}">▶ 继续游玩</button>
                </div>
              </div>
            `
            : '';

          const savedCardsHtml = filteredSaves.length > 0
            ? filteredSaves.map((item) => {
                const rel = formatRelativeTime(item.updatedAt);
                return `
                  <div class="rpg-saved-card" data-open-rpg="${esc(item.id)}" role="button" tabindex="0">
                    ${item.avatarUrl ? `<img src="${esc(thumbUrl(item.avatarUrl, 120))}" class="rpg-saved-av" alt="" />` : '<div class="rpg-saved-av-ph">🎮</div>'}
                    <div class="rpg-saved-info">
                      <div class="rpg-saved-title" title="${esc(item.title)}">${esc(item.title)}</div>
                      <div class="rpg-saved-meta">${esc(item.time || '')}${item.location ? ` · ${esc(item.location)}` : ''}</div>
                      <div class="rpg-saved-badges">
                        <span class="rpg-turn-badge">${item.turnCount} 回合</span>
                        ${rel ? `<span class="rpg-time-label">${esc(rel)}</span>` : ''}
                      </div>
                    </div>
                    <div class="rpg-saved-actions">
                      <button type="button" class="rpg-card-icon-btn" data-rename-rpg="${esc(item.id)}" title="重命名存档" aria-label="重命名存档">✏️</button>
                      <button type="button" class="rpg-card-icon-btn is-danger" data-delete-rpg="${esc(item.id)}" title="删除存档" aria-label="删除存档">🗑</button>
                    </div>
                  </div>
                `;
              }).join('')
            : '<div class="pane-hint" style="grid-column:1/-1;padding:18px 0;">没有找到匹配的存档，换个关键词试试。</div>';

          lobbyBodyHtml = `
            ${resumeBannerHtml}
            <div class="rpg-saved-section">
              <div class="rpg-saved-toolbar">
                <h4>全部存档 (${filteredSaves.length}${saveQ ? ` / ${rpgState.sessions.length}` : ''})</h4>
                ${rpgState.sessions.length > 5 ? `<input id="rpgSaveSearchInput" type="search" class="text-input rpg-saved-search" placeholder="🔍 筛选存档名 / 地点…" value="${esc(rpgState.saveQuery)}" />` : ''}
              </div>
              <div class="rpg-saved-grid">
                ${savedCardsHtml}
              </div>
            </div>
            <div class="rpg-lobby-footer-cta">
              <span>想换个新世界玩？</span>
              <button type="button" class="btn btn-secondary btn-xs" data-lobby-tab="library">🃏 浏览精选剧本库 (${allLib.length} 张) →</button>
            </div>
          `;
        }
      } else {
        const ratingScoped = allLib.filter((c) => {
          if (activeRating === 'sfw') return c.isGeneral;
          if (activeRating === 'extra') return !c.isGeneral;
          return true;
        });

        const catCounts = new Map();
        const preferredOrder = ['魔幻奇幻', '科幻末世', '武侠古风', '悬疑跑团', '仙侠修真', '都市模拟', '异世界RPG', '角色互动', '本地卡包'];
        for (const c of ratingScoped) {
          const cat = c.category || '社区成品卡';
          catCounts.set(cat, (catCounts.get(cat) || 0) + 1);
        }
        const sortedCats = Array.from(catCounts.keys()).sort((a, b) => {
          const ia = preferredOrder.indexOf(a);
          const ib = preferredOrder.indexOf(b);
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
        });
        const categories = ['全部题材', ...sortedCats];
        const activeCat = categories.includes(rpgState.libCategory) ? rpgState.libCategory : '全部题材';
        const qLower = String(rpgState.libQuery || '').trim().toLowerCase();
        const filteredLib = ratingScoped.filter((c) => {
          if (activeCat !== '全部题材' && (c.category || '社区成品卡') !== activeCat) return false;
          if (!qLower) return true;
          const hay = `${c.displayTitle || ''} ${c.name || ''} ${c.tagline || ''} ${(c.tags || []).join(' ')}`.toLowerCase();
          return hay.includes(qLower);
        });

        lobbyBodyHtml = `
          <div class="rpg-lib-section is-tab-view">
            <div class="rpg-lib-head">
              <div>
                <h4>🃏 精选互动剧本库（共 ${allLib.length} 张）</h4>
                <div class="rpg-lib-sub">点封面即可预览开场并一键开玩；往 <code>./data/media/rpg_cards</code> 放新卡会自动上架</div>
              </div>
              <input id="rpgLibSearchInput" type="search" class="text-input rpg-lib-search" placeholder="🔍 搜卡名 / 题材 / 标签…" value="${esc(rpgState.libQuery)}" />
            </div>
            <div class="rpg-rating-bar" role="tablist" aria-label="内容分级切换">
              <button type="button" class="rpg-rating-btn ${activeRating === 'all' ? 'active' : ''}" data-lib-rating="all">🃏 全部成品卡 (${allLib.length})</button>
              <button type="button" class="rpg-rating-btn is-general ${activeRating === 'sfw' ? 'active' : ''}" data-lib-rating="sfw">🌿 精选剧情 (${sfwCount})</button>
              
            </div>
            <div class="rpg-lib-filters">
              ${categories.map((cat) => {
                const cnt = cat === '全部题材' ? ratingScoped.length : (catCounts.get(cat) || 0);
                return `<button type="button" class="rpg-mode-pill ${activeCat === cat ? 'active' : ''}" data-lib-cat="${esc(cat)}">${esc(cat)} (${cnt})</button>`;
              }).join('')}
            </div>
            <div class="rpg-lib-grid">
              ${filteredLib.length === 0
                ? `<div class="pane-hint" style="grid-column:1/-1;padding:18px 0;">${rpgState.libraryLoaded ? '没有匹配的成品卡，换个分级、题材或关键词试试。' : '⏳ 正在加载成品卡库…'}</div>`
                : filteredLib.map((c) => `
                  <button type="button" class="rpg-lib-card" data-lib-file="${esc(c.fileName)}">
                    <div class="rpg-lib-cover-wrap">
                      ${c.avatarUrl ? `<img src="${esc(thumbUrl(c.avatarUrl, 320))}" class="rpg-lib-cover" loading="lazy" alt="${esc(c.displayTitle)}" />` : '<div class="rpg-lib-cover-ph">🃏</div>'}
                      ${c.stars ? `<span class="rpg-lib-star">★ ${c.stars}</span>` : ''}
                      <span class="rpg-lib-cat">${esc(c.category || '成品卡')}</span>
                    </div>
                    <div class="rpg-lib-body">
                      <div class="rpg-lib-title">${esc(c.displayTitle || c.name)}</div>
                      <div class="rpg-lib-pills">
                        ${c.source === 'custom' ? '<span class="rpg-lib-pill is-zh-loc">✨ 专属定制</span>' : ''}
                        ${c.isGeneral ? '<span class="rpg-lib-pill is-general">🌿 全年龄</span>' : '<span class="rpg-lib-pill is-general">📖 剧情向</span>'}
                        ${(c.zhGreetings && c.zhGreetings.length > 0) ? '<span class="rpg-lib-pill is-zh-loc">🌐 已汉化</span>' : ''}
                        ${c.loreCount > 0 ? `<span class="rpg-lib-pill is-lore">📚 ${c.loreCount}世界书</span>` : ''}
                        ${c.greetingCount > 1 ? `<span class="rpg-lib-pill is-greet">💬 ${c.greetingCount}开场</span>` : ''}
                      </div>
                      ${c.tagline ? `<div class="rpg-lib-desc">${esc(c.tagline)}</div>` : ''}
                    </div>
                  </button>
                `).join('')}
            </div>
          </div>
        `;
      }

      root.innerHTML = `
        <div class="rpg-shell">
          ${topBarHtml}
          <div class="rpg-lobby-scroll">
            <div class="rpg-lobby-inner">
              ${lobbyBodyHtml}
            </div>
          </div>
          <div id="rpgModalHost" class="rpg-modal-backdrop hidden"></div>
        </div>
      `;
      bindRootEvents();
      return;
    }

    dedupeSessionCharacters(s);
    const ws = s.worldState || {};
    const chars = Array.isArray(s.characters) ? s.characters : [];
    const sortedChars = [...chars].sort((a, b) => Number(Boolean(b?.present)) - Number(Boolean(a?.present)));
    const showThoughts = s.settings?.showThoughts !== false;
    const pacingMode = s.settings?.pacingMode || 'auto';
    const grokOn = s.settings?.grokStyle !== false;
    const wechatOn = Boolean(s.settings?.wechatUi);
    const options = Array.isArray(s.nextOptions) ? s.nextOptions : [];
    const directorCnt = (ws.authorNote ? 1 : 0) + (Array.isArray(ws.memoryLog) ? ws.memoryLog.length : 0);

    const gamePanel = ws.panel && typeof ws.panel === 'object' ? ws.panel : null;
    const panelItems = Array.isArray(gamePanel?.items) ? gamePanel.items : [];
    const panelParty = Array.isArray(gamePanel?.party) ? gamePanel.party : [];
    const panelQuests = Array.isArray(gamePanel?.quests) ? gamePanel.quests : [];
    const panelTotalCount = panelItems.length + panelParty.length + panelQuests.length;

    const isApartmentPanel = /公寓|房东|租户|租客|防线/.test(`${gamePanel?.title || ''} ${s.title || ''}`);
    const isXianxiaPanel = !isApartmentPanel && /修仙|秘境|轮海|问道|仙侠|宗门|道宫|葬星|遮天/.test(`${gamePanel?.title || ''} ${s.title || ''}`);
    const panelBtnLabel = isApartmentPanel ? '🏢 公寓总控' : isXianxiaPanel ? '☯️ 修仙面板' : '⚔️ 背包与任务';

    const sessionOpts = rpgState.sessions
      .map((item) => `<option value="${esc(item.id)}" ${s.id === item.id ? 'selected' : ''}>${esc(item.title)}（${item.turnCount}回合）</option>`)
      .join('');

    const topBarHtml = `
      <div class="rpg-topbar is-play">
        <div class="rpg-topbar-left">
          <button type="button" id="rpgBackLobbyBtn" class="btn btn-secondary btn-xs" title="返回存档大厅与精选剧本库">← 大厅</button>
          <select id="rpgSessionSelect" class="select-input rpg-session-select" aria-label="切换RPG存档">
            ${sessionOpts || `<option value="${esc(s.id)}" selected>${esc(s.title)}</option>`}
          </select>
          <button type="button" id="rpgRenameSessionBtn" class="btn btn-ghost btn-xs" title="重命名当前存档">✏️</button>
        </div>
        <div class="rpg-topbar-actions">
          <button type="button" id="rpgLoreBtn" class="btn btn-ghost btn-xs">📖 世界书 (${(s.lorebook || []).length})</button>
          <button type="button" id="rpgDirectorBtn" class="btn btn-ghost btn-xs ${directorCnt > 0 ? 'active' : ''}" title="导演小纸条（Author's Note）与长期记忆大事记">🎬 导演/记忆${directorCnt > 0 ? ` (${directorCnt})` : ''}</button>
          <div class="rpg-font-stepper" aria-label="剧情字号调整">
            <button type="button" id="rpgFontDecBtn" class="rpg-font-btn" title="缩小正文字号">A-</button>
            <span class="rpg-font-val">${rpgState.storyFontSize}px</span>
            <button type="button" id="rpgFontIncBtn" class="rpg-font-btn" title="放大正文字号">A+</button>
          </div>
          <button type="button" id="rpgExportChapterBtn" class="btn btn-ghost btn-xs" title="把这段互动剧情整理保存为小说新章节">📄 存为小说章</button>
          <button type="button" id="rpgToggleSidebarBtn" class="btn btn-secondary btn-xs ${rpgState.sidebarOpen ? 'active' : ''}" title="展开/收起右侧状态与角色栏">📋 状态栏</button>
          <button type="button" id="rpgDeleteSessionBtn" class="btn btn-ghost btn-xs" title="删除当前存档">🗑</button>
        </div>
      </div>
    `;

    const compactEnvStripHtml = !rpgState.sidebarOpen
      ? `
        <div class="rpg-compact-env-strip">
          <div class="rpg-compact-env-items">
            <span class="rpg-env-chip">📅 ${esc(ws.time || '第1天')}</span>
            <span class="rpg-env-chip">📍 ${esc(ws.location || '场景中')}</span>
            ${ws.atmosphere ? `<span class="rpg-env-chip">✨ ${esc(ws.atmosphere)}</span>` : ''}
            ${ws.money && ws.money !== '—' ? `<span class="rpg-env-chip">💰 ${esc(ws.money)}</span>` : ''}
            <span class="rpg-env-chip">🔋 ${clampStat(ws.stamina, 100)}</span>
          </div>
          <button type="button" id="rpgExpandSidebarBtn" class="rpg-hud-btn">展开状态栏 ▸</button>
        </div>
      `
      : '';

    const asideCharCardsHtml = sortedChars.map((c) => {
      const av = thumbUrl(c.avatarUrl, 120);
      const aff = clampStat(c.affinity, 50);
      const shy = clampStat(c.shyness, 30);
      const delta = rpgState.lastDeltaMap[c.id] || {};
      const affDeltaHtml = delta.affinity ? `<span class="rpg-delta ${delta.affinity > 0 ? 'is-up' : 'is-down'}">${delta.affinity > 0 ? '+' : ''}${delta.affinity}</span>` : '';
      const shyDeltaHtml = delta.shyness ? `<span class="rpg-delta ${delta.shyness > 0 ? 'is-up' : 'is-down'}">${delta.shyness > 0 ? '+' : ''}${delta.shyness}</span>` : '';
      return `
        <div class="rpg-aside-char ${c.present ? 'is-present' : 'is-away'}" data-hud-char="${esc(c.id)}" title="点击编辑角色数值与世界书">
          <div class="rpg-hud-char-head">
            ${av ? `<img src="${esc(av)}" class="rpg-hud-av" alt="" />` : `<div class="rpg-hud-av-ph">${esc((c.name || '?').slice(0, 1))}</div>`}
            <div class="rpg-hud-char-meta">
              <div class="rpg-hud-char-name-row">
                <span class="rpg-hud-char-name">${esc(c.name)}</span>
                <span class="rpg-presence-dot ${c.present ? 'on' : ''}">${c.present ? '在场' : esc(c.location || '不在场')}</span>
              </div>
              <div class="rpg-hud-char-mood">🎭 ${esc(c.mood || '平静')} · 👗 ${esc(c.outfit || '默认装扮')}</div>
            </div>
          </div>
          <div class="rpg-stat-bars">
            <div class="rpg-stat-row">
              <span class="rpg-stat-lbl">❤️ 好感</span>
              <div class="rpg-bar-track"><div class="rpg-bar-fill is-aff" style="width:${aff}%"></div></div>
              <span class="rpg-stat-val">${aff}${affDeltaHtml}</span>
            </div>
            <div class="rpg-stat-row">
              <span class="rpg-stat-lbl">${pacingMode === 'daily' ? '⚡ 信赖' : '⚡ 默契'}</span>
              <div class="rpg-bar-track"><div class="rpg-bar-fill is-shy" style="width:${shy}%"></div></div>
              <span class="rpg-stat-val">${shy}${shyDeltaHtml}</span>
            </div>
          </div>
          ${showThoughts && c.thought ? `<div class="rpg-hud-thought">💭 ${esc(c.thought)}</div>` : ''}
        </div>
      `;
    }).join('');

    const asidePanelHtml = `
      <div class="rpg-aside-card">
        <button type="button" id="rpgTogglePanelAccordionBtn" class="rpg-aside-card-head is-clickable" aria-expanded="${rpgState.panelExpanded}">
          <span class="rpg-aside-card-title">${panelBtnLabel}${panelTotalCount > 0 ? ` (${panelTotalCount})` : ''}</span>
          <span class="rpg-aside-chevron">${rpgState.panelExpanded ? '▾' : '▸'}</span>
        </button>
        ${rpgState.panelExpanded ? `
          <div class="rpg-aside-panel-body">
            <div class="rpg-aside-subblock">
              <div class="rpg-aside-sublabel">${isApartmentPanel ? '🔑 房东道具 / 权限' : isXianxiaPanel ? '🎒 储物袋 / 随身奇物' : '🎒 背包 / 物品'} (${panelItems.length})</div>
              <div class="rpg-panel-items">
                ${panelItems.length > 0
                  ? panelItems.map((it) => `<span class="rpg-item-chip">${esc(it)}</span>`).join('')
                  : '<span class="pane-hint">当前回合推进涉及物品后自动记录</span>'}
              </div>
            </div>
            <div class="rpg-aside-subblock">
              <div class="rpg-aside-sublabel">${isApartmentPanel ? '🏢 房间与租户防线' : isXianxiaPanel ? '⚡ 境界与秘境状态' : '⚔️ 队伍 / 境界'} (${panelParty.length})</div>
              <div class="rpg-panel-party">
                ${panelParty.length > 0
                  ? panelParty.map((m) => {
                      const hpVal = resolvePartyHp(m.hp, `${m.name || ''} ${m.sub || ''} ${m.note || ''}`);
                      const hpCls = hpVal <= 25 ? 'is-hp-low' : hpVal <= 55 ? 'is-hp-mid' : 'is-hp';
                      const meterLabel = isApartmentPanel
                        ? (/空房|待租|可招租/.test(`${m.name || ''} ${m.sub || ''}`) ? '空房待租' : `防线 ${hpVal}%`)
                        : isXianxiaPanel
                          ? (/秘境|苦海|道宫|四极|化龙|仙台|残片|觉醒|进度/.test(`${m.name || ''} ${m.sub || ''}`) ? `进度 ${hpVal}%` : `气血 ${hpVal}%`)
                          : `HP ${hpVal}%`;
                      return `
                        <div class="rpg-party-row">
                          <div class="rpg-party-head">
                            <strong>${esc(m.name)}</strong>
                            ${m.sub ? `<span class="rpg-party-sub">${esc(m.sub)}</span>` : ''}
                            <span class="rpg-party-hp ${hpCls}">${meterLabel}</span>
                          </div>
                          <div class="rpg-bar-track"><div class="rpg-bar-fill ${hpCls}" style="width:${hpVal}%"></div></div>
                          ${m.note ? `<div class="rpg-party-note">${esc(m.note)}</div>` : ''}
                        </div>
                      `;
                    }).join('')
                  : '<span class="pane-hint">出现同伴或境界状态后自动同步</span>'}
              </div>
            </div>
            <div class="rpg-aside-subblock">
              <div class="rpg-aside-sublabel">${isApartmentPanel ? '📋 房东待办 / 暗线线索' : isXianxiaPanel ? '📜 当前机缘 / 目标' : '📜 当前任务 / 目标'} (${panelQuests.length})</div>
              <div class="rpg-panel-quests">
                ${panelQuests.length > 0
                  ? panelQuests.map((q) => `<div class="rpg-quest-item">▪ ${esc(q)}</div>`).join('')
                  : '<span class="pane-hint">触发主线或支线目标后自动追踪</span>'}
              </div>
            </div>
          </div>
        ` : ''}
      </div>
    `;

    const staminaVal = clampStat(ws.stamina, 100);
    const playAsideHtml = rpgState.sidebarOpen
      ? `
        <div class="rpg-aside-backdrop" id="rpgAsideBackdrop"></div>
        <aside class="rpg-play-aside" aria-label="当前局势与角色状态">
          <div class="rpg-aside-drawer-head">
            <span>📋 当前状态与角色</span>
            <button type="button" id="rpgAsideCloseBtn" class="btn btn-ghost btn-xs" aria-label="关闭状态栏">✕</button>
          </div>
          <div class="rpg-aside-card">
            <div class="rpg-aside-card-head">
              <span class="rpg-aside-card-title">🌍 当前局势</span>
              <button type="button" id="rpgAsideEditWorldBtn" class="rpg-mini-btn" title="编辑世界状态与人物数值">⚙️ 编辑</button>
            </div>
            <div class="rpg-aside-world-grid">
              <div class="rpg-world-cell"><span class="rpg-world-lbl">📅 时间</span><span class="rpg-world-val" title="${esc(ws.time || '第1天')}">${esc(ws.time || '第1天')}</span></div>
              <div class="rpg-world-cell"><span class="rpg-world-lbl">📍 地点</span><span class="rpg-world-val" title="${esc(ws.location || '场景中')}">${esc(ws.location || '场景中')}</span></div>
              ${ws.atmosphere ? `<div class="rpg-world-cell"><span class="rpg-world-lbl">✨ 氛围</span><span class="rpg-world-val" title="${esc(ws.atmosphere)}">${esc(ws.atmosphere)}</span></div>` : ''}
              ${ws.money && ws.money !== '—' ? `<div class="rpg-world-cell"><span class="rpg-world-lbl">💰 金钱</span><span class="rpg-world-val" title="${esc(ws.money)}">${esc(ws.money)}</span></div>` : ''}
              <div class="rpg-world-cell is-full">
                <div class="rpg-stat-row">
                  <span class="rpg-stat-lbl">🔋 体力</span>
                  <div class="rpg-bar-track"><div class="rpg-bar-fill is-hp" style="width:${staminaVal}%"></div></div>
                  <span class="rpg-stat-val">${staminaVal}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="rpg-aside-card">
            <div class="rpg-aside-card-head">
              <span class="rpg-aside-card-title">👥 出场角色 (${chars.length})</span>
              <button type="button" id="rpgToggleThoughtsBtn" class="rpg-hud-btn ${showThoughts ? 'active' : ''}" title="显示/隐藏角色实时心里话">💭 心里话</button>
            </div>
            <div class="rpg-aside-char-list">
              ${asideCharCardsHtml || `<div class="pane-hint">${isXianxiaPanel ? '🧘 当前孤身独行中 · 结识修士或同行者后自动收录' : '当前暂无出场角色 · 剧情结识新人物后自动收录'}</div>`}
            </div>
          </div>

          ${asidePanelHtml}
        </aside>
      `
      : '';

    const turnsHtml = (s.turns || []).map((t, idx) => {
      const isEditingThis = !isStreaming && rpgState.editingTurnId === t.id;
      if (t.role === 'user') {
        const dr = t.diceRoll;
        const diceBadgeHtml = dr
          ? `<div class="rpg-dice-badge is-${esc(dr.tierKey || 'success')}">🎲 检定 (${esc(dr.spec || '1d100')})：<strong>${dr.roll}/${dr.max}</strong> · ${esc(dr.tierLabel)}</div>`
          : '';
        if (isEditingThis) {
          return `
            <div class="rpg-turn is-user" data-turn-id="${esc(t.id)}">
              <div class="rpg-user-bubble is-editing">
                <div class="rpg-user-tag">✏️ 编辑「${esc(s.playerName || '我')}」的行动</div>
                <textarea class="textarea-input rpg-turn-edit-ta" data-rpg-edit-ta="${esc(t.id)}" rows="3">${esc(t.content)}</textarea>
                <div class="rpg-turn-edit-actions">
                  <button type="button" class="btn btn-ghost btn-xs" data-rpg-cancel-edit>取消</button>
                  <button type="button" class="btn btn-primary btn-xs" data-rpg-save-turn="${esc(t.id)}">💾 保存</button>
                </div>
              </div>
            </div>
          `;
        }
        return `
          <div class="rpg-turn is-user" data-turn-id="${esc(t.id)}">
            <div class="rpg-user-bubble">
              <div class="rpg-user-head">
                <span class="rpg-user-tag">🧑 ${esc(s.playerName || '我')} 的行动</span>
                ${!isStreaming ? `<button type="button" class="rpg-user-edit-btn" data-rpg-edit-turn="${esc(t.id)}" title="编辑此条行动文本" aria-label="编辑此条行动">✏️</button>` : ''}
              </div>
              ${diceBadgeHtml}
              <div class="rpg-user-text">${esc(t.content)}</div>
            </div>
          </div>
        `;
      }
      const isCurStreaming = isStreaming && rpgState.streamingTurnId === t.id;
      if (isEditingThis) {
        return `
          <div class="rpg-turn is-assistant" data-turn-id="${esc(t.id)}">
            <div class="rpg-story-card is-editing">
              <div class="rpg-edit-card-head">✏️ 编辑第 ${Math.ceil((idx + 1) / 2)} 幕剧情正文</div>
              <textarea class="textarea-input rpg-turn-edit-ta" data-rpg-edit-ta="${esc(t.id)}" rows="8">${esc(t.content)}</textarea>
              <div class="rpg-turn-edit-actions">
                <button type="button" class="btn btn-ghost btn-xs" data-rpg-cancel-edit>取消</button>
                <button type="button" class="btn btn-primary btn-xs" data-rpg-save-turn="${esc(t.id)}">💾 保存修改</button>
              </div>
            </div>
          </div>
        `;
      }
      return `
        <div class="rpg-turn is-assistant" data-turn-id="${esc(t.id)}">
          <div class="rpg-story-card">
            <div class="rpg-story-body" data-rpg-turn-body="${esc(t.id)}">
              ${t.content ? formatProseHtml(t.content, chars) : '<p class="rpg-typing-hint">🎬 正在演进本回合剧情…</p>'}
            </div>
            ${!isCurStreaming ? `
              <div class="rpg-story-foot">
                <span class="rpg-turn-num">第 ${Math.ceil((idx + 1) / 2)} 幕</span>
                <div class="rpg-story-tools">
                  <button type="button" class="rpg-mini-btn" data-rpg-edit-turn="${esc(t.id)}" title="直接编辑修正这一幕文本">✏️ 编辑</button>
                  <button type="button" class="rpg-mini-btn" data-rpg-reroll="${esc(t.id)}" title="重新演进这一回合">🔄 重骰</button>
                  <button type="button" class="rpg-mini-btn" data-rpg-rewind="${esc(t.id)}" title="回溯读档到此回合">↩️ 读档到此</button>
                </div>
              </div>
            ` : ''}
          </div>
        </div>
      `;
    }).join('');

    const heatSelectOpts = HEAT_OPTIONS.map((h) => `<option value="${esc(h.key)}" ${pacingMode === h.key ? 'selected' : ''}>${esc(h.label)}</option>`).join('');

    root.innerHTML = `
      <div class="rpg-shell is-play-shell">
        ${topBarHtml}

        <div class="rpg-play-body ${rpgState.sidebarOpen ? 'has-sidebar' : ''}">
          <div class="rpg-play-main">
            ${compactEnvStripHtml}
            <div id="rpgStageFeed" class="rpg-stage" data-session-id="${esc(s.id)}" style="--rpg-font-size:${rpgState.storyFontSize}px;">
              ${turnsHtml}
            </div>

            <div class="rpg-composer">
              ${options.length > 0 && !isStreaming ? `
                <div class="rpg-options-bar">
                  ${options.map((o, i) => `
                    <div class="rpg-option-wrap">
                      <button type="button" class="rpg-option-chip" data-rpg-opt-idx="${i}">
                        <span class="rpg-opt-tag">${esc(o.tag || '行动')}</span>
                        <span class="rpg-opt-text">${esc(o.text)}</span>
                      </button>
                      <button type="button" class="rpg-option-fill-btn" data-rpg-opt-fill="${i}" title="填入下方输入框微调后再发送" aria-label="填入输入框微调">✎</button>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              <div class="rpg-composer-controls">
                <div class="rpg-style-group">
                  <select id="rpgPacingSelect" class="select-input rpg-heat-select" aria-label="剧情叙事节奏" title="切换互动剧情叙事节奏">
                    ${heatSelectOpts}
                  </select>
                  <button type="button" id="rpgGrokToggleBtn" class="rpg-mode-pill is-grok ${grokOn ? 'active' : ''}">🎬 电影分镜风</button>
                  <button type="button" id="rpgDiceToggleBtn" class="rpg-mode-pill is-dice ${s.settings?.diceMode ? 'active' : ''}" title="开启后每次行动先由程序掷 1~100 真随机命运骰子，拒绝 AI 放水百发百中；也支持手动输入 /roll">🎲 命运骰子</button>
                  <button type="button" id="rpgWechatToggleBtn" class="rpg-mode-pill is-wx ${wechatOn ? 'active' : ''}" title="开启后手机聊天、转账、朋友圈会自动渲染成逼真微信界面">📱 微信UI</button>
                  ${wechatOn ? '<button type="button" id="rpgQuickWechatBtn" class="rpg-mode-pill is-wx-send" title="快捷发送即时消息">💬 发微信</button>' : ''}
                </div>
                <label class="rpg-enter-toggle" title="勾选后按 Enter 直接发送，Shift+Enter 换行">
                  <input type="checkbox" id="rpgEnterSendToggle" ${rpgState.enterToSend ? 'checked' : ''} />
                  <span>回车发送</span>
                </label>
              </div>

              <div class="rpg-input-row">
                <textarea
                  id="rpgActionInput"
                  class="rpg-action-input"
                  rows="2"
                  placeholder="输入「${esc(s.playerName || '我')}」的行动或台词（${rpgState.enterToSend ? 'Enter 发送 · Shift+Enter 换行' : 'Ctrl+Enter 发送'}，或点上方快捷选项）…"
                  ${isStreaming ? 'disabled' : ''}
                ></textarea>
                ${isStreaming
                  ? '<button type="button" id="rpgStopBtn" class="btn btn-danger rpg-send-btn">⏹ 停止</button>'
                  : '<button type="button" id="rpgSendBtn" class="btn btn-primary rpg-send-btn">▶ 行动</button>'
                }
              </div>
            </div>
          </div>

          ${playAsideHtml}
        </div>

        <div id="rpgModalHost" class="rpg-modal-backdrop hidden"></div>
      </div>
    `;

    if (prevStageScroll !== null && prevSessionId === s.id) {
      const nextStage = root.querySelector('#rpgStageFeed');
      if (nextStage) nextStage.scrollTop = prevStageScroll;
      if (window.innerWidth <= 900) {
        window.scrollTo({ top: prevWinY, behavior: 'instant' });
      }
    }
    if (prevInputDraft && !isStreaming) {
      const nextInput = root.querySelector('#rpgActionInput');
      if (nextInput) nextInput.value = prevInputDraft;
    }

    bindRootEvents();
  }

  function bindRootEvents() {
    const root = rpgState.root;
    if (!root) return;

    root.querySelectorAll('[data-lobby-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        rpgState.lobbyTab = btn.dataset.lobbyTab === 'library' ? 'library' : 'saves';
        rpgState.lobbyTabTouched = true;
        renderRpgRoot();
        if (rpgState.lobbyTab === 'library' && !rpgState.libraryLoaded) {
          void refreshLibraryCards(false);
        }
      });
    });

    const saveSearch = root.querySelector('#rpgSaveSearchInput');
    saveSearch?.addEventListener('input', () => {
      const pos = saveSearch.selectionStart;
      rpgState.saveQuery = saveSearch.value;
      renderRpgRoot();
      const nextInput = rpgState.root?.querySelector('#rpgSaveSearchInput');
      if (nextInput) {
        nextInput.focus();
        if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
      }
    });

    root.querySelector('#rpgSessionSelect')?.addEventListener('change', (e) => {
      const id = e.target.value;
      if (id) void loadSessionById(id);
    });
    root.querySelector('#rpgBackLobbyBtn')?.addEventListener('click', () => {
      rpgState.currentSession = null;
      rpgState.editingTurnId = null;
      renderRpgRoot();
      void refreshLibraryCards(true);
    });
    root.querySelector('#rpgRenameSessionBtn')?.addEventListener('click', () => {
      const s = rpgState.currentSession;
      if (s) void renameSessionById(s.id, s.title);
    });
    root.querySelector('#rpgLoreBtn')?.addEventListener('click', () => openLoreAndStateModal());
    root.querySelector('#rpgAsideEditWorldBtn')?.addEventListener('click', () => openLoreAndStateModal());

    const applyFontSize = (nextSize) => {
      const clamped = Math.max(13, Math.min(22, Math.round(nextSize)));
      rpgState.storyFontSize = clamped;
      try { localStorage.setItem('novelStudio_rpgFontSize', String(clamped)); } catch {}
      const stage = root.querySelector('#rpgStageFeed');
      if (stage) stage.style.setProperty('--rpg-font-size', `${clamped}px`);
      const valEl = root.querySelector('.rpg-font-val');
      if (valEl) valEl.textContent = `${clamped}px`;
    };
    root.querySelector('#rpgFontDecBtn')?.addEventListener('click', () => applyFontSize(rpgState.storyFontSize - 1));
    root.querySelector('#rpgFontIncBtn')?.addEventListener('click', () => applyFontSize(rpgState.storyFontSize + 1));

    const toggleSidebar = (forceVal) => {
      rpgState.sidebarOpen = typeof forceVal === 'boolean' ? forceVal : !rpgState.sidebarOpen;
      try { localStorage.setItem('novelStudio_rpgSidebarOpen', rpgState.sidebarOpen ? '1' : '0'); } catch {}
      renderRpgRoot();
    };
    root.querySelector('#rpgToggleSidebarBtn')?.addEventListener('click', () => toggleSidebar());
    root.querySelector('#rpgExpandSidebarBtn')?.addEventListener('click', () => toggleSidebar(true));
    root.querySelector('#rpgAsideCloseBtn')?.addEventListener('click', () => toggleSidebar(false));
    root.querySelector('#rpgAsideBackdrop')?.addEventListener('click', () => toggleSidebar(false));

    root.querySelectorAll('[data-lib-rating]').forEach((btn) => {
      btn.addEventListener('click', () => {
        rpgState.libRating = btn.dataset.libRating || 'all';
        rpgState.libCategory = '全部题材';
        renderRpgRoot();
      });
    });
    root.querySelectorAll('[data-lib-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        rpgState.libCategory = btn.dataset.libCat || '全部题材';
        renderRpgRoot();
      });
    });
    const libSearch = root.querySelector('#rpgLibSearchInput');
    libSearch?.addEventListener('input', () => {
      const pos = libSearch.selectionStart;
      rpgState.libQuery = libSearch.value;
      renderRpgRoot();
      const nextInput = rpgState.root?.querySelector('#rpgLibSearchInput');
      if (nextInput) {
        nextInput.focus();
        if (typeof pos === 'number') nextInput.setSelectionRange(pos, pos);
      }
    });
    root.querySelectorAll('[data-lib-file]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const card = (rpgState.libraryCards || []).find((x) => x.fileName === btn.dataset.libFile);
        if (card) void openLibraryCardPreviewModal(card);
      });
    });

    root.querySelectorAll('[data-launch-tab]').forEach((btn) => {
      btn.addEventListener('click', () => openNewSessionModal(btn.dataset.launchTab));
    });
    root.querySelectorAll('[data-rename-rpg]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.renameRpg;
        const item = rpgState.sessions.find((x) => x.id === id);
        if (item) void renameSessionById(item.id, item.title);
      });
    });
    root.querySelectorAll('[data-delete-rpg]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const id = btn.dataset.deleteRpg;
        const item = rpgState.sessions.find((x) => x.id === id);
        if (item) void deleteSessionById(item.id, item.title);
      });
    });
    root.querySelectorAll('[data-open-rpg]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-rename-rpg], [data-delete-rpg]')) return;
        const id = el.dataset.openRpg;
        if (id) void loadSessionById(id);
      });
      if (el.tagName !== 'BUTTON') {
        el.addEventListener('keydown', (e) => {
          if (e.target !== el) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            const id = el.dataset.openRpg;
            if (id) void loadSessionById(id);
          }
        });
      }
    });

    root.querySelector('#rpgDirectorBtn')?.addEventListener('click', () => openDirectorAndMemoryModal());
    root.querySelector('#rpgTogglePanelAccordionBtn')?.addEventListener('click', () => {
      rpgState.panelExpanded = !rpgState.panelExpanded;
      renderRpgRoot();
    });
    root.querySelector('#rpgToggleThoughtsBtn')?.addEventListener('click', async () => {
      const s = rpgState.currentSession;
      if (!s) return;
      s.settings = { ...(s.settings || {}), showThoughts: s.settings?.showThoughts === false };
      await saveCurrentSession(true);
      renderRpgRoot();
    });
    root.querySelectorAll('.rpg-aside-char').forEach((card) => {
      card.addEventListener('click', () => openLoreAndStateModal());
    });
    root.querySelectorAll('[data-wx-voice]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const txt = btn.parentElement?.querySelector('.rpg-wx-voice-text');
        if (txt) txt.classList.toggle('hidden');
      });
    });

    root.querySelector('#rpgPacingSelect')?.addEventListener('change', async (e) => {
      const s = rpgState.currentSession;
      if (!s) return;
      s.settings = { ...(s.settings || {}), pacingMode: e.target.value };
      await saveCurrentSession(true);
      renderRpgRoot();
    });
    root.querySelector('#rpgDiceToggleBtn')?.addEventListener('click', async () => {
      const s = rpgState.currentSession;
      if (!s) return;
      s.settings = { ...(s.settings || {}), diceMode: !s.settings?.diceMode };
      await saveCurrentSession(true);
      renderRpgRoot();
      rpgState.ctx?.showToast(s.settings.diceMode ? '🎲 已开启真随机命运判定骰子（1~100 硬核检定）' : '已关闭命运骰子（恢复自由顺风模式）', 'info');
    });
    root.querySelector('#rpgWechatToggleBtn')?.addEventListener('click', async () => {
      const s = rpgState.currentSession;
      if (!s) return;
      s.settings = { ...(s.settings || {}), wechatUi: !s.settings?.wechatUi };
      await saveCurrentSession(true);
      renderRpgRoot();
      rpgState.ctx?.showToast(s.settings.wechatUi ? '📱 已开启仿真微信 / 朋友圈 UI 模式' : '已关闭微信 UI 模式', 'info');
    });
    root.querySelector('#rpgQuickWechatBtn')?.addEventListener('click', () => {
      const ta = root.querySelector('#rpgActionInput');
      if (!ta) return;
      if (!ta.value.includes('发微信')) {
        ta.value = `我掏出手机打开微信发消息：“${ta.value.trim()}”`;
      }
      ta.focus();
      const pos = ta.value.lastIndexOf('”');
      if (pos > 0) ta.setSelectionRange(pos, pos);
    });
    root.querySelector('#rpgGrokToggleBtn')?.addEventListener('click', async () => {
      const s = rpgState.currentSession;
      if (!s) return;
      s.settings = { ...(s.settings || {}), grokStyle: s.settings?.grokStyle === false };
      await saveCurrentSession(true);
      renderRpgRoot();
      rpgState.ctx?.showToast(s.settings.grokStyle ? '⚡ 互动 RPG 已开启电影分镜风' : '📝 互动 RPG 已切回写实细腻风', 'info');
    });
    root.querySelector('#rpgEnterSendToggle')?.addEventListener('change', (e) => {
      rpgState.enterToSend = Boolean(e.target.checked);
      try { localStorage.setItem('novelStudio_rpgEnterSend', rpgState.enterToSend ? '1' : '0'); } catch {}
      const ta = root.querySelector('#rpgActionInput');
      const pName = rpgState.currentSession?.playerName || '我';
      if (ta) {
        ta.placeholder = `输入「${pName}」的行动或台词（${rpgState.enterToSend ? 'Enter 发送 · Shift+Enter 换行' : 'Ctrl+Enter 发送'}，或点上方快捷选项）…`;
      }
    });

    root.querySelectorAll('[data-rpg-opt-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.rpgOptIdx);
        const opt = rpgState.currentSession?.nextOptions?.[idx];
        if (opt?.text) void sendRpgTurn(opt.text);
      });
    });
    root.querySelectorAll('[data-rpg-opt-fill]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = Number(btn.dataset.rpgOptFill);
        const opt = rpgState.currentSession?.nextOptions?.[idx];
        const ta = root.querySelector('#rpgActionInput');
        if (opt?.text && ta) {
          ta.value = opt.text;
          ta.focus();
          ta.setSelectionRange(ta.value.length, ta.value.length);
        }
      });
    });

    const inputEl = root.querySelector('#rpgActionInput');
    root.querySelector('#rpgSendBtn')?.addEventListener('click', () => {
      void sendRpgTurn(inputEl?.value || '');
    });
    inputEl?.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        void sendRpgTurn(inputEl.value || '');
        return;
      }
      if (rpgState.enterToSend && e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void sendRpgTurn(inputEl.value || '');
      }
    });
    root.querySelector('#rpgStopBtn')?.addEventListener('click', () => {
      try { rpgState.streamingAbort?.abort(); } catch {}
    });

    root.querySelectorAll('[data-rpg-edit-turn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        if (rpgState.streamingAbort) return;
        rpgState.editingTurnId = btn.dataset.rpgEditTurn || null;
        renderRpgRoot();
      });
    });
    root.querySelectorAll('[data-rpg-cancel-edit]').forEach((btn) => {
      btn.addEventListener('click', () => {
        rpgState.editingTurnId = null;
        renderRpgRoot();
      });
    });
    root.querySelectorAll('[data-rpg-save-turn]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tid = btn.dataset.rpgSaveTurn;
        const ta = root.querySelector(`[data-rpg-edit-ta="${CSS.escape(tid)}"]`);
        void saveEditedTurn(tid, ta?.value || '');
      });
    });
    const activeEditTa = root.querySelector('[data-rpg-edit-ta]');
    if (activeEditTa) {
      activeEditTa.focus();
      activeEditTa.setSelectionRange(activeEditTa.value.length, activeEditTa.value.length);
      activeEditTa.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          void saveEditedTurn(activeEditTa.dataset.rpgEditTa, activeEditTa.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          rpgState.editingTurnId = null;
          renderRpgRoot();
        }
      });
    }

    root.querySelectorAll('[data-rpg-reroll]').forEach((btn) => {
      btn.addEventListener('click', () => void rerollAssistantTurn(btn.dataset.rpgReroll));
    });
    root.querySelectorAll('[data-rpg-rewind]').forEach((btn) => {
      btn.addEventListener('click', () => void rewindToTurn(btn.dataset.rpgRewind));
    });

    root.querySelector('#rpgExportChapterBtn')?.addEventListener('click', async () => {
      const s = rpgState.currentSession;
      if (!s || !rpgState.ctx?.exportToNovelChapter) return;
      const body = (s.turns || [])
        .filter((t) => t?.content)
        .map((t) => (t.role === 'user' ? `【${s.playerName}】${t.content}` : t.content))
        .join('\n\n');
      if (!body.trim()) return;
      await rpgState.ctx.exportToNovelChapter(`${s.title}（RPG实录）`, body);
    });

    root.querySelector('#rpgDeleteSessionBtn')?.addEventListener('click', () => {
      const s = rpgState.currentSession;
      if (s) void deleteSessionById(s.id, s.title);
    });
  }

  window.NovelRpgGame = {
    init(ctx) {
      rpgState.ctx = ctx;
      rpgState.root = document.getElementById('moduleRpg');
      if (rpgState.root) {
        renderRpgRoot();
        if (!rpgState.root.dataset.lbBound) {
          rpgState.root.dataset.lbBound = '1';
          rpgState.root.addEventListener('click', (ev) => {
            const img = ev.target?.closest?.('.rpg-inline-img, .rpg-lib-detail-cover');
            if (!img || !img.src || ev.target.closest('button, a')) return;
            const fullUrl = window.NovelMediaThumb?.toFullUrl ? window.NovelMediaThumb.toFullUrl(img.src) : img.src;
            window.openUniversalImageLightbox?.([{
              imageUrl: fullUrl,
              title: img.alt || 'RPG 图片',
              desc: img.title || '',
              fileName: '',
            }], 0);
          });
        }
      }
    },
    onActivate() {
      void refreshSessionList(false);
      void refreshLibraryCards(false);
    },
    isBusy() {
      return Boolean(rpgState.streamingAbort);
    },
  };
})();
