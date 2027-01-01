// 模块 7：全屏沉浸式阅读模式（支持手机/PC 100% 满屏阅读 + 点击屏幕隐藏工具栏 + 左右滑屏翻章 + 护眼主题/字号/行距 + 章末大按钮）
(function () {
  const PREFS_KEY = 'ns_reader_prefs_v1';
  const DEFAULT_PREFS = { fontSize: 18, lineHeight: 1.9, theme: 'dark' };

  let isActive = false;
  let initialized = false;
  let chromeHidden = false;
  let settingsOpen = false;
  let prefs = { ...DEFAULT_PREFS };
  let viewObserver = null;
  let toastTimer = null;

  let hooks = {
    getBook: () => null,
    getChapter: () => null,
    selectChapter: null,
    ensureReadingMode: null,
    renderReadingView: null,
    onExit: null,
  };

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const fs = Number(parsed.fontSize);
          const lh = Number(parsed.lineHeight);
          const th = String(parsed.theme || 'dark');
          prefs = {
            fontSize: Number.isFinite(fs) ? Math.min(28, Math.max(14, fs)) : DEFAULT_PREFS.fontSize,
            lineHeight: Number.isFinite(lh) ? Math.min(2.4, Math.max(1.5, lh)) : DEFAULT_PREFS.lineHeight,
            theme: ['dark', 'sepia', 'green', 'light'].includes(th) ? th : DEFAULT_PREFS.theme,
          };
        }
      }
    } catch {}
  }

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch {}
  }

  function applyPrefs() {
    const wrap = document.getElementById('chapterReadingWrap');
    if (wrap) {
      wrap.setAttribute('data-rtheme', prefs.theme);
      wrap.style.setProperty('--reader-font-size', `${prefs.fontSize}px`);
      wrap.style.setProperty('--reader-line-height', String(prefs.lineHeight));
    }
    document.documentElement.style.setProperty('--reader-font-size', `${prefs.fontSize}px`);
    document.documentElement.style.setProperty('--reader-line-height', String(prefs.lineHeight));

    const fsVal = document.getElementById('fsFontSizeVal');
    if (fsVal) fsVal.textContent = `${prefs.fontSize}px`;
    const headerVal = document.getElementById('readingFontSizeLbl');
    if (headerVal) headerVal.textContent = `${prefs.fontSize}px`;

    document.querySelectorAll('#fsLineHeightGroup .fs-chip-btn').forEach((btn) => {
      const val = Number(btn.getAttribute('data-lh'));
      btn.classList.toggle('active', Math.abs(val - prefs.lineHeight) < 0.05);
    });
    document.querySelectorAll('#fsThemeGroup .fs-theme-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-rtheme') === prefs.theme);
    });
  }

  function setChromeHidden(hidden) {
    chromeHidden = Boolean(hidden);
    document.body.classList.toggle('reader-chrome-hidden', isActive && chromeHidden);
    if (chromeHidden) {
      setSettingsOpen(false);
    }
  }

  function setSettingsOpen(open) {
    settingsOpen = Boolean(open);
    const bar = document.getElementById('fsReaderSettingsBar');
    if (bar) bar.classList.toggle('hidden', !settingsOpen);
    const btn = document.getElementById('fsSettingsToggleBtn');
    if (btn) btn.classList.toggle('active', settingsOpen);
  }

  function showReaderHint(text) {
    const wrap = document.getElementById('chapterReadingWrap');
    if (!wrap) return;
    let toast = wrap.querySelector('.fs-reader-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'fs-reader-toast';
      wrap.appendChild(toast);
    }
    toast.textContent = text;
    toast.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.classList.remove('show');
    }, 1400);
  }

  function getSortedChapters() {
    const book = hooks.getBook?.();
    if (!book || !Array.isArray(book.chapters)) return [];
    return [...book.chapters].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }

  function updateScrollProgress() {
    const shell = document.getElementById('readingStageShell');
    const pctEl = document.getElementById('fsReadProgressPct');
    const barEl = document.getElementById('readingProgressBar');
    if (!shell) return;
    const maxScroll = Math.max(0, shell.scrollHeight - shell.clientHeight);
    const ratio = maxScroll > 0 ? Math.min(1, Math.max(0, shell.scrollTop / maxScroll)) : 1;
    const pct = Math.round(ratio * 100);
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (barEl && isActive) barEl.style.width = `${pct}%`;
  }

  function ensureChapterEndCards() {
    const view = document.getElementById('chapterReadingView');
    if (!view) return;
    const chapters = getSortedChapters();
    const cur = hooks.getChapter?.();
    if (!cur || chapters.length === 0) return;

    const idx = chapters.findIndex((c) => c.id === cur.id);
    const prevCh = idx > 0 ? chapters[idx - 1] : null;
    const nextCh = idx >= 0 && idx < chapters.length - 1 ? chapters[idx + 1] : null;

    let endNav = view.querySelector('.reader-end-nav');
    if (!endNav) {
      endNav = document.createElement('div');
      endNav.className = 'reader-end-nav';
      view.appendChild(endNav);
    }

    const esc = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const prevTitle = prevCh ? esc(prevCh.title || `第 ${idx} 章`) : '已是第一章';
    const nextTitle = nextCh ? esc(nextCh.title || `第 ${idx + 2} 章`) : '已是最新章';

    const sig = `${cur.id}|${prevCh?.id || ''}|${nextCh?.id || ''}`;
    if (endNav.dataset.sig === sig && endNav === view.lastElementChild) return;
    endNav.dataset.sig = sig;

    endNav.innerHTML = `
      <div class="reader-end-meta">本章完 · 第 ${idx + 1} / ${chapters.length} 章</div>
      <div class="reader-end-actions">
        <button type="button" class="reader-end-card is-prev" ${prevCh ? '' : 'disabled'}>
          <span class="reader-end-dir">◀ 上一章</span>
          <span class="reader-end-title">${prevTitle}</span>
        </button>
        <button type="button" class="reader-end-card is-next" ${nextCh ? '' : 'disabled'}>
          <span class="reader-end-dir">下一章 ▶</span>
          <span class="reader-end-title">${nextTitle}</span>
        </button>
      </div>
    `;

    endNav.querySelector('.is-prev')?.addEventListener('click', (e) => {
      e.stopPropagation();
      jumpByDelta(-1);
    });
    endNav.querySelector('.is-next')?.addEventListener('click', (e) => {
      e.stopPropagation();
      jumpByDelta(1);
    });

    if (endNav !== view.lastElementChild) {
      view.appendChild(endNav);
    }
  }

  function syncNavUI() {
    const chapters = getSortedChapters();
    const cur = hooks.getChapter?.();
    const idx = cur ? chapters.findIndex((c) => c.id === cur.id) : -1;

    const titleEl = document.getElementById('fsReadChapterTitle');
    if (titleEl) {
      const words = String(cur?.content || '').replace(/\s+/g, '').length;
      titleEl.textContent = cur ? `${cur.title || '未命名章节'} · ${words}字` : '';
    }

    const prevBtn = document.getElementById('fsPrevChapterBtn');
    const nextBtn = document.getElementById('fsNextChapterBtn');
    const sel = document.getElementById('fsChapterJumpSelect');
    const topFsBtn = document.getElementById('readingFullscreenBtn');
    const mobReadBtn = document.getElementById('mobileQuickReadBtn');

    if (prevBtn) prevBtn.disabled = idx <= 0;
    if (nextBtn) nextBtn.disabled = idx < 0 || idx >= chapters.length - 1;
    if (topFsBtn) {
      topFsBtn.textContent = isActive ? '✕ 退出全屏' : '⛶ 全屏阅读';
      topFsBtn.classList.toggle('btn-danger-ghost', isActive);
      topFsBtn.classList.toggle('btn-primary', !isActive);
    }
    if (mobReadBtn) {
      mobReadBtn.textContent = isActive ? '✕ 退出' : '📖 阅读';
    }

    if (sel) {
      sel.innerHTML = '';
      chapters.forEach((ch, i) => {
        const opt = document.createElement('option');
        opt.value = ch.id;
        opt.textContent = `第 ${i + 1}/${chapters.length} 章 · ${ch.title || '未命名章节'}`;
        if (cur && ch.id === cur.id) opt.selected = true;
        sel.appendChild(opt);
      });
    }

    applyPrefs();
    ensureChapterEndCards();
    updateScrollProgress();
  }

  function scrollReadingToTop() {
    const view = document.getElementById('chapterReadingView');
    const shell = document.getElementById('readingStageShell');
    if (view) view.scrollTop = 0;
    if (shell) shell.scrollTop = 0;
    if (window.innerWidth <= 900 && !isActive) {
      try {
        window.scrollTo({ top: 0, behavior: 'auto' });
      } catch {}
    }
    updateScrollProgress();
  }

  function jumpByDelta(delta) {
    const chapters = getSortedChapters();
    const cur = hooks.getChapter?.();
    if (!cur || chapters.length === 0) return;
    const idx = chapters.findIndex((c) => c.id === cur.id);
    const nextIdx = idx + delta;
    if (nextIdx < 0) {
      showReaderHint('已经是第一章了');
      return;
    }
    if (nextIdx >= chapters.length) {
      showReaderHint('已经是最新一章了');
      return;
    }
    const target = chapters[nextIdx];
    if (typeof hooks.selectChapter === 'function') {
      hooks.selectChapter(target.id);
      scrollReadingToTop();
      showReaderHint(target.title || `第 ${nextIdx + 1} 章`);
      setTimeout(() => {
        syncNavUI();
      }, 45);
    }
  }

  function enter() {
    if (typeof hooks.ensureReadingMode === 'function') {
      hooks.ensureReadingMode(true);
    }
    isActive = true;
    setChromeHidden(false);
    setSettingsOpen(false);
    document.body.classList.add('fullscreen-reading-mode');
    applyPrefs();
    syncNavUI();
    setTimeout(() => {
      if (typeof hooks.renderReadingView === 'function') hooks.renderReadingView();
      syncNavUI();
      scrollReadingToTop();
    }, 50);
  }

  function exit() {
    isActive = false;
    setChromeHidden(false);
    setSettingsOpen(false);
    document.body.classList.remove('fullscreen-reading-mode');
    document.body.classList.remove('reader-chrome-hidden');
    syncNavUI();
    if (typeof hooks.onExit === 'function') {
      hooks.onExit();
    } else {
      setTimeout(() => {
        if (typeof hooks.renderReadingView === 'function') hooks.renderReadingView();
      }, 30);
    }
  }

  function toggle() {
    if (isActive) exit();
    else enter();
  }

  function hasBlockingOverlayOpen() {
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return true;
    if (document.querySelector('.char-lightbox-overlay')) return true;
    if (document.querySelector('#readingIllusLightbox:not(.hidden)')) return true;
    if (document.querySelector('#readingCharPopover:not(.hidden)')) return true;
    if (document.querySelector('#bookAssistantDrawer:not(.hidden)')) return true;
    return false;
  }

  function bindTouchAndTapGestures() {
    const shell = document.getElementById('readingStageShell');
    if (!shell) return;

    // 滚动同步阅读进度
    shell.addEventListener('scroll', updateScrollProgress, { passive: true });

    // 点击正文中间区域：一键隐藏/呼出顶部和底部工具栏（像微信读书/起点读书）
    shell.addEventListener('click', (ev) => {
      if (!isActive) return;
      if (hasBlockingOverlayOpen()) return;
      const sel = window.getSelection?.();
      if (sel && String(sel).trim().length > 0) return;
      const target = ev.target;
      if (
        target.closest(
          'button, a, select, input, .reader-end-nav, .reading-char-chip, .reading-illus-card, img, .reading-mobile-cast-strip'
        )
      ) {
        return;
      }
      if (settingsOpen) {
        setSettingsOpen(false);
        return;
      }
      setChromeHidden(!chromeHidden);
    });

    // 手机横滑切章：左滑下一章，右滑上一章（严格横向阈值，绝不干扰竖滑阅读）
    let touchStartX = 0;
    let touchStartY = 0;
    let touchStartTime = 0;
    let trackingSwipe = false;

    shell.addEventListener(
      'touchstart',
      (ev) => {
        if (ev.touches.length !== 1) {
          trackingSwipe = false;
          return;
        }
        const t = ev.touches[0];
        touchStartX = t.clientX;
        touchStartY = t.clientY;
        touchStartTime = Date.now();
        trackingSwipe = true;
      },
      { passive: true }
    );

    shell.addEventListener(
      'touchend',
      (ev) => {
        if (!trackingSwipe) return;
        trackingSwipe = false;
        const wrap = document.getElementById('chapterReadingWrap');
        if (!wrap || wrap.classList.contains('hidden')) return;
        if (hasBlockingOverlayOpen()) return;
        const t = ev.changedTouches[0];
        if (!t) return;
        const dx = t.clientX - touchStartX;
        const dy = t.clientY - touchStartY;
        const dt = Date.now() - touchStartTime;
        if (dt > 550) return;
        if (Math.abs(dx) >= 72 && Math.abs(dx) > Math.abs(dy) * 1.8) {
          if (dx < 0) jumpByDelta(1);
          else jumpByDelta(-1);
        }
      },
      { passive: true }
    );
  }

  function bindSettingsControls() {
    document.getElementById('fsSettingsToggleBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      setSettingsOpen(!settingsOpen);
    });
    document.getElementById('fsTopExitBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      exit();
    });
    document.getElementById('fsFontDecBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      prefs.fontSize = Math.max(14, prefs.fontSize - 1);
      savePrefs();
      applyPrefs();
    });
    document.getElementById('fsFontIncBtn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      prefs.fontSize = Math.min(28, prefs.fontSize + 1);
      savePrefs();
      applyPrefs();
    });
    document.querySelectorAll('#fsLineHeightGroup .fs-chip-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const val = Number(btn.getAttribute('data-lh'));
        if (Number.isFinite(val)) {
          prefs.lineHeight = val;
          savePrefs();
          applyPrefs();
        }
      });
    });
    document.querySelectorAll('#fsThemeGroup .fs-theme-btn').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const th = btn.getAttribute('data-rtheme');
        if (th) {
          prefs.theme = th;
          savePrefs();
          applyPrefs();
        }
      });
    });
  }

  function observeReadingView() {
    const view = document.getElementById('chapterReadingView');
    if (!view || viewObserver) return;
    viewObserver = new MutationObserver(() => {
      if (!view.querySelector('.reader-end-nav') || view.lastElementChild !== view.querySelector('.reader-end-nav')) {
        ensureChapterEndCards();
      }
    });
    viewObserver.observe(view, { childList: true });
  }

  function init(opts = {}) {
    hooks = { ...hooks, ...opts };
    if (initialized) return;
    initialized = true;

    loadPrefs();
    applyPrefs();

    document.getElementById('enterFullscreenReadBtn')?.addEventListener('click', () => enter());
    document.getElementById('readingFullscreenBtn')?.addEventListener('click', () => toggle());
    document.getElementById('mobileQuickReadBtn')?.addEventListener('click', () => toggle());
    document.getElementById('fsExitBtn')?.addEventListener('click', () => exit());
    document.getElementById('fsPrevChapterBtn')?.addEventListener('click', () => jumpByDelta(-1));
    document.getElementById('fsNextChapterBtn')?.addEventListener('click', () => jumpByDelta(1));
    document.getElementById('fsChapterJumpSelect')?.addEventListener('change', (e) => {
      const targetId = String(e.target.value || '');
      if (targetId && typeof hooks.selectChapter === 'function') {
        hooks.selectChapter(targetId);
        scrollReadingToTop();
        setTimeout(() => {
          syncNavUI();
        }, 45);
      }
    });

    bindSettingsControls();
    bindTouchAndTapGestures();
    observeReadingView();

    document.addEventListener('keydown', (ev) => {
      if (!isActive) return;
      if (hasBlockingOverlayOpen()) return;
      const tag = (document.activeElement?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        exit();
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        jumpByDelta(-1);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        jumpByDelta(1);
      }
    });
  }

  window.NovelFullscreenReader = {
    init,
    enter,
    exit,
    toggle,
    syncNavUI,
    isActive: () => isActive,
  };
})();
