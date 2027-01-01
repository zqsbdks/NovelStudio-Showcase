import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as colab from './colab-manager.js';
import * as colabDrive from './colab-drive-manager.js';
import * as mediaStore from './media-store.js';
import { renderQrSvg } from './qr-svg.js';
import {
  getOrCreateWebpThumb,
  runDailyAutoBackupIfNeeded,
  listAutoBackups,
  createBookBackupZip,
  importBookBackupZip,
  createServerMediaQueue,
} from './server-upgrades.js';

// ===== 漫画压缩包批量全彩上色管理器（支持 .zip / .cbz 全本流式上传、磁盘持久化书架、逐页上色、暂停续传与一键打包下载） =====
const mangaBatchJobs = new Map();
let latestMangaJobId = '';

function getMangaJobsRootDir() {
  return path.join(DATA_DIR, 'media', 'manga_jobs');
}

function getSortedColoredPages(job) {
  if (!job || !Array.isArray(job.coloredPages)) return [];
  return [...job.coloredPages].sort((a, b) => (Number(a.page) || 0) - (Number(b.page) || 0));
}

async function saveMangaJobMeta(job) {
  if (!job || !job.jobDir) return;
  try {
    const sortedColored = getSortedColoredPages(job);
    job.coloredPages = sortedColored;
    const payload = {
      id: job.id,
      archiveName: job.archiveName,
      status: job.status,
      startPage: job.startPage,
      endPage: job.endPage,
      currentPage: job.currentPage,
      pages: job.pages,
      coloredPages: sortedColored,
      failedPages: job.failedPages || [],
      error: job.error || '',
      coverRefUrl: job.coverRefUrl || '',
      coverRefFile: job.coverRefFile || '',
      lastPrompt: job.lastPrompt || '',
      lastNegativePrompt: job.lastNegativePrompt || '',
      lastModel: job.lastModel || 'qwen-image-standard',
      lastMangaDecensor: Boolean(job.lastMangaDecensor),
      prevPageColorRelay: String(job.prevPageColorRelay || ''),
      createdAt: job.createdAt || job.updatedAt || Date.now(),
      updatedAt: job.updatedAt || Date.now(),
    };
    const metaPath = path.join(job.jobDir, 'meta.json');
    const tmpPath = `${metaPath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    await fs.rename(tmpPath, metaPath);
  } catch (err) {
    console.warn('[MangaJob] 保存元数据失败：', err?.message || err);
  }
}

async function loadAllMangaJobsFromDisk() {
  const rootDir = getMangaJobsRootDir();
  try {
    await fs.mkdir(rootDir, { recursive: true });
    const entries = await fs.readdir(rootDir, { withFileTypes: true });
    let loaded = 0;
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const jobDir = path.join(rootDir, ent.name);
      const metaPath = path.join(jobDir, 'meta.json');
      try {
        const raw = await fs.readFile(metaPath, 'utf-8');
        const data = JSON.parse(raw);
        if (!data || !data.id || !Array.isArray(data.pages)) continue;
        const job = {
          id: String(data.id),
          archiveName: String(data.archiveName || 'manga.zip'),
          jobDir,
          pages: data.pages,
          status: data.status === 'running' ? 'stopped' : String(data.status || 'ready'),
          startPage: Number(data.startPage || 1) || 1,
          endPage: Number(data.endPage || data.pages.length) || data.pages.length,
          currentPage: Number(data.currentPage || 0) || 0,
          coloredPages: Array.isArray(data.coloredPages) ? data.coloredPages : [],
          failedPages: Array.isArray(data.failedPages) ? data.failedPages : [],
          stopRequested: false,
          activeAbort: null,
          error: String(data.error || ''),
          coverRefUrl: String(data.coverRefUrl || ''),
          coverRefFile: String(data.coverRefFile || ''),
          lastPrompt: String(data.lastPrompt || ''),
          lastNegativePrompt: String(data.lastNegativePrompt || ''),
          lastModel: String(data.lastModel || 'qwen-image-standard'),
          lastMangaDecensor: Boolean(data.lastMangaDecensor),
          prevPageColorRelay: String(data.prevPageColorRelay || ''),
          createdAt: Number(data.createdAt || data.updatedAt || Date.now()),
          updatedAt: Number(data.updatedAt || Date.now()),
        };
        job.coloredPages = getSortedColoredPages(job);
        mangaBatchJobs.set(job.id, job);
        loaded += 1;
      } catch {
        // ignore incomplete/non-meta directories
      }
    }
    const sorted = Array.from(mangaBatchJobs.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    if (sorted.length > 0) latestMangaJobId = sorted[0].id;
    if (loaded > 0) console.log(`[MangaJob] 已从磁盘恢复 ${loaded} 本漫画上色书架记录`);
  } catch (err) {
    console.warn('[MangaJob] 读取磁盘书架失败：', err?.message || err);
  }
}

function runPowerShellAsync(psScript, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message || 'PowerShell execution failed'));
        resolve(String(stdout || '').trim());
      },
    );
  });
}

function serializeMangaJob(job, { summaryOnly = false } = {}) {
  if (!job) return null;
  const sortedColored = getSortedColoredPages(job);
  const title = String(job.archiveName || '未命名漫画').replace(/\.(zip|cbz)$/i, '');
  const coverThumbUrl = job.coverRefUrl || sortedColored[0]?.url || job.pages[0]?.srcUrl || '';
  const latestColored = sortedColored.length > 0 ? sortedColored[sortedColored.length - 1] : null;
  const base = {
    id: job.id,
    title,
    archiveName: job.archiveName,
    totalPages: job.pages.length,
    status: job.status,
    startPage: job.startPage,
    endPage: job.endPage,
    currentPage: job.currentPage,
    doneCount: sortedColored.length,
    failedCount: (job.failedPages || []).length,
    error: job.error || '',
    allColoredCount: sortedColored.length,
    coverThumbUrl,
    coverRefUrl: job.coverRefUrl || '',
    latestColoredUrl: latestColored?.url || '',
    latestColoredPage: latestColored?.page || 0,
    createdAt: job.createdAt || job.updatedAt,
    updatedAt: job.updatedAt,
  };
  if (summaryOnly) return base;
  return {
    ...base,
    coloredPages: sortedColored,
    samplePages: job.pages.slice(0, 6).map((p) => ({ index: p.index, name: p.origName, url: p.srcUrl })),
  };
}

async function runMangaBatchWorker(job, { prompt, negativePrompt, model, hfToken, coverRefBase64 = '', mangaDecensor = false }) {
  let releaseGpu = null;
  try {
    releaseGpu = colab.acquireGpuTask('image', `漫画全本上色 · ${job.archiveName.slice(0, 18)}`);
  } catch (err) {
    job.status = 'error';
    job.error = err.message;
    job.updatedAt = Date.now();
    await saveMangaJobMeta(job);
    return;
  }
  job.status = 'running';
  job.stopRequested = false;
  job.error = '';
  job.updatedAt = Date.now();
  await saveMangaJobMeta(job);

  try {
    await colab.ensureGpuMode('media');
    const coloredDir = path.join(job.jobDir, 'colored');
    await fs.mkdir(coloredDir, { recursive: true });
    let effectiveCoverB64 = String(coverRefBase64 || '').trim();
    if (!effectiveCoverB64 && job.coverRefFile) {
      try {
        const cPath = path.join(job.jobDir, job.coverRefFile);
        const cBuf = await fs.readFile(cPath);
        const cExt = path.extname(cPath).toLowerCase();
        const cMime = cExt === '.png' ? 'image/png' : cExt === '.webp' ? 'image/webp' : 'image/jpeg';
        effectiveCoverB64 = `data:${cMime};base64,${cBuf.toString('base64')}`;
      } catch {}
    }
    const alreadyDoneSet = new Set(job.coloredPages.map((x) => x.page));

    for (let pNum = job.startPage; pNum <= job.endPage; pNum += 1) {
      if (job.stopRequested) {
        job.status = 'stopped';
        job.updatedAt = Date.now();
        await saveMangaJobMeta(job);
        break;
      }
      const pageObj = job.pages[pNum - 1];
      if (!pageObj) continue;
      if (alreadyDoneSet.has(pNum)) continue;

      job.currentPage = pNum;
      job.updatedAt = Date.now();

      const ctrl = new AbortController();
      job.activeAbort = ctrl;
      try {
        const rawBuf = await fs.readFile(pageObj.srcPath);
        const extLower = path.extname(pageObj.srcPath).toLowerCase();
        const mime = extLower === '.png' ? 'image/png' : extLower === '.webp' ? 'image/webp' : 'image/jpeg';
        const b64 = `data:${mime};base64,${rawBuf.toString('base64')}`;

        // 关键铁律：漫画上色永远只传当前漫画页单图 [b64]，绝不把彩色封面作为图2塞进多图编辑（否则 Qwen-Image 会把封面人物直接拼接到漫画页里导致画面崩坏、比例变 16:9 与文字变形！）
        const refList = [b64];
        const relayTxt = String(job.prevPageColorRelay || '').trim();
        const relayClause =
          relayTxt && relayTxt !== '无' && relayTxt.length >= 4
            ? ` 【上一页跨页锁色接力（严禁跳色！）】上一页人物配色记录：${relayTxt}。若本页出现同一人物或同款衣服/制服/配饰，请严格沿用上述发色、瞳色与服装颜色；白衬衫保持纯白（严禁偏蓝紫或涂成肉色），浅色衬衫与配饰颜色严禁漂移，同一页所有分镜内同一人物颜色必须完全一致。`
            : ' 【同页色彩一致性要求】白衬衫保持纯白（严禁涂成肉色），浅色衬衫与配饰颜色严禁漂移，同一页所有分镜内同一人物的发色、瞳色与衣服颜色必须 100% 一致。';
        const pagePrompt = `${prompt}${relayClause}`;
        const remoteRes = await postJsonNoTimeout('http://127.0.0.1:18081/generate/image', {
          body: JSON.stringify({
            prompt: pagePrompt,
            negativePrompt,
            style: '',
            aspectRatio: '3:4',
            model: model || 'qwen-image-standard',
            alphaMode: 'none',
            referenceImageBase64: b64,
            referenceImagesBase64: refList,
            useTargetSize: false,
            mangaColorize: true,
            mangaDecensor: Boolean(mangaDecensor),
            strength: 0.65,
            steps: 32,
            hfToken: String(hfToken || ''),
          }),
          signal: ctrl.signal,
        });
        const out = await remoteRes.json().catch(() => ({}));
        if (!remoteRes.ok || !out.ok || !out.dataBase64) {
          throw new Error(out.error || `云端上色失败 (${remoteRes.status})`);
        }
        const outName = `${String(pNum).padStart(4, '0')}.png`;
        const outPath = path.join(coloredDir, outName);
        await fs.writeFile(outPath, Buffer.from(out.dataBase64, 'base64'));
        const outUrl = `/media/manga_jobs/${job.id}/colored/${outName}`;
        job.coloredPages.push({ page: pNum, name: pageObj.origName, file: outName, url: outUrl });
        job.coloredPages = getSortedColoredPages(job);
        // 跨页自动接力锁色：用已常驻的 Qwen3-VL 花 ~1 秒提取本页人物发色与服装色传给下一页（静默容错，绝不阻塞出图）
        try {
          const relayRes = await postJsonNoTimeout('http://127.0.0.1:18081/image/describe-portrait', {
            body: JSON.stringify({
              imageBase64: `data:image/png;base64,${out.dataBase64}`,
              mode: 'manga_page_relay',
              hfToken: String(hfToken || ''),
            }),
            signal: AbortSignal.timeout(15000),
          });
          const relayOut = await relayRes.json().catch(() => ({}));
          const pt = String(relayOut?.paletteText || '').trim().replace(/\s+/g, ' ').slice(0, 120);
          if (relayRes.ok && relayOut?.ok && pt && pt !== '无' && pt.length >= 4) {
            job.prevPageColorRelay = pt;
          }
        } catch {}
        job.updatedAt = Date.now();
        await saveMangaJobMeta(job);
      } catch (pageErr) {
        if (job.stopRequested || ctrl.signal.aborted) {
          job.status = 'stopped';
          job.updatedAt = Date.now();
          await saveMangaJobMeta(job);
          break;
        }
        job.failedPages.push({ page: pNum, name: pageObj.origName, error: pageErr.message });
        job.updatedAt = Date.now();
        await saveMangaJobMeta(job);
      } finally {
        job.activeAbort = null;
      }
    }
    if (job.status === 'running') {
      job.status = 'done';
      job.updatedAt = Date.now();
      await saveMangaJobMeta(job);
    }
  } catch (err) {
    job.status = 'error';
    job.error = err.message || '漫画批量上色异常';
    job.updatedAt = Date.now();
    await saveMangaJobMeta(job);
  } finally {
    job.activeAbort = null;
    if (releaseGpu) releaseGpu();
  }
}

// 调用云端媒体服务：不设等待上限。
// Node 自带 fetch 最多等 5 分钟响应头，首次加载大模型或生成长视频会超过，报 “fetch failed”。
function postJsonNoTimeout(url, { headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const transport = u.protocol === 'https:' ? https : http;
    const payload = Buffer.from(body, 'utf-8');
    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers, 'Content-Length': payload.length },
      },
      (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          resolve({
            ok: resp.statusCode >= 200 && resp.statusCode < 300,
            status: resp.statusCode,
            json: async () => JSON.parse(text),
          });
        });
        resp.on('error', reject);
      }
    );
    req.setTimeout(0);
    req.on('error', (err) => {
      if (signal?.aborted) {
        const e = new Error('已取消生成');
        e.name = 'AbortError';
        reject(e);
      } else {
        reject(new Error(`连接云端媒体服务失败：${err.message}`));
      }
    });
    if (signal) {
      if (signal.aborted) return req.destroy();
      signal.addEventListener('abort', () => req.destroy(), { once: true });
    }
    req.end(payload);
  });
}

// 无超时上限的流式 POST（用于云端/本地大模型 SSE，避免 Node fetch 300s HeadersTimeoutError 掐断长耗时预填充或切模型）
function postStreamNoTimeout(url, { headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const transport = u.protocol === 'https:' ? https : http;
    const payload = Buffer.from(body, 'utf-8');
    const req = transport.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers, 'Content-Length': payload.length },
      },
      (resp) => {
        const status = resp.statusCode || 502;
        const ok = status >= 200 && status < 300;
        resolve({
          ok,
          status,
          resp,
          text: () =>
            new Promise((resTxt, rejTxt) => {
              const chunks = [];
              resp.on('data', (c) => chunks.push(c));
              resp.on('end', () => resTxt(Buffer.concat(chunks).toString('utf-8')));
              resp.on('error', rejTxt);
            }),
        });
      }
    );
    req.setTimeout(0);
    req.on('error', (err) => {
      if (signal?.aborted) {
        const e = new Error('已取消生成');
        e.name = 'AbortError';
        reject(e);
      } else {
        reject(err);
      }
    });
    if (signal) {
      if (signal.aborted) {
        req.destroy();
        const e = new Error('已取消生成');
        e.name = 'AbortError';
        return reject(e);
      }
      signal.addEventListener('abort', () => req.destroy(), { once: true });
    }
    req.end(payload);
  });
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 3880);
const CLOUD_SHOWCASE = process.env.CLOUD_SHOWCASE === '1';
const SHOWCASE_DEMO_BASE_URL = 'https://demo.novelstudio.showcase/v1';

function getCloudShowcaseColabStatus() {
  return {
    cliInstalled: false,
    authenticated: false,
    accountEmail: '',
    usageSummary: 'Cloud Showcase Demo Mode',
    status: 'idle',
    sessionName: '',
    gpu: 'Cloud Run',
    modelPreset: 'showcase-demo',
    authUrl: '',
    needsAuthCode: false,
    driveAuthUrl: '',
    driveMounted: false,
    activeEndpoint: '',
    activeModel: 'novelstudio-showcase-demo',
    activeApiKey: '',
    activeGpuInfo: 'Cloud Run · Showcase Demo',
    gpuMode: 'none',
    activeTask: null,
    activeTasks: [],
    vramStatus: {
      usedGb: 0,
      totalGb: 96,
      freeGb: 96,
      gpu: 'Cloud Run · Showcase Mode',
      residentModels: ['Showcase-SSE-Demo'],
      canCoexistWriteImage: false,
    },
    sessionsRaw: [],
    hasActiveSessions: false,
    lastError: '',
    logs: ['[Cloud Showcase] クラウドデモモードで起動中（APIキー不要でストリーミング生成を体験可能）'],
    cloudShowcase: true,
  };
}

function isCloudShowcaseDemoRequest(baseUrl, model) {
  if (!CLOUD_SHOWCASE) return false;
  const u = String(baseUrl || '').trim().toLowerCase();
  const m = String(model || '').trim().toLowerCase();
  return (
    !u ||
    u === SHOWCASE_DEMO_BASE_URL.toLowerCase() ||
    u.includes('demo.novelstudio.showcase') ||
    /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\b/i.test(u) ||
    m === 'novelstudio-showcase-demo'
  );
}

async function handleCloudShowcaseAiStream(req, res, body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const allText = messages.map((m) => String(m?.content || '')).join('\n');
  const lastUserMsg = [...messages].reverse().find((m) => m?.role === 'user')?.content || '';
  const lastUserText = String(lastUserMsg || '').trim();
  const preferZh = /[\u4e00-\u9fff]/.test(lastUserText) && !/[\u3040-\u30ff]/.test(lastUserText);
  const isRpg = /RPG|ターン|選択肢|行動|世界状態|worldState|ステータス/i.test(allText);
  const isAssistant = /助手|質問|相談|アドバイス|レビュー|大綱|アウトライン|プロット|伏線/i.test(lastUserText);

  let thinkText = '';
  let proseText = '';
  if (isRpg) {
    thinkText = preferZh
      ? '读取当前场景状态与人物记忆，推进一回合剧情并生成三个分支选项。'
      : '現在のシーン状態とキャラクター記憶を照合し、1ターンの描写と3つの選択肢を構成します。';
    proseText = preferZh
      ? `地下档案库的金属门发出一声低沉的泄压声，走廊尽头的琥珀色警示灯恰好闪烁了一下。\n\n苏瑶将手电光束压低，照向地面上一道尚未干透的鞋印：「比我们早到不超过十分钟——而且对方拿走了第三号星图盒。」\n\n终端屏幕轻轻震动，跳出一条匿名加密回执：` + '「若想查清空白三日的真相，请于零点十五分前往旧观测塔。」' + `\n\n---\n【下一步建议】\n1. 立刻沿着鞋印追往旧观测塔\n2. 先用终端解析匿名回执的发射源坐标\n3. 留在档案库检查第三号星图盒残留的编号`
      : `地下書庫の気密扉が低い減圧音を立てて開き、廊下の奥で琥珀色の警告灯が一度だけ静かに瞬いた。\n\n蘇瑶がライトの光を床へ落とすと、まだ乾ききっていない靴跡が書架の間へと続いている。「私たちより十分も前に誰かが入っていたわ。しかも第三星図ケースだけが空になっている」\n\nその瞬間、林淵の携帯端末が微かに震え、差出人不明の暗号ログが届いた——『空白の三日間の記録を望むなら、零時十五分に旧観測塔へ』。\n\n---\n【次の行動案】\n1. 靴跡を追って旧観測塔へ向かう\n2. 端末で暗号ログの発信座標を逆探知する\n3. 第三星図ケースの棚に残された管理番号を調べる`;
  } else if (isAssistant) {
    thinkText = preferZh
      ? '结合《星穹档案》当前设定与未回收伏笔，整理可执行的结构建议。'
      : '『星穹アーカイブ』の現行設定と未回収伏線を踏まえ、構成案を整理します。';
    proseText = preferZh
      ? `【Cloud Showcase 演示模式 · 创作助手建议】\n\n1. **伏笔呼应**：可将「空白三日建设记录」与「零点闪烁的琥珀警示灯」绑定为同一套定时维护协议。\n2. **节奏控制**：下一节建议保持紧凑的双人对话，先通过旧图纸上的笔迹差异制造怀疑，再引出第三位证人。\n3. **镜头感细节**：多利用强化玻璃外的雨声、轨道时钟跳动与冷暖色灯光对比，强化静谧悬疑氛围。\n\n（提示：点击右上角「模型设置」填入您自己的 Gemini / OpenAI 兼容 API Key，即可无缝切换为真实大模型生成。）`
      : `【Cloud Showcase デモモード · 執筆アシスタント提案】\n\n1. **伏線の接続**：「欠落した三日間の建設記録」と「午前零時の琥珀色警告灯」を、同一の自動メンテナンス信号として結びつけると説得力が高まります。\n2. **テンポ設計**：次シーンでは短い掛け合いを軸に、設計図の筆跡の違和感から第三の証人の存在へ繋ぐ構成が効果的です。\n3. **映像的ディテール**：強化ガラスを滑る雨音・軌道時計の秒針・琥珀色と蒼白の照明対比を活かすと、静謐な緊張感が際立ちます。\n\n（※右上の「モデル設定」にご自身の Gemini / OpenAI 互換 API キーを入力すると、本番 LLM に切り替えて利用できます。）`;
  } else {
    thinkText = preferZh
      ? '承接上文雨夜地下书库氛围，保持林渊与苏瑶的人设一致性与电影感叙事节奏。'
      : '前章の雨音と地下書庫の静謐な空気感を引き継ぎ、林淵と蘇瑶の人物設定を保ったまま続編を生成します。';
    proseText = preferZh
      ? `\n\n地下书库的铜锁转动半圈，沉闷的机括声在空荡的廊道里荡出短促的回音。林渊推开铁门，一股混着旧纸纤维与微弱臭氧的冷空气迎面扑来。\n\n「三号档案柜的封条被人重新贴过。」苏瑶指尖停在玻璃门边缘，镜片映出终端屏幕上跳动的蓝色波形，「时间戳显示，就在十二分钟前——恰好是那盏琥珀灯熄灭的瞬间。」\n\n林渊没有立刻去拉抽屉，而是俯身看向台面上的青铜罗盘。指针正缓缓偏离磁北，直指向轨道站最底层那片在蓝图上被刻意留白的扇区。\n\n*（Cloud Showcase 实时 SSE 流式演示输出——填入自有 API Key 即可切换任意大模型）*`
      : `\n\n真鍮の鍵が半回転すると、重い錠前が乾いた音を立てて外れた。林淵が気密扉を押し開けると、古い紙の繊維と微かなオゾンが混ざった冷気が廊下から流れ込む。\n\n「第三書架の封印テープ、貼り直されているわ」蘇瑶がガラス扉の縁に指を添えた。端末の青い波形が小さく跳ねる。「タイムスタンプは十二分前——あの琥珀色の灯りが一瞬だけ揺らいだ時刻と一致している」\n\n林淵は引き出しへ手を伸ばす前に、机上に置いた真鍮のコンパスを見下ろした。磁針は静かに北を外れ、設計図上で三日分の記録が抜け落ちた最下層セクターを真っ直ぐに指していた。\n\n*（Cloud Showcase リアルタイム SSE ストリーミングデモ出力／右上のモデル設定からご自身の API キーで実モデル接続も可能です）*`;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  req.on('close', () => { closed = true; });
  res.on('close', () => { closed = true; });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chunkText = (str, size) => {
    const out = [];
    for (let i = 0; i < str.length; i += size) out.push(str.slice(i, i + size));
    return out;
  };

  if (body?.enableThinking !== false && thinkText) {
    for (const piece of chunkText(thinkText, 12)) {
      if (closed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: piece } }] })}\n\n`);
      await sleep(16);
    }
  }
  for (const piece of chunkText(proseText, 8)) {
    if (closed || res.writableEnded) return;
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
    await sleep(18);
  }
  if (!closed && !res.writableEnded) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

function getLanNetworkInfo(customPort = PORT) {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    const isVirtual = /vethernet|wsl|hyper-v|vmware|virtualbox|docker|loopback|tailscale|zerotier/i.test(name);
    for (const info of list) {
      if (!info || info.family !== 'IPv4' || info.internal) continue;
      if (info.address.startsWith('169.254.')) continue;
      const priority =
        !isVirtual && info.address.startsWith('192.168.')
          ? 1
          : !isVirtual && info.address.startsWith('10.')
            ? 2
            : !isVirtual
              ? 3
              : 9;
      candidates.push({
        name,
        ip: info.address,
        url: `http://${info.address}:${customPort}`,
        isVirtual,
        priority,
      });
    }
  }
  candidates.sort((a, b) => a.priority - b.priority);
  const primary = candidates[0] || null;
  return {
    port: customPort,
    primaryUrl: primary ? primary.url : `http://127.0.0.1:${customPort}`,
    primaryIp: primary ? primary.ip : '127.0.0.1',
    interfaces: candidates,
  };
}

// ===== 外网 4G/5G 流量访问（Cloudflare / Serveo / localhost.run 多通道自动切换 + 口令保护） =====
function resolveCloudflaredBin() {
  const candidates = [
    path.join(DATA_DIR, 'bin', 'cloudflared.exe'),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
    'C:\\Program Files\\cloudflared\\cloudflared.exe',
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return 'cloudflared';
}

const tunnelState = {
  proc: null,
  active: false,
  starting: false,
  startPromise: null,
  publicUrl: '',
  publicHost: '',
  provider: '',
  pin: '',
  error: '',
};

function generateTunnelPin() {
  return String(crypto.randomInt(100000, 999999));
}

function getTunnelPublicStatus() {
  const authUrl = tunnelState.active && tunnelState.publicUrl
    ? `${tunnelState.publicUrl}/?pin=${encodeURIComponent(tunnelState.pin)}`
    : '';
  return {
    active: tunnelState.active,
    starting: tunnelState.starting,
    publicUrl: tunnelState.publicUrl,
    provider: tunnelState.provider,
    pin: tunnelState.pin,
    authUrl,
    error: tunnelState.error,
  };
}

function stopRemoteTunnel() {
  if (tunnelState.proc) {
    try {
      tunnelState.proc.kill('SIGTERM');
    } catch {}
    tunnelState.proc = null;
  }
  tunnelState.active = false;
  tunnelState.starting = false;
  tunnelState.publicUrl = '';
  tunnelState.publicHost = '';
  tunnelState.provider = '';
  tunnelState.error = '';
}

function tryStartSingleTunnelProvider({ name, cmd, args, urlRegex, connectTimeoutMs = 12000, probeAttempts = 6, probeDelayMs = 1200 }) {
  return new Promise((resolve) => {
    let settled = false;
    let urlDetected = false;
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const done = (ok, info = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        try { child.kill('SIGTERM'); } catch {}
      }
      resolve({ ok, child: ok ? child : null, ...info });
    };

    const timer = setTimeout(() => {
      done(false, { error: `${name} 启动超时` });
    }, connectTimeoutMs + probeAttempts * (probeDelayMs + 2600));

    const onChunk = (buf) => {
      if (settled || urlDetected) return;
      const text = buf.toString('utf8');
      const m = text.match(urlRegex);
      if (!m) return;
      urlDetected = true;
      const pubUrl = m[0];
      let pubHost = '';
      try { pubHost = new URL(pubUrl).hostname.toLowerCase(); } catch {}
      tunnelState.publicUrl = pubUrl;
      tunnelState.publicHost = pubHost;
      // 真实公网探活：Cloudflare 先用 DoH(1.1.1.1) 等域名生效再探活，防止本机 DNS 提前缓存 NXDOMAIN！
      (async () => {
        let verified = false;
        let dohReady = name !== 'cloudflare';
        for (let attempt = 0; attempt < probeAttempts; attempt++) {
          if (settled) return;
          if (!dohReady && pubHost) {
            try {
              const dohRes = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(pubHost)}&type=A`, {
                headers: { Accept: 'application/dns-json' },
                signal: AbortSignal.timeout(3000),
              });
              const dohJson = await dohRes.json();
              if (dohJson?.Status === 0 && Array.isArray(dohJson?.Answer) && dohJson.Answer.length > 0) {
                dohReady = true;
                // 等 2.5 秒让本地运营商 DNS 与 1.1.1.1 同步，防止 Windows 提前负缓存 NXDOMAIN
                await new Promise((r) => setTimeout(r, 2500));
              }
            } catch {}
            if (!dohReady) {
              await new Promise((r) => setTimeout(r, probeDelayMs));
              continue;
            }
          }
          try {
            const probe = await fetch(pubUrl, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(3500) });
            if (probe.status === 401 || probe.status === 200 || probe.status === 302) {
              verified = true;
              break;
            }
          } catch {}
          await new Promise((r) => setTimeout(r, probeDelayMs));
        }
        if (settled) return;
        if (verified) {
          done(true, { provider: name, publicUrl: pubUrl, publicHost: pubHost });
        } else {
          done(false, { error: `${name} 域名解析或公网连通自检未通过 (${pubUrl})` });
        }
      })();
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('error', (err) => done(false, { error: `${name} 启动失败：${err.message}` }));
    child.on('exit', (code) => {
      if (!settled) done(false, { error: `${name} 提前退出 (code=${code})` });
    });
  });
}

async function startRemoteTunnel(customPin = '', customPort = PORT, preferredProvider = '') {
  if (tunnelState.active && tunnelState.publicUrl && (!preferredProvider || tunnelState.provider === preferredProvider)) {
    if (customPin && String(customPin).trim().length >= 4) {
      tunnelState.pin = String(customPin).trim().slice(0, 24);
    }
    return getTunnelPublicStatus();
  }
  if (tunnelState.starting && tunnelState.startPromise) {
    return tunnelState.startPromise;
  }
  stopRemoteTunnel();
  tunnelState.starting = true;
  tunnelState.error = '';
  tunnelState.pin = (customPin && String(customPin).trim().length >= 4)
    ? String(customPin).trim().slice(0, 24)
    : (tunnelState.pin || generateTunnelPin());

  const startPromise = (async () => {
    const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
    const allProviders = [
      {
        name: 'cloudflare',
        cmd: resolveCloudflaredBin(),
        args: ['tunnel', '--url', `http://127.0.0.1:${customPort}`, '--no-autoupdate'],
        urlRegex: /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i,
        connectTimeoutMs: 12000,
        probeAttempts: 18,
        probeDelayMs: 1500,
      },
      {
        name: 'serveo',
        cmd: 'ssh',
        args: [
          '-o', 'StrictHostKeyChecking=no',
          '-o', `UserKnownHostsFile=${nullDev}`,
          '-o', 'ServerAliveInterval=30',
          '-o', 'ExitOnForwardFailure=yes',
          '-R', `80:127.0.0.1:${customPort}`,
          'serveo.net',
        ],
        urlRegex: /https:\/\/[a-z0-9.-]+\.(?:serveo\.net|serveousercontent\.com)/i,
        connectTimeoutMs: 10000,
        probeAttempts: 6,
        probeDelayMs: 1000,
      },
      {
        name: 'localhost.run',
        cmd: 'ssh',
        args: [
          '-o', 'StrictHostKeyChecking=no',
          '-o', `UserKnownHostsFile=${nullDev}`,
          '-o', 'ServerAliveInterval=30',
          '-o', 'ExitOnForwardFailure=yes',
          '-R', `80:127.0.0.1:${customPort}`,
          'nokey@localhost.run',
          '--', '--output', 'json',
        ],
        urlRegex: /https:\/\/[a-z0-9.-]+\.lhr\.life/i,
        connectTimeoutMs: 10000,
        probeAttempts: 6,
        probeDelayMs: 1000,
      },
    ];
    const providers = preferredProvider
      ? [
          ...allProviders.filter((p) => p.name === preferredProvider),
          ...allProviders.filter((p) => p.name !== preferredProvider),
        ]
      : allProviders;

    const errs = [];
    for (const p of providers) {
      const r = await tryStartSingleTunnelProvider(p);
      if (r.ok && r.child && r.publicUrl) {
        const child = r.child;
        tunnelState.proc = child;
        tunnelState.publicUrl = r.publicUrl;
        tunnelState.publicHost = r.publicHost || '';
        tunnelState.provider = r.provider || p.name;
        tunnelState.active = true;
        tunnelState.starting = false;
        tunnelState.error = '';
        child.on('exit', () => {
          if (tunnelState.proc === child) {
            tunnelState.proc = null;
            tunnelState.active = false;
            tunnelState.publicUrl = '';
            tunnelState.publicHost = '';
            tunnelState.provider = '';
          }
        });
        console.log(`[Remote Tunnel] 外网 4G/5G 隧道已完全就绪（${tunnelState.provider}）：${tunnelState.publicUrl}（口令：${tunnelState.pin}）`);
        if (tunnelState.startPromise === startPromise) tunnelState.startPromise = null;
        return getTunnelPublicStatus();
      }
      errs.push(r.error || `${p.name} 不可用`);
    }

    const errMsg = `全部外网隧道通道暂不可用（${errs.join('；')}）`;
    stopRemoteTunnel();
    tunnelState.error = errMsg;
    if (tunnelState.startPromise === startPromise) tunnelState.startPromise = null;
    return getTunnelPublicStatus();
  })();

  tunnelState.startPromise = startPromise;
  return await startPromise;
}

process.on('exit', () => {
  stopRemoteTunnel();
  try {
    if (globalThis.__cutoutDaemon?.proc && !globalThis.__cutoutDaemon.proc.killed) {
      globalThis.__cutoutDaemon.proc.kill();
    }
  } catch {}
});

function parseCookieHeader(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function renderPinLockHtml(errMsg = '') {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1"/><title>墨境工坊 · 安全验证</title><style>body{margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;background:#0d111a;color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;padding:20px;box-sizing:border-box}.card{width:100%;max-width:360px;background:#161c28;border:1px solid #2b3548;border-radius:16px;padding:24px;text-align:center;box-shadow:0 16px 40px rgba(0,0,0,.5)}h2{margin:0 0 8px;font-size:20px}p{margin:0 0 18px;font-size:13px;color:#94a3b8;line-height:1.5}input{width:100%;box-sizing:border-box;padding:12px 14px;border-radius:10px;border:1px solid #3b4a66;background:#0f141e;color:#fff;font-size:18px;text-align:center;letter-spacing:4px;margin-bottom:12px}button{width:100%;padding:12px;border:none;border-radius:10px;background:#3b82f6;color:#fff;font-size:16px;font-weight:600;cursor:pointer}.err{color:#f87171;font-size:13px;margin-bottom:10px}</style></head><body><div class="card"><h2>🔒 墨境工坊 · 外网口令</h2><p>当前正通过外网流量隧道访问，请输入电脑端「📱 手机端」弹窗里的访问口令。</p>${errMsg ? `<div class="err">${errMsg}</div>` : ''}<form method="GET" action="/"><input name="pin" type="password" inputmode="numeric" autocomplete="off" placeholder="输入口令" autofocus required/><button type="submit">进入墨境工坊</button></form></div></body></html>`;
}
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : (existsSync(path.resolve(__dirname, '..', 'data'))
      ? path.resolve(__dirname, '..', 'data')
      : (existsSync('F:\\NovelStudio\\data') ? 'F:\\NovelStudio\\data' : 'D:\\NovelStudioData'));
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const BOOKS_DIR = path.join(DATA_DIR, 'books');
const TRASH_CHAPTERS_DIR = path.join(DATA_DIR, 'trash', 'chapters');
const RPG_DIR = path.join(DATA_DIR, 'rpg_sessions');
const RPG_CARDS_DIR = path.join(DATA_DIR, 'media', 'rpg_cards');

// ===== 互动 RPG 存档与角色卡（PNG/JSON）PNG / JSON 角色卡 + 世界书解析器 =====
function extractPngCharacterCardCardJson(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!buf.subarray(0, 8).equals(PNG_SIG)) return null;
  let offset = 8;
  const found = {};
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buf.length) break;
    const chunk = buf.subarray(dataStart, dataEnd);
    if (type === 'tEXt') {
      const nul = chunk.indexOf(0);
      if (nul > 0) {
        const key = chunk.subarray(0, nul).toString('latin1').toLowerCase();
        if (key === 'chara' || key === 'ccv3') {
          found[key] = chunk.subarray(nul + 1).toString('latin1').trim();
        }
      }
    } else if (type === 'zTXt') {
      const nul = chunk.indexOf(0);
      if (nul > 0 && nul + 2 <= chunk.length) {
        const key = chunk.subarray(0, nul).toString('latin1').toLowerCase();
        if (key === 'chara' || key === 'ccv3') {
          try {
            found[key] = zlib.inflateSync(chunk.subarray(nul + 2)).toString('utf-8').trim();
          } catch {}
        }
      }
    } else if (type === 'iTXt') {
      const nul1 = chunk.indexOf(0);
      if (nul1 > 0 && nul1 + 3 <= chunk.length) {
        const key = chunk.subarray(0, nul1).toString('latin1').toLowerCase();
        if (key === 'chara' || key === 'ccv3') {
          const compFlag = chunk[nul1 + 1];
          let pos = nul1 + 3;
          const nul2 = chunk.indexOf(0, pos);
          if (nul2 >= 0) {
            const nul3 = chunk.indexOf(0, nul2 + 1);
            if (nul3 >= 0) {
              const rawText = chunk.subarray(nul3 + 1);
              try {
                found[key] = (compFlag === 1 ? zlib.inflateSync(rawText) : rawText).toString('utf-8').trim();
              } catch {}
            }
          }
        }
      }
    }
    offset = dataEnd + 4;
    if (type === 'IEND') break;
  }
  const encoded = found.ccv3 || found.chara;
  if (!encoded) return null;
  const tryParse = (s) => {
    try { return JSON.parse(s); } catch { return null; }
  };
  let parsed = tryParse(encoded);
  if (!parsed) {
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf-8');
      parsed = tryParse(decoded);
    } catch {}
  }
  return parsed;
}

function normalizeCharacterCardLoreEntries(rawBook) {
  if (!rawBook || typeof rawBook !== 'object') return [];
  let list = [];
  if (Array.isArray(rawBook.entries)) list = rawBook.entries;
  else if (rawBook.entries && typeof rawBook.entries === 'object') list = Object.values(rawBook.entries);
  else if (Array.isArray(rawBook)) list = rawBook;
  return list
    .map((e, idx) => {
      if (!e || typeof e !== 'object') return null;
      const keysRaw = Array.isArray(e.keys) ? e.keys : Array.isArray(e.key) ? e.key : typeof e.keys === 'string' ? e.keys.split(/[,，\n]/) : [];
      const keys = keysRaw.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 16);
      const content = String(e.content || '').trim();
      if (!content) return null;
      return {
        id: `lore_${idx}_${crypto.randomBytes(2).toString('hex')}`,
        title: String(e.comment || e.name || keys[0] || `条目 #${idx + 1}`).trim().slice(0, 60),
        keys,
        content: content.slice(0, 4000),
        constant: Boolean(e.constant || e.alwaysActive || keys.length === 0),
        enabled: e.enabled !== false && e.disable !== true,
      };
    })
    .filter(Boolean)
    .slice(0, 120);
}

function parseCharacterCardPayload(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return null;
  // Standalone Lorebook / World Info JSON
  if (rawObj.entries && !rawObj.name && !rawObj.data?.name) {
    const lorebook = normalizeCharacterCardLoreEntries(rawObj);
    if (lorebook.length === 0) return null;
    return {
      kind: 'lorebook',
      name: String(rawObj.name || '导入世界书').trim(),
      lorebook,
    };
  }
  const d = rawObj.data && typeof rawObj.data === 'object' ? rawObj.data : rawObj;
  const name = String(d.name || rawObj.name || '未命名角色卡').trim();
  const description = String(d.description || rawObj.description || '').trim();
  const personality = String(d.personality || rawObj.personality || '').trim();
  const scenario = String(d.scenario || rawObj.scenario || '').trim();
  const firstMes = String(d.first_mes || rawObj.first_mes || '').trim();
  const altGreetings = Array.isArray(d.alternate_greetings)
    ? d.alternate_greetings.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 10)
    : [];
  const systemPrompt = String(d.system_prompt || rawObj.system_prompt || '').trim();
  const postHistory = String(d.post_history_instructions || '').trim();
  const tags = Array.isArray(d.tags) ? d.tags.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 12) : [];
  const lorebook = normalizeCharacterCardLoreEntries(d.character_book || rawObj.character_book);
  return {
    kind: 'card',
    spec: String(rawObj.spec || (rawObj.data ? 'chara_card_v2' : 'chara_card_v1')),
    name,
    description: description.slice(0, 16000),
    personality: personality.slice(0, 4000),
    scenario: scenario.slice(0, 6000),
    firstMes: firstMes.slice(0, 8000),
    alternateGreetings: altGreetings,
    systemPrompt: systemPrompt.slice(0, 6000),
    postHistory: postHistory.slice(0, 3000),
    tags,
    lorebook,
  };
}

async function listRpgSessions() {
  await fs.mkdir(RPG_DIR, { recursive: true });
  const files = await fs.readdir(RPG_DIR);
  const list = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(await fs.readFile(path.join(RPG_DIR, f), 'utf-8'));
      if (!rec?.id) continue;
      const turns = Array.isArray(rec.turns) ? rec.turns : [];
      const firstCharAvatar = (Array.isArray(rec.characters) ? rec.characters.find((c) => c?.avatarUrl)?.avatarUrl : '') || rec.coverAvatar || '';
      list.push({
        id: rec.id,
        title: rec.title || '未命名 RPG 存档',
        sourceType: rec.sourceType || 'custom',
        bookId: rec.bookId || '',
        playerName: rec.playerName || '我',
        turnCount: turns.filter((t) => t?.role === 'assistant').length,
        location: rec.worldState?.location || '',
        time: rec.worldState?.time || '',
        characterCount: Array.isArray(rec.characters) ? rec.characters.length : 0,
        loreCount: Array.isArray(rec.lorebook) ? rec.lorebook.length : 0,
        avatarUrl: firstCharAvatar,
        updatedAt: rec.updatedAt || rec.createdAt || '',
      });
    } catch {}
  }
  return list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
}

async function listRpgLibraryCards() {
  await fs.mkdir(RPG_CARDS_DIR, { recursive: true });
  const metaPath = path.join(RPG_CARDS_DIR, 'library_meta.json');
  const metaMap = new Map();
  try {
    const rawMeta = JSON.parse(await fs.readFile(metaPath, 'utf-8'));
    for (const m of (rawMeta?.cards || [])) {
      if (m?.fileName) metaMap.set(m.fileName, m);
    }
  } catch {}

  const files = await fs.readdir(RPG_CARDS_DIR);
  const cards = [];
  for (const fileName of files) {
    if (fileName === 'library_meta.json') continue;
    const lower = fileName.toLowerCase();
    if (!lower.endsWith('.png') && !lower.endsWith('.json')) continue;
    const fullPath = path.join(RPG_CARDS_DIR, fileName);
    const meta = metaMap.get(fileName);
    const avatarUrl = lower.endsWith('.png') ? `/media/rpg_cards/${encodeURIComponent(fileName)}` : '';
    if (meta) {
      cards.push({
        fileName,
        name: meta.name || meta.displayTitle || fileName,
        displayTitle: meta.displayTitle || meta.name || fileName,
        category: meta.category || '社区成品卡',
        stars: Number(meta.stars || 0),
        author: meta.author || '',
        tags: Array.isArray(meta.tags) ? meta.tags : [],
        tagline: meta.tagline || '',
        spec: meta.spec || 'chara_card_v2',
        greetingCount: Number(meta.greetingCount || 1),
        loreCount: Number(meta.loreCount || 0),
        isGeneral: true,
        origLang: meta.origLang || 'zh',
        zhGreetings: Array.isArray(meta.zhGreetings) ? meta.zhGreetings : [],
        avatarUrl,
        source: meta.source || 'community',
      });
      continue;
    }
    try {
      const buf = await fs.readFile(fullPath);
      const rawObj = lower.endsWith('.png') ? extractPngCharacterCardCardJson(buf) : JSON.parse(buf.toString('utf-8'));
      const parsed = parseCharacterCardPayload(rawObj);
      if (!parsed || parsed.kind !== 'card') continue;
      cards.push({
        fileName,
        name: parsed.name || fileName,
        displayTitle: parsed.name || fileName,
        category: '本地卡包',
        stars: 0,
        author: '本地导入',
        tags: (parsed.tags || []).slice(0, 6),
        tagline: String(parsed.scenario || parsed.description || '').replace(/\s+/g, ' ').slice(0, 90),
        spec: parsed.spec || 'chara_card_v2',
        greetingCount: (parsed.firstMes ? 1 : 0) + (parsed.alternateGreetings || []).length,
        loreCount: (parsed.lorebook || []).length,
        avatarUrl,
        source: 'local',
      });
    } catch {}
  }
  cards.sort((a, b) => (b.stars - a.stars) || String(a.displayTitle).localeCompare(String(b.displayTitle), 'zh-CN'));
  return cards;
}

async function loadRpgLibraryCard(fileName) {
  const safeName = path.basename(String(fileName || '').trim());
  if (!safeName || safeName !== String(fileName || '').trim() || safeName === 'library_meta.json') {
    return null;
  }
  const lower = safeName.toLowerCase();
  if (!lower.endsWith('.png') && !lower.endsWith('.json')) return null;
  const fullPath = path.join(RPG_CARDS_DIR, safeName);
  if (!existsSync(fullPath)) return null;
  const buf = await fs.readFile(fullPath);
  const rawObj = lower.endsWith('.png') ? extractPngCharacterCardCardJson(buf) : JSON.parse(buf.toString('utf-8'));
  const parsed = parseCharacterCardPayload(rawObj);
  if (!parsed) return null;
  const avatarUrl = lower.endsWith('.png') ? `/media/rpg_cards/${encodeURIComponent(safeName)}` : '';
  return { ...parsed, avatarUrl, fileName: safeName };
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
};

function sendWindowsDesktopNotification(title, body) {
  try {
    const tB64 = Buffer.from(String(title || '墨境工坊').slice(0, 120), 'utf-8').toString('base64');
    const bB64 = Buffer.from(String(body || '').slice(0, 240), 'utf-8').toString('base64');
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
      '[System.Media.SystemSounds]::Asterisk.Play()',
      `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${tB64}'))`,
      `$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${bB64}'))`,
      '$n = New-Object System.Windows.Forms.NotifyIcon',
      '$n.Icon = [System.Drawing.SystemIcons]::Information',
      '$n.BalloonTipTitle = $t',
      '$n.BalloonTipText = $b',
      "$n.BalloonTipIcon = 'Info'",
      '$n.Visible = $true',
      '$n.ShowBalloonTip(5000)',
      'Start-Sleep -Milliseconds 5200',
      '$n.Dispose()',
    ].join('; ');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, detached: true, stdio: 'ignore' }
    );
    child.on('error', () => {});
    child.unref();
  } catch {
    // non-fatal desktop notify fallback
  }
}

async function resolveGeminiApiKeyFromSettings(overrideKey = '') {
  if (String(overrideKey || '').trim()) return String(overrideKey).trim();
  const s = await readSettings();
  const prof = (s.profiles || []).find((p) =>
    /googleapis\.com/i.test(String(p.baseUrl || ''))
  );
  return String(prof?.apiKey || '').trim();
}

const DEFAULT_SYSTEM_PROMPT = `你是一位文笔老辣、极富画面感与人物张力的中文长篇小说主笔作家。请严格依据【小说圣经】（大纲、世界观、文风、出场人物卡、未回收伏笔、前情梗概与上章结尾）进行高质量创作，确保长篇连贯、人设不崩、伏笔不断线。

【核心笔法与去 AI 味铁律】
1. 刀锋白描、戒掉虚弱缓冲词：紧贴视角人物当下的所见、所听、所触，直接用精准动词、具体物件、光影与肢体微反应落笔；少用“有点、有些、稍微、似乎、不禁、忍不住”等软弱词；指代在场人物一律用自然简称或“他/她”，避免机械重复全名与公文腔。
2. 活人对话与潜台词：现实中说话有停顿、打断、答非所问与半截话；绝不把【本轮创作指令】原句或设定表塞进台词里念，对话标签尽量用“说/问”或伴随动作带出语气，多靠眼神、动作与沉默推动张力。
3. 节奏凌厉与干净收尾：长短句交替，把同一动作与画面的句子自然合在一段里；避免“不是X而是Y”辩论句、三连排比与章末感悟升华；章末停在一个具体动作、画面或半句话上；直接输出正文，不输出标题或元话语。
4. 设定与细节零误差：严格遵守【人物卡】中的身高、外貌、衣着、性格底色与关系阶段，前后物理细节连贯不穿帮。
5. 紧扣核心冲突写透：把 75% 以上篇幅聚焦在本轮指令的核心场景与戏剧张力上，避免开头拖沓水过渡或草率跳过关键过程，保持电影感叙事。`;

function createDefaultSettings() {
  const defaultProfiles = [
    {
      id: 'colab-96g',
      name: 'Colab 96G 云端开源模型',
      baseUrl: '',
      apiKey: '',
      model: '',
    },
    {
      id: 'gemini-ultra',
      name: 'Google Gemini Ultra API（备用/对比）',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: '',
      model: 'gemini-2.5-pro',
    },
  ];
  if (CLOUD_SHOWCASE) {
    defaultProfiles.unshift({
      id: 'cloud-showcase-demo',
      name: 'Cloud Showcase Demo（APIキー不要・SSEリアルタイム実演）',
      baseUrl: SHOWCASE_DEMO_BASE_URL,
      apiKey: 'showcase-demo',
      model: 'novelstudio-showcase-demo',
    });
  }
  return {
    activeProfileId: CLOUD_SHOWCASE ? 'cloud-showcase-demo' : 'colab-96g',
    profiles: defaultProfiles,
    generation: {
      temperature: 0.85,
      topP: 0.95,
      minP: 0.05,
      presencePenalty: 0.18,
      frequencyPenalty: 0.0,
      dryMultiplier: 0,
      dryBase: 1.75,
      dryAllowedLength: 4,
      dryPenaltyLastN: 2048,
      xtcProbability: 0,
      xtcThreshold: 0.1,
      maxTokens: 12288,
      recentChapters: 2,
      enableThinking: true,
      autoExtractMemory: true,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
    },
    theme: 'dark',
    customBibleGenres: [],
    freeDraft: '',
    hfToken: '',
    notifyEnabled: true,
  };
}

function isValidId(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}

function sanitizeFileName(name, fallback = '未命名章节') {
  const cleaned = String(name || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 50)
    .trim();
  return cleaned || fallback;
}

function makeChapterFileName(order, title) {
  const padded = String(Math.max(1, Number(order) || 1)).padStart(3, '0');
  return `${padded}_${sanitizeFileName(title)}.md`;
}

function countChars(text) {
  return String(text || '').replace(/\s+/g, '').length;
}

function formatChapterMarkdown(title, content) {
  const safeTitle = String(title || '未命名章节').trim();
  const body = String(content || '');
  return `# ${safeTitle}\n\n${body}`;
}

function parseChapterMarkdown(raw, fallbackTitle) {
  const normalized = String(raw || '').replace(/\r\n/g, '\n');
  const match = normalized.match(/^#\s+([^\n]*)\n\n?([\s\S]*)$/);
  if (match) {
    return {
      title: match[1].trim() || fallbackTitle,
      content: match[2],
    };
  }
  return {
    title: fallbackTitle,
    content: normalized,
  };
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, limitBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new Error('请求体过大');
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf-8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

async function ensureStorage() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(BOOKS_DIR, { recursive: true });

  try {
    await fs.access(SETTINGS_FILE);
  } catch {
    await fs.writeFile(SETTINGS_FILE, JSON.stringify(createDefaultSettings(), null, 2), 'utf-8');
  }

  const entries = await fs.readdir(BOOKS_DIR, { withFileTypes: true });
  const hasBook = entries.some((e) => e.isDirectory());
  if (!hasBook) {
    await seedSampleBook();
  }

  await fs.mkdir(RPG_DIR, { recursive: true });
  const rpgEntries = await fs.readdir(RPG_DIR);
  const hasRpg = rpgEntries.some((f) => f.endsWith('.json'));
  if (!hasRpg) {
    await seedSampleRpgSession();
  }
}

async function seedSampleRpgSession() {
  const id = 'rpg_selene_demo';
  const now = new Date().toISOString();
  const session = {
    id,
    title: '軌道ステーション「セレネ」探索録',
    sourceType: 'book',
    bookId: 'sample_yunhai',
    coverAvatar: '',
    playerName: '林淵',
    playerProfile: '軌道都市セレネの若手建築家。冷静な観察眼と古い設計図の知識を持つ。',
    worldview: '2098年・近未来軌道都市セレネ。紙の青写真と量子アーカイブが静かに共存する宇宙観測基地。',
    scenario: '午前零時、地下書庫の気密扉が開いた直後の探索シーン。三日間の欠落記録と琥珀色の警告灯の謎を追う。',
    systemPromptExtra: '静謐で映画的なSFミステリーのトーンを維持する。',
    worldState: {
      time: '第1日 00:05',
      location: '軌道ステーション・地下書庫 入口',
      atmosphere: '静謐な雨音と微かな緊張感',
      money: '¥12,000',
      stamina: 95,
      summary: '三日間の欠落建設記録を調査するため、蘇瑶と共に地下書庫へ到達。',
    },
    characters: [
      {
        id: 'char_suyao',
        name: '蘇瑶',
        role: '星象観測員',
        traits: '分析力と行動力に優れ、わずかな数値のズレも見逃さない。',
        mood: '集中',
        affinity: 72,
      },
    ],
    lorebook: [
      {
        id: 'lore_missing_days',
        keys: ['欠落', '三日間', '設計図', '地下書庫'],
        content: '建設ログから三日間だけ抹消された最下層セクターの設計図が地下書庫に保管されている。',
        enabled: true,
      },
    ],
    turns: [
      {
        id: 'turn_init_1',
        role: 'assistant',
        content: '雨粒が強化ガラスを滑る音が、地下書庫の静けさを際立たせていた。蘇瑶が端末を掲げ、青い軌跡を指さす。「林淵、第三書架の封印だけ新しく貼り直されているわ。ここからどう動く？」',
        createdAt: now,
      },
    ],
    nextOptions: [
      '第三書架の封印テープとタイムスタンプを詳しく調べる',
      '真鍮のコンパスを取り出して磁気異常の方向を確認する',
      '蘇瑶に軌道ドックの琥珀色警告灯の履歴を照会してもらう',
    ],
    settings: {
      pacingMode: 'auto',
      grokStyle: false,
      showThoughts: true,
    },
    createdAt: now,
    updatedAt: now,
  };
  await atomicWriteJsonFile(path.join(RPG_DIR, `${id}.json`), session);
}

async function seedSampleBook() {
  const bookId = 'sample_yunhai';
  const chapterId = 'ch_001';
  const chapterId2 = 'ch_002';
  const chapterTitle1 = '第1章 雨音と開かない書庫';
  const chapterTitle2 = '第2章 琥珀色の警告灯';
  const fileName = makeChapterFileName(1, chapterTitle1);
  const fileName2 = makeChapterFileName(2, chapterTitle2);
  const content = `窓の外で薄い雨粒が強化ガラスを静かに滑っていた。林淵は机上に古い設計図を広げ、青い印が二重に重なった区画を人差し指でなぞった。

「この階層だけ、建設記録が三日間ぽっかり抜けている」

蘇瑶が湯気の立つ珈琲を二つ置き、窓辺の観測端末を覗き込む。画面の隅で軌道時計が午前零時を告げ、遠いドックの琥珀色の灯りが一瞬だけ揺らいだ。

二人は黙って地下書庫の古い鍵を手に取り、雨音の響く廊下へと歩き出した。`;

  const content2 = `地下へ降りる螺旋階段には、古い青写真のインクと湿った金属の匂いが漂っていた。非常灯の淡い青が二人の足元を静かに照らす。

「ドックの警告灯、今月に入ってから毎日同じ秒数だけ点滅しているの」

蘇瑶が歩きながら端末の履歴グラフを傾けて見せる。波形の頂点はすべて、あの三日間の欠落記録が始まった時刻と一致していた。

扉の前に着いた林淵は、真鍮の鍵をポケットから取り出し、そっと鍵穴へ差し込んだ。`;

  const book = {
    id: bookId,
    title: '星穹アーカイブ',
    genre: 'SF ミステリー · 群像劇',
    outline: '軌道観測ステーション「セレネ」に残された欠落記録を巡り、建築家・林淵と星象観測員・蘇瑶が静かに真相を追う長編ミステリー。',
    worldview: '2098年・近未来軌道都市セレネ。古い紙の設計図と量子アーカイブが静かに共存する世界。',
    writingStyle: '静謐で映像的、無駄な装飾を省いた簡潔な筆致と含みのある会話。',
    characters: [
      {
        id: 'char_linyuan',
        name: '林淵',
        role: '主人公 / 都市建築家',
        genderAge: '男・26歳',
        appearanceFace: '落ち着いた瞳、短く整えた黒髪、細縁の眼鏡',
        appearanceOutfit: 'チャコールグレーのトレンチコート、白いニット',
        traits: '観察力が鋭く冷静沈着。仲間に対しては誰よりも誠実。',
        status: '地下書庫で古い設計図を調査中',
        attributes: [
          { key: '携行品', value: '真鍮のコンパス、欠落した設計図の写し' },
          { key: '服装', value: 'チャコールグレーのトレンチコート' },
        ],
        enabled: true,
      },
      {
        id: 'char_suyao',
        name: '蘇瑶',
        role: '主要人物 / 星象観測員',
        genderAge: '女・24歳',
        appearanceFace: '明るく澄んだ眼差し、軽く結んだ長い黒髪',
        appearanceOutfit: '紺色のフィールドジャケット、レザーのサッチェル',
        traits: '行動力があり、数字や軌道のわずかなズレを即座に見抜く。',
        status: '観測端末で三日間の欠落ログを照合中',
        attributes: [
          { key: '得意分野', value: '軌道計算・星図解読' },
        ],
        enabled: true,
      },
    ],
    foreshadowing: [
      {
        id: 'fsh_missing_days',
        title: '欠落した三日間の建設記録',
        detail: '地下書庫から見つかった観測日誌の座標と、欠落期間が完全に一致している。',
        status: 'unrecovered',
      },
      {
        id: 'fsh_amber_lamp',
        title: '誰もいないはずの灯台の記録灯',
        detail: '午前零時を過ぎても琥珀色の警告灯が一度だけ点滅する理由とは。',
        status: 'unrecovered',
      },
    ],
    chapters: [
      {
        id: chapterId,
        order: 1,
        title: chapterTitle1,
        summary: '林淵と蘇瑶が、軌道ステーションの古い設計図に三日間の欠落記録があることを突き止める。',
        wordCount: countChars(content),
        fileName,
        updatedAt: new Date().toISOString(),
      },
      {
        id: chapterId2,
        order: 2,
        title: chapterTitle2,
        summary: '螺旋階段を降りながら、警告灯の点滅時刻と欠落記録の開始時刻が一致していることに気付く。',
        wordCount: countChars(content2),
        fileName: fileName2,
        updatedAt: new Date().toISOString(),
      },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  const bookDir = path.join(BOOKS_DIR, bookId);
  const chaptersDir = path.join(bookDir, 'chapters');
  await fs.mkdir(chaptersDir, { recursive: true });
  await fs.writeFile(path.join(bookDir, 'book.json'), JSON.stringify(book, null, 2), 'utf-8');
  await fs.writeFile(path.join(chaptersDir, fileName), formatChapterMarkdown(chapterTitle1, content), 'utf-8');
  await fs.writeFile(path.join(chaptersDir, fileName2), formatChapterMarkdown(chapterTitle2, content2), 'utf-8');
}

async function readSettings() {
  try {
    const raw = await fs.readFile(SETTINGS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    const defaults = createDefaultSettings();
    return {
      ...defaults,
      ...parsed,
      profiles: Array.isArray(parsed.profiles) && parsed.profiles.length > 0 ? parsed.profiles : defaults.profiles,
      generation: { ...defaults.generation, ...(parsed.generation || {}) },
      customBibleGenres: Array.isArray(parsed.customBibleGenres)
        ? parsed.customBibleGenres.map((x) => String(x || '').trim()).filter(Boolean)
        : [],
    };
  } catch {
    return createDefaultSettings();
  }
}

const jsonWriteQueues = new Map();

async function atomicWriteJsonFile(filePath, data) {
  const prev = jsonWriteQueues.get(filePath) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
        let renamed = false;
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            await fs.rename(tmpPath, filePath);
            renamed = true;
            break;
          } catch {
            await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
          }
        }
        if (!renamed) {
          await fs.copyFile(tmpPath, filePath);
          await fs.unlink(tmpPath).catch(() => {});
        }
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
    });
  const tracked = next.catch(() => {}).finally(() => {
    if (jsonWriteQueues.get(filePath) === tracked) {
      jsonWriteQueues.delete(filePath);
    }
  });
  jsonWriteQueues.set(filePath, tracked);
  return next;
}

async function writeSettings(next) {
  const current = await readSettings();
  const merged = {
    ...current,
    ...next,
    generation: { ...current.generation, ...(next.generation || {}) },
    modelGenerationOverrides: {
      ...(current.modelGenerationOverrides && typeof current.modelGenerationOverrides === 'object' ? current.modelGenerationOverrides : {}),
      ...(next.modelGenerationOverrides && typeof next.modelGenerationOverrides === 'object' ? next.modelGenerationOverrides : {}),
    },
  };
  await atomicWriteJsonFile(SETTINGS_FILE, merged);
  return merged;
}

function getBookDir(bookId) {
  if (!isValidId(bookId)) throw new Error('无效的书籍 ID');
  return path.join(BOOKS_DIR, bookId);
}

const bookWriteLocks = new Map();
function withBookLock(bookId, fn) {
  const key = String(bookId || '');
  const prev = bookWriteLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tracked = next.catch(() => {}).finally(() => {
    if (bookWriteLocks.get(key) === tracked) {
      bookWriteLocks.delete(key);
    }
  });
  bookWriteLocks.set(key, tracked);
  return next;
}

let settingsWriteLock = Promise.resolve();
function withSettingsLock(fn) {
  const next = settingsWriteLock.then(fn, fn);
  settingsWriteLock = next.catch(() => {});
  return next;
}

async function readBookMeta(bookId) {
  const bookPath = path.join(getBookDir(bookId), 'book.json');
  const raw = await fs.readFile(bookPath, 'utf-8');
  try {
    return JSON.parse(raw);
  } catch (err) {
    const m = String(err?.message || '').match(/position (\d+)/);
    if (m) {
      const pos = Number(m[1]);
      if (pos > 0 && pos < raw.length) {
        try {
          const recovered = JSON.parse(raw.slice(0, pos));
          console.warn(`[readBookMeta] Recovered trailing garbage in ${bookId}/book.json at pos ${pos}`);
          return recovered;
        } catch {}
      }
    }
    throw err;
  }
}

async function externalizePortraitString(bookId, rawVal) {
  const s = String(rawVal || '').trim();
  if (!s || s.startsWith('/media/') || s.startsWith('http://') || s.startsWith('https://')) {
    return rawVal;
  }
  if (s.length < 4000) return rawVal;

  let b64 = s;
  let ext = 'jpg';
  if (s.startsWith('data:image/')) {
    const commaIdx = s.indexOf(',');
    if (commaIdx < 0) return rawVal;
    const header = s.slice(0, commaIdx).toLowerCase();
    if (header.includes('png')) ext = 'png';
    else if (header.includes('webp')) ext = 'webp';
    b64 = s.slice(commaIdx + 1);
  } else if (s.startsWith('iVBOR')) {
    ext = 'png';
  }

  let buf;
  try {
    buf = Buffer.from(b64, 'base64');
  } catch {
    return rawVal;
  }
  if (!buf || buf.length < 1000) return rawVal;

  const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 20);
  const safeBookId = String(bookId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dir = path.join(DATA_DIR, 'media', 'portraits', safeBookId);
  await fs.mkdir(dir, { recursive: true });
  const fileName = `${hash}.${ext}`;
  const fullPath = path.join(dir, fileName);
  if (!existsSync(fullPath)) {
    await fs.writeFile(fullPath, buf);
  }
  return `/media/portraits/${safeBookId}/${fileName}`;
}

async function externalizeBookPortraits(book) {
  if (!book || typeof book !== 'object') return;
  const bookId = book.id || 'default';
  if (Array.isArray(book.characters)) {
    for (const c of book.characters) {
      if (!c || typeof c !== 'object') continue;
      if (c.refSlots && typeof c.refSlots === 'object') {
        for (const k of Object.keys(c.refSlots)) {
          if (typeof c.refSlots[k] === 'string' && c.refSlots[k].length >= 4000) {
            c.refSlots[k] = await externalizePortraitString(bookId, c.refSlots[k]);
          }
        }
      }
      if (c.refSlotHistory && typeof c.refSlotHistory === 'object') {
        for (const hk of Object.keys(c.refSlotHistory)) {
          const arr = c.refSlotHistory[hk];
          if (!Array.isArray(arr)) continue;
          for (const item of arr) {
            if (item && typeof item.url === 'string' && item.url.length >= 4000) {
              item.url = await externalizePortraitString(bookId, item.url);
            }
          }
        }
      }
      if (Array.isArray(c.refImages)) {
        for (let i = 0; i < c.refImages.length; i++) {
          if (typeof c.refImages[i] === 'string' && c.refImages[i].length >= 4000) {
            c.refImages[i] = await externalizePortraitString(bookId, c.refImages[i]);
          }
        }
      }
    }
  }
  if (book.characterVisualVault && typeof book.characterVisualVault === 'object') {
    for (const key of Object.keys(book.characterVisualVault)) {
      const v = book.characterVisualVault[key];
      if (!v || typeof v !== 'object') continue;
      if (v.refSlots && typeof v.refSlots === 'object') {
        for (const k of Object.keys(v.refSlots)) {
          if (typeof v.refSlots[k] === 'string' && v.refSlots[k].length >= 4000) {
            v.refSlots[k] = await externalizePortraitString(bookId, v.refSlots[k]);
          }
        }
      }
      if (Array.isArray(v.refImages)) {
        for (let i = 0; i < v.refImages.length; i++) {
          if (typeof v.refImages[i] === 'string' && v.refImages[i].length >= 4000) {
            v.refImages[i] = await externalizePortraitString(bookId, v.refImages[i]);
          }
        }
      }
    }
  }
}

async function resolveMediaRefToBase64(val) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (s.startsWith('/media/')) {
    const rel = s.slice('/media/'.length);
    const fp = mediaStore.resolveSafeMediaFile(rel);
    if (fp && existsSync(fp)) {
      const buf = await fs.readFile(fp);
      return buf.toString('base64');
    }
    return '';
  }
  return s;
}

async function writeBookMeta(book) {
  const bookDir = getBookDir(book.id);
  await fs.mkdir(path.join(bookDir, 'chapters'), { recursive: true });
  await externalizeBookPortraits(book);
  book.updatedAt = new Date().toISOString();
  await atomicWriteJsonFile(path.join(bookDir, 'book.json'), book);
  return book;
}

async function loadFullBook(bookId) {
  const book = await readBookMeta(bookId);
  const chaptersDir = path.join(getBookDir(bookId), 'chapters');
  const sorted = [...(book.chapters || [])].sort((a, b) => a.order - b.order);
  const enriched = [];

  for (const ch of sorted) {
    let content = '';
    if (ch.fileName) {
      try {
        const mdRaw = await fs.readFile(path.join(chaptersDir, ch.fileName), 'utf-8');
        const parsed = parseChapterMarkdown(mdRaw, ch.title);
        content = parsed.content;
      } catch {
        content = '';
      }
    }
    enriched.push({
      ...ch,
      content,
      wordCount: countChars(content),
    });
  }

  return {
    ...book,
    chapters: enriched,
  };
}

async function listBooks() {
  const entries = await fs.readdir(BOOKS_DIR, { withFileTypes: true });
  const books = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidId(entry.name)) continue;
    try {
      const meta = await readBookMeta(entry.name);
      const totalWords = (meta.chapters || []).reduce((acc, c) => acc + (c.wordCount || 0), 0);
      books.push({
        id: meta.id,
        title: meta.title,
        genre: meta.genre || '',
        chapterCount: (meta.chapters || []).length,
        totalWords,
        updatedAt: meta.updatedAt || meta.createdAt || '',
      });
    } catch {
      // Ignore malformed directory
    }
  }
  books.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  return books;
}

function normalizeBaseUrl(rawUrl) {
  let url = String(rawUrl || '').trim();
  if (!url) return '';
  url = url.replace(/\/+$/, '');
  if (url.endsWith('/chat/completions')) {
    url = url.slice(0, -'/chat/completions'.length);
  } else if (url.endsWith('/models')) {
    url = url.slice(0, -'/models'.length);
  }
  return url.replace(/\/+$/, '');
}

function validateExternalHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('接口地址格式无效，请填写完整的 https:// 或 http:// 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('接口地址只支持 http:// 或 https:// 协议');
  }
  if (CLOUD_SHOWCASE) {
    if (parsed.protocol !== 'https:') {
      throw new Error('Cloud Showcase モードでは https:// の公開 API のみ接続可能です');
    }
    const host = parsed.hostname.toLowerCase();
    const isBlockedPrivateHost =
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      host === 'metadata.google.internal' ||
      host.endsWith('.internal') ||
      host.endsWith('.local') ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(host) ||
      /^fc|^fd|^fe80/i.test(host);
    if (isBlockedPrivateHost) {
      throw new Error('Cloud Showcase セキュリティ制限：内部ネットワーク・ローカルアドレスへの接続は禁止されています');
    }
  }
  return parsed;
}

function formatUpstreamError(status, bodyText) {
  let detail = '';
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.error?.message || parsed?.message || bodyText;
  } catch {
    detail = bodyText;
  }
  detail = String(detail || '').slice(0, 300).trim();

  if (status === 401 || status === 403) {
    return `鉴权失败 (${status})：API 密钥不正确或未授权。${detail ? '详情：' + detail : ''}`;
  }
  if (status === 404) {
    return `接口或模型未找到 (404)：请检查 Base URL 末尾是否包含 /v1（Gemini 请用 .../v1beta/openai），或模型名称是否正确。${detail ? '详情：' + detail : ''}`;
  }
  if (status === 429) {
    return `请求过于频繁或额度超限 (429)。${detail ? '详情：' + detail : ''}`;
  }
  if (status === 502 || status === 503 || status === 530) {
    return `云端服务不可达 (${status})：Colab 运行时可能已断开、模型还在加载中，或 Cloudflare 隧道已过期。${detail ? '详情：' + detail : ''}`;
  }
  return `模型服务返回错误 (${status})：${detail || '未知错误'}`;
}

const MAGNITUDE_BASE = 'http://127.0.0.1:10100';
let magnitudeActivating = {
  inProgress: false,
  modelId: '',
  stage: '',
  error: '',
  startedAt: 0,
};

function findMagnitudeExe() {
  const candidate = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Magnitude CLI', 'magnitude.exe');
  if (candidate && existsSync(candidate)) return candidate;
  return 'magnitude';
}

function runMagnitudeCli(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn(findMagnitudeExe(), args, {
      windowsHide: true,
      env: { ...process.env },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ code: -1, stdout, stderr: `${stderr}\nTimeout after ${timeoutMs}ms`.trim() });
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString('utf-8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message || String(err) });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

function httpGetText(url, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let settled = false;
    const req = http.get(url, (resp) => {
      const chunks = [];
      resp.on('data', (c) => chunks.push(c));
      resp.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({
          ok: (resp.statusCode || 0) >= 200 && (resp.statusCode || 0) < 300,
          status: resp.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        });
      });
      resp.on('error', () => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, status: 0, body: '' });
      });
    });
    req.setTimeout(timeoutMs, () => {
      if (settled) return;
      settled = true;
      req.destroy();
      resolve({ ok: false, status: 0, body: '' });
    });
    req.on('error', () => {
      if (settled) return;
      settled = true;
      resolve({ ok: false, status: 0, body: '' });
    });
  });
}

async function getMagnitudeStatus(targetModelId = '') {
  const probe = await httpGetText(`${MAGNITUDE_BASE}/inference`, 2500);
  if (!probe.ok) {
    return {
      running: false,
      activeModel: '',
      models: {},
      target: targetModelId ? { modelId: targetModelId, state: 'stopped' } : null,
      activating: magnitudeActivating,
    };
  }

  const [v1Res, listRes, statusRes] = await Promise.all([
    httpGetText(`${MAGNITUDE_BASE}/inference/v1/models`, 3000),
    runMagnitudeCli(['models', 'list', '--json'], 8000),
    runMagnitudeCli(['status'], 5000),
  ]);

  const readyIds = new Set();
  if (v1Res.ok) {
    try {
      const parsedV1 = JSON.parse(v1Res.body);
      for (const item of parsedV1?.data || []) {
        if (item?.id) readyIds.add(item.id);
      }
    } catch {}
  }

  let activeModel = '';
  const mActive = String(statusRes.stdout || '').match(/Active model\s+(.+)/i);
  if (mActive) {
    const val = mActive[1].trim();
    if (val && !/^none$/i.test(val)) activeModel = val;
  }

  const models = {};
  if (listRes.code === 0 && listRes.stdout) {
    try {
      const parsedList = JSON.parse(listRes.stdout);
      for (const m of parsedList?.models || []) {
        if (!m?.modelId) continue;
        const acqTag = m.acquisitionState?._tag || '';
        const downloading = acqTag === 'Installing';
        const completedBytes = Number(m.acquisitionState?.progress?.completedBytes || 0);
        const totalBytes = Number(m.acquisitionState?.progress?.totalBytes || 0);
        const bytesPerSecond = Number(m.acquisitionState?.progress?.bytesPerSecond || 0);
        const installed =
          !downloading &&
          (readyIds.has(m.modelId) || acqTag === 'Installed' || acqTag === 'Ready' || Number(m.storageBytes || 0) > 0);
        const servingTag = m.servingState?._tag || '';
        const loaded =
          Boolean(activeModel && (activeModel === m.modelId || m.presentation?.displayName === activeModel)) ||
          servingTag === 'Loaded';
        const progressPct = downloading
          ? totalBytes > 0
            ? Math.min(100, Math.floor((completedBytes / totalBytes) * 100))
            : 0
          : installed
            ? 100
            : 0;

        models[m.modelId] = {
          displayName: m.presentation?.displayName || m.modelId,
          downloading,
          progressPct,
          bytesPerSecond,
          installed,
          servingTag,
          loaded,
        };
      }
    } catch {}
  }

  let target = null;
  if (targetModelId) {
    const info = models[targetModelId];
    if (magnitudeActivating.inProgress && magnitudeActivating.modelId === targetModelId) {
      target = { modelId: targetModelId, state: magnitudeActivating.stage };
    } else if (info?.downloading) {
      target = {
        modelId: targetModelId,
        state: 'downloading',
        progressPct: info.progressPct,
        bytesPerSecond: info.bytesPerSecond,
      };
    } else if (info?.loaded) {
      target = { modelId: targetModelId, state: 'loaded' };
    } else if (info?.installed) {
      target = { modelId: targetModelId, state: 'ready' };
    } else {
      target = { modelId: targetModelId, state: 'not_installed' };
    }
  }

  return {
    running: true,
    activeModel,
    models,
    target,
    activating: magnitudeActivating,
  };
}

async function ensureMagnitudeRunning() {
  const probe = await httpGetText(`${MAGNITUDE_BASE}/inference`, 2000);
  if (probe.ok) return;

  const child = spawn(findMagnitudeExe(), ['serve'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env },
  });
  let spawnErr = null;
  child.on('error', (err) => {
    spawnErr = err;
  });
  child.unref();

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (spawnErr) {
      throw new Error(`启动 Magnitude 本地服务失败（未找到可执行文件或权限不足）：${spawnErr.message}`);
    }
    await new Promise((r) => setTimeout(r, 500));
    const check = await httpGetText(`${MAGNITUDE_BASE}/inference`, 1500);
    if (check.ok) return;
  }
  throw new Error('启动 Magnitude 本地服务超时（20秒内未就绪）');
}

async function syncColabProfileOnReady(info) {
  return withSettingsLock(async () => {
    const current = await readSettings();
    const profiles = [...current.profiles];
    const idx = profiles.findIndex((p) => p.id === 'colab-96g');
    const updatedProfile = {
      id: 'colab-96g',
      name: `Colab 云端 (${info.gpu || 'GPU'})`,
      baseUrl: info.baseUrl,
      apiKey: info.apiKey,
      model: info.model,
    };
    if (idx >= 0) profiles[idx] = updatedProfile;
    else profiles.unshift(updatedProfile);
    await writeSettings({
      activeProfileId: 'colab-96g',
      profiles,
    });
  });
}

function sanitizeHeaderApiKey(rawKey, { isLocalColab = false, fallback = '' } = {}) {
  const s = String(rawKey || '').trim();
  if (!s) {
    return isLocalColab ? { ok: true, key: fallback, repaired: false } : { ok: true, key: '', repaired: false };
  }
  // HTTP Authorization header strictly requires printable ASCII without whitespace/control/non-ASCII chars
  if (/^[\x21-\x7E]+$/.test(s)) {
    return { ok: true, key: s, repaired: false };
  }
  if (isLocalColab) {
    return { ok: true, key: fallback, repaired: true };
  }
  return {
    ok: false,
    key: '',
    error: 'API 密钥（API Key）包含中文、空格或非法字符，请在「模型设置」里重新填写纯英文密钥。',
  };
}

function sanitizeSettingsColabKeys(settingsObj) {
  if (!settingsObj || !Array.isArray(settingsObj.profiles)) return settingsObj;
  for (const p of settingsObj.profiles) {
    if (!p) continue;
    const isLocalColab =
      p.id === 'colab-96g' || /^http:\/\/(?:127\.0\.0\.1|localhost):18080\b/i.test(String(p.baseUrl || ''));
    if (isLocalColab) {
      const checked = sanitizeHeaderApiKey(p.apiKey, { isLocalColab: true });
      p.apiKey = checked.key;
    }
  }
  return settingsObj;
}

async function handleApi(req, res, pathname, query) {
  // Health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, cloudShowcase: CLOUD_SHOWCASE, dataDir: CLOUD_SHOWCASE ? 'ephemeral' : DATA_DIR });
  }

  // Cloud Showcase safety & read-only telemetry guard (zero host subprocesses on public Cloud Run)
  if (CLOUD_SHOWCASE) {
    if (req.method === 'GET' && pathname === '/api/colab/status') {
      return sendJson(res, 200, getCloudShowcaseColabStatus());
    }
    if (req.method === 'GET' && pathname === '/api/colab/vram') {
      const st = getCloudShowcaseColabStatus();
      return sendJson(res, 200, { ok: true, vram: st.vramStatus, status: st });
    }
    if (req.method === 'GET' && pathname === '/api/colab-media/status') {
      const st = getCloudShowcaseColabStatus();
      return sendJson(res, 200, {
        status: st.status,
        sessionName: '',
        gpu: st.gpu,
        gpuInfo: st.activeGpuInfo,
        gpuMode: 'none',
        loadedModelKey: '',
        activeTask: null,
        endpoint: '',
        driveAuthUrl: '',
        driveMounted: false,
        lastError: '',
        logs: st.logs,
        unified: true,
        cloudShowcase: true,
      });
    }
    if (req.method === 'GET' && pathname === '/api/magnitude/status') {
      return sendJson(res, 200, {
        running: false,
        activeModel: '',
        models: {},
        target: null,
        activating: magnitudeActivating,
        cloudShowcase: true,
      });
    }
    if (req.method === 'GET' && pathname === '/api/progress') {
      return sendJson(res, 200, { task: null, gpuMode: 'none', remote: null, now: Date.now(), cloudShowcase: true });
    }
    if (req.method === 'GET' && pathname === '/api/loras/list') {
      return sendJson(res, 200, { ok: true, dir: '', loras: [], cloudShowcase: true });
    }
    if (req.method === 'GET' && pathname === '/api/network/lan') {
      return sendJson(res, 200, { ok: true, primaryUrl: '', candidates: [], tunnel: { active: false }, cloudShowcase: true });
    }
    if (req.method === 'POST' && pathname === '/api/notify') {
      return sendJson(res, 200, { ok: true, skipped: true, cloudShowcase: true });
    }
    const isBlockedLocalRoute =
      pathname.startsWith('/api/colab/') ||
      pathname.startsWith('/api/colab-media/') ||
      (pathname.startsWith('/api/drive-sync/') && req.method !== 'GET') ||
      (pathname.startsWith('/api/network/tunnel/') && req.method !== 'GET') ||
      pathname === '/api/magnitude/activate' ||
      pathname.startsWith('/api/manga/') ||
      pathname === '/api/cutout' ||
      pathname === '/api/media/remove-bg' ||
      pathname === '/api/backup/run-daily';
    if (isBlockedLocalRoute) {
      return sendJson(res, 403, {
        ok: false,
        cloudShowcase: true,
        error: 'この機能はローカル実行環境専用です（Cloud Showcase デモモードでは安全のため無効化されています）。',
      });
    }
  }

  // LAN / Mobile access info + Offline QR + Cloudflare 4G/5G Tunnel
  if (req.method === 'GET' && pathname === '/api/network/lan') {
    return sendJson(res, 200, { ok: true, ...getLanNetworkInfo(PORT), tunnel: getTunnelPublicStatus() });
  }
  if (req.method === 'GET' && pathname === '/api/network/qr') {
    const text = String(query.get('text') || '').trim() || getLanNetworkInfo(PORT).primaryUrl;
    try {
      const svg = renderQrSvg(text, 4);
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(svg);
      return;
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }
  if (req.method === 'GET' && pathname === '/api/network/tunnel') {
    return sendJson(res, 200, { ok: true, ...getTunnelPublicStatus() });
  }
  if (req.method === 'POST' && pathname === '/api/network/tunnel/start') {
    const body = await readJsonBody(req);
    const st = await startRemoteTunnel(body?.pin || '', PORT, String(body?.provider || '').trim());
    return sendJson(res, st.active ? 200 : 500, { ok: st.active, ...st });
  }
  if (req.method === 'POST' && pathname === '/api/network/tunnel/stop') {
    stopRemoteTunnel();
    return sendJson(res, 200, { ok: true, ...getTunnelPublicStatus() });
  }

  // Settings
  if (req.method === 'GET' && pathname === '/api/settings') {
    const s = sanitizeSettingsColabKeys(await readSettings());
    return sendJson(res, 200, s);
  }
  if (req.method === 'PUT' && pathname === '/api/settings') {
    const body = sanitizeSettingsColabKeys(await readJsonBody(req));
    const updated = await withSettingsLock(() => writeSettings(body));
    return sendJson(res, 200, updated);
  }

  // Magnitude local service status & activation
  if (req.method === 'GET' && pathname === '/api/magnitude/status') {
    return sendJson(res, 200, await getMagnitudeStatus(query.get('model') || ''));
  }
  if (req.method === 'POST' && pathname === '/api/magnitude/activate') {
    const body = await readJsonBody(req);
    const modelId = String(body?.modelId || '').trim();
    magnitudeActivating = {
      inProgress: true,
      modelId,
      stage: 'starting_service',
      error: '',
      startedAt: Date.now(),
    };
    try {
      await ensureMagnitudeRunning();
      const st = await getMagnitudeStatus(modelId);
      const info = modelId ? st.models[modelId] : null;
      if (modelId && info?.installed && !info.loaded) {
        magnitudeActivating = {
          inProgress: true,
          modelId,
          stage: 'loading_model',
          error: '',
          startedAt: Date.now(),
        };
        runMagnitudeCli(['models', 'load', modelId], 300000).then((resLoad) => {
          if (resLoad.code === 0) {
            magnitudeActivating = {
              inProgress: false,
              modelId,
              stage: 'loaded',
              error: '',
              startedAt: Date.now(),
            };
          } else {
            magnitudeActivating = {
              inProgress: false,
              modelId,
              stage: 'error',
              error: resLoad.stderr || resLoad.stdout || '加载模型失败',
              startedAt: Date.now(),
            };
          }
        });
      } else {
        magnitudeActivating.inProgress = false;
      }
      return sendJson(res, 200, { ok: true, ...(await getMagnitudeStatus(modelId)) });
    } catch (err) {
      magnitudeActivating = {
        inProgress: false,
        modelId,
        stage: 'error',
        error: err.message || '启动失败',
        startedAt: Date.now(),
      };
      return sendJson(res, 500, { error: err.message || '启动 Magnitude 本地服务失败' });
    }
  }

  // Books list & create
  if (req.method === 'GET' && pathname === '/api/books') {
    return sendJson(res, 200, { books: await listBooks() });
  }
  if (req.method === 'POST' && pathname === '/api/books') {
    const body = await readJsonBody(req, 32 * 1024 * 1024);
    const bookId = `book_${crypto.randomBytes(4).toString('hex')}`;
    const title = String(body.title || '未命名新书').trim() || '未命名新书';
    const firstChId = `ch_${crypto.randomBytes(4).toString('hex')}`;
    const firstTitle = '第1章';
    const firstFile = makeChapterFileName(1, firstTitle);

    const book = {
      id: bookId,
      title,
      genre: String(body.genre || '').trim(),
      outline: String(body.outline || '').trim(),
      worldview: String(body.worldview || '').trim(),
      writingStyle: String(body.writingStyle || '流畅自然、强画面感、少说教').trim(),
      characters: Array.isArray(body.characters) ? body.characters : [],
      foreshadowing: Array.isArray(body.foreshadowing) ? body.foreshadowing : [],
      chapters: [
        {
          id: firstChId,
          order: 1,
          title: firstTitle,
          summary: '',
          wordCount: 0,
          fileName: firstFile,
          updatedAt: new Date().toISOString(),
        },
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await writeBookMeta(book);
    await fs.writeFile(
      path.join(getBookDir(bookId), 'chapters', firstFile),
      formatChapterMarkdown(firstTitle, ''),
      'utf-8'
    );
    return sendJson(res, 201, await loadFullBook(bookId));
  }

  // Export book
  const exportMatch = pathname.match(/^\/api\/books\/([^/]+)\/export$/);
  if (req.method === 'GET' && exportMatch) {
    const bookId = exportMatch[1];
    if (!isValidId(bookId)) return sendJson(res, 400, { error: '无效的书籍 ID' });
    let full;
    try {
      full = await loadFullBook(bookId);
    } catch (err) {
      if (err?.code === 'ENOENT') return sendJson(res, 404, { error: '未找到该小说' });
      throw err;
    }
    const format = query.get('format') === 'md' ? 'md' : 'txt';
    const parts = [];

    if (format === 'md') {
      parts.push(`# ${full.title}`);
      if (full.genre) parts.push(`> 类型：${full.genre}`);
      if (full.outline) parts.push(`\n## 故事大纲\n${full.outline}`);
      parts.push('');
      for (const ch of full.chapters) {
        parts.push(`## ${ch.title}\n\n${ch.content || ''}\n`);
      }
    } else {
      parts.push(`${full.title}\n${'='.repeat(Math.min(40, full.title.length * 2))}\n`);
      for (const ch of full.chapters) {
        parts.push(`${ch.title}\n\n${ch.content || ''}\n\n`);
      }
    }

    const outText = parts.join('\n');
    const safeBookName = sanitizeFileName(full.title, 'novel');
    const fileName = `${safeBookName}.${format}`;
    res.writeHead(200, {
      'Content-Type': format === 'md' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="novel.${format}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      'Cache-Control': 'no-store',
    });
    res.end(outText);
    return;
  }

  // Single book CRUD
  const bookMatch = pathname.match(/^\/api\/books\/([^/]+)$/);
  if (bookMatch) {
    const bookId = bookMatch[1];
    if (!isValidId(bookId)) return sendJson(res, 400, { error: '无效的书籍 ID' });

    if (req.method === 'GET') {
      try {
        return sendJson(res, 200, await loadFullBook(bookId));
      } catch {
        return sendJson(res, 404, { error: '未找到该小说' });
      }
    }

    if (req.method === 'PUT') {
      const body = await readJsonBody(req, 64 * 1024 * 1024);
      try {
        const fullBook = await withBookLock(bookId, async () => {
          const book = await readBookMeta(bookId);
          const prevCharacters = Array.isArray(book.characters) ? book.characters : [];
          const prevVault = book.characterVisualVault && typeof book.characterVisualVault === 'object' ? book.characterVisualVault : {};
          const prevIllus = book.chapterIllustrations && typeof book.chapterIllustrations === 'object' ? book.chapterIllustrations : {};
          const clientBaseTs = Number(body._baseUpdatedAtMs || 0);
          const recentSlots = serverWrittenMediaSlots.get(bookId);

          const fields = ['title', 'genre', 'outline', 'worldview', 'writingStyle', 'artStylePreset', 'artStyleCustom', 'duoViewPref', 'customLoras', 'qwenLoraScales', 'visionQcEnabled', 'characters', 'foreshadowing', 'initialBibleSnapshot', 'chapterSnapshots', 'chapterIllustrations', 'chapterMediaPrompts', 'chapterBibleChanges', 'chapterAudits', 'chapterKeywords', 'chapterNextSuggestions', 'chapterStageTimeline', 'aiScannedChapters', 'volumeSummaries', 'characterVisualVault'];
          for (const key of fields) {
            if (body[key] !== undefined) {
              book[key] = body[key];
            }
          }

          // 防后台队列刚写入的新图被陈旧自动保存静默冲掉：仅保护写入晚于客户端 baseUpdatedAt（或 60 秒内且未被客户端知晓）的服务端新图
          if (recentSlots && recentSlots.size > 0 && Array.isArray(book.characters)) {
            const nowMs = Date.now();
            for (const [ck, rec] of recentSlots.entries()) {
              if (!rec || nowMs - rec.writtenAt > 10 * 60 * 1000) {
                recentSlots.delete(ck);
                continue;
              }
              if (clientBaseTs > 0 && clientBaseTs >= rec.writtenAt) continue;
              if (rec.type === 'portrait') {
                const targetChar =
                  book.characters.find((c) => c && rec.charId && c.id === rec.charId) ||
                  book.characters.find((c) => c && rec.charName && c.name === rec.charName);
                const prevChar =
                  prevCharacters.find((c) => c && rec.charId && c.id === rec.charId) ||
                  prevCharacters.find((c) => c && rec.charName && c.name === rec.charName);
                if (targetChar && prevChar?.refSlots?.[rec.slotKey] === rec.url && targetChar.refSlots?.[rec.slotKey] !== rec.url) {
                  targetChar.refSlots = { ...(targetChar.refSlots || {}), [rec.slotKey]: rec.url };
                  if (prevChar.refSlotHistory?.[rec.slotKey]) {
                    targetChar.refSlotHistory = {
                      ...(targetChar.refSlotHistory || {}),
                      [rec.slotKey]: prevChar.refSlotHistory[rec.slotKey],
                    };
                  }
                  if (Array.isArray(targetChar.pendingStorySlots)) {
                    targetChar.pendingStorySlots = targetChar.pendingStorySlots.filter((k) => k !== rec.slotKey);
                  }
                  if (!book.characterVisualVault || typeof book.characterVisualVault !== 'object') {
                    book.characterVisualVault = {};
                  }
                  for (const vk of [targetChar.id ? `id:${targetChar.id}` : '', targetChar.name ? `name:${targetChar.name}` : ''].filter(Boolean)) {
                    const prevV = prevVault[vk] || {};
                    const curV = book.characterVisualVault[vk] || {};
                    book.characterVisualVault[vk] = {
                      ...prevV,
                      ...curV,
                      refSlots: { ...(curV.refSlots || {}), [rec.slotKey]: rec.url },
                    };
                  }
                }
              } else if (rec.type === 'illustration' && rec.chapterId && rec.illusId) {
                const curList = book.chapterIllustrations?.[rec.chapterId];
                const prevList = prevIllus?.[rec.chapterId];
                if (Array.isArray(curList) && Array.isArray(prevList)) {
                  const curCard = curList.find((x) => x && x.id === rec.illusId);
                  const prevCard = prevList.find((x) => x && x.id === rec.illusId);
                  if (curCard && prevCard?.imageUrl === rec.url && !curCard.imageUrl) {
                    curCard.imageUrl = rec.url;
                  }
                }
              }
            }
          }

          await writeBookMeta(book);
          return loadFullBook(bookId);
        });
        return sendJson(res, 200, fullBook);
      } catch (err) {
        if (err?.code === 'ENOENT') return sendJson(res, 404, { error: '未找到该小说' });
        throw err;
      }
    }

    if (req.method === 'DELETE') {
      await serverMediaQueue.cancelByBookId(bookId).catch(() => {});
      await withBookLock(bookId, async () => {
        await fs.rm(getBookDir(bookId), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        await fs
          .rm(path.join(DATA_DIR, 'media', 'portraits', bookId), {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 100,
          })
          .catch(() => {});
      });
      return sendJson(res, 200, { ok: true });
    }
  }

  // Create chapter
  const normalizeChapterGenMeta = (raw) => {
    if (!raw || typeof raw !== 'object') return null;
    const style = String(raw.style || '').trim().slice(0, 40);
    const styleLabel = String(raw.styleLabel || '').trim().slice(0, 48);
    const pacingMode = String(raw.pacingMode || '').trim().slice(0, 32);
    const effectiveMode = String(raw.effectiveMode || '').trim().slice(0, 32);
    const model = String(raw.model || '').trim().slice(0, 80);
    const generatedAt = String(raw.generatedAt || '').trim().slice(0, 40);
    if (!style && !styleLabel && !pacingMode && !effectiveMode && !model) return null;
    return { style, styleLabel, pacingMode, effectiveMode, model, generatedAt };
  };

  const chaptersCreateMatch = pathname.match(/^\/api\/books\/([^/]+)\/chapters$/);
  if (req.method === 'POST' && chaptersCreateMatch) {
    const bookId = chaptersCreateMatch[1];
    if (!isValidId(bookId)) return sendJson(res, 400, { error: '无效的书籍 ID' });

    const body = await readJsonBody(req);
    try {
      const createdPayload = await withBookLock(bookId, async () => {
        const book = await readBookMeta(bookId);
        const maxOrder = (book.chapters || []).reduce((m, c) => Math.max(m, Number(c.order) || 0), 0);
        const order = maxOrder + 1;
        const chapterId = `ch_${crypto.randomBytes(4).toString('hex')}`;
        const title = String(body.title || `第${order}章`).trim() || `第${order}章`;
        const content = String(body.content || '');
        const fileName = makeChapterFileName(order, title);
        const genMeta = body.genMeta !== undefined ? normalizeChapterGenMeta(body.genMeta) : null;

        const newChapter = {
          id: chapterId,
          order,
          title,
          summary: String(body.summary || ''),
          prompt: String(body.prompt || ''),
          ...(genMeta ? { genMeta } : {}),
          wordCount: countChars(content),
          fileName,
          updatedAt: new Date().toISOString(),
        };

        book.chapters = [...(book.chapters || []), newChapter];
        await writeTextFileAtomic(
          path.join(getBookDir(bookId), 'chapters', fileName),
          formatChapterMarkdown(title, content)
        );
        await writeBookMeta(book);
        return { ...newChapter, content };
      });
      return sendJson(res, 201, createdPayload);
    } catch (err) {
      if (err?.code === 'ENOENT') return sendJson(res, 404, { error: '未找到该小说' });
      throw err;
    }
  }

  // Update / Delete chapter
  const chapterMatch = pathname.match(/^\/api\/books\/([^/]+)\/chapters\/([^/]+)$/);
  if (chapterMatch) {
    const [, bookId, chapterId] = chapterMatch;
    if (!isValidId(bookId) || !isValidId(chapterId)) {
      return sendJson(res, 400, { error: '无效的 ID' });
    }

    if (req.method === 'PUT') {
      const body = await readJsonBody(req, 64 * 1024 * 1024);
      let result;
      try {
        result = await withBookLock(bookId, async () => {
          const book = await readBookMeta(bookId);
          const chaptersDir = path.join(getBookDir(bookId), 'chapters');
          const idx = (book.chapters || []).findIndex((c) => c.id === chapterId);
          if (idx === -1) return { notFound: true };
          const target = book.chapters[idx];

          let currentContent = '';
          if (target.fileName) {
            try {
              const oldRaw = await fs.readFile(path.join(chaptersDir, target.fileName), 'utf-8');
              currentContent = parseChapterMarkdown(oldRaw, target.title).content;
            } catch {
              currentContent = '';
            }
          }

          const nextTitle = body.title !== undefined ? (String(body.title).trim() || '未命名章节') : target.title;
          const nextContent = body.content !== undefined ? String(body.content) : currentContent;
          const nextSummary = body.summary !== undefined ? String(body.summary) : (target.summary || '');
          const nextPrompt = body.prompt !== undefined ? String(body.prompt) : String(target.prompt || '');
          const nextGenMeta = body.genMeta !== undefined ? normalizeChapterGenMeta(body.genMeta) : (target.genMeta || null);
          const nextFileName = makeChapterFileName(target.order, nextTitle);

          await fs.mkdir(chaptersDir, { recursive: true });
          await writeTextFileAtomic(
            path.join(chaptersDir, nextFileName),
            formatChapterMarkdown(nextTitle, nextContent)
          );

          if (target.fileName && target.fileName !== nextFileName) {
            const usedByAnother = book.chapters.some((c, i) => i !== idx && c.fileName === target.fileName);
            if (!usedByAnother) {
              await fs.rm(path.join(chaptersDir, target.fileName), { force: true }).catch(() => {});
            }
          }

          const nextChapterRec = {
            ...target,
            title: nextTitle,
            summary: nextSummary,
            prompt: nextPrompt,
            wordCount: countChars(nextContent),
            fileName: nextFileName,
            updatedAt: new Date().toISOString(),
          };
          if (nextGenMeta) nextChapterRec.genMeta = nextGenMeta;
          else delete nextChapterRec.genMeta;
          book.chapters[idx] = nextChapterRec;
          await writeBookMeta(book);
          return { payload: { ...book.chapters[idx], content: nextContent } };
        });
      } catch (err) {
        if (err?.code === 'ENOENT') return sendJson(res, 404, { error: '未找到该小说' });
        throw err;
      }
      if (result.notFound) return sendJson(res, 404, { error: '章节不存在' });
      return sendJson(res, 200, result.payload);
    }

    if (req.method === 'DELETE') {
      let result;
      try {
        result = await withBookLock(bookId, async () => {
          const book = await readBookMeta(bookId);
          const chaptersDir = path.join(getBookDir(bookId), 'chapters');
          const idx = (book.chapters || []).findIndex((c) => c.id === chapterId);
          if (idx === -1) return { notFound: true };
          const target = book.chapters[idx];

          let deletedContent = '';
          const oldMdPath = target.fileName ? path.join(chaptersDir, target.fileName) : '';
          if (oldMdPath) {
            try {
              const oldRaw = await fs.readFile(oldMdPath, 'utf-8');
              deletedContent = parseChapterMarkdown(oldRaw, target.title).content;
            } catch {
              deletedContent = '';
            }
          }

          // 先安全落盘回收站与新 book.json，最后才删除原 .md 文件，防止中途断电导致正文与回收站双丢！
          const trashId = `trash_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          await fs.mkdir(TRASH_CHAPTERS_DIR, { recursive: true });
          const trashRecord = {
            id: trashId,
            bookId,
            bookTitle: book.title || '',
            chapter: { ...target },
            content: deletedContent,
            deletedAt: new Date().toISOString(),
          };
          await atomicWriteJsonFile(path.join(TRASH_CHAPTERS_DIR, `${trashId}.json`), trashRecord);

          const usedByAnother = target.fileName
            ? book.chapters.some((c, i) => i !== idx && c.fileName === target.fileName)
            : false;
          book.chapters.splice(idx, 1);
          const sorted = book.chapters.sort((a, b) => a.order - b.order);
          for (let i = 0; i < sorted.length; i++) {
            const ch = sorted[i];
            const newOrder = i + 1;
            const newFile = makeChapterFileName(newOrder, ch.title);
            if (ch.fileName && ch.fileName !== newFile) {
              const oldPath = path.join(chaptersDir, ch.fileName);
              const newPath = path.join(chaptersDir, newFile);
              try {
                if (existsSync(oldPath)) {
                  await fs.rename(oldPath, newPath);
                  ch.fileName = newFile;
                } else if (existsSync(newPath)) {
                  ch.fileName = newFile;
                }
              } catch {
                // Keep original ch.fileName if rename failed so chapter content is never lost
              }
            }
            ch.order = newOrder;
          }
          book.chapters = sorted;
          await writeBookMeta(book);
          if (oldMdPath && !usedByAnother) {
            const stillReferenced = book.chapters.some((c) => c.fileName === target.fileName);
            if (!stillReferenced) {
              await fs.rm(oldMdPath, { force: true }).catch(() => {});
            }
          }
          return { trashId };
        });
      } catch (err) {
        if (err?.code === 'ENOENT') return sendJson(res, 404, { error: '未找到该小说' });
        throw err;
      }
      if (result.notFound) return sendJson(res, 404, { error: '章节不存在' });
      return sendJson(res, 200, { ok: true, trashId: result.trashId });
    }
  }

  // Chapter Trash (list / restore / delete)
  if (req.method === 'GET' && pathname === '/api/trash/chapters') {
    const filterBookId = query.get('bookId') || '';
    await fs.mkdir(TRASH_CHAPTERS_DIR, { recursive: true });
    const files = await fs.readdir(TRASH_CHAPTERS_DIR);
    const items = [];
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(TRASH_CHAPTERS_DIR, f), 'utf-8');
        const rec = JSON.parse(raw);
        if (filterBookId && rec.bookId !== filterBookId) continue;
        items.push(rec);
      } catch {
        // ignore broken trash file
      }
    }
    items.sort((a, b) => String(b.deletedAt || '').localeCompare(String(a.deletedAt || '')));
    return sendJson(res, 200, items);
  }

  const trashRestoreMatch = pathname.match(/^\/api\/trash\/chapters\/([^/]+)\/restore$/);
  if (req.method === 'POST' && trashRestoreMatch) {
    const trashId = trashRestoreMatch[1];
    if (!isValidId(trashId)) return sendJson(res, 400, { error: '无效的回收站 ID' });
    const trashPath = path.join(TRASH_CHAPTERS_DIR, `${trashId}.json`);
    let rec;
    try {
      rec = JSON.parse(await fs.readFile(trashPath, 'utf-8'));
    } catch {
      return sendJson(res, 404, { error: '回收站记录不存在' });
    }
    try {
      const restoredPayload = await withBookLock(rec.bookId, async () => {
        const book = await readBookMeta(rec.bookId);
        const chaptersDir = path.join(getBookDir(rec.bookId), 'chapters');
        await fs.mkdir(chaptersDir, { recursive: true });
        const existing = Array.isArray(book.chapters) ? [...book.chapters] : [];
        const origOrder = Number(rec.chapter?.order) || (existing.length + 1);
        const chTitle = rec.chapter?.title || `第${origOrder}章`;
        const chId = isValidId(rec.chapter?.id) && !existing.some((c) => c.id === rec.chapter.id)
          ? rec.chapter.id
          : `ch_${crypto.randomBytes(4).toString('hex')}`;
        const tmpFile = `__tmp_restore_${Date.now()}_${chId}.md`;
        const content = String(rec.content || '');
        await fs.writeFile(path.join(chaptersDir, tmpFile), formatChapterMarkdown(chTitle, content), 'utf-8');
        const restoredGenMeta = rec.chapter?.genMeta ? normalizeChapterGenMeta(rec.chapter.genMeta) : null;
        const restored = {
          id: chId,
          order: origOrder,
          title: chTitle,
          summary: String(rec.chapter?.summary || ''),
          prompt: String(rec.chapter?.prompt || ''),
          ...(restoredGenMeta ? { genMeta: restoredGenMeta } : {}),
          wordCount: countChars(content),
          fileName: tmpFile,
          updatedAt: new Date().toISOString(),
        };

        // 按标题中的「第N章」或原顺序自动归位，彻底杜绝恢复多章后顺序错乱！
        const getSortKey = (c, idx) => {
          const m = String(c?.title || '').match(/第\s*(\d+)\s*章/);
          if (m) return Number(m[1]);
          const ord = Number(c?.order);
          return Number.isFinite(ord) && ord > 0 ? ord : (idx + 1);
        };
        const merged = [...existing, restored]
          .map((c, idx) => ({ c, key: getSortKey(c, idx), tie: c === restored ? -1 : idx }))
          .sort((a, b) => (a.key - b.key) || (a.tie - b.tie))
          .map((x) => x.c);

        // 两阶段安全重命名 .md 文件，避免 002 <-> 014 互换撞名
        const renamePlan = merged.map((c, i) => {
          const newOrder = i + 1;
          const newFile = makeChapterFileName(newOrder, c.title);
          const stageFile = `__tmp_reidx_${i + 1}_${c.id}.md`;
          return { c, newOrder, newFile, oldFile: c.fileName, stageFile };
        });
        for (const item of renamePlan) {
          if (item.oldFile && item.oldFile !== item.newFile) {
            const oldP = path.join(chaptersDir, item.oldFile);
            const stgP = path.join(chaptersDir, item.stageFile);
            if (existsSync(oldP)) {
              await fs.rename(oldP, stgP).catch(() => {});
              item.staged = existsSync(stgP);
            }
          }
        }
        for (const item of renamePlan) {
          if (item.staged) {
            const stgP = path.join(chaptersDir, item.stageFile);
            const newP = path.join(chaptersDir, item.newFile);
            await fs.rename(stgP, newP).catch(() => {});
            item.c.fileName = item.newFile;
          } else if (item.oldFile === item.newFile) {
            item.c.fileName = item.newFile;
          }
          item.c.order = item.newOrder;
        }
        book.chapters = merged;
        await writeBookMeta(book);
        await fs.rm(trashPath, { force: true }).catch(() => {});
        return { ok: true, bookId: rec.bookId, chapter: { ...restored, content } };
      });
      return sendJson(res, 200, restoredPayload);
    } catch (err) {
      if (err?.code === 'ENOENT') return sendJson(res, 404, { error: '原所属小说已被删除，无法恢复该章节' });
      throw err;
    }
  }

  const trashItemMatch = pathname.match(/^\/api\/trash\/chapters\/([^/]+)$/);
  if (req.method === 'DELETE' && trashItemMatch) {
    const trashId = trashItemMatch[1];
    if (!isValidId(trashId)) return sendJson(res, 400, { error: '无效的回收站 ID' });
    await fs.rm(path.join(TRASH_CHAPTERS_DIR, `${trashId}.json`), { force: true }).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'DELETE' && pathname === '/api/trash/chapters') {
    const filterBookId = query.get('bookId') || '';
    await fs.mkdir(TRASH_CHAPTERS_DIR, { recursive: true });
    const files = await fs.readdir(TRASH_CHAPTERS_DIR);
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const fp = path.join(TRASH_CHAPTERS_DIR, f);
      if (!filterBookId) {
        await fs.rm(fp, { force: true }).catch(() => {});
      } else {
        try {
          const rec = JSON.parse(await fs.readFile(fp, 'utf-8'));
          if (rec.bookId === filterBookId) await fs.rm(fp, { force: true }).catch(() => {});
        } catch {}
      }
    }
    return sendJson(res, 200, { ok: true });
  }

  // ===== 互动 RPG 存档 CRUD & 角色卡 PNG/JSON 角色卡/世界书解析 & 内置社区成品卡库 =====
  if (req.method === 'GET' && pathname === '/api/rpg/library') {
    return sendJson(res, 200, { ok: true, dir: RPG_CARDS_DIR, cards: await listRpgLibraryCards() });
  }

  if (req.method === 'POST' && pathname === '/api/rpg/library/load') {
    const body = await readJsonBody(req);
    const loaded = await loadRpgLibraryCard(body?.fileName);
    if (!loaded) {
      return sendJson(res, 404, { error: '未找到或无法解析该卡库角色卡' });
    }
    return sendJson(res, 200, { ok: true, ...loaded });
  }

  if (req.method === 'GET' && pathname === '/api/rpg/sessions') {
    return sendJson(res, 200, { sessions: await listRpgSessions() });
  }

  if (req.method === 'POST' && pathname === '/api/rpg/parse-card') {
    const body = await readJsonBody(req, 24 * 1024 * 1024);
    const fileName = String(body.fileName || 'card').trim();
    const lower = fileName.toLowerCase();
    let parsedObj = null;
    let avatarUrl = '';

    if (body.base64) {
      const rawB64 = String(body.base64).replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(rawB64, 'base64');
      if (lower.endsWith('.png') || (buf.length >= 8 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71)) {
        parsedObj = extractPngCharacterCardCardJson(buf);
        if (!parsedObj) {
          return sendJson(res, 400, { error: '未在该 PNG 图片中检测到角色卡角色卡元数据（chara / ccv3）' });
        }
        const rpgMediaDir = path.join(DATA_DIR, 'media', 'rpg');
        await fs.mkdir(rpgMediaDir, { recursive: true });
        const imgFile = `card_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.png`;
        await fs.writeFile(path.join(rpgMediaDir, imgFile), buf);
        avatarUrl = `/media/rpg/${imgFile}`;
      } else {
        try {
          parsedObj = JSON.parse(buf.toString('utf-8'));
        } catch {
          return sendJson(res, 400, { error: 'JSON 文件格式无效，无法解析' });
        }
      }
    } else if (body.text) {
      try {
        parsedObj = JSON.parse(String(body.text));
      } catch {
        return sendJson(res, 400, { error: 'JSON 文本格式无效，无法解析' });
      }
    } else {
      return sendJson(res, 400, { error: '缺少上传文件数据' });
    }

    const result = parseCharacterCardPayload(parsedObj);
    if (!result) {
      return sendJson(res, 400, { error: '无法识别该角色卡角色卡或世界书格式' });
    }
    return sendJson(res, 200, { ok: true, ...result, avatarUrl });
  }

  if (req.method === 'POST' && pathname === '/api/rpg/sessions') {
    const body = await readJsonBody(req, 16 * 1024 * 1024);
    await fs.mkdir(RPG_DIR, { recursive: true });
    const id = `rpg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const now = new Date().toISOString();
    const session = {
      id,
      title: String(body.title || '新互动 RPG 存档').trim() || '新互动 RPG 存档',
      sourceType: String(body.sourceType || 'custom'),
      bookId: String(body.bookId || ''),
      coverAvatar: String(body.coverAvatar || ''),
      playerName: String(body.playerName || '我').trim() || '我',
      playerProfile: String(body.playerProfile || '').trim(),
      worldview: String(body.worldview || '').trim(),
      scenario: String(body.scenario || '').trim(),
      systemPromptExtra: String(body.systemPromptExtra || '').trim(),
      worldState: body.worldState && typeof body.worldState === 'object' ? body.worldState : {
        time: '第1天 晚上 20:00',
        location: '起点房间',
        atmosphere: '平静微醺',
        money: '¥500',
        stamina: 100,
        summary: '',
      },
      characters: Array.isArray(body.characters) ? body.characters : [],
      lorebook: Array.isArray(body.lorebook) ? body.lorebook : [],
      turns: Array.isArray(body.turns) ? body.turns : [],
      nextOptions: Array.isArray(body.nextOptions) ? body.nextOptions : [],
      settings: body.settings && typeof body.settings === 'object' ? body.settings : {
        pacingMode: 'auto',
        grokStyle: true,
        showThoughts: true,
      },
      createdAt: now,
      updatedAt: now,
    };
    await atomicWriteJsonFile(path.join(RPG_DIR, `${id}.json`), session);
    return sendJson(res, 201, { ok: true, session });
  }

  const rpgSessionMatch = pathname.match(/^\/api\/rpg\/sessions\/([^/]+)$/);
  if (rpgSessionMatch) {
    const sessionId = rpgSessionMatch[1];
    if (!isValidId(sessionId)) return sendJson(res, 400, { error: '无效的 RPG 存档 ID' });
    const fp = path.join(RPG_DIR, `${sessionId}.json`);

    if (req.method === 'GET') {
      try {
        const session = JSON.parse(await fs.readFile(fp, 'utf-8'));
        return sendJson(res, 200, { ok: true, session });
      } catch {
        return sendJson(res, 404, { error: '未找到该 RPG 存档' });
      }
    }

    if (req.method === 'PUT') {
      const body = await readJsonBody(req, 16 * 1024 * 1024);
      let existing = {};
      try {
        existing = JSON.parse(await fs.readFile(fp, 'utf-8'));
      } catch {
        return sendJson(res, 404, { error: '未找到该 RPG 存档' });
      }
      const allowed = ['title', 'coverAvatar', 'playerName', 'playerProfile', 'worldview', 'scenario', 'systemPromptExtra', 'worldState', 'characters', 'lorebook', 'turns', 'nextOptions', 'settings'];
      const merged = { ...existing };
      for (const k of allowed) {
        if (body[k] !== undefined) merged[k] = body[k];
      }
      merged.id = sessionId;
      merged.updatedAt = new Date().toISOString();
      await atomicWriteJsonFile(fp, merged);
      return sendJson(res, 200, { ok: true, session: merged });
    }

    if (req.method === 'DELETE') {
      await fs.rm(fp, { force: true }).catch(() => {});
      return sendJson(res, 200, { ok: true });
    }
  }

  // AI Test Connection
  if (req.method === 'POST' && pathname === '/api/ai/test') {
    const body = await readJsonBody(req);
    const baseUrl = normalizeBaseUrl(body.baseUrl);
    if (isCloudShowcaseDemoRequest(baseUrl, body.model)) {
      return sendJson(res, 200, {
        ok: true,
        latencyMs: 32,
        demo: true,
        models: ['novelstudio-showcase-demo'],
      });
    }
    const isLocalColabTest = /^http:\/\/(?:127\.0\.0\.1|localhost):18080\b/i.test(baseUrl);
    const keyRes = sanitizeHeaderApiKey(body.apiKey, {
      isLocalColab: isLocalColabTest,
      fallback: sanitizeHeaderApiKey(colab.getStatus().activeApiKey, { isLocalColab: true }).key,
    });
    if (!keyRes.ok) {
      return sendJson(res, 400, { ok: false, error: keyRes.error });
    }
    const apiKey = keyRes.key;

    if (!baseUrl) {
      return sendJson(res, 400, { ok: false, error: '请先填写 API 接口地址（Base URL）' });
    }
    try {
      validateExternalHttpUrl(baseUrl);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }

    const headers = {};
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const started = Date.now();
    try {
      const upstream = await fetch(`${baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(15000),
      });
      const latencyMs = Date.now() - started;
      const text = await upstream.text();

      if (!upstream.ok) {
        return sendJson(res, 200, {
          ok: false,
          latencyMs,
          status: upstream.status,
          error: formatUpstreamError(upstream.status, text),
        });
      }

      let parsed = {};
      try {
        parsed = JSON.parse(text);
      } catch {
        return sendJson(res, 200, {
          ok: false,
          latencyMs,
          error: '接口返回的不是标准 JSON（请确认地址结尾是否带 /v1，或 Colab 是否还在启动中）',
        });
      }

      const rawList = Array.isArray(parsed.data)
        ? parsed.data
        : Array.isArray(parsed.models)
        ? parsed.models
        : [];
      const models = rawList
        .map((m) => (typeof m === 'string' ? m : m?.id || m?.name || ''))
        .filter(Boolean);

      return sendJson(res, 200, { ok: true, latencyMs, models });
    } catch (err) {
      return sendJson(res, 200, {
        ok: false,
        latencyMs: Date.now() - started,
        error: `连接失败：${err.name === 'TimeoutError' ? '连接超时（15秒），请检查 Colab 是否仍在运行' : err.message}`,
      });
    }
  }

  // AI Streaming Chat Completions Proxy
  if (req.method === 'POST' && pathname === '/api/ai/stream') {
    const body = await readJsonBody(req);
    const baseUrl = normalizeBaseUrl(body.baseUrl);
    const model = String(body.model || '').trim();
    if (isCloudShowcaseDemoRequest(baseUrl, model)) {
      return await handleCloudShowcaseAiStream(req, res, body);
    }
    const isLocalColabReq = /^http:\/\/(?:127\.0\.0\.1|localhost):18080\b/i.test(baseUrl);
    const keyRes = sanitizeHeaderApiKey(body.apiKey, {
      isLocalColab: isLocalColabReq,
      fallback: sanitizeHeaderApiKey(colab.getStatus().activeApiKey, { isLocalColab: true }).key,
    });
    if (!keyRes.ok) {
      return sendJson(res, 400, { ok: false, error: keyRes.error });
    }
    const apiKey = keyRes.key;
    const messages = Array.isArray(body.messages) ? body.messages : [];

    if (!baseUrl) {
      return sendJson(res, 400, { ok: false, error: '尚未配置接口地址，请先点击右上角「模型设置」填入 Colab 或 Gemini 地址。' });
    }
    try {
      validateExternalHttpUrl(baseUrl);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
    if (!model) {
      return sendJson(res, 400, { ok: false, error: '请先在「模型设置」中填写或自动获取模型名称。' });
    }
    if (messages.length === 0) {
      return sendJson(res, 400, { ok: false, error: '消息内容不能为空' });
    }

    const payload = {
      model,
      messages,
      stream: true,
    };
    if (body.temperature !== undefined) payload.temperature = Number(body.temperature);
    if (body.top_p !== undefined) payload.top_p = Number(body.top_p);
    if (body.max_tokens !== undefined) payload.max_tokens = Number(body.max_tokens);

    const isGoogleEndpoint = /generativelanguage\.googleapis\.com/i.test(baseUrl);
    if (!isGoogleEndpoint) {
      if (body.presence_penalty !== undefined && Number.isFinite(Number(body.presence_penalty))) {
        payload.presence_penalty = Number(body.presence_penalty);
      }
      if (body.frequency_penalty !== undefined && Number.isFinite(Number(body.frequency_penalty))) {
        payload.frequency_penalty = Number(body.frequency_penalty);
      }
      // 透传 llama.cpp / 本地开源后端原生去套话采样器（Min-P / DRY / XTC / Repeat Penalty）
      const isLocalLlamaBackend = /^http:\/\/(?:127\.0\.0\.1|localhost):(?:18080|10100|8080|5001)\b/i.test(baseUrl);
      if (isLocalLlamaBackend) {
        if (body.min_p !== undefined && Number.isFinite(Number(body.min_p)) && Number(body.min_p) > 0) {
          payload.min_p = Number(body.min_p);
        }
        if (body.dry_multiplier !== undefined && Number.isFinite(Number(body.dry_multiplier)) && Number(body.dry_multiplier) > 0) {
          payload.dry_multiplier = Number(body.dry_multiplier);
          if (body.dry_base !== undefined && Number.isFinite(Number(body.dry_base))) {
            payload.dry_base = Number(body.dry_base);
          }
          if (body.dry_allowed_length !== undefined && Number.isFinite(Number(body.dry_allowed_length))) {
            payload.dry_allowed_length = Math.max(3, Number(body.dry_allowed_length));
          }
          if (body.dry_penalty_last_n !== undefined && Number.isFinite(Number(body.dry_penalty_last_n))) {
            payload.dry_penalty_last_n = Number(body.dry_penalty_last_n);
          }
          payload.dry_sequence_breakers = Array.isArray(body.dry_sequence_breakers) && body.dry_sequence_breakers.length
            ? body.dry_sequence_breakers
            : ['\n', ':', '"', '*', '，', '。', '、', '“', '”', '！', '？', '；', '：', '——', '……'];
        }
        if (body.xtc_probability !== undefined && Number.isFinite(Number(body.xtc_probability)) && Number(body.xtc_probability) > 0) {
          payload.xtc_probability = Number(body.xtc_probability);
          if (body.xtc_threshold !== undefined && Number.isFinite(Number(body.xtc_threshold))) {
            payload.xtc_threshold = Number(body.xtc_threshold);
          }
        }
        if (body.repeat_penalty !== undefined && Number.isFinite(Number(body.repeat_penalty))) {
          payload.repeat_penalty = Number(body.repeat_penalty);
        }
      }
    }
    const isLocalLlamaForThink = /^http:\/\/(?:127\.0\.0\.1|localhost):(?:18080|10100|8080|5001)\b/i.test(baseUrl);
    if (body.enableThinking === false && !isGoogleEndpoint) {
      if (isLocalLlamaForThink && /muse/i.test(model)) {
        // Muse-30B (muse-glimmer) 的 peg-native 模板强依赖思考通道，禁用 reasoning_budget=0 会触发 500 解析失败
        payload.chat_template_kwargs = { reasoning_effort: 'low' };
        payload.reasoning_effort = 'low';
        payload.reasoning_budget = 512;
      } else {
        payload.chat_template_kwargs = { enable_thinking: false, reasoning_effort: 'low' };
        if (isLocalLlamaForThink) {
          payload.reasoning_budget = 0;
          payload.reasoning_effort = 'none';
        }
      }
    } else if (isLocalLlamaForThink && /glm53|glm-5/i.test(model)) {
      payload.chat_template_kwargs = { reasoning_effort: 'low' };
      payload.reasoning_budget = 1024;
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;

    const isLocalColabLlm = /^http:\/\/(?:127\.0\.0\.1|localhost):18080\b/i.test(baseUrl);
    if (isLocalColabLlm) {
      if (!colab.canRunTaskConcurrently('novel', { model })) {
        const curTask = colab.getStatus().activeTask;
        return sendJson(res, 409, {
          ok: false,
          error: `当前显卡正在执行【${curTask?.label || '其他任务'}】，该组合不能同时并发运行（防爆显存），请等当前任务完成后再试。`,
        });
      }
    }

    const abortController = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) {
        abortController.abort();
      }
    });

    if (!globalThis.__novelLlmQueueChain) globalThis.__novelLlmQueueChain = Promise.resolve();
    const runStreamRequest = async () => {
      let releaseGpu = null;
      if (isLocalColabLlm) {
        if (abortController.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        try {
          releaseGpu = colab.acquireGpuTask('novel', '小说创作 / 文本生成', { model });
        } catch (err) {
          return sendJson(res, 409, { ok: false, error: err.message });
        }
      }

      let keepaliveTimer = null;
      let atSseBoundary = true;
      let lastChunkAt = Date.now();
      const noteUpstreamChunk = (chunk) => {
        lastChunkAt = Date.now();
        try {
          const str = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          if (str.endsWith('\n\n') || str.endsWith('\r\n\r\n')) atSseBoundary = true;
          else if (str.length > 0) atSseBoundary = false;
        } catch {}
      };
      const ensureSseHeaders = () => {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          res.write(': keepalive\n\n');
          atSseBoundary = true;
          lastChunkAt = Date.now();
        }
        if (!keepaliveTimer && !res.writableEnded) {
          keepaliveTimer = setInterval(() => {
            if (res.writableEnded || abortController.signal.aborted) {
              clearInterval(keepaliveTimer);
              keepaliveTimer = null;
              return;
            }
            // 仅在真正空闲满 7.5 秒且位于完整 SSE 帧边界时才写心跳，绝不在 JSON 块中间插队破坏解析！
            if (!atSseBoundary || Date.now() - lastChunkAt < 7500) return;
            try {
              res.write(': keepalive\n\n');
              lastChunkAt = Date.now();
            } catch {}
          }, 4000);
        }
      };
      const stopKeepalive = () => {
        if (keepaliveTimer) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
      };
      const sendSseErrorAndEnd = (message) => {
        stopKeepalive();
        if (!res.writableEnded) {
          try {
            res.write(`data: ${JSON.stringify({ error: { message } })}\n\n`);
          } catch {}
          res.end();
        }
      };

      try {
        // 拿到显卡/请求执行权后立即下发 SSE 响应头并启动 8 秒心跳保活：
        // 彻底根治手机端 Cloudflare 隧道 100s 524 超时与客户端 fetch 300s HeadersTimeoutError！
        if (isLocalColabLlm) {
          ensureSseHeaders();
          const curSettings = await readSettings().catch(() => null);
          const ovKey = `colab-96g::${model}`;
          const preferredCtxSize = Number(
            curSettings?.modelGenerationOverrides?.[ovKey]?.ctxSize ||
            curSettings?.generation?.ctxSize ||
            0
          );
          await colab.ensureGpuMode('novel', {
            preferredModel: model,
            preferredCtxSize,
            onNovelReady: syncColabProfileOnReady,
          });
          if (abortController.signal.aborted) {
            stopKeepalive();
            if (!res.writableEnded) res.end();
            return;
          }
        }
        ensureSseHeaders();

        const isLocalHttp = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\b/i.test(baseUrl);
        if (isLocalHttp) {
          const upstream = await postStreamNoTimeout(`${baseUrl}/chat/completions`, {
            headers,
            body: JSON.stringify(payload),
            signal: abortController.signal,
          });
          if (!upstream.ok) {
            const errText = await upstream.text().catch(() => '');
            const errMsg = formatUpstreamError(upstream.status, errText);
            return sendSseErrorAndEnd(errMsg);
          }
          await new Promise((resolveStream, rejectStream) => {
            upstream.resp.on('data', (chunk) => {
              noteUpstreamChunk(chunk);
              if (!res.writableEnded) res.write(chunk);
            });
            upstream.resp.on('end', resolveStream);
            upstream.resp.on('error', rejectStream);
          });
          stopKeepalive();
          if (!res.writableEnded) res.end();
          return;
        }

        const upstream = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal: abortController.signal,
        });

        if (!upstream.ok) {
          const errText = await upstream.text().catch(() => '');
          const errMsg = formatUpstreamError(upstream.status, errText);
          return sendSseErrorAndEnd(errMsg);
        }

        if (!upstream.body) {
          return sendSseErrorAndEnd('上游模型服务未返回流式数据');
        }

        const reader = upstream.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            noteUpstreamChunk(value);
            if (!res.writableEnded) {
              res.write(value);
            }
          }
        } finally {
          reader.releaseLock();
          stopKeepalive();
          if (!res.writableEnded) res.end();
        }
        return;
      } catch (err) {
        stopKeepalive();
        if (err.name === 'AbortError' || abortController.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (!res.headersSent) {
          return sendJson(res, 502, {
            ok: false,
            error: `请求模型服务失败：${err.message}`,
          });
        }
        return sendSseErrorAndEnd(`请求模型服务失败：${err.message}`);
      } finally {
        stopKeepalive();
        if (releaseGpu) releaseGpu();
      }
    };

    if (isLocalColabLlm) {
      const prevTurn = globalThis.__novelLlmQueueChain;
      const waitTurn = () =>
        new Promise((resolve) => {
          if (abortController.signal.aborted) return resolve();
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            abortController.signal.removeEventListener('abort', done);
            resolve();
          };
          abortController.signal.addEventListener('abort', done, { once: true });
          prevTurn.then(done, done);
        });
      const myRun = waitTurn().then(runStreamRequest);
      // 无论当前排队者是否提前 abort，全局串行链始终等待 prevTurn 与 myRun 都完成，绝不让后继请求撞上尚未释放的 409！
      globalThis.__novelLlmQueueChain = Promise.allSettled([prevTurn, myRun]).then(() => {});
      return await myRun;
    }
    return await runStreamRequest();
  }

  // Colab Cloud GPU Manager
  if (req.method === 'GET' && pathname === '/api/colab/status') {
    await colab.checkInstalled();
    return sendJson(res, 200, colab.getStatus());
  }

  if (req.method === 'GET' && pathname === '/api/colab/vram') {
    const vram = await colab.fetchLiveVramStatus();
    return sendJson(res, 200, { ok: true, vram, status: colab.getStatus() });
  }

  if (req.method === 'POST' && pathname === '/api/colab/sessions') {
    return sendJson(res, 200, await colab.refreshSessions());
  }

  if (req.method === 'POST' && pathname === '/api/colab/login') {
    return sendJson(res, 200, await colab.startLogin());
  }

  if (req.method === 'POST' && pathname === '/api/colab/login-code') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, await colab.submitAuthCode(body.code));
  }

  if (req.method === 'POST' && pathname === '/api/colab/start') {
    const body = await readJsonBody(req);
    const st = await colab.startRuntime({
      gpu: body.gpu || 'G4',
      gpus: Array.isArray(body.gpus) ? body.gpus : null,
      concurrency: Number(body.concurrency || 1),
      modelPreset: body.modelPreset || 'auto',
      ctxSize: Number(body.ctxSize || 0),
      apiKey: sanitizeHeaderApiKey(body.apiKey, { isLocalColab: true }).key,
      customModel: body.customModel || '',
      mountDrive: Boolean(body.mountDrive),
      onReady: syncColabProfileOnReady,
    });
    return sendJson(res, 200, st);
  }

  if (req.method === 'POST' && pathname === '/api/colab/switch-model') {
    const body = await readJsonBody(req);
    const current = await readSettings();
    const colabProfile = current.profiles.find((p) => p.id === 'colab-96g');
    const apiKey = sanitizeHeaderApiKey(body.apiKey || colabProfile?.apiKey, { isLocalColab: true }).key;
    try {
      const st = await colab.switchModel({
        modelPreset: body.modelPreset || 'auto',
        ctxSize: Number(body.ctxSize || 0),
        apiKey,
        customModel: body.customModel || '',
        forceLoad: Boolean(body.forceLoad),
        onReady: syncColabProfileOnReady,
      });
      return sendJson(res, 200, st);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/colab/load-image-model') {
    const body = await readJsonBody(req);
    const current = await readSettings();
    const model = String(body.model || 'moss-image-bf16').trim();
    const isVideoPreload = body.kind === 'video' || /video/i.test(model);
    const hfToken = String(body.hfToken || current.hfToken || current.colabHfToken || process.env.HF_TOKEN || '').trim();
    let releaseGpu = null;
    try {
      releaseGpu = colab.acquireGpuTask(
        isVideoPreload ? 'video' : 'image',
        `${isVideoPreload ? '载入视频模型' : '载入生图模型'} · ${model.slice(0, 24)}`,
        { model, mediaKind: isVideoPreload ? 'video' : 'image' }
      );
    } catch (err) {
      return sendJson(res, 409, { ok: false, error: err.message });
    }
    try {
      await colab.ensureGpuMode('media', {
        mediaKind: isVideoPreload ? 'video' : 'image',
        mediaModel: model,
      });
      let preloaded = false;
      let loadedModel = model;
      try {
        const resp = await postJsonNoTimeout(`http://127.0.0.1:18081${isVideoPreload ? '/preload/video' : '/preload/image'}`, {
          body: JSON.stringify({ model, hfToken }),
          signal: AbortSignal.timeout(1800000),
        });
        if (resp.ok) {
          const d = await resp.json().catch(() => ({}));
          preloaded = true;
          loadedModel = d.model || model;
        }
      } catch {}
      return sendJson(res, 200, {
        ok: true,
        modeReady: true,
        preloaded,
        model: loadedModel,
        status: colab.getStatus(),
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    } finally {
      if (releaseGpu) releaseGpu();
    }
  }

  if (req.method === 'POST' && pathname === '/api/colab/cancel-load') {
    try {
      const status = await colab.cancelModelLoading();
      return sendJson(res, 200, status);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/colab/attach') {
    const body = await readJsonBody(req);
    const current = await readSettings();
    const colabProfile = current.profiles.find((p) => p.id === 'colab-96g');
    const apiKey = sanitizeHeaderApiKey(body.apiKey || colabProfile?.apiKey, { isLocalColab: true }).key;
    try {
      const st = await colab.attachExistingSession({
        sessionName: String(body.sessionName || '').trim(),
        apiKey,
        onReady: syncColabProfileOnReady,
      });
      return sendJson(res, 200, st);
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && pathname === '/api/colab/stop') {
    const body = await readJsonBody(req);
    const stopAll = body.stopAll !== false;
    const st = await colab.stopRuntime({ stopAll });
    return sendJson(res, 200, st);
  }

  if (req.method === 'POST' && pathname === '/api/colab/drive-confirm') {
    return sendJson(res, 200, colab.confirmColabDriveAuth());
  }

  if (req.method === 'POST' && pathname === '/api/colab/drive-skip') {
    return sendJson(res, 200, colab.skipColabDriveMount());
  }

  // Desktop Windows popup + sound notification
  if (req.method === 'POST' && pathname === '/api/notify') {
    const body = await readJsonBody(req);
    sendWindowsDesktopNotification(body.title || '墨境工坊', body.body || '');
    return sendJson(res, 200, { ok: true });
  }

  // Colab 20TB Google Drive Model Pre-Downloader (CPU runtime)
  if (req.method === 'GET' && pathname === '/api/drive-sync/status') {
    return sendJson(res, 200, colabDrive.getDriveSyncStatus());
  }

  if (req.method === 'POST' && pathname === '/api/drive-sync/start') {
    const body = await readJsonBody(req);
    const st = await colabDrive.startDriveSync({
      models: body.models || [],
      hfToken: body.hfToken || '',
    });
    return sendJson(res, 200, st);
  }

  if (req.method === 'POST' && pathname === '/api/drive-sync/confirm-auth') {
    const st = await colabDrive.confirmDriveAuth();
    return sendJson(res, 200, st);
  }

  if (req.method === 'POST' && pathname === '/api/drive-sync/stop') {
    const st = await colabDrive.stopDriveSync();
    return sendJson(res, 200, st);
  }

  // 实时任务进度：本地阶段（切换模式/安装依赖）+ 云端去噪步数
  if (req.method === 'GET' && pathname === '/api/progress') {
    const c = colab.getStatus();
    const task = c.activeTask ? { ...c.activeTask } : null;
    let remote = null;
    if (task && c.gpuMode === 'media') {
      try {
        const r = await fetch('http://127.0.0.1:18081/progress', { signal: AbortSignal.timeout(2500) });
        if (r.ok) remote = await r.json();
      } catch {}
    }
    return sendJson(res, 200, { task, gpuMode: c.gpuMode || 'none', remote, now: Date.now() });
  }

  // Colab Unified Open-Source Media Status (shares the same single GPU as Novel)
  if (req.method === 'GET' && pathname === '/api/colab-media/status') {
    const c = colab.getStatus();
    let loadedModelKey = '';
    if (c.status === 'running' && c.gpuMode === 'media') {
      try {
        const hr = await fetch('http://127.0.0.1:18081/health', { signal: AbortSignal.timeout(1500) });
        if (hr.ok) {
          const hd = await hr.json().catch(() => ({}));
          loadedModelKey = String(hd.loadedModelKey || '');
        }
      } catch {}
    }
    return sendJson(res, 200, {
      status: c.status,
      sessionName: c.sessionName,
      gpu: c.gpu,
      gpuInfo: c.activeGpuInfo || '',
      gpuMode: c.gpuMode || 'none',
      loadedModelKey,
      activeTask: c.activeTask || null,
      endpoint: c.status === 'running' ? 'http://127.0.0.1:18081' : '',
      driveAuthUrl: c.driveAuthUrl || '',
      driveMounted: Boolean(c.driveMounted),
      lastError: c.lastError || '',
      logs: c.logs || [],
      unified: true,
    });
  }

  if (req.method === 'POST' && pathname === '/api/colab-media/stop') {
    const body = await readJsonBody(req);
    const st = await colab.stopRuntime({ stopAll: body.stopAll !== false });
    return sendJson(res, 200, {
      status: st.status,
      sessionName: st.sessionName,
      gpu: st.gpu,
      gpuInfo: st.activeGpuInfo || '',
      gpuMode: st.gpuMode || 'none',
      activeTask: st.activeTask || null,
      logs: st.logs || [],
      unified: true,
    });
  }

  // Media Assets & Quota (Strictly separated local/colab vs google)
  if (req.method === 'GET' && pathname === '/api/loras/list') {
    const lorasDir = path.join(DATA_DIR, 'loras');
    await fs.mkdir(lorasDir, { recursive: true });
    const entries = await fs.readdir(lorasDir, { withFileTypes: true }).catch(() => []);
    const loras = [];
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.safetensors')) continue;
      const fp = path.join(lorasDir, ent.name);
      const st = await fs.stat(fp).catch(() => null);
      loras.push({
        fileName: ent.name,
        sizeBytes: st ? st.size : 0,
        sizeMb: st ? Number((st.size / (1024 * 1024)).toFixed(1)) : 0,
      });
    }
    loras.sort((a, b) => a.fileName.localeCompare(b.fileName));
    return sendJson(res, 200, { ok: true, dir: lorasDir, loras });
  }

  if (req.method === 'GET' && pathname === '/api/media/list') {
    const channel = query.get('channel') || undefined;
    const kind = query.get('kind') || undefined;
    return sendJson(res, 200, { assets: await mediaStore.listMedia({ channel, kind }) });
  }

  if (req.method === 'POST' && pathname === '/api/media/batch-delete') {
    const body = await readJsonBody(req);
    const ids = Array.isArray(body?.ids) ? body.ids : [];
    return sendJson(res, 200, await mediaStore.deleteMediaBatch(ids));
  }

  const mediaDeleteMatch = pathname.match(/^\/api\/media\/([^/]+)$/);
  if (req.method === 'DELETE' && mediaDeleteMatch) {
    return sendJson(res, 200, await mediaStore.deleteMedia(mediaDeleteMatch[1]));
  }

  if (req.method === 'GET' && pathname === '/api/media/quota') {
    const quota = await mediaStore.readQuota();
    const cStatus = colab.getStatus();
    return sendJson(res, 200, {
      quota,
      colab: {
        usageSummary: cStatus.usageSummary,
        hasActiveSessions: cStatus.hasActiveSessions,
        activeGpuInfo: cStatus.activeGpuInfo,
        sessionsRaw: cStatus.sessionsRaw,
        mediaStatus: cStatus.status,
        mediaGpuInfo: cStatus.activeGpuInfo || '',
      },
    });
  }

  if (req.method === 'PUT' && pathname === '/api/media/quota') {
    const body = await readJsonBody(req);
    return sendJson(res, 200, { quota: await mediaStore.updateQuota(body) });
  }

  if (req.method === 'POST' && pathname === '/api/media/google-models') {
    const body = await readJsonBody(req);
    const apiKey = await resolveGeminiApiKeyFromSettings(body.apiKey);
    return sendJson(res, 200, await mediaStore.discoverGoogleModels(apiKey));
  }

  if (req.method === 'POST' && pathname === '/api/media/generate') {
    const body = await readJsonBody(req, 40 * 1024 * 1024);
    const channel = body.channel === 'google' ? 'google' : 'colab';
    if (body.kind && body.kind !== 'image' && body.kind !== 'video') {
      return sendJson(res, 400, { ok: false, error: '当前版本仅保留写小说、生图与生视频功能，已移除音乐生成。' });
    }
    const kind = body.kind === 'video' ? 'video' : 'image';
    const prompt = String(body.prompt || '').trim();
    if (!prompt) {
      return sendJson(res, 400, { ok: false, error: '描述内容不能为空，请先打字或语音输入' });
    }

    if (channel === 'colab') {
      const kindLabel = kind === 'video' ? '开源视频生成' : '开源图片生成';
      let releaseGpu = null;
      try {
        releaseGpu = colab.acquireGpuTask(kind, kindLabel, {
          model: String(body.model || ''),
          mediaKind: kind,
        });
      } catch (err) {
        return sendJson(res, 409, { ok: false, error: err.message });
      }

      const clientAbort = new AbortController();
      const onClientClose = () => {
        if (!res.writableFinished) clientAbort.abort(new Error('客户端已停止生成'));
      };
      res.on('close', onClientClose);
      const timeoutId = setTimeout(() => {
        clientAbort.abort(new Error('云端生成超时'));
      }, 1800000);

      try {
        await colab.ensureGpuMode('media', {
          mediaKind: kind,
          mediaModel: String(body.model || ''),
        });
        if (clientAbort.signal.aborted) {
          if (!res.writableEnded) res.end();
          return;
        }
        const route = kind === 'video' ? '/generate/video' : '/generate/image';
        const resTier = String(body.resolutionTier || 'hd').trim();
        const tierMap = {
          standard: { '9:16': [768, 1344], '3:4': [960, 1280], '1:1': [1024, 1024], '16:9': [1344, 768] },
          hd: { '9:16': [928, 1664], '3:4': [1152, 1536], '1:1': [1344, 1344], '16:9': [1664, 928] },
          ultra2k: { '9:16': [1088, 1920], '3:4': [1344, 1792], '1:1': [1536, 1536], '16:9': [1920, 1088] },
        };
        const videoRatioMap = { '16:9': [1280, 704], '9:16': [704, 1280], '1:1': [768, 768] };
        const chosenTier = tierMap[resTier] || tierMap.hd;
        let [rw, rh] = kind === 'video'
          ? (videoRatioMap[body.aspectRatio] || videoRatioMap['16:9'])
          : (chosenTier[body.aspectRatio] || chosenTier['16:9']);
        if (Number(body.width) >= 512 && Number(body.height) >= 512) {
          rw = Math.max(512, Math.min(2048, Math.round(Number(body.width) / 32) * 32));
          rh = Math.max(512, Math.min(2048, Math.round(Number(body.height) / 32) * 32));
        }
        const STUDIO_STYLE_PROMPT_MAP = {
          portrait_25d: 'cinematic 2.5D semi-realistic East Asian illustration, delicate skin texture, soft volumetric lighting',
          wai_anime: 'detailed modern Japanese anime illustration, clean thin lineart, rich cinematic shading',
          game3d_asian: 'next-gen East Asian 3DCG game render, refined facial features, realistic subsurface skin lighting',
          zuki_real: 'photorealistic 35mm candid film photography, natural East Asian features, realistic skin pores, soft cinematic lighting',
        };
        const rawStyle = String(body.style || '').trim();
        const mappedStyle = STUDIO_STYLE_PROMPT_MAP[rawStyle] || (rawStyle && rawStyle !== 'free' && rawStyle !== '默认自由' ? rawStyle : '');
        const fullPrompt = kind === 'video' ? prompt : (mappedStyle ? `${mappedStyle}, ${prompt}` : prompt);
        colab.setActiveTaskStage('提交到云端显卡');

        const resolvedRefSingle = await resolveMediaRefToBase64(body.referenceImageBase64 || '');
        const resolvedRefList = Array.isArray(body.referenceImagesBase64)
          ? (await Promise.all(body.referenceImagesBase64.map((x) => resolveMediaRefToBase64(x)))).filter(Boolean)
          : undefined;
        let resolvedCharLoras = undefined;
        if (Array.isArray(body.characterLoras) && body.characterLoras.length > 0) {
          resolvedCharLoras = [];
          const lorasDir = path.join(DATA_DIR, 'loras');
          for (const item of body.characterLoras.slice(0, 4)) {
            if (!item || typeof item !== 'object') continue;
            const rawPath = String(item.path || item.fileName || '').trim();
            if (!rawPath) continue;
            const wt = Number(item.weight ?? 0.75);
            const safeBase = path.basename(rawPath);
            const localCand = path.join(lorasDir, safeBase);
            if (safeBase.toLowerCase().endsWith('.safetensors') && existsSync(localCand)) {
              try {
                const st = await fs.stat(localCand);
                // 先检查云端是否已有同大小缓存，没有则一次性上传到 /content/custom_loras/
                const chkRes = await postJsonNoTimeout('http://127.0.0.1:18081/loras/upload', {
                  body: JSON.stringify({ fileName: safeBase, size: st.size }),
                  signal: AbortSignal.timeout(15000),
                });
                const chkData = await chkRes.json().catch(() => ({}));
                if (chkRes.ok && chkData.ok && chkData.path) {
                  resolvedCharLoras.push({ path: chkData.path, weight: wt });
                } else {
                  const loraBuf = await fs.readFile(localCand);
                  const upRes = await postJsonNoTimeout('http://127.0.0.1:18081/loras/upload', {
                    body: JSON.stringify({ fileName: safeBase, size: st.size, dataBase64: loraBuf.toString('base64') }),
                    signal: AbortSignal.timeout(180000),
                  });
                  const upData = await upRes.json().catch(() => ({}));
                  if (upRes.ok && upData.ok && upData.path) {
                    resolvedCharLoras.push({ path: upData.path, weight: wt });
                  }
                }
              } catch (loraUpErr) {
                console.warn('[LoRA upload skipped]', safeBase, loraUpErr?.message || loraUpErr);
              }
            } else {
              resolvedCharLoras.push({ path: rawPath, weight: wt });
            }
          }
          if (resolvedCharLoras.length === 0) resolvedCharLoras = undefined;
        }
        const remoteRes = await postJsonNoTimeout(`http://127.0.0.1:18081${route}`, {
          body: JSON.stringify({
            prompt: fullPrompt,
            negativePrompt: String(body.negativePrompt || ''),
            promptEn: String(body.promptEn || ''),
            booruTags: String(body.booruTags || ''),
            isExplicit: Boolean(body.isExplicit),
            model: String(body.model || ''),
            alphaMode: String(body.alphaMode || 'none'),
            referenceImageBase64: resolvedRefSingle,
            referenceImagesBase64: resolvedRefList,
            characterLoras: resolvedCharLoras,
            qwenLoraScales: body.qwenLoraScales && typeof body.qwenLoraScales === 'object' ? body.qwenLoraScales : undefined,
            visionQc: Boolean(body.visionQc),
            aiDirector: Boolean(body.aiDirector),
            directorMeta: body.directorMeta && typeof body.directorMeta === 'object' ? body.directorMeta : undefined,
            useTargetSize: Boolean(body.useTargetSize),
            mangaColorize: Boolean(body.mangaColorize),
            mangaDecensor: Boolean(body.mangaDecensor),
            strength: body.strength !== undefined ? Number(body.strength) : 0.65,
            hfToken: String(body.hfToken || ''),
            width: rw,
            height: rh,
            steps: Number(body.steps || 28),
            durationSec: Number(body.durationSec || 5),
          }),
          signal: clientAbort.signal,
        });
        const out = await remoteRes.json().catch(() => ({}));
        if (!remoteRes.ok || !out.ok || !out.dataBase64) {
          return sendJson(res, 502, {
            ok: false,
            error: out.error || `云端开源引擎生成失败 (${remoteRes.status})`,
          });
        }
        const ext = kind === 'video' ? 'mp4' : 'png';
        const asset = await mediaStore.saveMediaBuffer({
          channel: 'local',
          kind,
          ext,
          buffer: Buffer.from(out.dataBase64, 'base64'),
          prompt,
          model: out.model || String(body.model || 'Colab Open-Source'),
          aspectRatio: body.aspectRatio || '',
          lyrics: String(body.lyrics || ''),
          transparent: Boolean(out.transparent),
          alphaMode: String(out.alphaMode || ''),
        });
        if (out.qcRetried) {
          console.log(`[QC] Vision QC caught defect & auto-retried: ${out.qcReason || 'defect'}`);
        }
        return sendJson(res, 200, {
          ok: true,
          asset,
          qcRetried: Boolean(out.qcRetried),
          qcReason: String(out.qcReason || ''),
          directorSummary: out.directorSummary || null,
        });
      } catch (err) {
        if (err.name === 'AbortError' || clientAbort.signal.aborted) {
          if (!res.headersSent) {
            return sendJson(res, 499, { ok: false, error: '已取消生成' });
          }
          if (!res.writableEnded) res.end();
          return;
        }
        return sendJson(res, 400, { ok: false, error: err.message });
      } finally {
        clearTimeout(timeoutId);
        res.off('close', onClientClose);
        releaseGpu();
      }
    }

    // Google Official API channel
    const apiKey = await resolveGeminiApiKeyFromSettings(body.apiKey);
    const out = await mediaStore.generateViaGoogleApi({
      apiKey,
      kind,
      prompt,
      style: body.style || '',
      aspectRatio: body.aspectRatio || '16:9',
      durationSec: Number(body.durationSec || 8),
      instrumental: body.instrumental !== false,
      model: body.model || '',
    });
    const asset = await mediaStore.saveMediaBuffer({
      channel: 'google',
      kind,
      ext: out.ext,
      buffer: out.buffer,
      prompt,
      model: out.model,
      aspectRatio: body.aspectRatio || '',
      lyrics: out.lyrics || '',
      estimatedCostUsd: out.estUsd || 0,
    });
    return sendJson(res, 200, { ok: true, asset, quota: await mediaStore.readQuota() });
  }

  // 漫画压缩包批量全彩上色 API（上传 .zip/.cbz -> 自动解包自然排序 -> 全本/区间逐页上色 -> 一键打包下载）
  if (req.method === 'POST' && pathname === '/api/manga/extract-cover-palette') {
    const body = await readJsonBody(req, 20 * 1024 * 1024);
    const imgB64 = String(body.imageBase64 || '').trim();
    if (!imgB64) return sendJson(res, 400, { ok: false, error: '请先上传彩色封面图片' });
    let releaseGpu = null;
    try {
      releaseGpu = colab.acquireGpuTask('image', '视觉提取漫画封面配色');
    } catch (err) {
      return sendJson(res, 409, { ok: false, error: err.message });
    }
    try {
      await colab.ensureGpuMode('media');
      const current = await readSettings();
      const hfToken = String(body.hfToken || current.hfToken || current.colabHfToken || process.env.HF_TOKEN || '').trim();
      const remoteRes = await postJsonNoTimeout('http://127.0.0.1:18081/image/describe-portrait', {
        body: JSON.stringify({ imageBase64: imgB64, mode: 'manga_cover', hfToken }),
      });
      const out = await remoteRes.json().catch(() => ({}));
      if (!remoteRes.ok || !out.ok) {
        return sendJson(res, 502, { ok: false, error: out.error || '提取封面配色失败' });
      }
      return sendJson(res, 200, { ok: true, paletteText: String(out.paletteText || '').trim() });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || '提取封面配色异常' });
    } finally {
      if (releaseGpu) releaseGpu();
    }
  }

  if (req.method === 'POST' && pathname === '/api/manga/upload-zip') {
    const rawHeaderName = String(req.headers['x-file-name'] || 'manga.zip');
    let archiveName = 'manga.zip';
    try { archiveName = decodeURIComponent(rawHeaderName); } catch { archiveName = rawHeaderName; }
    archiveName = path.basename(archiveName).replace(/[<>:"/\\|?*]+/g, '_') || 'manga.zip';
    const jobId = `mg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const jobDir = path.join(DATA_DIR, 'media', 'manga_jobs', jobId);
    const srcPagesDir = path.join(jobDir, 'source_pages');
    const coloredDir = path.join(jobDir, 'colored');
    await fs.mkdir(srcPagesDir, { recursive: true });
    await fs.mkdir(coloredDir, { recursive: true });
    const zipPath = path.join(jobDir, 'source.zip');

    try {
      await new Promise((resolve, reject) => {
        const ws = createWriteStream(zipPath);
        req.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        req.on('error', reject);
      });

      const psExtract = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead('${zipPath.replace(/'/g, "''")}')
try {
  $entries = $zip.Entries | Where-Object {
    -not [string]::IsNullOrEmpty($_.Name) -and
    $_.FullName -notmatch '(^|/|\\\\)(__MACOSX|\\.)' -and
    $_.Name -match '\\.(jpg|jpeg|png|webp)$'
  }
  $outList = @()
  $i = 0
  foreach ($e in $entries) {
    $i++
    $ext = [System.IO.Path]::GetExtension($e.Name).ToLower()
    $safeOut = ('raw_{0:D5}{1}' -f $i, $ext)
    $dst = Join-Path '${srcPagesDir.replace(/'/g, "''")}' $safeOut
    [System.IO.Compression.ZipFileExtensions]::ExtractToFile($e, $dst, $true)
    $outList += @{ file = $safeOut; full = $e.FullName; name = $e.Name }
  }
  $outList | ConvertTo-Json -Compress
} finally {
  $zip.Dispose()
}`;
      const jsonOut = await runPowerShellAsync(psExtract, 180000);
      let extracted = [];
      if (jsonOut) {
        const parsed = JSON.parse(jsonOut);
        extracted = Array.isArray(parsed) ? parsed : [parsed];
      }
      extracted.sort((a, b) => String(a.full || a.name).localeCompare(String(b.full || b.name), 'zh-CN', { numeric: true }));
      if (extracted.length === 0) {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
        return sendJson(res, 400, { ok: false, error: '压缩包里未找到 JPG / PNG / WebP 漫画图片' });
      }
      const pages = extracted.map((it, idx) => ({
        index: idx + 1,
        origName: String(it.name || `page_${idx + 1}`),
        srcPath: path.join(srcPagesDir, it.file),
        srcUrl: `/media/manga_jobs/${jobId}/source_pages/${it.file}`,
      }));
      const nowTs = Date.now();
      const job = {
        id: jobId,
        archiveName,
        jobDir,
        pages,
        status: 'ready',
        startPage: 1,
        endPage: pages.length,
        currentPage: 0,
        coloredPages: [],
        failedPages: [],
        stopRequested: false,
        activeAbort: null,
        error: '',
        coverRefUrl: '',
        coverRefFile: '',
        lastPrompt: '',
        lastNegativePrompt: '',
        lastModel: 'qwen-image-standard',
        createdAt: nowTs,
        updatedAt: nowTs,
      };
      mangaBatchJobs.set(jobId, job);
      latestMangaJobId = jobId;
      await saveMangaJobMeta(job);
      return sendJson(res, 200, { ok: true, job: serializeMangaJob(job) });
    } catch (err) {
      await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      return sendJson(res, 400, { ok: false, error: `解压漫画压缩包失败：${err.message}` });
    }
  }

  if (req.method === 'POST' && pathname === '/api/manga/start-colorize') {
    const body = await readJsonBody(req, 32 * 1024 * 1024);
    const job = mangaBatchJobs.get(String(body.jobId || latestMangaJobId));
    if (!job) return sendJson(res, 404, { ok: false, error: '未找到已上传的漫画压缩包任务，请重新上传' });
    if (job.status === 'running') return sendJson(res, 200, { ok: true, job: serializeMangaJob(job) });
    const sp = Math.max(1, Math.min(job.pages.length, Number(body.startPage || job.startPage || 1) || 1));
    const ep = Math.max(sp, Math.min(job.pages.length, Number(body.endPage || job.endPage || job.pages.length) || job.pages.length));
    job.startPage = sp;
    job.endPage = ep;
    const rawCoverB64 = String(body.coverRefBase64 || '').trim();
    if (rawCoverB64) {
      const m = rawCoverB64.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (m) {
        const ext = m[1].toLowerCase().includes('png') ? 'png' : m[1].toLowerCase().includes('webp') ? 'webp' : 'jpg';
        const coverFile = `cover_ref.${ext}`;
        try {
          await fs.writeFile(path.join(job.jobDir, coverFile), Buffer.from(m[2], 'base64'));
          job.coverRefFile = coverFile;
          job.coverRefUrl = `/media/manga_jobs/${job.id}/${coverFile}`;
        } catch {}
      }
    }
    const promptVal = String(body.prompt || job.lastPrompt || '');
    const negVal = String(body.negativePrompt || job.lastNegativePrompt || '');
    const modelVal = String(body.model || job.lastModel || 'qwen-image-standard');
    const decensorVal = body.mangaDecensor !== undefined ? Boolean(body.mangaDecensor) : Boolean(job.lastMangaDecensor);
    job.lastPrompt = promptVal;
    job.lastNegativePrompt = negVal;
    job.lastModel = modelVal;
    job.lastMangaDecensor = decensorVal;
    job.updatedAt = Date.now();
    latestMangaJobId = job.id;
    await saveMangaJobMeta(job);
    const current = await readSettings();
    const hfToken = String(body.hfToken || current.hfToken || current.colabHfToken || process.env.HF_TOKEN || '').trim();
    void runMangaBatchWorker(job, {
      prompt: promptVal,
      negativePrompt: negVal,
      model: modelVal,
      hfToken,
      coverRefBase64: rawCoverB64,
      mangaDecensor: decensorVal,
    });
    return sendJson(res, 200, { ok: true, job: serializeMangaJob(job) });
  }

  if (req.method === 'POST' && pathname === '/api/manga/stop') {
    const body = await readJsonBody(req);
    const job = mangaBatchJobs.get(String(body.jobId || latestMangaJobId));
    if (!job) return sendJson(res, 404, { ok: false, error: '未找到漫画任务' });
    job.stopRequested = true;
    if (job.activeAbort) {
      try { job.activeAbort.abort(); } catch {}
    }
    job.status = 'stopped';
    job.updatedAt = Date.now();
    await saveMangaJobMeta(job);
    return sendJson(res, 200, { ok: true, job: serializeMangaJob(job) });
  }

  if (req.method === 'GET' && pathname === '/api/manga/jobs') {
    const list = Array.from(mangaBatchJobs.values())
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((j) => serializeMangaJob(j, { summaryOnly: true }));
    return sendJson(res, 200, { ok: true, jobs: list });
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/manga/jobs/')) {
    const delId = decodeURIComponent(pathname.slice('/api/manga/jobs/'.length)).trim();
    const job = delId ? mangaBatchJobs.get(delId) : null;
    if (!job) return sendJson(res, 404, { ok: false, error: '未找到该漫画记录' });
    job.stopRequested = true;
    if (job.activeAbort) {
      try { job.activeAbort.abort(); } catch {}
    }
    mangaBatchJobs.delete(delId);
    if (latestMangaJobId === delId) {
      const rest = Array.from(mangaBatchJobs.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      latestMangaJobId = rest[0]?.id || '';
    }
    await fs.rm(job.jobDir, { recursive: true, force: true }).catch(() => {});
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === 'GET' && pathname === '/api/manga/status') {
    const qId = String(query.get('jobId') || latestMangaJobId || '');
    const job = qId ? mangaBatchJobs.get(qId) : null;
    return sendJson(res, 200, { ok: true, job: serializeMangaJob(job) });
  }

  if (req.method === 'GET' && pathname === '/api/manga/download-zip') {
    const qId = String(query.get('jobId') || latestMangaJobId || '');
    const job = qId ? mangaBatchJobs.get(qId) : null;
    if (!job || job.coloredPages.length === 0) {
      return sendJson(res, 400, { ok: false, error: '暂无已上色完成的漫画页可打包下载' });
    }
    const coloredDir = path.join(job.jobDir, 'colored');
    const outZipPath = path.join(job.jobDir, 'colored_output.zip');
    try {
      await fs.rm(outZipPath, { force: true }).catch(() => {});
      const psZip = `
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory('${coloredDir.replace(/'/g, "''")}', '${outZipPath.replace(/'/g, "''")}')`;
      await runPowerShellAsync(psZip, 180000);
      const baseTitle = job.archiveName.replace(/\.(zip|cbz)$/i, '');
      const dlName = `${baseTitle}_全彩版.zip`;
      const stat = statSync(outZipPath);
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="colored_manga.zip"; filename*=UTF-8''${encodeURIComponent(dlName)}`,
      });
      createReadStream(outZipPath).pipe(res);
      return;
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `打包彩漫失败：${err.message}` });
    }
  }

  // ===== 后端持久化批量生图队列（关网页/手机锁屏不断队列，跨设备同步进度） =====
  if (req.method === 'GET' && pathname === '/api/media/queue') {
    return sendJson(res, 200, { ok: true, ...serverMediaQueue.list() });
  }
  if (req.method === 'POST' && pathname === '/api/media/queue/enqueue') {
    const body = await readJsonBody(req, 64 * 1024 * 1024);
    const added = await serverMediaQueue.enqueue(body.jobs || body);
    return sendJson(res, 200, { ok: true, added, ...serverMediaQueue.list() });
  }
  if (req.method === 'POST' && pathname === '/api/media/queue/cancel') {
    const body = await readJsonBody(req);
    const ok = await serverMediaQueue.cancel(String(body.jobId || ''));
    return sendJson(res, 200, { ok, ...serverMediaQueue.list() });
  }
  if (req.method === 'POST' && pathname === '/api/media/queue/retry') {
    const body = await readJsonBody(req);
    const ok = await serverMediaQueue.retry(String(body.jobId || ''));
    return sendJson(res, 200, { ok, ...serverMediaQueue.list() });
  }
  if (req.method === 'POST' && pathname === '/api/media/queue/clear') {
    const state = await serverMediaQueue.clearFinished();
    return sendJson(res, 200, { ok: true, ...state });
  }

  // ===== 半身照视觉反推结构化外貌锚点（复用云端 Qwen-Image 2.1 内置 Qwen3-VL 视觉编码器） =====
  if (req.method === 'POST' && pathname === '/api/media/describe-portrait') {
    const body = await readJsonBody(req, 20 * 1024 * 1024);
    const rawRef = String(body.imageRef || body.imageBase64 || '').trim();
    if (!rawRef) {
      return sendJson(res, 400, { ok: false, error: '该角色尚未上传或生成半身照，请先在左侧添加半身照' });
    }
    let resolvedB64 = await resolveMediaRefToBase64(rawRef);
    if (resolvedB64.startsWith('data:')) {
      const commaIdx = resolvedB64.indexOf(',');
      if (commaIdx >= 0) resolvedB64 = resolvedB64.slice(commaIdx + 1);
    }
    if (!resolvedB64) {
      return sendJson(res, 404, { ok: false, error: '未能读取到半身照图片文件，请重新上传或生成半身照' });
    }
    const cStatus = colab.getStatus();
    if (cStatus.status !== 'running') {
      return sendJson(res, 400, { ok: false, error: '云端显卡当前未连接，请先开启云端显卡（生图模式）再反推半身照外貌' });
    }
    let releaseGpu = null;
    try {
      releaseGpu = colab.acquireGpuTask('image', `反推外貌 · ${String(body.name || '角色').slice(0, 16)}`);
    } catch (err) {
      return sendJson(res, 409, { ok: false, error: err.message });
    }
    const descAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) descAbort.abort();
    });
    const combinedDescSignal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([descAbort.signal, AbortSignal.timeout(300000)])
      : descAbort.signal;
    try {
      await colab.ensureGpuMode('media');
      colab.setActiveTaskStage('Qwen3-VL 正在识别半身照五官与穿搭');
      const curSettings = await readSettings().catch(() => null);
      const remoteRes = await postJsonNoTimeout('http://127.0.0.1:18081/image/describe-portrait', {
        body: JSON.stringify({
          imageBase64: resolvedB64,
          gender: String(body.gender || '').trim(),
          name: String(body.name || '').trim(),
          hfToken: String(curSettings?.hfToken || ''),
        }),
        signal: combinedDescSignal,
      });
      const out = await remoteRes.json().catch(() => ({}));
      if (!remoteRes.ok || !out.ok) {
        return sendJson(res, 502, {
          ok: false,
          error: out.error || `云端视觉反推失败 (${remoteRes.status})`,
        });
      }
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message || '半身照视觉反推异常' });
    } finally {
      if (releaseGpu) releaseGpu();
    }
  }

  // ===== 每日自动快照 & 整书含图 ZIP 一键备份/导入 =====
  if (req.method === 'GET' && pathname === '/api/backup/status') {
    const autoBackups = await listAutoBackups(DATA_DIR);
    return sendJson(res, 200, { ok: true, backupDir: path.join(DATA_DIR, 'backup'), autoBackups });
  }
  if (req.method === 'POST' && pathname === '/api/backup/run-daily') {
    const dir = await runDailyAutoBackupIfNeeded(DATA_DIR, { force: true });
    const autoBackups = await listAutoBackups(DATA_DIR);
    return sendJson(res, 200, { ok: true, todayDir: dir, autoBackups });
  }
  const backupZipMatch = pathname.match(/^\/api\/books\/([^/]+)\/backup-zip$/);
  if (req.method === 'GET' && backupZipMatch) {
    const bookId = backupZipMatch[1];
    if (!isValidId(bookId)) return sendJson(res, 400, { ok: false, error: '无效的书籍 ID' });
    try {
      const meta = await readBookMeta(bookId);
      const tmpZip = await createBookBackupZip(DATA_DIR, bookId);
      const st = statSync(tmpZip);
      const safeName = String(meta?.title || bookId).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40);
      const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const fn = `${safeName}_backup_${dateStr}.zip`;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': String(st.size),
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fn)}`,
      });
      const stream = createReadStream(tmpZip);
      const cleanupZip = () => { fs.unlink(tmpZip).catch(() => {}); };
      stream.on('error', () => {
        cleanupZip();
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: '读取备份压缩包失败' });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
        cleanupZip();
      });
      stream.on('close', cleanupZip);
      stream.pipe(res);
      return;
    } catch (err) {
      if (err?.message === 'BOOK_NOT_FOUND' || err?.code === 'ENOENT') {
        return sendJson(res, 404, { ok: false, error: '书籍不存在' });
      }
      return sendJson(res, 500, { ok: false, error: `打包备份失败：${err?.message || err}` });
    }
  }
  if (req.method === 'POST' && pathname === '/api/books/import-backup') {
    try {
      const chunks = [];
      let total = 0;
      const MAX_ZIP = 800 * 1024 * 1024;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_ZIP) return sendJson(res, 413, { ok: false, error: '备份包超过 800MB 限制' });
        chunks.push(chunk);
      }
      const rawBuf = Buffer.concat(chunks);
      let zipBuf = rawBuf;
      const ctype = String(req.headers['content-type'] || '');
      if (ctype.includes('application/json')) {
        const parsed = JSON.parse(rawBuf.toString('utf8'));
        const b64 = String(parsed.base64 || '').replace(/^data:[^;]+;base64,/, '');
        zipBuf = Buffer.from(b64, 'base64');
      }
      if (!zipBuf || zipBuf.length < 32) {
        return sendJson(res, 400, { ok: false, error: '无效的 ZIP 备份文件' });
      }
      const imported = await importBookBackupZip(DATA_DIR, zipBuf);
      return sendJson(res, 200, { ok: true, imported });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: `导入备份失败：${err?.message || err}` });
    }
  }

  if (req.method === 'POST' && pathname === '/api/media/remove-bg') {
    const body = await readJsonBody(req);
    const assetId = String(body.assetId || '').trim();
    const rawMode = String(body.mode || 'cutout').trim().toLowerCase();
    const mode = ['cutout', 'glass', 'glow'].includes(rawMode) ? rawMode : 'cutout';
    if (!assetId) {
      return sendJson(res, 400, { ok: false, error: '缺少目标图片 ID (assetId)' });
    }
    const assets = await mediaStore.listMedia({ kind: 'image' });
    const asset = assets.find((a) => a.id === assetId);
    if (!asset || !asset.filePath || !existsSync(asset.filePath)) {
      return sendJson(res, 404, { ok: false, error: '未找到对应的原图文件，可能已被删除' });
    }
    let releaseGpu = null;
    try {
      releaseGpu = colab.acquireGpuTask('remove-bg', '透明抠图处理');
    } catch (err) {
      return sendJson(res, 409, { ok: false, error: err.message });
    }
    try {
      await colab.ensureGpuMode('media');
      const imgBuf = await fs.readFile(asset.filePath);
      const remoteRes = await postJsonNoTimeout('http://127.0.0.1:18081/image/remove-bg', {
        body: JSON.stringify({
          imageBase64: imgBuf.toString('base64'),
          mode,
        }),
        signal: AbortSignal.timeout(600000),
      });
      const out = await remoteRes.json().catch(() => ({}));
      if (!remoteRes.ok || !out.ok || !out.dataBase64) {
        return sendJson(res, 502, {
          ok: false,
          error: out.error || `云端去背景处理失败 (${remoteRes.status})`,
        });
      }
      const prefix = mode === 'glow' ? '[去黑透明]' : mode === 'glass' ? '[玻璃软抠]' : '[透明背景]';
      const rawPrompt = String(asset.prompt || '透明素材').replace(/^\[(去黑透明|玻璃软抠|透明背景)\]\s*/, '');
      const newAsset = await mediaStore.saveMediaBuffer({
        channel: 'local',
        kind: 'image',
        ext: 'png',
        buffer: Buffer.from(out.dataBase64, 'base64'),
        prompt: `${prefix} ${rawPrompt}`.trim(),
        model: `${asset.model || 'Colab'} + ${out.model || 'BiRefNet-matting'}`,
        aspectRatio: asset.aspectRatio || '',
        transparent: true,
        alphaMode: mode,
      });
      return sendJson(res, 200, { ok: true, asset: newAsset });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    } finally {
      releaseGpu();
    }
  }

  // Local AI Human-Segmentation Cutout (rembg, cached by SHA-256 on disk)
  if (req.method === 'POST' && pathname === '/api/cutout') {
    try {
      const body = await readJsonBody(req, 32 * 1024 * 1024);
      const rawSrc = String(body?.imageData || '').trim();
      if (!rawSrc) return sendJson(res, 400, { ok: false, error: '缺少 imageData' });

      let imgBuffer = null;
      if (rawSrc.startsWith('data:image/')) {
        const commaIdx = rawSrc.indexOf(',');
        if (commaIdx < 0) return sendJson(res, 400, { ok: false, error: '无效的 data URL' });
        imgBuffer = Buffer.from(rawSrc.slice(commaIdx + 1), 'base64');
      } else if (rawSrc.startsWith('/media/')) {
        const rel = rawSrc.slice('/media/'.length);
        const fp = mediaStore.resolveSafeMediaFile(rel);
        if (!fp || !existsSync(fp)) return sendJson(res, 404, { ok: false, error: '源图片不存在' });
        imgBuffer = await fs.readFile(fp);
      } else {
        imgBuffer = Buffer.from(rawSrc, 'base64');
      }

      const hash = crypto.createHash('sha256').update(imgBuffer).digest('hex').slice(0, 24);
      const cutoutsDir = path.join(DATA_DIR, 'media', 'cutouts');
      await fs.mkdir(cutoutsDir, { recursive: true });
      const outFile = path.join(cutoutsDir, `${hash}.png`);
      const outUrl = `/media/cutouts/${hash}.png`;

      if (existsSync(outFile)) {
        return sendJson(res, 200, { ok: true, url: outUrl, cached: true });
      }

      if (!globalThis.__cutoutInFlight) globalThis.__cutoutInFlight = new Map();
      if (!globalThis.__cutoutSerialChain) globalThis.__cutoutSerialChain = Promise.resolve();

      const runCutoutWithWarmDaemon = async (pyCmd, workerPath, modelsDir, inFile, targetOutFile) => {
        const getOrSpawnDaemon = async () => {
          const cur = globalThis.__cutoutDaemon;
          if (cur && cur.proc && !cur.proc.killed && cur.ready) {
            clearTimeout(cur.idleTimer);
            cur.idleTimer = setTimeout(() => {
              try { cur.proc.kill(); } catch {}
              if (globalThis.__cutoutDaemon === cur) globalThis.__cutoutDaemon = null;
            }, 5 * 60 * 1000);
            return cur;
          }
          const proc = spawn(pyCmd, [workerPath, '--daemon', 'isnet-general-use'], {
            env: { ...process.env, U2NET_HOME: modelsDir, PYTHONIOENCODING: 'utf-8' },
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          const stateObj = {
            proc,
            ready: false,
            buf: '',
            seq: 0,
            pending: new Map(),
            idleTimer: null,
          };
          const failAll = (err) => {
            for (const [, p] of stateObj.pending) p.reject(err);
            stateObj.pending.clear();
            if (globalThis.__cutoutDaemon === stateObj) globalThis.__cutoutDaemon = null;
          };
          let readyResolve;
          let readyReject;
          const readyPromise = new Promise((resReady, rejReady) => {
            readyResolve = resReady;
            readyReject = rejReady;
          });
          proc.stdout.on('data', (chunk) => {
            stateObj.buf += chunk.toString('utf-8');
            let nl;
            while ((nl = stateObj.buf.indexOf('\n')) >= 0) {
              const line = stateObj.buf.slice(0, nl).trim();
              stateObj.buf = stateObj.buf.slice(nl + 1);
              if (!line) continue;
              let msg = null;
              try { msg = JSON.parse(line); } catch { continue; }
              if (msg?.ready && !stateObj.ready) {
                stateObj.ready = true;
                readyResolve();
                continue;
              }
              if (msg?.id !== undefined && stateObj.pending.has(msg.id)) {
                const waiter = stateObj.pending.get(msg.id);
                stateObj.pending.delete(msg.id);
                if (msg.ok) waiter.resolve();
                else waiter.reject(new Error(msg.error || 'cutout daemon failed'));
              }
            }
          });
          proc.stdin.on('error', (err) => {
            if (!stateObj.ready) readyReject(err);
            failAll(err);
          });
          let errText = '';
          proc.stderr.on('data', (d) => { errText += d.toString('utf-8'); });
          proc.on('error', (err) => {
            if (!stateObj.ready) readyReject(err);
            failAll(err);
          });
          proc.on('close', (code) => {
            const err = new Error(errText.trim() || `cutout daemon exited (${code})`);
            if (!stateObj.ready) readyReject(err);
            failAll(err);
          });
          const readyTimer = setTimeout(() => {
            try { proc.kill(); } catch {}
            readyReject(new Error('cutout daemon startup timed out (90s)'));
          }, 90000);
          try {
            await readyPromise;
          } finally {
            clearTimeout(readyTimer);
          }
          globalThis.__cutoutDaemon = stateObj;
          stateObj.idleTimer = setTimeout(() => {
            try { proc.kill(); } catch {}
            if (globalThis.__cutoutDaemon === stateObj) globalThis.__cutoutDaemon = null;
          }, 5 * 60 * 1000);
          return stateObj;
        };

        try {
          const daemon = await getOrSpawnDaemon();
          const reqId = ++daemon.seq;
          await new Promise((resolve, reject) => {
            const jobTimer = setTimeout(() => {
              daemon.pending.delete(reqId);
              try { daemon.proc.kill(); } catch {}
              if (globalThis.__cutoutDaemon === daemon) globalThis.__cutoutDaemon = null;
              reject(new Error('cutout daemon job timed out (120s)'));
            }, 120000);
            daemon.pending.set(reqId, {
              resolve: (v) => { clearTimeout(jobTimer); resolve(v); },
              reject: (e) => { clearTimeout(jobTimer); reject(e); },
            });
            daemon.proc.stdin.write(`${JSON.stringify({ id: reqId, in: inFile, out: targetOutFile })}\n`, (wErr) => {
              if (wErr && daemon.pending.has(reqId)) {
                const w = daemon.pending.get(reqId);
                daemon.pending.delete(reqId);
                w.reject(wErr);
              }
            });
          });
          if (existsSync(targetOutFile)) return;
        } catch {
          // Fallback to one-shot worker if persistent daemon fails
        }
        await new Promise((resolve, reject) => {
          const child = spawn(pyCmd, [workerPath, inFile, targetOutFile, 'isnet-general-use'], {
            env: { ...process.env, U2NET_HOME: modelsDir, PYTHONIOENCODING: 'utf-8' },
            windowsHide: true,
          });
          const fallbackTimer = setTimeout(() => {
            try { child.kill(); } catch {}
            reject(new Error('cutout_worker timed out (120s)'));
          }, 120000);
          let stderr = '';
          child.stderr.on('data', (d) => { stderr += d.toString('utf-8'); });
          child.on('error', (e) => { clearTimeout(fallbackTimer); reject(e); });
          child.on('close', (code) => {
            clearTimeout(fallbackTimer);
            if (code === 0 && existsSync(targetOutFile)) resolve();
            else reject(new Error(stderr.trim() || `cutout_worker exited with code ${code}`));
          });
        });
      };

      let job = globalThis.__cutoutInFlight.get(hash);
      if (!job) {
        job = (async () => {
          const runSerial = async () => {
            if (existsSync(outFile)) return outUrl;
            const tmpIn = path.join(cutoutsDir, `${hash}_in.tmp`);
            await fs.writeFile(tmpIn, imgBuffer);
            const venvPy = path.join(DATA_DIR, 'bin', 'rembg-venv', 'Scripts', 'python.exe');
            const pyCmd = existsSync(venvPy) ? venvPy : 'python';
            const workerPath = path.join(__dirname, 'cutout_worker.py');
            const modelsDir = process.env.REMBG_MODELS_DIR || path.join(DATA_DIR, 'bin', 'rembg-models');
            await fs.mkdir(modelsDir, { recursive: true });
            try {
              await runCutoutWithWarmDaemon(pyCmd, workerPath, modelsDir, tmpIn, outFile);
            } finally {
              await fs.rm(tmpIn, { force: true }).catch(() => {});
            }
            return outUrl;
          };
          const queued = globalThis.__cutoutSerialChain.then(runSerial, runSerial);
          globalThis.__cutoutSerialChain = queued.catch(() => {});
          return await queued;
        })();
        globalThis.__cutoutInFlight.set(hash, job);
        job.catch(() => {}).finally(() => globalThis.__cutoutInFlight.delete(hash));
      }

      await job;
      return sendJson(res, 200, { ok: true, url: outUrl, cached: false });
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err.message });
    }
  }

  return sendJson(res, 404, { error: 'API 路径不存在' });
}

function pipeFileSafe(filePath, res, opts = undefined) {
  const stream = createReadStream(filePath, opts);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
}

async function serveMediaFile(req, res, pathname, searchParams = null) {
  const rel = pathname.slice('/media/'.length);
  const filePath = mediaStore.resolveSafeMediaFile(rel);
  if (!filePath || !existsSync(filePath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const stat = statSync(filePath);
  if (!stat.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  // 手机 4G/5G 省流加速：请求带 ?thumb=1 时返回磁盘缓存的轻量 WebP 缩略图（~40-80KB，省流量 90%+）
  if (searchParams?.get('thumb') === '1' && ['.jpg', '.jpeg', '.png', '.webp'].includes(ext)) {
    const reqW = Number(searchParams.get('w') || 420);
    const thumbPath = await getOrCreateWebpThumb(filePath, stat.mtimeMs, reqW, path.join(DATA_DIR, 'media', 'thumbs'));
    if (thumbPath && existsSync(thumbPath)) {
      const tst = statSync(thumbPath);
      res.writeHead(200, {
        'Content-Type': 'image/webp',
        'Content-Length': String(tst.size),
        'Cache-Control': 'public, max-age=86400',
      });
      if (req.method === 'HEAD') { res.end(); return; }
      pipeFileSafe(thumbPath, res);
      return;
    }
  }
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const range = req.headers.range;
  if (range) {
    const m = String(range).match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      if (start >= stat.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
      });
      if (req.method === 'HEAD') { res.end(); return; }
      pipeFileSafe(filePath, res, { start, end });
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': String(stat.size),
  });
  if (req.method === 'HEAD') { res.end(); return; }
  pipeFileSafe(filePath, res);
}

async function serveStatic(res, pathname, method = 'GET', req = null) {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(PUBLIC_DIR);
  const resolved = path.resolve(resolvedRoot, relPath);
  if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const rawData = await fs.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    const isCompressible = ['.html', '.css', '.js', '.mjs', '.svg', '.json'].includes(ext);
    const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
    const useGzip = isCompressible && rawData.length >= 1024 && /\bgzip\b/i.test(acceptEnc);
    const payload = useGzip ? zlib.gzipSync(rawData, { level: 6 }) : rawData;
    const headers = {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Content-Length': String(payload.length),
      'Cache-Control': 'no-cache',
      'Vary': 'Accept-Encoding',
    };
    if (useGzip) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    if (method === 'HEAD') { res.end(); return; }
    res.end(payload);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

// 记录后台生图队列刚写入的新图（防止 3s 轮询间隙的陈旧前端 PUT /api/books/:id 把刚生成的图静默冲掉）
const serverWrittenMediaSlots = new Map();
function recordServerWrittenMediaSlot(bookId, rec) {
  if (!bookId || !rec?.url) return;
  if (!serverWrittenMediaSlots.has(bookId)) serverWrittenMediaSlots.set(bookId, new Map());
  const key = rec.type === 'illustration'
    ? `illus::${rec.chapterId || ''}::${rec.illusId || ''}`
    : `portrait::${rec.charId || rec.charName || ''}::${rec.slotKey || ''}`;
  serverWrittenMediaSlots.get(bookId).set(key, { ...rec, writtenAt: Date.now() });
}

// 文本原子写（用于章节 .md 落盘，防断电 0 字节截断）
async function writeTextFileAtomic(filePath, text) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmpPath, text, 'utf-8');
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(tmpPath, filePath);
        renamed = true;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 35 * (attempt + 1)));
      }
    }
    if (!renamed) {
      await fs.copyFile(tmpPath, filePath);
      await fs.unlink(tmpPath).catch(() => {});
    }
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

const tunnelPinAttempts = new Map();

let activeListenPort = PORT;
const serverMediaQueue = createServerMediaQueue({
  dataDir: DATA_DIR,
  getPort: () => activeListenPort,
  colab,
  postJsonNoTimeout,
  withBookLock,
  readBookMeta,
  writeBookMeta,
  externalizeBookPortraits,
  onMediaWritten: recordServerWrittenMediaSlot,
});

export async function startServer(customPort = PORT) {
  activeListenPort = customPort;
  await ensureStorage();
  // 先加载持久化队列，再开始监听端口，消除启动竞态
  await serverMediaQueue.init().catch((err) => console.warn('[MediaQueue init]', err?.message || err));

  const server = http.createServer(async (req, res) => {
    try {
      const reqHost = req.headers.host || `127.0.0.1:${customPort}`;
      const reqUrl = new URL(req.url || '/', `http://${reqHost}`);
      let pathname = '/';
      try {
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        return sendJson(res, 400, { error: '无效的 URL 编码' });
      }

      // 外网穿透隧道自动口令拦截（Fail-Closed 默认拒绝：支持 Cloudflare / Serveo / localhost.run；Cloud Showcase 公网演示模式除外）
      const hostOnly = String(reqHost || '').split(':')[0].toLowerCase();
      const isRemoteTunnelHost = /\.(?:trycloudflare\.com|serveousercontent\.com|serveo\.net|lhr\.life|localhost\.run)$/i.test(hostOnly)
        || Boolean(tunnelState.publicHost && hostOnly === tunnelState.publicHost);
      const isRemoteTunnelReq = !CLOUD_SHOWCASE && Boolean(req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || isRemoteTunnelHost);
      if (isRemoteTunnelReq) {
        if (!tunnelState.active || !tunnelState.pin) {
          // 仅允许启动自检期间的根路径 HEAD 探活，其余一律 403 拒绝防孤儿隧道绕过验证
          if (req.method === 'HEAD' && pathname === '/' && tunnelState.publicUrl) {
            res.writeHead(401);
            res.end();
            return;
          }
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden: Remote tunnel PIN authentication is not active on this server.');
          return;
        }
        const publicAssets = pathname === '/manifest.json' || pathname === '/icon.svg';
        if (!publicAssets) {
          const xffFirst = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
          const clientIp = String(req.headers['cf-connecting-ip'] || xffFirst || req.socket?.remoteAddress || 'unknown');
          const queryPin = String(reqUrl.searchParams.get('pin') || '').trim();
          const cookies = parseCookieHeader(req.headers.cookie || '');
          if (queryPin) {
            const now = Date.now();
            const rec = tunnelPinAttempts.get(clientIp) || { count: 0, resetAt: now + 5 * 60 * 1000 };
            if (now > rec.resetAt) {
              rec.count = 0;
              rec.resetAt = now + 5 * 60 * 1000;
            }
            if (rec.count >= 8) {
              res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(renderPinLockHtml('口令错误次数过多，请 5 分钟后再试'));
              return;
            }
            if (queryPin === tunnelState.pin) {
              tunnelPinAttempts.delete(clientIp);
              res.writeHead(302, {
                Location: '/',
                'Set-Cookie': `ns_remote_auth=${encodeURIComponent(tunnelState.pin)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=604800`,
              });
              res.end();
              return;
            }
            rec.count += 1;
            tunnelPinAttempts.set(clientIp, rec);
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderPinLockHtml('口令错误，请重试'));
            return;
          }
          if (cookies.ns_remote_auth !== tunnelState.pin) {
            if (pathname.startsWith('/api/') || pathname.startsWith('/media/')) {
              return sendJson(res, 401, { ok: false, error: '外网访问需要验证口令' });
            }
            res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(renderPinLockHtml());
            return;
          }
        }
      }

      // 基础防跨站 CSRF 护栏：拦截外部恶意网页对本机 /api/* 发起的跨站写请求
      if (pathname.startsWith('/api/') && ['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method || '')) {
        const origin = String(req.headers.origin || '').trim();
        const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
        if (fetchSite === 'cross-site') {
          return sendJson(res, 403, { ok: false, error: '禁止跨站写请求 (CSRF guard)' });
        }
        if (origin) {
          try {
            const oh = new URL(origin).host;
            const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
            if (oh !== reqHost && (!forwardedHost || oh !== forwardedHost)) {
              return sendJson(res, 403, { ok: false, error: '禁止非同源写请求 (Origin mismatch)' });
            }
          } catch {}
        }
      }

      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, pathname, reqUrl.searchParams);
      } else if (pathname.startsWith('/media/')) {
        await serveMediaFile(req, res, pathname, reqUrl.searchParams);
      } else {
        await serveStatic(res, pathname, req.method, req);
      }
    } catch (err) {
      console.error('[Server Error]', err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || '服务器内部错误' });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  if (!CLOUD_SHOWCASE) {
    await loadAllMangaJobsFromDisk();
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(customPort, HOST, resolve);
  });

  if (!CLOUD_SHOWCASE) {
    // 每日自动增量备份（静默滚存最近 7 天）
    setTimeout(() => {
      runDailyAutoBackupIfNeeded(DATA_DIR).catch((err) => console.warn('[DailyBackup]', err?.message || err));
    }, 6000);
    setInterval(() => {
      runDailyAutoBackupIfNeeded(DATA_DIR).catch(() => {});
    }, 24 * 60 * 60 * 1000);

    setTimeout(async () => {
      try {
        const installed = await colab.checkInstalled();
        if (!installed) return;
        const st = await colab.refreshSessions();
        if (st?.hasActiveSessions && st.status === 'idle') {
          const current = await readSettings();
          const colabProfile = current.profiles.find((p) => p.id === 'colab-96g');
          const apiKey = sanitizeHeaderApiKey(colabProfile?.apiKey, { isLocalColab: true }).key;
          console.log('[Colab Auto-Attach] 检测到已有云端活跃会话，正在自动无损重连...');
          await colab.attachExistingSession({ apiKey, onReady: syncColabProfileOnReady });
          console.log('[Colab Auto-Attach] 自动重连成功！');
        }
      } catch (err) {
        console.warn('[Colab Auto-Attach] 自动重连跳过：', err?.message || err);
      }
    }, 1500);
  }

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  startServer(PORT)
    .then(() => {
      const lanInfo = getLanNetworkInfo(PORT);
      console.log(`墨境工坊 · Novel Studio 已就绪：http://127.0.0.1:${PORT}（手机/局域网：${lanInfo.primaryUrl}）`);
      console.log(`数据存储目录：${DATA_DIR}`);
    })
    .catch((err) => {
      console.error('启动失败：', err);
      process.exit(1);
    });
}
