// 墨境工坊 · Spatial OS 创作中枢（面试展示级 Bento Hub + 实时 96GB 显存仪表环 + Ctrl+K 指令面板 + 演示脱敏模式）
(function () {
  const SAFE_MODE_LS_KEY = 'ns_interview_safe_mode_v1';
  let paletteOpen = false;
  let paletteActiveIdx = 0;
  let filteredCommands = [];
  let inited = false;

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function isSafeMode() {
    try {
      return localStorage.getItem(SAFE_MODE_LS_KEY) === '1';
    } catch {
      return false;
    }
  }

  function setSafeMode(on) {
    const enabled = Boolean(on);
    try {
      localStorage.setItem(SAFE_MODE_LS_KEY, enabled ? '1' : '0');
    } catch {}
    document.body.classList.toggle('interview-safe-mode', enabled);
    renderHub();
    if (typeof window.showToast === 'function') {
      window.showToast(
        enabled
          ? '🛡️ 已开启演示脱敏模式（仅视觉隐藏私人书名与图片，绝不修改本地文件）'
          : '已关闭演示脱敏模式，恢复正常显示',
        'info',
      );
    }
    return enabled;
  }

  function activateModule(mod) {
    const btn = document.querySelector(`.module-tab[data-module="${mod}"]`);
    if (btn) btn.click();
    if (mod === 'studio-hub') {
      const hub = document.getElementById('moduleStudioHub');
      if (hub) hub.scrollTop = 0;
    }
  }

  function getSnapshot() {
    if (typeof window.__nsGetLiveStudioSnapshot === 'function') {
      try {
        return window.__nsGetLiveStudioSnapshot() || {};
      } catch {}
    }
    return {};
  }

  function computeBookWords(book) {
    if (!book || !Array.isArray(book.chapters)) return 0;
    let total = 0;
    for (const c of book.chapters) {
      total += String(c?.content || '').replace(/\s+/g, '').length;
    }
    return total;
  }

  function formatNumber(n) {
    const v = Number(n || 0);
    if (v >= 10000) return `${(v / 10000).toFixed(1)}万`;
    return v.toLocaleString('zh-CN');
  }

  function renderHub() {
    const root = document.getElementById('moduleStudioHub');
    if (!root) return;
    const snap = getSnapshot();
    const safe = isSafeMode();
    const book = snap.book || null;
    const chaptersCount = Array.isArray(book?.chapters) ? book.chapters.length : 0;
    const totalWords = computeBookWords(book);
    const displayBookTitle = safe
      ? '星际纪元 · 演示长篇'
      : (book?.title ? `《${book.title}》` : '尚未选择作品');
    const displayGenre = safe ? '科幻悬疑 · 演示样本' : (book?.genre || '长篇创作');

    const vram = snap.liveVramStatus || snap.colabStatus?.vramStatus || null;
    const isRunning = snap.colabStatus?.status === 'running';
    const usedGb = vram ? Number(vram.usedGb || 0) : (isRunning ? 55 : 0);
    const totalGb = vram ? Number(vram.totalGb || 96) : 96;
    const freeGb = vram ? Number(vram.freeGb || Math.max(0, totalGb - usedGb)) : Math.max(0, totalGb - usedGb);
    const pct = totalGb > 0 ? Math.max(0, Math.min(100, (usedGb / totalGb) * 100)) : 0;
    const r = 46;
    const circ = 2 * Math.PI * r;
    const dashOffset = circ * (1 - pct / 100);
    const residentModels = Array.isArray(vram?.residentModels) && vram.residentModels.length
      ? vram.residentModels
      : (isRunning ? ['Muse-30B', 'MOSS-Image'] : []);
    const gpuTitle = isRunning
      ? (vram?.gpu || snap.colabStatus?.activeGpuInfo || 'RTX PRO 6000 · 96GB')
      : '云端显卡待命';
    const canCoexist = Boolean(vram?.canCoexistWriteImage || snap.colabStatus?.gpuMode === 'coexist');
    const activeLlmLabel = snap.activeModelLabel || 'Muse-1.5-30B (Q8)';
    const mediaCount = Number(snap.mediaCount || 0);
    const activeMood = window.NovelAmbientFx?.getMood?.() || 'aurora';
    const gStyle = window.NovelArtStyle?.getGlobalStyleConfig?.();
    const activeStyleId = gStyle?.presetId || 'zuki_real';
    const hasWebgl = window.NovelAmbientFx?.hasWebGL2?.() !== false;

    const moodButtons = [
      { id: 'aurora', label: '🌌 极光' },
      { id: 'cyber', label: '🔮 紫金' },
      { id: 'emerald', label: '💎 翡翠' },
    ]
      .map(
        (m) =>
          `<button type="button" class="hub-mood-pill${activeMood === m.id ? ' active' : ''}" data-hub-mood="${m.id}" aria-pressed="${String(activeMood === m.id)}">${m.label}</button>`,
      )
      .join('');

    const styleChips = [
      { id: 'zuki_real', label: '写实真人' },
      { id: 'portrait_25d', label: '2.5D 插画' },
      { id: 'game3d_asian', label: '3DCG 游戏' },
      { id: 'wai_anime', label: '日系二次元' },
    ]
      .map(
        (s) =>
          `<button type="button" class="hub-style-chip${activeStyleId === s.id ? ' active' : ''}" data-hub-style="${s.id}">${s.label}</button>`,
      )
      .join('');

    const residentHtml = residentModels.length
      ? residentModels
          .map((m) => `<span class="hub-chip is-live">● ${escapeHtml(m)}</span>`)
          .join('')
      : `<span class="hub-chip">待机 · 零显存占用</span>`;

    root.innerHTML = `
      <div class="hub-container">
        <section class="hub-hero">
          <div class="hub-status-pill${isRunning ? ' is-online' : ''}">
            <span class="hub-pulse-dot"></span>
            <span>${escapeHtml(gpuTitle)}</span>
            <span class="hub-status-sep">·</span>
            <span>${canCoexist ? '⚡ 双模并发常驻' : isRunning ? '在线运行中' : '等待唤醒'}</span>
          </div>

          <h1 class="hub-hero-title">
            <span class="hub-title-gradient">墨境工坊</span>
            <span class="hub-title-os">OS</span>
          </h1>

          <p class="hub-hero-sub">
            多模态 AI 创作引擎 · <strong>128K 长上下文小说</strong> × <strong>MOSS-Image BF16 锁脸</strong> × <strong>MiniMax-H3 音画同步电影</strong>
          </p>

          <div class="hub-hero-actions">
            <button type="button" class="btn btn-primary hero-cta-btn" data-hub-go="novel">
              ✦ 进入沉浸写作台
            </button>
            <button type="button" class="btn btn-secondary hero-cta-glass" data-hub-go="local-image">
              🎨 多模态生图工坊
            </button>
            <button type="button" class="btn btn-secondary hero-cta-glass" id="hubOpenCmdBtn">
              ⌘K 快捷指令
            </button>
          </div>

          <div class="hub-demo-strip">
            <div class="hub-mood-group" role="group" aria-label="リアルタイムシェーダー配色切替">
              <span class="hub-strip-lbl">${hasWebgl ? 'WebGL2 着色器' : '氛围配色'}</span>
              ${moodButtons}
            </div>
            <button type="button" id="hubSafeModeBtn" class="hub-safe-pill${safe ? ' active' : ''}" aria-pressed="${String(safe)}" title="面试演示专用：仅在画面上脱敏遮挡私人书名与图片，绝不改动真实文件">
              🛡️ ${safe ? '演示脱敏：已开' : '演示脱敏'}
            </button>
            <button type="button" id="hubLangBtn" class="hub-safe-pill" title="言語切替 / 切换界面语言">
              🌐 日本語 / 中文
            </button>
          </div>
        </section>

        <section class="hub-bento-grid" aria-label="ワークスペース総覧">
          <!-- 1. 长篇创作引擎（7列宽） -->
          <article class="bento-card bento-span-7 bento-novel" data-tilt-3d>
            <div class="bento-glow"></div>
            <div class="bento-head">
              <span class="bento-eyebrow">LITERARY ENGINE · 128K / 256K</span>
              <span class="bento-badge">✍️ 沉浸写作</span>
            </div>
            <h2 class="bento-title">${escapeHtml(displayBookTitle)}</h2>
            <p class="bento-desc">
              支持多章完整原文记忆注入、精简防冲突提示词守卫、实时规则体检与一键划词重写，写完即刻免切卡提炼分镜。
            </p>
            <div class="bento-metrics">
              <div class="bento-metric">
                <span class="bento-metric-val">${formatNumber(totalWords)}</span>
                <span class="bento-metric-lbl">总创作字数</span>
              </div>
              <div class="bento-metric">
                <span class="bento-metric-val">${chaptersCount}</span>
                <span class="bento-metric-lbl">已建章节</span>
              </div>
              <div class="bento-metric">
                <span class="bento-metric-val is-sm">${escapeHtml(activeLlmLabel)}</span>
                <span class="bento-metric-lbl">当前主力模型</span>
              </div>
            </div>
            <div class="bento-chips">
              <span class="hub-chip">${escapeHtml(displayGenre)}</span>
              <span class="hub-chip">多章原文记忆</span>
              <span class="hub-chip">防抢跑节奏守卫</span>
            </div>
            <div class="bento-footer">
              <button type="button" class="btn btn-primary btn-sm bento-action-btn" data-hub-go="novel">继续创作 →</button>
              <button type="button" class="btn btn-secondary btn-xs" id="hubOpenScenesBtn">🎬 本章画面</button>
            </div>
          </article>

          <!-- 2. 96GB 显存遥测仪表环（5列） -->
          <article class="bento-card bento-span-5 bento-vram" data-tilt-3d>
            <div class="bento-glow"></div>
            <div class="bento-head">
              <span class="bento-eyebrow">VRAM TELEMETRY · LIVE</span>
              <span class="bento-badge${isRunning ? ' is-live' : ''}">⚡ 显存调度</span>
            </div>
            <div class="vram-gauge-row">
              <div class="vram-ring-wrap">
                <svg class="vram-ring-svg" viewBox="0 0 112 112" aria-hidden="true">
                  <defs>
                    <linearGradient id="nsVramRingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                      <stop offset="0%" stop-color="#818cf8" />
                      <stop offset="50%" stop-color="#2dd4bf" />
                      <stop offset="100%" stop-color="#fbbf24" />
                    </linearGradient>
                  </defs>
                  <circle class="vram-ring-track" cx="56" cy="56" r="${r}" />
                  <circle
                    class="vram-ring-fill"
                    cx="56" cy="56" r="${r}"
                    stroke-dasharray="${circ.toFixed(1)}"
                    stroke-dashoffset="${dashOffset.toFixed(1)}"
                  />
                </svg>
                <div class="vram-ring-center">
                  <span class="vram-ring-val">${Math.round(usedGb)}<small>G</small></span>
                  <span class="vram-ring-sub">/ ${Math.round(totalGb)}G</span>
                </div>
              </div>
              <div class="vram-telemetry-meta">
                <div class="vram-meta-line"><span>剩余显存</span><strong>${Math.round(freeGb)} GB</strong></div>
                <div class="vram-meta-line"><span>RAM 页缓存</span><strong>${vram?.systemRamGb || 177} GB</strong></div>
                <div class="vram-meta-line"><span>并发模式</span><strong>${canCoexist ? '边写边画' : '单模独占'}</strong></div>
              </div>
            </div>
            <div class="bento-chips">
              ${residentHtml}
            </div>
            <div class="bento-footer">
              <button type="button" class="btn btn-secondary btn-sm bento-action-btn" id="hubOpenColabBtn">打开显卡控制台 →</button>
            </div>
          </article>

          <!-- 3. 多模态生图工坊（6列） -->
          <article class="bento-card bento-span-6 bento-image" data-tilt-3d>
            <div class="bento-glow"></div>
            <div class="bento-head">
              <span class="bento-eyebrow">MOSS-IMAGE BF16 · SNAPREF V4</span>
              <span class="bento-badge">🎨 视觉工坊</span>
            </div>
            <h2 class="bento-title-sm">全局统一画风 · 多图锁脸</h2>
            <p class="bento-desc">
              单源全局画风总开关贯穿全站，自动匹配 LoRA 权重与排除欧美/异类特征；支持 1～4 张参考图显式图序映射与中文自动扩写直出。
            </p>
            <div class="hub-quick-styles">
              <span class="hub-strip-lbl">一键切换全局画风：</span>
              ${styleChips}
            </div>
            <div class="bento-footer">
              <button type="button" class="btn btn-secondary btn-sm bento-action-btn" data-hub-go="local-image">进入生图工坊 →</button>
            </div>
          </article>

          <!-- 4. 音画电影视频实验室（6列） -->
          <article class="bento-card bento-span-6 bento-video" data-tilt-3d>
            <div class="bento-glow"></div>
            <div class="bento-head">
              <span class="bento-eyebrow">MINIMAX-H3 · 24FPS AV</span>
              <span class="bento-badge">🎬 电影引擎</span>
            </div>
            <h2 class="bento-title-sm">音画同出 · 先图后视频自动串联</h2>
            <p class="bento-desc">
              搭载 MiniMax-H3 Singularity V3（8 步 BF16）与 LTX-2.5 双引擎，原生同步环境音与动作拟音，支持本章画面一键队列直出与中文四段脚本兜底。
            </p>
            <div class="bento-chips">
              <span class="hub-chip">MiniMax-H3 BF16</span>
              <span class="hub-chip">LTX-2.5 极速</span>
              <span class="hub-chip">24fps 音画同步</span>
            </div>
            <div class="bento-footer">
              <button type="button" class="btn btn-secondary btn-sm bento-action-btn" data-hub-go="local-video">进入视频实验室 →</button>
            </div>
          </article>

          <!-- 5. 互动叙事 RPG 剧场（6列） -->
          <article class="bento-card bento-span-6 bento-rpg" data-tilt-3d>
            <div class="bento-glow"></div>
            <div class="bento-head">
              <span class="bento-eyebrow">INTERACTIVE NARRATIVE</span>
              <span class="bento-badge">🎮 RPG 剧场</span>
            </div>
            <h2 class="bento-title-sm">分支剧情 · 实时状态栏与角色卡</h2>
            <p class="bento-desc">
              支持导入社区角色卡与小说一键开局，实时追踪角色关系、心境数值与自由输入分支抉择。
            </p>
            <div class="bento-footer">
              <button type="button" class="btn btn-secondary btn-sm bento-action-btn" data-hub-go="rpg">进入互动剧场 →</button>
            </div>
          </article>

          <!-- 6. 媒体资产库（6列） -->
          <article class="bento-card bento-span-6 bento-lib" data-tilt-3d>
            <div class="bento-glow"></div>
            <div class="bento-head">
              <span class="bento-eyebrow">ASSET ARCHIVE · LOCAL DISK</span>
              <span class="bento-badge">📚 资产库</span>
            </div>
            <h2 class="bento-title-sm">统一管理图 / 视资产与全屏灯箱</h2>
            <p class="bento-desc">
              ${mediaCount > 0 ? `当前已索引 <strong>${mediaCount}</strong> 项创作资产；` : ''}支持高速缩略图加载、一键送去图生图 / 图生视频、透明通道抠图与批量整理。
            </p>
            <div class="bento-footer">
              <button type="button" class="btn btn-secondary btn-sm bento-action-btn" data-hub-go="library">打开媒体资料库 →</button>
            </div>
          </article>
        </section>
      </div>
    `;

    root.querySelectorAll('[data-hub-go]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activateModule(btn.dataset.hubGo);
      });
    });
    root.querySelector('#hubOpenCmdBtn')?.addEventListener('click', openCommandPalette);
    root.querySelector('#hubOpenColabBtn')?.addEventListener('click', () => {
      document.getElementById('openColabBtn')?.click();
    });
    root.querySelector('#hubOpenScenesBtn')?.addEventListener('click', () => {
      activateModule('novel');
      setTimeout(() => {
        document.getElementById('chapterMediaPromptsBtn')?.click();
      }, 120);
    });
    root.querySelector('#hubSafeModeBtn')?.addEventListener('click', () => {
      setSafeMode(!isSafeMode());
    });
    root.querySelector('#hubLangBtn')?.addEventListener('click', () => {
      window.NovelI18n?.toggle?.();
    });
    root.querySelectorAll('[data-hub-mood]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mood = btn.dataset.hubMood;
        window.NovelAmbientFx?.setMood?.(mood);
        renderHub();
      });
    });
    root.querySelectorAll('[data-hub-style]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sid = btn.dataset.hubStyle;
        const cfg = window.NovelArtStyle?.setGlobalStyleConfig?.(sid);
        if (cfg && typeof window.showToast === 'function') {
          window.showToast(`🎨 全局画风已切换为「${cfg.label}」`, 'info');
        }
        renderHub();
      });
    });
  }

  function buildCommands() {
    const moodNow = window.NovelAmbientFx?.getMood?.() || 'aurora';
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    return [
      { group: '工作区导航', icon: '✦', label: '创作中枢（面试展示总览）', hint: 'Hub', run: () => activateModule('studio-hub') },
      { group: '工作区导航', icon: '✍️', label: '沉浸式小说写作台', hint: 'Writing', run: () => activateModule('novel') },
      { group: '工作区导航', icon: '🎨', label: '多模态生图工坊', hint: 'Image', run: () => activateModule('local-image') },
      { group: '工作区导航', icon: '🎬', label: '音画视频实验室', hint: 'Video', run: () => activateModule('local-video') },
      { group: '工作区导航', icon: '🎮', label: '互动叙事 RPG 剧场', hint: 'RPG', run: () => activateModule('rpg') },
      { group: '工作区导航', icon: '📚', label: '媒体资料库', hint: 'Library', run: () => activateModule('library') },
      { group: '快捷工具', icon: '🖼️', label: '打开「本章画面」画廊弹窗', hint: 'Scenes', run: () => { activateModule('novel'); setTimeout(() => document.getElementById('chapterMediaPromptsBtn')?.click(), 120); } },
      { group: '快捷工具', icon: '☁️', label: '打开云端显卡控制台', hint: 'Colab G4', run: () => document.getElementById('openColabBtn')?.click() },
      { group: '快捷工具', icon: '⚙', label: '打开模型设置', hint: 'Settings', run: () => document.getElementById('openSettingsBtn')?.click() },
      { group: '快捷工具', icon: '💬', label: '打开随身问答助手', hint: 'Assistant', run: () => document.getElementById('openBookAssistantBtn')?.click() },
      { group: '视觉与面试演示', icon: isLight ? '🌙' : '☀️', label: isLight ? '切换为暗色极光玻璃主题' : '切换为亮色珍珠玻璃主题', hint: 'Theme', run: () => document.getElementById('toggleThemeBtn')?.click() },
      { group: '视觉与面试演示', icon: '✨', label: '开关 WebGL2 液体玻璃与 3D 粒子特效', hint: 'FX', run: () => window.NovelAmbientFx?.toggle?.() },
      { group: '视觉与面试演示', icon: '🌌', label: `切换流体配色：深海极光${moodNow === 'aurora' ? ' ✓' : ''}`, hint: 'Shader', run: () => { window.NovelAmbientFx?.setMood?.('aurora'); renderHub(); } },
      { group: '视觉与面试演示', icon: '🔮', label: `切换流体配色：赛博紫金${moodNow === 'cyber' ? ' ✓' : ''}`, hint: 'Shader', run: () => { window.NovelAmbientFx?.setMood?.('cyber'); renderHub(); } },
      { group: '视觉与面试演示', icon: '💎', label: `切换流体配色：翡翠星云${moodNow === 'emerald' ? ' ✓' : ''}`, hint: 'Shader', run: () => { window.NovelAmbientFx?.setMood?.('emerald'); renderHub(); } },
      { group: '视觉与面试演示', icon: '🌐', label: '言語切替：日本語 ↔ 中文', hint: 'Lang', run: () => window.NovelI18n?.toggle?.() },
      { group: '视觉与面试演示', icon: '🛡️', label: isSafeMode() ? '关闭面试演示脱敏模式' : '开启面试演示脱敏模式（隐私保护）', hint: 'Safe Mode', run: () => setSafeMode(!isSafeMode()) },
      { group: '全局画风切换', icon: '📸', label: '全局画风 → 东亚写实电影真人', hint: 'Style', run: () => { const c = window.NovelArtStyle?.setGlobalStyleConfig?.('zuki_real'); renderHub(); if (c) window.showToast?.(`🎨 全局画风：${c.label}`, 'info'); } },
      { group: '全局画风切换', icon: '✨', label: '全局画风 → 东亚 2.5D 半厚涂插画', hint: 'Style', run: () => { const c = window.NovelArtStyle?.setGlobalStyleConfig?.('portrait_25d'); renderHub(); if (c) window.showToast?.(`🎨 全局画风：${c.label}`, 'info'); } },
      { group: '全局画风切换', icon: '🎮', label: '全局画风 → 东亚 3DCG 游戏风', hint: 'Style', run: () => { const c = window.NovelArtStyle?.setGlobalStyleConfig?.('game3d_asian'); renderHub(); if (c) window.showToast?.(`🎨 全局画风：${c.label}`, 'info'); } },
      { group: '全局画风切换', icon: '🎨', label: '全局画风 → 日系精致二次元动漫', hint: 'Style', run: () => { const c = window.NovelArtStyle?.setGlobalStyleConfig?.('wai_anime'); renderHub(); if (c) window.showToast?.(`🎨 全局画风：${c.label}`, 'info'); } },
    ];
  }

  function renderPaletteList() {
    const listEl = document.getElementById('cmdPaletteList');
    const inp = document.getElementById('cmdPaletteInput');
    if (!listEl) return;
    const q = String(inp?.value || '').trim().toLowerCase();
    const all = buildCommands();
    filteredCommands = q
      ? all.filter((c) => `${c.group} ${c.label} ${c.hint}`.toLowerCase().includes(q))
      : all;
    if (paletteActiveIdx >= filteredCommands.length) paletteActiveIdx = 0;
    if (filteredCommands.length === 0) {
      listEl.innerHTML = '<div class="cmd-palette-empty">未找到匹配指令</div>';
      return;
    }
    let lastGroup = '';
    const html = [];
    filteredCommands.forEach((c, idx) => {
      if (c.group !== lastGroup) {
        lastGroup = c.group;
        html.push(`<div class="cmd-group-label">${escapeHtml(c.group)}</div>`);
      }
      html.push(
        `<button type="button" class="cmd-item${idx === paletteActiveIdx ? ' active' : ''}" data-cmd-idx="${idx}">` +
          `<span class="cmd-item-ic">${c.icon}</span>` +
          `<span class="cmd-item-lb">${escapeHtml(c.label)}</span>` +
          `<span class="cmd-item-hint">${escapeHtml(c.hint)}</span>` +
        `</button>`,
      );
    });
    listEl.innerHTML = html.join('');
    listEl.querySelectorAll('.cmd-item').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.cmdIdx);
        const cmd = filteredCommands[idx];
        closeCommandPalette();
        cmd?.run?.();
      });
      btn.addEventListener('mouseenter', () => {
        paletteActiveIdx = Number(btn.dataset.cmdIdx);
        listEl.querySelectorAll('.cmd-item').forEach((b, i) => b.classList.toggle('active', i === paletteActiveIdx));
      });
    });
  }

  function openCommandPalette() {
    const modal = document.getElementById('cmdPaletteModal');
    const inp = document.getElementById('cmdPaletteInput');
    if (!modal) return;
    paletteOpen = true;
    paletteActiveIdx = 0;
    modal.classList.remove('hidden');
    if (inp) inp.value = '';
    renderPaletteList();
    setTimeout(() => inp?.focus(), 20);
  }

  function closeCommandPalette() {
    const modal = document.getElementById('cmdPaletteModal');
    if (!modal) return;
    paletteOpen = false;
    modal.classList.add('hidden');
  }

  function init() {
    if (inited) {
      renderHub();
      return;
    }
    inited = true;
    if (isSafeMode()) {
      document.body.classList.add('interview-safe-mode');
    }
    renderHub();

    document.getElementById('railBrandOrb')?.addEventListener('click', () => {
      activateModule('studio-hub');
    });
    document.getElementById('openCmdPaletteBtn')?.addEventListener('click', openCommandPalette);

    const modal = document.getElementById('cmdPaletteModal');
    const inp = document.getElementById('cmdPaletteInput');
    modal?.addEventListener('click', (ev) => {
      if (ev.target === modal) closeCommandPalette();
    });
    inp?.addEventListener('input', () => {
      paletteActiveIdx = 0;
      renderPaletteList();
    });
    inp?.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        paletteActiveIdx = (paletteActiveIdx + 1) % Math.max(1, filteredCommands.length);
        renderPaletteList();
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        paletteActiveIdx = (paletteActiveIdx - 1 + Math.max(1, filteredCommands.length)) % Math.max(1, filteredCommands.length);
        renderPaletteList();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        const cmd = filteredCommands[paletteActiveIdx];
        closeCommandPalette();
        cmd?.run?.();
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        closeCommandPalette();
      }
    });

    document.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        if (paletteOpen) closeCommandPalette();
        else openCommandPalette();
      } else if (ev.key === 'Escape' && paletteOpen) {
        closeCommandPalette();
      }
    });

    window.addEventListener('novel-studio:global-style-changed', () => renderHub());
    window.addEventListener('novel-studio:shader-mood-changed', () => renderHub());
    window.addEventListener('novel-studio:lang-changed', () => {
      renderHub();
      window.NovelI18n?.applyTree?.(document.getElementById('moduleStudioHub'));
    });
  }

  window.NovelSpatialStudio = {
    init,
    refreshHub: renderHub,
    openCommandPalette,
    closeCommandPalette,
    isSafeMode,
    setSafeMode,
  };
})();
