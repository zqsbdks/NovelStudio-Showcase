// 模块 4：整书含图 ZIP 一键备份/导入 & 每日自动增量快照管理弹窗
(function () {
  async function openBackupModal({ getCurrentBook, onBookImported, showToast, openHelperModal, closeHelperModal }) {
    const book = typeof getCurrentBook === 'function' ? getCurrentBook() : null;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'display:flex;flex-direction:column;gap:12px;';

    const statusBox = document.createElement('div');
    statusBox.style.cssText =
      'padding:10px 12px;border-radius:10px;background:var(--bg-surface);border:1px solid var(--border);color:var(--text-main);font-size:12.5px;line-height:1.6;';
    statusBox.textContent = '⏳ 正在加载本地自动备份快照列表...';
    wrap.appendChild(statusBox);

    const actionsCard = document.createElement('div');
    actionsCard.style.cssText =
      'padding:12px;border-radius:10px;background:rgba(99,102,241,0.08);border:1px solid rgba(99,102,241,0.28);display:flex;flex-direction:column;gap:10px;';

    const exportTitle = document.createElement('div');
    exportTitle.style.cssText = 'font-weight:700;font-size:13px;';
    exportTitle.textContent = '📦 整书连图一键打包（正文 + 人物卡 + 伏笔 + 全部定妆照与扩展图）';

    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;';

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'btn btn-primary btn-xs';
    exportBtn.textContent = book ? `⬇️ 导出《${book.title}》完整备份包 (.zip)` : '⬇️ 导出当前整书 (.zip)';
    exportBtn.disabled = !book;
    exportBtn.addEventListener('click', async () => {
      if (!book?.id) return;
      exportBtn.disabled = true;
      const origTxt = exportBtn.textContent;
      exportBtn.textContent = '⏳ 正在打包下载...';
      showToast('📦 正在打包整书正文与全部定妆照，请稍候...', 'info');
      try {
        const res = await fetch(`/api/books/${encodeURIComponent(book.id)}/backup-zip`);
        if (!res.ok) {
          let errMsg = `HTTP ${res.status}`;
          try {
            const errJson = await res.json();
            if (errJson?.error) errMsg = errJson.error;
          } catch {}
          throw new Error(errMsg);
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        const safeName = String(book.title || 'novel').replace(/[\\/:*?"<>|]/g, '_');
        a.download = `${safeName}_backup.zip`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
        showToast('✅ 整书备份包已开始下载', 'success');
      } catch (err) {
        showToast(`导出备份包失败：${err.message}`, 'error');
      } finally {
        exportBtn.disabled = false;
        exportBtn.textContent = origTxt;
      }
    });

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.zip,application/zip';
    fileInput.style.display = 'none';

    const importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'btn btn-secondary btn-xs';
    importBtn.textContent = '📥 导入整书备份包 (.zip)';
    importBtn.addEventListener('click', () => fileInput.click());

    fileInput.addEventListener('change', async () => {
      const f = fileInput.files?.[0];
      if (!f) return;
      importBtn.disabled = true;
      importBtn.textContent = '⏳ 正在导入恢复...';
      try {
        const res = await fetch('/api/books/import-backup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: f,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
        showToast(
          `✅ 备份导入成功：《${data.imported.title}》（${data.imported.chapters} 章，${data.imported.portraits} 张人物图）`,
          'success',
        );
        closeHelperModal();
        if (typeof onBookImported === 'function') await onBookImported(data.imported.id);
      } catch (err) {
        showToast(`导入备份失败：${err.message}`, 'error');
      } finally {
        importBtn.disabled = false;
        importBtn.textContent = '📥 导入整书备份包 (.zip)';
        fileInput.value = '';
      }
    });

    const dailyBtn = document.createElement('button');
    dailyBtn.type = 'button';
    dailyBtn.className = 'btn btn-ghost btn-xs';
    dailyBtn.textContent = '⚡ 立即执行今日自动快照';
    dailyBtn.addEventListener('click', async () => {
      dailyBtn.disabled = true;
      try {
        const res = await fetch('/api/backup/run-daily', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        renderStatus(data);
        showToast('✅ 今日自动增量快照已更新（自动滚存保留最近 7 天）', 'success');
      } catch (err) {
        showToast(`快照失败：${err.message}`, 'error');
      } finally {
        dailyBtn.disabled = false;
      }
    });

    btnRow.append(exportBtn, importBtn, dailyBtn, fileInput);
    actionsCard.append(exportTitle, btnRow);
    wrap.appendChild(actionsCard);

    const escHtml = (s) =>
      String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    const renderStatus = (data) => {
      const list = Array.isArray(data?.autoBackups) ? data.autoBackups : [];
      const dirTxt = escHtml(data?.backupDir || 'F:\\NovelStudio\\data\\backup');
      if (list.length === 0) {
        statusBox.innerHTML = `<strong>🛡️ 每日自动静默快照（保留最近 7 天）</strong><br/>目录：<code>${dirTxt}</code><br/>暂未生成今日快照，点击下方按钮可立即触发。`;
        return;
      }
      statusBox.innerHTML =
        `<strong>🛡️ 每日自动静默快照（共保留最近 ${list.length}/7 天）</strong><br/>` +
        `<span style="opacity:0.78">目录：<code>${dirTxt}</code></span><div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;">` +
        list.map((b) => `<span style="padding:2px 8px;border-radius:999px;background:rgba(16,185,129,0.16);color:var(--success);font-size:11.5px;font-weight:600;">✅ ${escHtml(b.date)}</span>`).join('') +
        '</div>';
    };

    openHelperModal('📦 整书备份与每日自动快照', wrap, [
      { label: '关闭', className: 'btn-secondary', onClick: closeHelperModal },
    ]);

    try {
      const r = await fetch('/api/backup/status');
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      renderStatus(data);
    } catch {
      statusBox.textContent = '⚠️ 无法获取自动备份状态';
    }
  }

  window.NovelBookBackupUI = { openBackupModal };
})();
