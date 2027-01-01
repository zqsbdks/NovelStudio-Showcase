import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

import { fileURLToPath } from 'node:url';

const __mediaFilename = fileURLToPath(import.meta.url);
const __mediaDirname = path.dirname(__mediaFilename);
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : (existsSync(path.resolve(__mediaDirname, '..', 'data'))
      ? path.resolve(__mediaDirname, '..', 'data')
      : (existsSync('F:\\NovelStudio\\data') ? 'F:\\NovelStudio\\data' : 'D:\\NovelStudioData'));
export const MEDIA_ROOT = path.join(DATA_DIR, 'media');
const INDEX_PATH = path.join(MEDIA_ROOT, 'index.json');
const QUOTA_PATH = path.join(MEDIA_ROOT, 'quota.json');
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const DEFAULT_GOOGLE_MODELS = {
  imageModels: [
    'gemini-nano-banana-2.1',
    'gemini-3.1-flash-image',
    'gemini-3.1-flash-lite-image',
    'gemini-3-pro-image',
    'gemini-2.5-flash-image',
  ],
  videoModels: ['gemini-omni-flash-preview', 'gemini-omni-1.2-flash', 'gemini-omni-1.1-flash'],
  musicModels: ['lyria-3.5', 'lyria-3-clip-preview'],
};

function currentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export async function ensureMediaDirs() {
  const dirs = [
    path.join(MEDIA_ROOT, 'local', 'images'),
    path.join(MEDIA_ROOT, 'local', 'videos'),
    path.join(MEDIA_ROOT, 'local', 'music'),
    path.join(MEDIA_ROOT, 'google', 'images'),
    path.join(MEDIA_ROOT, 'google', 'videos'),
    path.join(MEDIA_ROOT, 'google', 'music'),
  ];
  await Promise.all(dirs.map((d) => fs.mkdir(d, { recursive: true })));
}

let mediaStoreLockChain = Promise.resolve();
function withMediaStoreLock(fn) {
  const next = mediaStoreLockChain.then(fn, fn);
  mediaStoreLockChain = next.catch(() => {});
  return next;
}

export function resolveSafeMediaFile(relPosixPath) {
  const cleanRel = String(relPosixPath || '').replace(/^\/+/, '');
  if (!cleanRel) return null;
  const resolvedRoot = path.resolve(MEDIA_ROOT);
  const candidate = path.resolve(resolvedRoot, cleanRel);
  if (!candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
    return null;
  }
  return candidate;
}

export function toWebMediaUrl(filePath) {
  let relPath = path.relative(MEDIA_ROOT, filePath);
  // 若旧索引记录了另一盘符/旧 DATA_DIR 下的绝对路径，自动提取 /media/ 之后的相对段，防止迁移目录后出现 /media/D%3A/... 404！
  if (path.isAbsolute(relPath) || relPath.startsWith('..')) {
    const norm = String(filePath || '').replace(/\\/g, '/');
    const idx = norm.toLowerCase().lastIndexOf('/media/');
    if (idx >= 0) {
      relPath = norm.slice(idx + '/media/'.length);
    }
  }
  const rel = relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  return `/media/${rel}`;
}

async function readIndex() {
  await ensureMediaDirs();
  if (!existsSync(INDEX_PATH)) return [];
  try {
    const raw = JSON.parse(await fs.readFile(INDEX_PATH, 'utf-8'));
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item?.filePath) continue;
      let fp = item.filePath;
      if (!existsSync(fp)) {
        const norm = String(fp).replace(/\\/g, '/');
        const idx = norm.toLowerCase().lastIndexOf('/media/');
        if (idx >= 0) {
          const relocated = path.join(MEDIA_ROOT, norm.slice(idx + '/media/'.length));
          if (existsSync(relocated)) fp = relocated;
        }
      }
      if (existsSync(fp)) out.push(fp === item.filePath ? item : { ...item, filePath: fp });
    }
    return out;
  } catch {
    return [];
  }
}

async function safeAtomicWriteJson(targetPath, data) {
  await ensureMediaDirs();
  const tmp = `${targetPath}.tmp.${crypto.randomBytes(3).toString('hex')}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(tmp, targetPath);
        renamed = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
      }
    }
    if (!renamed) {
      await fs.copyFile(tmp, targetPath);
      await fs.unlink(tmp).catch(() => {});
    }
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function writeIndex(list) {
  await safeAtomicWriteJson(INDEX_PATH, list);
}

function scanUntrackedLocal(indexedPaths) {
  const localRoot = path.join(MEDIA_ROOT, 'local');
  if (!existsSync(localRoot)) return [];
  const extra = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (indexedPaths.has(full)) continue;
      const ext = path.extname(entry.name).toLowerCase();
      let kind = null;
      if (['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) kind = 'image';
      else if (['.mp4', '.webm', '.mov'].includes(ext)) kind = 'video';
      else if (['.mp3', '.wav', '.ogg'].includes(ext)) kind = 'music';
      if (!kind) continue;
      const st = statSync(full);
      extra.push({
        id: `local_${crypto.createHash('sha1').update(full).digest('hex').slice(0, 12)}`,
        channel: 'local',
        kind,
        fileName: entry.name,
        filePath: full,
        url: toWebMediaUrl(full),
        prompt: '本地 / Colab 开源生成作品',
        model: 'Colab / Open-Source',
        createdAt: st.mtime.toISOString(),
      });
    }
  };
  try {
    walk(localRoot);
  } catch {}
  return extra;
}

export async function listMedia({ channel, kind } = {}) {
  const indexed = (await readIndex()).map((a) => ({
    ...a,
    url: toWebMediaUrl(a.filePath),
  }));
  const seen = new Set(indexed.map((a) => a.filePath));
  const extraLocal = scanUntrackedLocal(seen);
  const all = [...indexed, ...extraLocal].sort(
    (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
  );
  return all.filter((item) => {
    if (channel && item.channel !== channel) return false;
    if (kind && item.kind !== kind) return false;
    return true;
  });
}

export async function saveMediaBuffer({
  channel = 'local',
  kind = 'image',
  ext = 'png',
  buffer,
  prompt = '',
  model = '',
  aspectRatio = '',
  lyrics = '',
  transparent = false,
  alphaMode = '',
  estimatedCostUsd = 0,
}) {
  await ensureMediaDirs();
  const sub = kind === 'image' ? 'images' : kind === 'video' ? 'videos' : 'music';
  const dir = path.join(MEDIA_ROOT, channel === 'google' ? 'google' : 'local', sub);
  await fs.mkdir(dir, { recursive: true });
  const prefix = kind === 'image' ? 'img' : kind === 'video' ? 'vid' : 'bgm';
  const randSuffix = crypto.randomBytes(3).toString('hex');
  const fileName = `${prefix}_${Date.now()}_${randSuffix}.${ext.replace(/^\./, '')}`;
  const filePath = path.join(dir, fileName);
  await fs.writeFile(filePath, buffer);

  const asset = {
    id: `${channel}_${prefix}_${crypto.randomBytes(4).toString('hex')}`,
    channel: channel === 'google' ? 'google' : 'local',
    kind,
    fileName,
    filePath,
    mediaUrl: `ultra-media://asset/${channel}/${sub}/${encodeURIComponent(fileName)}`,
    url: toWebMediaUrl(filePath),
    prompt,
    model,
    aspectRatio,
    ...(lyrics ? { lyrics } : {}),
    ...(transparent ? { transparent: true } : {}),
    ...(alphaMode ? { alphaMode } : {}),
    ...(estimatedCostUsd ? { estimatedCostUsd } : {}),
    createdAt: new Date().toISOString(),
  };

  await withMediaStoreLock(async () => {
    const existing = (await readIndex()).filter((x) => x.filePath !== filePath);
    await writeIndex([asset, ...existing]);
  });
  if (channel === 'google') {
    await recordGoogleUsage(kind, estimatedCostUsd);
  }
  return asset;
}

export async function deleteMedia(id) {
  return withMediaStoreLock(async () => {
    const indexed = await readIndex();
    const target = indexed.find((a) => a.id === id);
    if (target) {
      await fs.rm(target.filePath, { force: true }).catch(() => {});
      await writeIndex(indexed.filter((a) => a.id !== id));
      return { ok: true };
    }
    const all = await listMedia();
    const found = all.find((a) => a.id === id);
    if (found && existsSync(found.filePath)) {
      await fs.rm(found.filePath, { force: true }).catch(() => {});
      return { ok: true };
    }
    return { ok: false };
  });
}

export async function deleteMediaBatch(ids = []) {
  const idSet = new Set(
    (Array.isArray(ids) ? ids : [])
      .map((x) => String(x || '').trim())
      .filter(Boolean)
  );
  if (idSet.size === 0) {
    return { ok: true, deletedCount: 0, deletedIds: [] };
  }
  return withMediaStoreLock(async () => {
    const indexed = await readIndex();
    const deletedIds = [];
    const remainingIndexed = [];
    const matchedInIndex = new Set();

    for (const item of indexed) {
      if (idSet.has(item.id)) {
        matchedInIndex.add(item.id);
        await fs.rm(item.filePath, { force: true }).catch(() => {});
        deletedIds.push(item.id);
      } else {
        remainingIndexed.push(item);
      }
    }

    if (matchedInIndex.size > 0) {
      await writeIndex(remainingIndexed);
    }

    const unmatchedIds = [...idSet].filter((id) => !matchedInIndex.has(id));
    if (unmatchedIds.length > 0) {
      const unmatchedSet = new Set(unmatchedIds);
      const seen = new Set(remainingIndexed.map((a) => a.filePath));
      const extraLocal = scanUntrackedLocal(seen);
      for (const item of extraLocal) {
        if (unmatchedSet.has(item.id) && existsSync(item.filePath)) {
          await fs.rm(item.filePath, { force: true }).catch(() => {});
          deletedIds.push(item.id);
        }
      }
    }

    return { ok: true, deletedCount: deletedIds.length, deletedIds };
  });
}

function makeDefaultQuota(monthKey) {
  return {
    monthKey,
    apiCreditBudgetUsd: 40,
    apiSpentUsd: 0,
    apiImageCount: 0,
    apiVideoCount: 0,
    apiMusicCount: 0,
    flowCreditBudget: 10000,
    flowRemaining: 10000,
  };
}

async function readQuotaUnlocked() {
  await ensureMediaDirs();
  const cur = currentMonthKey();
  if (!existsSync(QUOTA_PATH)) {
    const def = makeDefaultQuota(cur);
    await safeAtomicWriteJson(QUOTA_PATH, def);
    return def;
  }
  try {
    const parsed = JSON.parse(await fs.readFile(QUOTA_PATH, 'utf-8'));
    if (parsed.monthKey !== cur) {
      const reset = {
        ...makeDefaultQuota(cur),
        apiCreditBudgetUsd: Number(parsed.apiCreditBudgetUsd || 40),
        flowCreditBudget: Number(parsed.flowCreditBudget || 10000),
        flowRemaining: Number(parsed.flowCreditBudget || 10000),
      };
      await safeAtomicWriteJson(QUOTA_PATH, reset);
      return reset;
    }
    return { ...makeDefaultQuota(cur), ...parsed };
  } catch {
    return makeDefaultQuota(cur);
  }
}

export async function readQuota() {
  return withMediaStoreLock(() => readQuotaUnlocked());
}

export async function updateQuota(patch = {}) {
  return withMediaStoreLock(async () => {
    const cur = await readQuotaUnlocked();
    const next = { ...cur };
    for (const key of [
      'apiCreditBudgetUsd',
      'apiSpentUsd',
      'flowCreditBudget',
      'flowRemaining',
    ]) {
      if (typeof patch[key] === 'number' && Number.isFinite(patch[key])) {
        next[key] = Math.max(0, patch[key]);
      }
    }
    await safeAtomicWriteJson(QUOTA_PATH, next);
    return next;
  });
}

export async function recordGoogleUsage(kind, estUsd = 0) {
  return withMediaStoreLock(async () => {
    const q = await readQuotaUnlocked();
    q.apiSpentUsd = Number((q.apiSpentUsd + Math.max(0, estUsd)).toFixed(3));
    if (kind === 'image') q.apiImageCount += 1;
    else if (kind === 'video') q.apiVideoCount += 1;
    else if (kind === 'music') q.apiMusicCount += 1;
    await safeAtomicWriteJson(QUOTA_PATH, q);
    return q;
  });
}

function formatGoogleErr(status, rawText, label) {
  let msg = rawText;
  try {
    const parsed = JSON.parse(rawText);
    msg = parsed?.error?.message || rawText;
  } catch {}
  const lower = String(msg).toLowerCase();
  if (lower.includes('prepayment') || lower.includes('billing') || lower.includes('quota')) {
    return `${label}：需要你的谷歌 Cloud Prepay 结算账号余额激活（或用左边免费开源通道 0 元刷 Colab 算力 / 点 Flow 网页按钮免费生成）。(${msg.slice(0, 140)})`;
  }
  if (status === 404 || lower.includes('not found') || lower.includes('not supported')) {
    return `${label}：模型在当前 Key 下暂不可用，请点「刷新模型」换选其他模型。(${msg.slice(0, 140)})`;
  }
  return `${label} (${status})：${msg.slice(0, 180)}`;
}

export async function discoverGoogleModels(apiKey) {
  if (!apiKey) {
    return { ok: false, models: DEFAULT_GOOGLE_MODELS, error: '未配置 Gemini API Key' };
  }
  const rawIds = [];
  let pageToken = '';
  for (let i = 0; i < 5; i += 1) {
    const qp = pageToken
      ? `pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
      : 'pageSize=200';
    const res = await fetch(`${GEMINI_API_BASE}/models?${qp}`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      return {
        ok: false,
        models: DEFAULT_GOOGLE_MODELS,
        error: formatGoogleErr(res.status, txt, '获取谷歌模型失败'),
      };
    }
    const data = await res.json();
    for (const m of data.models || []) {
      const id = String(m.name || '').replace(/^models\//, '');
      if (id) rawIds.push(id);
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  const mergeUnique = (defaults, matched) => {
    const s = new Set();
    for (const m of matched) s.add(m);
    for (const d of defaults) s.add(d);
    return [...s];
  };

  return {
    ok: true,
    models: {
      imageModels: mergeUnique(
        DEFAULT_GOOGLE_MODELS.imageModels,
        rawIds.filter((id) => /nano-banana|flash-image|pro-image|imagen/i.test(id))
      ),
      videoModels: mergeUnique(
        DEFAULT_GOOGLE_MODELS.videoModels,
        rawIds.filter((id) => /omni|veo/i.test(id) && !/^veo-(2\.0|3\.1.*preview)/i.test(id))
      ),
      musicModels: mergeUnique(
        DEFAULT_GOOGLE_MODELS.musicModels,
        rawIds.filter((id) => /lyria/i.test(id))
      ),
    },
  };
}

function findVideoPayloadRecursive(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) {
    for (const x of obj) {
      const hit = findVideoPayloadRecursive(x);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof obj.uri === 'string' && obj.uri.startsWith('http')) {
    return { uri: obj.uri };
  }
  const mime = String(obj.mime_type || obj.mimeType || '').toLowerCase();
  if (
    typeof obj.data === 'string' &&
    obj.data.length > 100 &&
    (String(obj.type || '').toLowerCase() === 'video' || mime.startsWith('video'))
  ) {
    return { base64: obj.data };
  }
  if (typeof obj.bytesBase64Encoded === 'string' && obj.bytesBase64Encoded.length > 100) {
    return { base64: obj.bytesBase64Encoded };
  }
  for (const v of Object.values(obj)) {
    const hit = findVideoPayloadRecursive(v);
    if (hit) return hit;
  }
  return null;
}

export async function generateViaGoogleApi({
  apiKey,
  kind,
  prompt,
  style = '',
  aspectRatio = '16:9',
  durationSec = 8,
  instrumental = true,
  model = '',
}) {
  if (!apiKey) {
    throw new Error('请先在右上角「模型设置」里的 Gemini 配置项填入 API Key，或直接使用左侧「开源显卡」通道。');
  }

  if (kind === 'image') {
    const chosenModel = model || DEFAULT_GOOGLE_MODELS.imageModels[0];
    const fullPrompt = style && style !== '默认自由' ? `风格：${style}。画面：${prompt}` : prompt;
    if (/^imagen-/i.test(chosenModel)) {
      const res = await fetch(`${GEMINI_API_BASE}/models/${chosenModel}:predict`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          instances: [{ prompt: fullPrompt }],
          parameters: { sampleCount: 1, aspectRatio },
        }),
        signal: AbortSignal.timeout(90000),
      });
      if (!res.ok) throw new Error(formatGoogleErr(res.status, await res.text(), '谷歌生图失败'));
      const data = await res.json();
      const b64 = data.predictions?.[0]?.bytesBase64Encoded;
      if (!b64) throw new Error('模型未返回图片');
      return { buffer: Buffer.from(b64, 'base64'), ext: 'png', model: chosenModel, estUsd: 0.04 };
    }

    const res = await fetch(`${GEMINI_API_BASE}/models/${chosenModel}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: fullPrompt }] }],
        generationConfig: {
          responseModalities: ['IMAGE', 'TEXT'],
          ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
        },
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) throw new Error(formatGoogleErr(res.status, await res.text(), '谷歌生图失败'));
    const data = await res.json();
    const parts = data.candidates?.[0]?.content?.parts || [];
    for (const p of parts) {
      const b64 = p.inlineData?.data || p.inline_data?.data;
      const mime = p.inlineData?.mimeType || p.inline_data?.mime_type || 'image/png';
      if (b64) {
        const ext = mime.includes('jpeg') ? 'jpg' : mime.includes('webp') ? 'webp' : 'png';
        return { buffer: Buffer.from(b64, 'base64'), ext, model: chosenModel, estUsd: 0.04 };
      }
    }
    throw new Error('谷歌生图未返回图像数据');
  }

  if (kind === 'video') {
    const chosenModel = model || DEFAULT_GOOGLE_MODELS.videoModels[0];
    const input = `${prompt} (aspect ratio ${aspectRatio}, around ${durationSec} seconds)`;
    const res = await fetch(`${GEMINI_API_BASE}/interactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ model: chosenModel, input }),
      signal: AbortSignal.timeout(300000),
    });
    if (!res.ok) throw new Error(formatGoogleErr(res.status, await res.text(), '谷歌官方视频失败'));
    let interaction = await res.json();
    if (interaction.id && ['in_progress', 'running', 'pending'].includes(String(interaction.status || '').toLowerCase())) {
      for (let i = 0; i < 60; i += 1) {
        await new Promise((r) => setTimeout(r, 4000));
        const pRes = await fetch(`${GEMINI_API_BASE}/interactions/${interaction.id}`, {
          headers: { 'x-goog-api-key': apiKey },
          signal: AbortSignal.timeout(15000),
        });
        if (!pRes.ok) continue;
        interaction = await pRes.json();
        const st = String(interaction.status || '').toLowerCase();
        if (st && !['in_progress', 'running', 'pending'].includes(st)) break;
      }
    }
    const vid = findVideoPayloadRecursive(interaction);
    if (!vid) throw new Error('谷歌视频响应里未找到 MP4 数据');
    let buffer;
    if (vid.base64) {
      buffer = Buffer.from(vid.base64, 'base64');
    } else {
      const dl = await fetch(vid.uri, {
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(120000),
      });
      if (!dl.ok) throw new Error(formatGoogleErr(dl.status, await dl.text(), '下载视频失败'));
      buffer = Buffer.from(await dl.arrayBuffer());
    }
    return { buffer, ext: 'mp4', model: chosenModel, estUsd: Number((durationSec * 0.05).toFixed(2)) };
  }

  // music
  const chosenModel = model || DEFAULT_GOOGLE_MODELS.musicModels[0];
  const vocal = instrumental ? 'Instrumental only, no vocals.' : 'Full song with vocals and lyrics.';
  const styleTxt = style && style !== '默认自由' ? `Style: ${style}. ` : '';
  const res = await fetch(`${GEMINI_API_BASE}/interactions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ model: chosenModel, input: `${vocal} ${styleTxt}${prompt}` }),
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error(formatGoogleErr(res.status, await res.text(), '谷歌 Lyria 作曲失败'));
  const interaction = await res.json();
  let b64 = '';
  let mime = 'audio/mpeg';
  const lyrics = [];
  for (const o of interaction.outputs || []) {
    const ot = String(o.type || '').toLowerCase();
    if ((ot === 'audio' || String(o.mime_type || '').startsWith('audio')) && o.data) {
      b64 = o.data;
      mime = o.mime_type || 'audio/mpeg';
    } else if (ot === 'text' && o.text) {
      lyrics.push(o.text);
    }
  }
  if (!b64 && interaction.output_audio?.data) {
    b64 = interaction.output_audio.data;
    mime = interaction.output_audio.mime_type || 'audio/mpeg';
  }
  if (interaction.output_text) lyrics.push(interaction.output_text);
  if (!b64) throw new Error('谷歌音乐接口未返回音频数据');
  return {
    buffer: Buffer.from(b64, 'base64'),
    ext: mime.includes('wav') ? 'wav' : 'mp3',
    model: chosenModel,
    lyrics: lyrics.join('\n').trim(),
    estUsd: 0.06,
  };
}
