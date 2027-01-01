// 模块 6：人物立绘槽位历史版本记录与一键换回（每次 AI 重画/修图/上传自动保留历史版本）
(function () {
  const MAX_VERSIONS_PER_SLOT = 12;

  function normalizeImgSrc(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (s.startsWith('data:') || s.startsWith('/media/') || s.startsWith('http://') || s.startsWith('https://')) {
      return s;
    }
    return `data:image/jpeg;base64,${s}`;
  }

  function ensureHistoryArray(char, slotKey) {
    if (!char || !slotKey) return [];
    if (!char.refSlotHistory || typeof char.refSlotHistory !== 'object') {
      char.refSlotHistory = {};
    }
    if (!Array.isArray(char.refSlotHistory[slotKey])) {
      char.refSlotHistory[slotKey] = [];
    }
    return char.refSlotHistory[slotKey];
  }

  function recordSlotVersion(char, slotKey, newVal, note = 'AI生成') {
    if (!char || !slotKey) return;
    const list = ensureHistoryArray(char, slotKey);
    const oldVal = String(char.refSlots?.[slotKey] || '').trim();
    const nextVal = String(newVal || '').trim();

    if (oldVal && !list.some((x) => x && x.url === oldVal)) {
      list.unshift({
        url: oldVal,
        createdAt: Date.now() - 1000,
        note: '之前版本',
      });
    }
    if (nextVal) {
      const idx = list.findIndex((x) => x && x.url === nextVal);
      if (idx >= 0) list.splice(idx, 1);
      list.unshift({
        url: nextVal,
        createdAt: Date.now(),
        note: note || 'AI生成',
      });
    }
    if (list.length > MAX_VERSIONS_PER_SLOT) {
      list.length = MAX_VERSIONS_PER_SLOT;
    }
  }

  function getSlotHistory(char, slotKey) {
    if (!char || !slotKey) return [];
    const rawList = Array.isArray(char.refSlotHistory?.[slotKey]) ? char.refSlotHistory[slotKey] : [];
    const cur = String(char.refSlots?.[slotKey] || '').trim();
    const out = [];
    const seen = new Set();
    if (cur) {
      const existingCur = rawList.find((x) => x && x.url === cur);
      out.push(
        existingCur || {
          url: cur,
          createdAt: Date.now(),
          note: '当前版本',
        },
      );
      seen.add(cur);
    }
    for (const item of rawList) {
      if (!item || !item.url || seen.has(item.url)) continue;
      seen.add(item.url);
      out.push(item);
    }
    return out;
  }

  function formatTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      const mm = String(d.getMonth() + 1).padStart(2, '0');
      const dd = String(d.getDate()).padStart(2, '0');
      const hh = String(d.getHours()).padStart(2, '0');
      const mi = String(d.getMinutes()).padStart(2, '0');
      return `${mm}-${dd} ${hh}:${mi}`;
    } catch {
      return '';
    }
  }

  function openHistoryModal({
    char,
    slotKey,
    slotLabel,
    onRestore,
    onDeleteEntry,
    openHelperModal,
    closeHelperModal,
    showToast,
  }) {
    if (!char || !slotKey) return;
    const renderBody = () => {
      const items = getSlotHistory(char, slotKey);
      const curUrl = String(char.refSlots?.[slotKey] || '').trim();
      const wrap = document.createElement('div');
      wrap.style.display = 'flex';
      wrap.style.flexDirection = 'column';
      wrap.style.gap = '12px';

      const tip = document.createElement('div');
      tip.className = 'pane-hint';
      tip.textContent = `共保留最近 ${items.length} 个历史版本（每次重画/修图/上传都会自动存底，随时可一键换回任意旧版）：`;
      wrap.appendChild(tip);

      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'pane-hint';
        empty.style.padding = '20px';
        empty.style.textAlign = 'center';
        empty.textContent = '暂无历史版本记录。以后重画或上传新图时会自动保留旧图在这里。';
        wrap.appendChild(empty);
        return wrap;
      }

      const grid = document.createElement('div');
      grid.style.display = 'grid';
      grid.style.gridTemplateColumns = 'repeat(auto-fill, minmax(150px, 1fr))';
      grid.style.gap = '12px';

      items.forEach((entry, idx) => {
        const isCurrent = entry.url === curUrl;
        const histNum = curUrl ? idx : idx + 1;
        const card = document.createElement('div');
        card.style.cssText = `border:2px solid ${isCurrent ? 'var(--success, #22c55e)' : 'var(--border)'};border-radius:10px;overflow:hidden;background:var(--bg-surface);display:flex;flex-direction:column;`;

        const imgWrap = document.createElement('div');
        imgWrap.style.cssText = 'position:relative;aspect-ratio:3/4;background:var(--bg-input);cursor:zoom-in;overflow:hidden;';
        const fullSrc = normalizeImgSrc(entry.url);
        const thumbSrc = window.NovelMediaThumb ? window.NovelMediaThumb.toThumbUrl(fullSrc, 360) : fullSrc;
        const img = document.createElement('img');
        img.src = thumbSrc;
        img.loading = 'lazy';
        img.style.cssText = 'width:100%;height:100%;object-fit:cover;display:block;';
        imgWrap.appendChild(img);
        imgWrap.addEventListener('click', () => {
          document.getElementById('slotHistoryLightbox')?.remove();
          const ov = document.createElement('div');
          ov.id = 'slotHistoryLightbox';
          ov.className = 'char-lightbox-overlay';
          ov.style.zIndex = '12000';
          const topBar = document.createElement('div');
          topBar.className = 'char-lightbox-top';
          const title = document.createElement('span');
          title.textContent = `${char.name || '人物'} · ${slotLabel || slotKey}（${entry.note || '历史版本'}）`;
          topBar.appendChild(title);
          const closeBtn = document.createElement('button');
          closeBtn.type = 'button';
          closeBtn.className = 'char-lightbox-close';
          closeBtn.setAttribute('aria-label', '关闭');
          closeBtn.textContent = '✕';
          const onEsc = (ev) => {
            if (ev.key === 'Escape') {
              ev.preventDefault();
              closeOv();
            }
          };
          const closeOv = () => {
            document.removeEventListener('keydown', onEsc);
            ov.remove();
          };
          closeBtn.addEventListener('click', closeOv);
          document.addEventListener('keydown', onEsc);
          const fullImg = document.createElement('img');
          fullImg.className = 'char-lightbox-img';
          fullImg.src = fullSrc;
          ov.addEventListener('click', (ev) => {
            if (ev.target === ov) closeOv();
          });
          ov.append(topBar, closeBtn, fullImg);
          document.body.appendChild(ov);
        });

        const badge = document.createElement('span');
        badge.style.cssText = `position:absolute;top:6px;left:6px;font-size:11px;font-weight:600;padding:2px 6px;border-radius:6px;background:${isCurrent ? 'rgba(34,197,94,0.92)' : 'rgba(15,23,42,0.82)'};color:#fff;`;
        badge.textContent = isCurrent ? '✅ 当前使用' : `历史 #${histNum}`;
        imgWrap.appendChild(badge);
        card.appendChild(imgWrap);

        const meta = document.createElement('div');
        meta.style.cssText = 'padding:8px;display:flex;flex-direction:column;gap:6px;';
        const sub = document.createElement('div');
        sub.style.cssText = 'font-size:11px;color:var(--text-muted);display:flex;justify-content:space-between;gap:4px;';
        const noteSpan = document.createElement('span');
        noteSpan.textContent = entry.note || '历史版本';
        const timeSpan = document.createElement('span');
        timeSpan.textContent = formatTime(entry.createdAt);
        sub.append(noteSpan, timeSpan);
        meta.appendChild(sub);

        const row = document.createElement('div');
        row.style.cssText = 'display:flex;gap:6px;';
        if (!isCurrent) {
          const useBtn = document.createElement('button');
          useBtn.type = 'button';
          useBtn.className = 'btn btn-primary btn-xs';
          useBtn.style.flex = '1';
          useBtn.textContent = '↩️ 换回这张';
          useBtn.addEventListener('click', async () => {
            useBtn.disabled = true;
            try {
              if (typeof onRestore === 'function') {
                await onRestore(entry.url);
              }
              if (typeof closeHelperModal === 'function') closeHelperModal();
              if (typeof showToast === 'function') showToast(`✅ 已换回该历史版本！`, 'success');
            } catch (err) {
              if (typeof showToast === 'function') showToast(`换回失败：${err?.message || err}`, 'error');
            } finally {
              useBtn.disabled = false;
            }
          });
          row.appendChild(useBtn);

          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'btn btn-ghost btn-xs';
          delBtn.title = '从历史记录移除';
          delBtn.textContent = '🗑';
          delBtn.addEventListener('click', async () => {
            delBtn.disabled = true;
            try {
              if (typeof onDeleteEntry === 'function') {
                await onDeleteEntry(entry.url);
              }
              openHelperModal(`🕒 历史图片版本 · ${char.name || '人物'}（${slotLabel || slotKey}）`, renderBody(), [
                { label: '关闭', className: 'btn-secondary', onClick: closeHelperModal },
              ]);
            } catch (err) {
              if (typeof showToast === 'function') showToast(`移除历史失败：${err?.message || err}`, 'error');
              delBtn.disabled = false;
            }
          });
          row.appendChild(delBtn);
        } else {
          const curLbl = document.createElement('div');
          curLbl.style.cssText = 'font-size:11.5px;color:var(--success);text-align:center;width:100%;padding:3px 0;font-weight:600;';
          curLbl.textContent = '正在使用中';
          row.appendChild(curLbl);
        }
        meta.appendChild(row);
        card.appendChild(meta);
        grid.appendChild(card);
      });

      wrap.appendChild(grid);
      return wrap;
    };

    openHelperModal(`🕒 历史图片版本 · ${char.name || '人物'}（${slotLabel || slotKey}）`, renderBody(), [
      { label: '关闭', className: 'btn-secondary', onClick: closeHelperModal },
    ]);
  }

  window.NovelSlotHistory = {
    recordSlotVersion,
    getSlotHistory,
    openHistoryModal,
  };
})();
