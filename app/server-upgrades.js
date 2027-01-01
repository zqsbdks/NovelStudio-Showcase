import fs from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn } from 'node:child_process';

function runPython(code, args = [], timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const proc = spawn('python', ['-c', code, ...args], {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      reject(new Error('Python helper timed out'));
    }, timeoutMs);
    proc.stdout.on('data', (d) => { out += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { err += d.toString('utf8'); });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    proc.on('close', (exitCode) => {
      clearTimeout(timer);
      if (exitCode === 0) resolve(out.trim());
      else reject(new Error(err.trim() || `Python exited with code ${exitCode}`));
    });
  });
}

// ===== 1. Mobile 4G/5G WebP Thumbnail Cache =====
const thumbInFlight = new Map();

export async function getOrCreateWebpThumb(filePath, mtimeMs, width, thumbsDir) {
  const w = Math.min(1200, Math.max(160, Math.round(Number(width) || 720)));
  const key = crypto.createHash('sha1').update(`v2:${filePath}:${mtimeMs}:${w}`).digest('hex');
  await fs.mkdir(thumbsDir, { recursive: true });
  const outPath = path.join(thumbsDir, `${key}.webp`);
  if (existsSync(outPath)) return outPath;
  if (thumbInFlight.has(key)) return thumbInFlight.get(key);

  const p = (async () => {
    const tmpPath = `${outPath}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    const py = `
import sys, os
from PIL import Image, ImageOps
src, dst, max_w = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src)
im = ImageOps.exif_transpose(im)
if im.mode not in ('RGB', 'RGBA'):
    im = im.convert('RGBA' if 'A' in im.getbands() else 'RGB')
im.thumbnail((max_w, max_w * 2), Image.Resampling.LANCZOS)
im.save(dst, 'WEBP', quality=90, method=4)
`;
    try {
      await runPython(py, [filePath, tmpPath, String(w)], 20000);
      await fs.rename(tmpPath, outPath).catch(async () => {
        await fs.copyFile(tmpPath, outPath);
        await fs.unlink(tmpPath).catch(() => {});
      });
      return outPath;
    } catch {
      await fs.unlink(tmpPath).catch(() => {});
      return null;
    } finally {
      thumbInFlight.delete(key);
    }
  })();

  thumbInFlight.set(key, p);
  return p;
}

// ===== 2. Automatic Daily Incremental Backup + Full-Book ZIP Export/Import =====
let dailyBackupLock = Promise.resolve();
export function runDailyAutoBackupIfNeeded(dataDir, { force = false } = {}) {
  const run = async () => {
    const backupRoot = path.join(dataDir, 'backup');
    await fs.mkdir(backupRoot, { recursive: true });
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const todayName = `auto_daily_${y}-${m}-${d}`;
    const todayDir = path.join(backupRoot, todayName);

    if (force || !existsSync(todayDir)) {
      const tmpDir = `${todayDir}.tmp.${crypto.randomBytes(4).toString('hex')}`;
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      await fs.mkdir(tmpDir, { recursive: true });
      try {
        const booksDir = path.join(dataDir, 'books');
        if (existsSync(booksDir)) {
          await fs.cp(booksDir, path.join(tmpDir, 'books'), { recursive: true, force: true });
        }
        const settingsFile = path.join(dataDir, 'settings.json');
        if (existsSync(settingsFile)) {
          await fs.copyFile(settingsFile, path.join(tmpDir, 'settings.json'));
        }
        if (existsSync(todayDir)) {
          const oldSwap = `${todayDir}.old.${crypto.randomBytes(3).toString('hex')}`;
          await fs.rename(todayDir, oldSwap).catch(() => fs.rm(todayDir, { recursive: true, force: true }));
          await fs.rename(tmpDir, todayDir);
          await fs.rm(oldSwap, { recursive: true, force: true }).catch(() => {});
        } else {
          await fs.rename(tmpDir, todayDir);
        }
      } catch (err) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }

    // Prune auto_daily_* older than 7 entries
    const entries = await fs.readdir(backupRoot, { withFileTypes: true }).catch(() => []);
    const dailyDirs = entries
      .filter((e) => e.isDirectory() && /^auto_daily_\d{4}-\d{2}-\d{2}$/.test(e.name))
      .map((e) => e.name)
      .sort()
      .reverse();
    for (const oldName of dailyDirs.slice(7)) {
      await fs.rm(path.join(backupRoot, oldName), { recursive: true, force: true }).catch(() => {});
    }
    return todayDir;
  };
  const next = dailyBackupLock.then(run, run);
  dailyBackupLock = next.catch(() => {});
  return next;
}

export async function listAutoBackups(dataDir) {
  const backupRoot = path.join(dataDir, 'backup');
  if (!existsSync(backupRoot)) return [];
  const entries = await fs.readdir(backupRoot, { withFileTypes: true }).catch(() => []);
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || !/^auto_daily_\d{4}-\d{2}-\d{2}$/.test(e.name)) continue;
    const full = path.join(backupRoot, e.name);
    const st = statSync(full);
    out.push({
      name: e.name,
      date: e.name.replace('auto_daily_', ''),
      createdAt: st.mtime.toISOString(),
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
}

export async function createBookBackupZip(dataDir, bookId) {
  const bookDir = path.join(dataDir, 'books', bookId);
  if (!existsSync(bookDir)) {
    throw new Error('BOOK_NOT_FOUND');
  }
  const portraitsDir = path.join(dataDir, 'media', 'portraits', bookId);
  const mediaRoot = path.join(dataDir, 'media');
  const tmpZip = path.join(os.tmpdir(), `ns_backup_${bookId}_${Date.now()}.zip`);
  const py = `
import sys, os, zipfile, json, re, urllib.parse
book_dir, portraits_dir, media_root, out_zip, book_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
media_root_real = os.path.realpath(media_root)
with zipfile.ZipFile(out_zip, 'w', zipfile.ZIP_DEFLATED) as zf:
    zf.writestr('manifest.json', json.dumps({'version': 2, 'originalBookId': book_id}, ensure_ascii=False))
    for root, _, files in os.walk(book_dir):
        for fn in files:
            fp = os.path.join(root, fn)
            rel = os.path.relpath(fp, book_dir).replace('\\\\', '/')
            zf.write(fp, 'book/' + rel)
    if os.path.isdir(portraits_dir):
        for root, _, files in os.walk(portraits_dir):
            for fn in files:
                fp = os.path.join(root, fn)
                rel = os.path.relpath(fp, portraits_dir).replace('\\\\', '/')
                zf.write(fp, 'portraits/' + rel)
    book_json = os.path.join(book_dir, 'book.json')
    if os.path.isfile(book_json):
        raw = open(book_json, 'r', encoding='utf-8').read()
        seen_rel = set()
        for m in re.finditer(r'/media/((?:local|google|cutouts)/[^"\\\\?]+)', raw):
            rel_posix = urllib.parse.unquote(m.group(1)).lstrip('/')
            if not rel_posix or '..' in rel_posix.split('/') or rel_posix in seen_rel:
                continue
            cand = os.path.realpath(os.path.join(media_root, *rel_posix.split('/')))
            if cand.startswith(media_root_real + os.sep) and os.path.isfile(cand):
                seen_rel.add(rel_posix)
                zf.write(cand, 'media_extra/' + rel_posix)
print(os.path.getsize(out_zip))
`;
  await runPython(py, [bookDir, portraitsDir, mediaRoot, tmpZip, bookId], 180000);
  return tmpZip;
}

export async function importBookBackupZip(dataDir, zipBuffer) {
  const newBookId = `book_${crypto.randomBytes(4).toString('hex')}`;
  const tmpZip = path.join(os.tmpdir(), `ns_import_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.zip`);
  const targetBookDir = path.join(dataDir, 'books', newBookId);
  const targetPortraitsDir = path.join(dataDir, 'media', 'portraits', newBookId);
  const mediaRoot = path.join(dataDir, 'media');
  await fs.writeFile(tmpZip, zipBuffer);
  const py = `
import sys, os, zipfile, json, re
zip_path, out_book_dir, out_portraits_dir, media_root, new_id = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
os.makedirs(out_book_dir, exist_ok=True)
os.makedirs(out_portraits_dir, exist_ok=True)
os.makedirs(media_root, exist_ok=True)
book_real = os.path.realpath(out_book_dir)
portraits_real = os.path.realpath(out_portraits_dir)
media_real = os.path.realpath(media_root)
orig_id = ''
portrait_count = 0
media_extra_count = 0

def safe_join(base_dir, base_real, rel_posix):
    parts = [p for p in rel_posix.split('/') if p and p != '.']
    if not parts or any(p == '..' or ':' in p for p in parts):
        return None
    dst = os.path.realpath(os.path.join(base_dir, *parts))
    if dst == base_real or not dst.startswith(base_real + os.sep):
        return None
    return dst

with zipfile.ZipFile(zip_path, 'r') as zf:
    names = zf.namelist()
    if 'manifest.json' in names:
        try:
            orig_id = json.loads(zf.read('manifest.json').decode('utf-8')).get('originalBookId', '')
        except Exception:
            pass
    for info in zf.infolist():
        if info.is_dir():
            continue
        norm = info.filename.replace('\\\\', '/').lstrip('/')
        if '..' in norm.split('/'):
            continue
        if norm.startswith('book/'):
            rel = norm[len('book/'):]
            dst = safe_join(out_book_dir, book_real, rel)
            if not dst:
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, 'wb') as f:
                f.write(zf.read(info))
        elif norm.startswith('portraits/'):
            rel = norm[len('portraits/'):]
            dst = safe_join(out_portraits_dir, portraits_real, rel)
            if not dst:
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            with open(dst, 'wb') as f:
                f.write(zf.read(info))
            portrait_count += 1
        elif norm.startswith('media_extra/'):
            rel = norm[len('media_extra/'):]
            if not (rel.startswith('local/') or rel.startswith('google/') or rel.startswith('cutouts/')):
                continue
            dst = safe_join(media_root, media_real, rel)
            if not dst:
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if not os.path.exists(dst):
                with open(dst, 'wb') as f:
                    f.write(zf.read(info))
            media_extra_count += 1
book_json_path = os.path.join(out_book_dir, 'book.json')
if not os.path.isfile(book_json_path):
    raise RuntimeError('备份包中缺少 book/book.json')
raw = open(book_json_path, 'r', encoding='utf-8').read()
if orig_id:
    raw = raw.replace('/media/portraits/' + orig_id + '/', '/media/portraits/' + new_id + '/')
else:
    raw = re.sub(r'/media/portraits/book_[a-zA-Z0-9_-]+/', '/media/portraits/' + new_id + '/', raw)
meta = json.loads(raw)
meta['id'] = new_id
if not str(meta.get('title', '')).endswith('（备份导入）'):
    meta['title'] = str(meta.get('title', '导入的小说')) + '（备份导入）'
with open(book_json_path, 'w', encoding='utf-8') as f:
    json.dump(meta, f, ensure_ascii=False, indent=2)
print(json.dumps({'id': new_id, 'title': meta['title'], 'chapters': len(meta.get('chapters') or []), 'portraits': portrait_count + media_extra_count}, ensure_ascii=False))
`;
  try {
    const out = await runPython(py, [tmpZip, targetBookDir, targetPortraitsDir, mediaRoot, newBookId], 180000);
    return JSON.parse(out);
  } catch (err) {
    await fs.rm(targetBookDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(targetPortraitsDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await fs.unlink(tmpZip).catch(() => {});
  }
}

// ===== 3. Persistent Backend Batch Media Queue =====
export function createServerMediaQueue({ dataDir, getPort, colab, postJsonNoTimeout, withBookLock, readBookMeta, writeBookMeta, externalizeBookPortraits, onMediaWritten = null }) {
  const queueFile = path.join(dataDir, 'media_queue.json');
  let jobs = [];
  let pumping = false;
  let activeAbort = null;
  let activeJobId = null;
  let saveChain = Promise.resolve();

  const isActiveJob = (j) => j.status === 'queued' || j.status === 'running' || j.status === 'waiting_gpu';
  const persist = () => {
    const active = jobs.filter(isActiveJob);
    const finished = jobs.filter((j) => !isActiveJob(j)).slice(0, Math.max(0, 80 - active.length));
    const snapshot = JSON.stringify({ jobs: [...active, ...finished] }, null, 2);
    saveChain = saveChain
      .then(async () => {
        const tmp = `${queueFile}.tmp.${crypto.randomBytes(3).toString('hex')}`;
        try {
          await fs.writeFile(tmp, snapshot, 'utf8');
          await fs.rename(tmp, queueFile).catch(async () => {
            await fs.copyFile(tmp, queueFile);
            await fs.unlink(tmp).catch(() => {});
          });
        } catch {
          await fs.unlink(tmp).catch(() => {});
        }
      })
      .catch(() => {});
    return saveChain;
  };

  async function init() {
    if (existsSync(queueFile)) {
      try {
        const parsed = JSON.parse(await fs.readFile(queueFile, 'utf8'));
        if (Array.isArray(parsed?.jobs)) {
          jobs = parsed.jobs.map((j) =>
            j.status === 'running' || j.status === 'waiting_gpu'
              ? { ...j, status: 'queued', statusText: '服务重启后自动恢复排队（等待云端显卡就绪）' }
              : j,
          );
        }
      } catch {
        jobs = [];
      }
    }
    if (jobs.some((j) => j.status === 'queued')) {
      setTimeout(() => { void pump(); }, 10000);
    }
  }

  function list() {
    const sanitized = jobs.map(({ payload, ...rest }) => ({
      ...rest,
      prompt: String(payload?.prompt || rest.prompt || '').slice(0, 120),
    }));
    return {
      jobs: sanitized,
      runningCount: jobs.filter((j) => j.status === 'running' || j.status === 'waiting_gpu').length,
      queuedCount: jobs.filter((j) => j.status === 'queued').length,
    };
  }

  async function enqueue(inputJobs) {
    const arr = Array.isArray(inputJobs) ? inputJobs : [inputJobs];
    const added = [];
    for (const item of arr) {
      if (!item || !item.payload) continue;
      // Deduplicate identical active portrait or illustration job
      if (item.target?.type === 'portrait') {
        const dup = jobs.find(
          (x) =>
            (x.status === 'queued' || x.status === 'running' || x.status === 'waiting_gpu') &&
            x.target?.type === 'portrait' &&
            x.target.bookId === item.target.bookId &&
            x.target.charId === item.target.charId &&
            x.target.slotKey === item.target.slotKey,
        );
        if (dup) {
          added.push(dup);
          continue;
        }
      } else if (item.target?.type === 'illustration') {
        const dup = jobs.find(
          (x) =>
            (x.status === 'queued' || x.status === 'running' || x.status === 'waiting_gpu') &&
            x.target?.type === 'illustration' &&
            x.target.bookId === item.target.bookId &&
            x.target.chapterId === item.target.chapterId &&
            x.target.illusId === item.target.illusId,
        );
        if (dup) {
          added.push(dup);
          continue;
        }
      }
      const job = {
        id: `sq_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        kind: item.kind || 'image',
        modeTag: item.modeTag || '云端生图',
        displayTitle: String(item.displayTitle || item.payload?.prompt || '后台生图任务').slice(0, 60),
        model: item.model || item.payload?.model || '',
        modelLabel: item.modelLabel || item.model || '',
        payload: item.payload,
        target: item.target || null,
        status: 'queued',
        statusText: '已入后端持久化队列（关网页/锁屏不中断）',
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        resultUrl: '',
        error: '',
      };
      jobs.unshift(job);
      added.push(job);
    }
    // Only prune finished jobs when exceeding 80 so active/queued jobs are never silently dropped
    if (jobs.length > 80) {
      const isActive = (j) => j.status === 'queued' || j.status === 'running' || j.status === 'waiting_gpu';
      const active = jobs.filter(isActive);
      const finished = jobs.filter((j) => !isActive(j)).slice(0, Math.max(0, 80 - active.length));
      jobs = [...active, ...finished];
    }
    await persist();
    void pump();
    return added.map(({ payload, ...rest }) => rest);
  }

  async function cancel(jobId) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return false;
    if (job.status === 'queued' || job.status === 'waiting_gpu') {
      job.status = 'cancelled';
      job.statusText = '已取消';
      job.finishedAt = Date.now();
      await persist();
      return true;
    }
    if (job.status === 'running' && activeJobId === jobId && activeAbort) {
      job.status = 'cancelled';
      job.statusText = '正在中止...';
      job.finishedAt = Date.now();
      activeAbort.abort();
      await persist();
      return true;
    }
    return false;
  }

  async function cancelByBookId(bookId) {
    if (!bookId) return 0;
    let count = 0;
    for (const job of jobs) {
      if (job?.target?.bookId !== bookId) continue;
      if (job.status === 'queued' || job.status === 'waiting_gpu') {
        job.status = 'cancelled';
        job.statusText = '关联小说已删除，自动取消';
        job.finishedAt = Date.now();
        count++;
      } else if (job.status === 'running' && activeJobId === job.id && activeAbort) {
        job.status = 'cancelled';
        job.statusText = '关联小说已删除，正在中止...';
        job.finishedAt = Date.now();
        try { activeAbort.abort(); } catch {}
        count++;
      }
    }
    if (count > 0) await persist();
    return count;
  }

  async function retry(jobId) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job || isActiveJob(job)) return false;
    job.status = 'queued';
    job.statusText = '已重新加入队列';
    job.error = '';
    job.finishedAt = null;
    await persist();
    void pump();
    return true;
  }

  async function clearFinished() {
    jobs = jobs.filter((j) => j.status === 'queued' || j.status === 'running' || j.status === 'waiting_gpu');
    await persist();
    return list();
  }

  function findCharByIdFirst(chars, charId, charName) {
    const list = Array.isArray(chars) ? chars : [];
    if (charId) {
      const byId = list.find((c) => c && c.id === charId);
      if (byId) return byId;
    }
    if (charName) {
      return list.find((c) => c && c.name === charName) || null;
    }
    return null;
  }

  async function bindResultToBook(job, resultUrl) {
    const t = job.target;
    if (!t || !t.bookId || !resultUrl) return;
    await withBookLock(t.bookId, async () => {
      const meta = await readBookMeta(t.bookId);
      if (!meta) return;
      if (t.type === 'portrait' && t.charId && t.slotKey) {
        const ch = findCharByIdFirst(meta.characters, t.charId, t.charName);
        if (ch) {
          const prevSlotUrl = String(ch.refSlots?.[t.slotKey] || '').trim();
          if (!ch.refSlotHistory || typeof ch.refSlotHistory !== 'object') ch.refSlotHistory = {};
          if (!Array.isArray(ch.refSlotHistory[t.slotKey])) ch.refSlotHistory[t.slotKey] = [];
          const hList = ch.refSlotHistory[t.slotKey];
          if (prevSlotUrl && prevSlotUrl !== resultUrl && !hList.some((x) => x && x.url === prevSlotUrl)) {
            hList.unshift({ url: prevSlotUrl, createdAt: Date.now() - 1000, note: '重画前旧版' });
          }
          const dupIdx = hList.findIndex((x) => x && x.url === resultUrl);
          if (dupIdx >= 0) hList.splice(dupIdx, 1);
          hList.unshift({ url: resultUrl, createdAt: Date.now(), note: job.modeTag || 'AI生成' });
          if (hList.length > 12) hList.length = 12;

          ch.refSlots = { ...(ch.refSlots || {}), [t.slotKey]: resultUrl };
          if (Array.isArray(ch.pendingStorySlots)) {
            ch.pendingStorySlots = ch.pendingStorySlots.filter((k) => k !== t.slotKey);
          }
          if (!meta.characterVisualVault || typeof meta.characterVisualVault !== 'object') {
            meta.characterVisualVault = {};
          }
          const vKeys = [ch.id ? `id:${ch.id}` : '', ch.name ? `name:${ch.name}` : ''].filter(Boolean);
          for (const vk of vKeys) {
            const prev = meta.characterVisualVault[vk] || {};
            meta.characterVisualVault[vk] = {
              ...prev,
              refSlots: { ...(prev.refSlots || {}), [t.slotKey]: resultUrl },
            };
          }
          await externalizeBookPortraits(meta);
          await writeBookMeta(meta);
          const finalUrl = ch.refSlots?.[t.slotKey] || resultUrl;
          if (typeof onMediaWritten === 'function') {
            onMediaWritten(t.bookId, { type: 'portrait', charId: ch.id, charName: ch.name, slotKey: t.slotKey, url: finalUrl });
          }
        }
      } else if (t.type === 'illustration' && t.chapterId && t.illusId) {
        const listForCh = meta.chapterIllustrations?.[t.chapterId] || meta.illustrations?.[t.chapterId];
        if (Array.isArray(listForCh)) {
          const card = listForCh.find((x) => x.id === t.illusId);
          if (card) {
            card.imageUrl = resultUrl;
            if (job.model) card.modelUsed = job.model;
            await writeBookMeta(meta);
            if (typeof onMediaWritten === 'function') {
              onMediaWritten(t.bookId, { type: 'illustration', chapterId: t.chapterId, illusId: t.illusId, url: resultUrl });
            }
          }
        }
      }
    });
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (true) {
        // FIFO: pick oldest queued job
        const nextJob = [...jobs].reverse().find((j) => j.status === 'queued');
        if (!nextJob) break;

        // 单卡礼让：任何占用 GPU 的任务或云端显卡尚未连好时，温柔等待而非连环 409 失败！
        const st = colab.getStatus?.() || {};
        const needsColabGpu = String(nextJob.payload?.channel || 'colab') !== 'google';
        if (needsColabGpu && (st.activeTask || st.status === 'starting' || st.status === 'logging_in')) {
          nextJob.status = 'waiting_gpu';
          nextJob.statusText = st.activeTask?.kind === 'novel'
            ? '等待当前写作任务完成，写完自动续画...'
            : '等待当前云端显卡操作完成，随后自动续画...';
          await persist();
          await new Promise((r) => setTimeout(r, 4000));
          if (nextJob.status === 'waiting_gpu') nextJob.status = 'queued';
          continue;
        }
        if (needsColabGpu && st.status !== 'running') {
          nextJob.status = 'waiting_gpu';
          nextJob.statusText = '等待云端显卡开机或自动重连...';
          await persist();
          await new Promise((r) => setTimeout(r, 5000));
          if (nextJob.status === 'waiting_gpu') nextJob.status = 'queued';
          continue;
        }

        nextJob.status = 'running';
        nextJob.startedAt = Date.now();
        nextJob.statusText = '云端显卡生成中（后台托管，可锁屏/关网页）';
        activeJobId = nextJob.id;
        activeAbort = new AbortController();
        await persist();

        try {
          // 每次执行在克隆 payload 上动态补绑参考图，绝不原地污染 nextJob.payload（重试零重复叠加！）
          const effectivePayload = { ...nextJob.payload };
          const t = nextJob.target;
          const isRetouchJob = nextJob.modeTag === '定妆照修图' || Boolean(t?.isRetouch);
          if (!isRetouchJob && t && t.type === 'portrait' && t.bookId && t.charId && t.slotKey && t.slotKey !== 'portrait' && effectivePayload) {
            try {
              const liveMeta = await readBookMeta(t.bookId);
              const liveChars = Array.isArray(liveMeta?.characters) ? liveMeta.characters : [];
              const liveCh = findCharByIdFirst(liveChars, t.charId, t.charName);
              const partnerCh = t.partnerCharId || t.partnerName
                ? findCharByIdFirst(liveChars, t.partnerCharId, t.partnerName)
                : null;
              const isAnatomySlot = Boolean(t.isAnatomyRef) || t.slotKey === 'refBreasts' || t.slotKey === 'refVulva' || t.slotKey === 'refPenis';
              const curRefs = Array.isArray(effectivePayload.referenceImagesBase64)
                ? effectivePayload.referenceImagesBase64.filter(Boolean)
                : effectivePayload.referenceImageBase64
                  ? [effectivePayload.referenceImageBase64]
                  : [];

              if (isAnatomySlot) {
                const bestBodyRef = liveCh?.refSlots?.nudeBody || liveCh?.refSlots?.portrait || '';
                if (bestBodyRef && curRefs[0] !== bestBodyRef) {
                  effectivePayload.referenceImageBase64 = bestBodyRef;
                  effectivePayload.referenceImagesBase64 = [bestBodyRef];
                }
              } else {
                const hadPrimaryRef = curRefs.length > 0;
                const nextRefs = [...curRefs];
                const extraHints = [];
                const maxRefs = t.isDuo ? 4 : 3;
                const pushUniqueRef = (url, hint) => {
                  if (!url || nextRefs.includes(url) || nextRefs.length >= maxRefs) return false;
                  nextRefs.push(url);
                  if (hint) extraHints.push(hint.replace(/\{IDX\}/g, String(nextRefs.length)));
                  return true;
                };
                const primaryPortrait = liveCh?.refSlots?.portrait || '';
                let addedPrimaryPortrait = false;
                if (!hadPrimaryRef && primaryPortrait) {
                  nextRefs.unshift(primaryPortrait);
                  addedPrimaryPortrait = true;
                }
                const liveIsMale = /男/.test(String(liveCh?.genderAge || ''));
                const partnerIsMale = /男/.test(String(partnerCh?.genderAge || ''));
                const selfRoleLbl = liveIsMale === partnerIsMale ? '主角色' : liveIsMale ? '男方' : '女方';
                const partnerRoleLbl = liveIsMale === partnerIsMale ? '对手角色' : partnerIsMale ? '男方' : '女方';
                const parseHeightCm = (cObj) => {
                  const spH = String(cObj?.structuredProfile?.height || '').match(/(\d{3})/);
                  if (spH) {
                    const n = Number(spH[1]);
                    if (n >= 130 && n <= 230) return n;
                  }
                  const raw = `${cObj?.appearanceFace || ''} ${cObj?.appearanceNude || ''} ${cObj?.appearance || ''}`;
                  const m = raw.match(/(?:身高[^\d]{0,4}|)(\d{3})\s*(?:cm|厘米)/i);
                  if (m) {
                    const n = Number(m[1]);
                    if (n >= 130 && n <= 230) return n;
                  }
                  return NaN;
                };
                  if (t.isDuo) {
                    if (partnerCh?.refSlots?.portrait) {
                      pushUniqueRef(
                        partnerCh.refSlots.portrait,
                        `图{IDX}为${partnerRoleLbl}（${partnerCh.name || t.partnerName || '搭档'}）的面部定妆参考图，画面中${partnerRoleLbl}的五官长相、配饰眼镜与发型必须严格与图{IDX}一致！`,
                      );
                    }
                    const h1 = parseHeightCm(liveCh);
                    const h2 = parseHeightCm(partnerCh);
                    if (Number.isFinite(h1) && Number.isFinite(h2) && Math.abs(h1 - h2) >= 3) {
                      const diff = Math.abs(h1 - h2);
                      const taller = h1 > h2 ? `${selfRoleLbl}${liveCh?.name || ''}（${h1}cm）` : `${partnerRoleLbl}${partnerCh?.name || ''}（${h2}cm）`;
                      const shorter = h1 > h2 ? `${partnerRoleLbl}${partnerCh?.name || ''}（${h2}cm）` : `${selfRoleLbl}${liveCh?.name || ''}（${h1}cm）`;
                      const isFemaleTaller = (h1 > h2 && !liveIsMale && partnerIsMale) || (h2 > h1 && !partnerIsMale && liveIsMale);
                      if (!String(effectivePayload.prompt || '').includes('双人身高体型')) {
                        if (isFemaleTaller) {
                          extraHints.push(`【双人身高体型差约束】${taller}明显比${shorter}高约${diff}cm，头顶清晰高于${shorter}，保持自然真实比例！(taller woman standing beside slightly shorter slim companion)`);
                        } else {
                          extraHints.push(`【双人身高体型差约束】${taller}明显比${shorter}高约${diff}cm，真实还原双方的身高差与骨架对比！`);
                        }
                      }
                    }
                  }

                  if (nextRefs.length > 0 && (nextRefs.length !== curRefs.length || addedPrimaryPortrait)) {
                    effectivePayload.referenceImageBase64 = nextRefs[0];
                    effectivePayload.referenceImagesBase64 = nextRefs;
                    if (typeof effectivePayload.prompt === 'string') {
                      const extraLockStr = extraHints.length > 0 ? `【多图外形参考】${extraHints.join(' ')}` : '';
                      if (addedPrimaryPortrait && !effectivePayload.prompt.includes('图1人物') && !effectivePayload.prompt.includes('图1为女方') && !effectivePayload.prompt.includes('图1为男方') && !effectivePayload.prompt.includes('图1为主角色')) {
                        let lockClause = '【仅锁脸·统一构图规范】只锁图1五官骨相与发型，替换图1静态表情与背景，统一极简纯色暖米白背景（#F1ECE3）！';
                        if (t.isDuo) {
                          lockClause = `【双人同框锁脸与动态表情规范】图1为${selfRoleLbl}（${liveCh?.name || t.charName || '主角'}）锁脸参考，按上述双人剧情互动与表情自然同框，统一柔和暖米白背景（#F1ECE3）！`;
                        } else if (t.isCloseUp) {
                          lockClause = '【仅锁脸·局部近景规范】只锁图1五官骨相与发型，重绘上述生动表情与近景特写，统一暖米白纯色背景（#F1ECE3）！';
                        } else if (t.isReplaceOutfit) {
                          lockClause = '【仅锁脸·换装规范】只锁图1五官骨相与发型，彻底替换原图旧衣与静态表情，严格按上述新着装生成，统一暖米白纯色背景（#F1ECE3）！';
                        }
                        effectivePayload.prompt = `${effectivePayload.prompt}。${lockClause}${extraLockStr}`;
                      } else if (extraLockStr && !effectivePayload.prompt.includes(extraLockStr)) {
                        effectivePayload.prompt = `${effectivePayload.prompt}。${extraLockStr}`;
                      }
                      if (t.isFollowPortraitStyle && addedPrimaryPortrait) {
                        effectivePayload.style = '';
                        if (!effectivePayload.prompt.includes('画风锁定：严格继承图1参考图')) {
                        effectivePayload.prompt = `${effectivePayload.prompt}。（画风锁定：严格继承图1参考图的绘画/摄影画风、笔触质感与色调氛围，同时严格执行上述动作与构图要求）`;
                      }
                    }
                  }
                }
              }
            } catch {}
          }

          const port = getPort();
          const resp = await postJsonNoTimeout(`http://127.0.0.1:${port}/api/media/generate`, {
            body: JSON.stringify(effectivePayload),
            signal: activeAbort.signal,
          });
          const data = typeof resp.json === 'function'
            ? await resp.json().catch(() => ({}))
            : (resp.body ? JSON.parse(resp.body) : {});
          if (resp.status === 409) {
            nextJob.status = 'waiting_gpu';
            nextJob.statusText = '云端显卡正忙，稍后自动重试...';
            await persist();
            await new Promise((r) => setTimeout(r, 4000));
            if (nextJob.status === 'waiting_gpu') nextJob.status = 'queued';
            continue;
          }
          if (!resp.ok) {
            throw new Error(data?.error || `HTTP ${resp.status}`);
          }
          if (nextJob.status === 'cancelled' || activeAbort.signal.aborted) {
            nextJob.status = 'cancelled';
            nextJob.statusText = '已手动中止';
            nextJob.finishedAt = Date.now();
            continue;
          }
          const url = data?.asset?.url || data?.url || '';
          if (!url) throw new Error('生图成功但未返回图片地址');
          nextJob.resultUrl = url;
          await bindResultToBook(nextJob, url);
          nextJob.status = 'done';
          nextJob.statusText = data?.qcRetried
            ? `✅ 视觉质检拦截（${String(data.qcReason || '畸形/穿帮').slice(0, 18)}）并自动重画完成`
            : '✅ 已生成并自动写入作品';
          nextJob.finishedAt = Date.now();
        } catch (err) {
          if (nextJob.status === 'cancelled' || err?.name === 'AbortError') {
            nextJob.status = 'cancelled';
            nextJob.statusText = '已手动中止';
          } else {
            nextJob.status = 'error';
            nextJob.error = err?.message || String(err);
            nextJob.statusText = `失败：${nextJob.error.slice(0, 80)}`;
          }
          nextJob.finishedAt = Date.now();
        } finally {
          activeAbort = null;
          activeJobId = null;
          await persist();
        }
      }
    } finally {
      pumping = false;
    }
  }

  return { init, list, enqueue, cancel, cancelByBookId, retry, clearFinished, pump };
}
