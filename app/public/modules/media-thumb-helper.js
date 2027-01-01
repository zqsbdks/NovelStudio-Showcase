// 模块 2：手机 4G/5G 省流缩略图辅助（电脑本地/局域网直接加载无损高清原图；手机/外网隧道走 720px+ 高清 WebP 缩略图）
(function () {
  function isDesktopLocal() {
    try {
      if (window.innerWidth <= 900) return false;
      const h = String(window.location.hostname || '').toLowerCase();
      return (
        h === '127.0.0.1' ||
        h === 'localhost' ||
        h.startsWith('192.168.') ||
        h.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
      );
    } catch {
      return false;
    }
  }

  function toFullUrl(src) {
    const s = String(src || '').trim();
    if (!s || !s.startsWith('/media/')) return s;
    try {
      const u = new URL(s, window.location.origin);
      u.searchParams.delete('thumb');
      u.searchParams.delete('w');
      return `${u.pathname}${u.search}`;
    } catch {
      return s.replace(/([?&])thumb=1(&w=\d+)?/g, '').replace(/[?&]$/, '');
    }
  }

  function toThumbUrl(src, width = 720) {
    const s = String(src || '').trim();
    if (!s) return '';
    if (!s.startsWith('/media/')) return s;
    if (isDesktopLocal()) return toFullUrl(s);
    if (s.includes('thumb=1')) return s;
    const sep = s.includes('?') ? '&' : '?';
    return `${s}${sep}thumb=1&w=${Math.max(720, Math.round(Number(width) || 720))}`;
  }

  window.NovelMediaThumb = {
    toThumbUrl,
    toFullUrl,
  };
})();
