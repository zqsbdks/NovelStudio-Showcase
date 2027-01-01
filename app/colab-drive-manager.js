import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWslPrefix, runWslCommand, shQuote, toWslPath } from './colab-manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WSL_DISTRO = 'Ubuntu-24.04';
const DRIVE_SYNC_SESSION = 'novel-drive-sync';
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : (existsSync(path.resolve(__dirname, '..', 'data'))
      ? path.resolve(__dirname, '..', 'data')
      : (existsSync('F:\\NovelStudio\\data') ? 'F:\\NovelStudio\\data' : 'D:\\NovelStudioData'));
const DRIVE_SYNC_CONFIG_WIN = path.join(DATA_DIR, 'drive_sync_config.json');
const DRIVE_SYNC_STATE_WIN = path.join(DATA_DIR, 'drive-sync-state.json');
const REMOTE_DRIVE_SYNC_WIN = path.join(__dirname, 'colab', 'remote_drive_sync.py');

export const DRIVE_MODEL_CATALOG = [
  // Novel GGUF models (curated open-source LLMs for G4 96G & A100 40G)
  { id: 'qwen38-flash-next', category: 'novel', categoryLabel: '长篇创作开源大模型', label: 'Qwen3.8-Flash-Next (177B · UD-Q4_K_XL · G4 96G 中文长篇旗舰)', sizeHint: '103.70 GB', recommended: true },
  { id: 'qwen38-27b-creative', category: 'novel', categoryLabel: '长篇创作开源大模型', label: 'Qwen3.8-27B-Creative (Q8_0 · A100 40G 极速主力 / 27B 高精版)', sizeHint: '26.63 GB', recommended: true },
  { id: 'glm53-flash', category: 'novel', categoryLabel: '长篇创作开源大模型', label: 'GLM-5.3-Flash-320B (UD-IQ3_XXS · G4 96G 中文文笔顶配)', sizeHint: '112.11 GB', recommended: true },

  // Open-source image models
  { id: 'moss-image-bf16', category: 'image', categoryLabel: '开源多模态生图', label: 'MOSS-Image BF16 + SnapRef v4 (推荐主力 · 适合 G4 96G · 原生多图参考锁脸)', sizeHint: '28.5 GB', recommended: true },
  { id: 'qwen-image-standard', category: 'image', categoryLabel: '开源多模态生图', label: 'Qwen-Image 2.1 (质量极高 · 适合 G4 96G / A100 · 文生图/多图参考/漫画全能)', sizeHint: '32.73 GB', recommended: true },
  { id: 'flux1-dev-bf16', category: 'image', categoryLabel: '开源多模态生图', label: 'FLUX.1-dev BF16 (质量极高 · 适合 G4 96G · 写实电影摄影与构图)', sizeHint: '23.8 GB', recommended: true },
  { id: 'illustrious-xl', category: 'image', categoryLabel: '开源多模态生图', label: 'Illustrious-XL v2.0 (SDXL · 二次元与插画首选 · 支持角色 LoRA)', sizeHint: '6.9 GB', recommended: true },
];

const driveState = {
  status: 'idle', // 'idle' | 'starting' | 'needs_auth' | 'mounting' | 'running' | 'stopping' | 'done' | 'error'
  authUrl: '',
  currentModel: '',
  completedCount: 0,
  totalCount: 0,
  results: null,
  lastError: '',
  logs: [],
};

let activeMountProc = null;
let activeExecProc = null;
let userCancelled = false;

function loadSyncedModelsSync() {
  try {
    if (!existsSync(DRIVE_SYNC_STATE_WIN)) return {};
    const raw = JSON.parse(readFileSync(DRIVE_SYNC_STATE_WIN, 'utf-8'));
    const models = raw?.models && typeof raw.models === 'object' ? raw.models : raw;
    return models && typeof models === 'object' ? { ...models } : {};
  } catch {
    return {};
  }
}

let syncedModels = loadSyncedModelsSync();

async function saveSyncedModels() {
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${DRIVE_SYNC_STATE_WIN}.tmp`;
    const payload = {
      updatedAt: new Date().toISOString(),
      models: syncedModels,
    };
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf-8');
    await fs.rename(tmp, DRIVE_SYNC_STATE_WIN);
  } catch {}
}

function markModelSynced(id, sizeGb) {
  if (!id) return;
  const prev = syncedModels[id];
  const numSize =
    typeof sizeGb === 'number' && Number.isFinite(sizeGb) && sizeGb > 0
      ? Number(sizeGb.toFixed(2))
      : prev?.sizeGb || null;
  syncedModels[id] = {
    status: 'synced',
    ...(numSize ? { sizeGb: numSize } : {}),
    updatedAt: new Date().toISOString(),
  };
}

function markModelFailed(id, error = '') {
  if (!id) return;
  if (syncedModels[id]?.status === 'synced') return;
  syncedModels[id] = {
    status: 'failed',
    error: String(error || '同步未完成').slice(0, 200),
    updatedAt: new Date().toISOString(),
  };
}

function appendDriveLog(line) {
  const clean = String(line || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r/g, '')
    .trimEnd();
  if (!clean) return;
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  driveState.logs.push(`[${ts}] ${clean}`);
  if (driveState.logs.length > 300) {
    driveState.logs.splice(0, driveState.logs.length - 300);
  }
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function extractDriveAuthUrl(text) {
  const clean = stripAnsi(text);
  const afterVisit = clean.match(/Please visit:\s*(https:\/\/[^\s"'<>]+)/i);
  if (afterVisit) return afterVisit[1];
  const oauth = clean.match(/https:\/\/(?:accounts|colab\.research|oauth2)\.google\.com[^\s"'<>]+/);
  if (oauth) return oauth[0];
  const anyHttps = clean.match(/https:\/\/[^\s"'<>]+/);
  return anyHttps ? anyHttps[0] : '';
}

export function getDriveSyncStatus() {
  return {
    ...driveState,
    catalog: DRIVE_MODEL_CATALOG,
    syncedModels: { ...syncedModels },
    logs: [...driveState.logs],
  };
}

const pendingDriveMounts = new Map();

export function confirmSessionDriveAuth(sessionName) {
  const entry = pendingDriveMounts.get(sessionName);
  if (!entry || !entry.proc || !entry.proc.stdin || entry.proc.killed) {
    throw new Error(`当前 (${sessionName}) 没有等待授权确认的 20T 网盘挂载任务`);
  }
  entry.onMounting?.();
  entry.onLog?.('✅ 已收到授权确认，正在完成 20T Google Drive 挂载...');
  try {
    entry.proc.stdin.write('\n');
  } catch (err) {
    throw new Error(`提交网盘授权确认失败：${err.message}`);
  }
  return true;
}

export function skipSessionDriveMount(sessionName) {
  const entry = pendingDriveMounts.get(sessionName);
  if (!entry) return false;
  entry.skipped = true;
  pendingDriveMounts.delete(sessionName);
  try {
    entry.proc?.kill();
  } catch {}
  entry.onLog?.('⏭ 已跳过本次 20T 网盘挂载，改为使用临时高速盘继续开机...');
  entry.finish?.({ ok: false, skipped: true });
  return true;
}

export async function mountDriveInteractive(
  sessionName,
  {
    onLog = () => {},
    onNeedsAuth = () => {},
    onMounting = () => {},
    isStopping = () => false,
  } = {}
) {
  onLog('正在挂载 20T Google Drive 模型缓存 (/content/drive)...');

  return new Promise((resolve) => {
    const child = spawn(
      'wsl.exe',
      [
        '-d',
        WSL_DISTRO,
        '--',
        'bash',
        '-lc',
        `${buildWslPrefix()}export PYTHONUNBUFFERED=1; export BROWSER=true; setsid -w colab drivemount -s ${shQuote(sessionName)} 2>&1`,
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    let settled = false;
    let buf = '';
    let authNotified = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (pendingDriveMounts.get(sessionName)?.proc === child) {
        pendingDriveMounts.delete(sessionName);
      }
      resolve(result);
    };

    const entry = { proc: child, skipped: false, onMounting, onLog, finish };
    pendingDriveMounts.set(sessionName, entry);

    timer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill();
      } catch {}
      onLog('⏱ 等待 20T 网盘授权超时（10 分钟），本次先使用临时高速盘继续启动。');
      finish({ ok: false, timeout: true });
    }, 600000);

    const onChunk = (chunk) => {
      if (settled) return;
      const text = stripAnsi(chunk.toString('utf-8'));
      buf += text;
      if (!authNotified && /Press Enter|REQUIRED:\s*Google Drive Authorization|Please visit:/i.test(buf)) {
        const url = extractDriveAuthUrl(buf);
        if (url) {
          authNotified = true;
          onNeedsAuth(url);
          onLog(
            '🔐 需要点击一下 20T 网盘授权：请打开黄色框里的 Google 链接点「允许」（与 Colab 同一账号），然后点「✅ 我已点完允许，继续开机」（或点「⏭ 跳过」直接用临时盘）！'
          );
        }
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    child.on('close', async () => {
      if (settled) return;
      if (entry.skipped || isStopping()) {
        finish({ ok: false, skipped: true });
        return;
      }
      const checkRes = await runWslCommand(
        `echo "import os; print('DRIVE_OK' if os.path.isdir('/content/drive/MyDrive') else 'NO_DRIVE')" | colab exec -s ${shQuote(sessionName)} --timeout 30 2>&1`,
        { timeoutMs: 35000 }
      );
      if (`${checkRes.stdout}\n${checkRes.stderr}`.includes('DRIVE_OK')) {
        onLog('✅ 20T Google Drive 挂载成功！本次开机将直接复用你 20T 网盘里存好的旗舰模型（免重复下载）！');
        finish({ ok: true });
      } else {
        onLog('⚠️ 未能挂载 20T 网盘（请确认选了与 Colab 相同的谷歌账号），本次自动回落为临时高速盘继续启动。');
        finish({ ok: false });
      }
    });

    child.on('error', () => {
      finish({ ok: false });
    });
  });
}

/**
 * Best-effort silent Drive mount when starting any Colab GPU session.
 * Succeeds automatically once the user has granted Drive consent at least once.
 */
export async function tryAutoMountDrive(sessionName, onLog = () => {}) {
  onLog('正在尝试自动挂载 20T Google Drive 模型缓存 (/content/drive)...');

  return new Promise((resolve) => {
    const child = spawn(
      'wsl.exe',
      [
        '-d',
        WSL_DISTRO,
        '--',
        'bash',
        '-lc',
        `${buildWslPrefix()}export PYTHONUNBUFFERED=1; export BROWSER=true; setsid -w colab drivemount -s ${shQuote(sessionName)} 2>&1`,
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    let settled = false;
    let buf = '';
    const finish = (ok, reason = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (reason) onLog(reason);
      resolve(ok);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(false, 'ℹ️ 20T 网盘挂载等待超时，本次先使用临时高速盘（不影响开机）。');
    }, 45000);

    const onChunk = (d) => {
      buf += stripAnsi(d.toString('utf-8'));
      if (/Press Enter|REQUIRED:\s*Google Drive Authorization|Please visit:/i.test(buf)) {
        try {
          child.kill();
        } catch {}
        finish(
          false,
          'ℹ️ 尚未完成 20T 网盘一次性授权，本次使用临时缓存（可在顶部「💾 20T 网盘模型库」里授权一次后自动生效）。'
        );
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    child.on('close', async (code) => {
      if (settled) return;
      const checkRes = await runWslCommand(
        `echo "import os; print('DRIVE_OK' if os.path.isdir('/content/drive/MyDrive') else 'NO_DRIVE')" | colab exec -s ${shQuote(sessionName)} --timeout 25 2>&1`,
        { timeoutMs: 30000 }
      );
      if (`${checkRes.stdout}\n${checkRes.stderr}`.includes('DRIVE_OK')) {
        finish(true, '✅ 已自动挂载 20T Google Drive 模型缓存（将直接复用网盘里的预下载模型）！');
      } else if (code === 0 && /Mounted at/i.test(buf)) {
        finish(true, '✅ 已自动挂载 20T Google Drive 模型缓存！');
      } else {
        finish(false, 'ℹ️ 本次未能自动挂载网盘（可能尚未授权），将使用临时缓存继续启动。');
      }
    });

    child.on('error', () => {
      finish(false, 'ℹ️ 自动挂载网盘异常，跳过网盘挂载。');
    });
  });
}

async function cleanupDriveSession() {
  if (activeMountProc) {
    try {
      activeMountProc.kill();
    } catch {}
    activeMountProc = null;
  }
  if (activeExecProc) {
    try {
      activeExecProc.kill();
    } catch {}
    activeExecProc = null;
  }
  await runWslCommand(`colab stop -s ${DRIVE_SYNC_SESSION} >/dev/null 2>&1 || true`, { timeoutMs: 25000 });
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function provisionCpuRuntime() {
  await runWslCommand(`colab stop -s ${DRIVE_SYNC_SESSION} >/dev/null 2>&1 || true`, { timeoutMs: 20000 });
  if (userCancelled) return { stopped: true };

  appendDriveLog('正在申请 Colab 高内存 CPU 实例 (--high-mem，约 51GB RAM)...');
  let newRes = await runWslCommand(`colab new -s ${DRIVE_SYNC_SESSION} --high-mem 2>&1`, {
    timeoutMs: 60000,
  });
  let newOut = stripAnsi(`${newRes.stdout}\n${newRes.stderr}`);
  if (newOut.includes('accounts.google.com/o/oauth2/auth')) {
    return {
      ok: false,
      fatal: true,
      error: 'Google 登录授权未完成，请先在顶部「☁️ 云端显卡」完成一次谷歌登录。',
    };
  }
  if (newRes.code !== 0) {
    appendDriveLog('高内存 CPU 暂不可用，自动回落为标准 Colab CPU 实例...');
    newRes = await runWslCommand(`colab new -s ${DRIVE_SYNC_SESSION} 2>&1`, { timeoutMs: 60000 });
    newOut = stripAnsi(`${newRes.stdout}\n${newRes.stderr}`);
    if (newOut.includes('accounts.google.com/o/oauth2/auth')) {
      return {
        ok: false,
        fatal: true,
        error: 'Google 登录授权未完成，请先在顶部「☁️ 云端显卡」完成一次谷歌登录。',
      };
    }
    if (newRes.code !== 0) {
      return { ok: false, error: `申请 Colab CPU 实例失败：${newOut.trim().slice(-240)}` };
    }
  }
  return { ok: true };
}

async function mountDriveForSyncSession() {
  driveState.status = 'mounting';
  appendDriveLog('✅ CPU 实例已开机！正在挂载 20T Google Drive (/content/drive)...');

  const mountResult = await new Promise((resolve) => {
    let mountBuf = '';
    let authPromptNotified = false;

    const mProc = spawn(
      'wsl.exe',
      [
        '-d',
        WSL_DISTRO,
        '--',
        'bash',
        '-lc',
        `${buildWslPrefix()}export PYTHONUNBUFFERED=1; export BROWSER=true; setsid -w colab drivemount -s ${DRIVE_SYNC_SESSION} 2>&1`,
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    activeMountProc = mProc;

    const onMountChunk = (chunk) => {
      const text = stripAnsi(chunk.toString('utf-8'));
      mountBuf += text;
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) appendDriveLog(line);
      }
      if (
        !authPromptNotified &&
        /Press Enter|REQUIRED:\s*Google Drive Authorization|Please visit:/i.test(mountBuf)
      ) {
        const url = extractDriveAuthUrl(mountBuf);
        if (url) {
          authPromptNotified = true;
          driveState.authUrl = url;
          driveState.status = 'needs_auth';
          appendDriveLog(
            '⚠️ 需要授权 20T 网盘权限：请点开上方黄色框里的 Google 链接并点击「允许」（务必用同一个 Google 账号），然后再点「✅ 我已点完允许，继续挂载」！'
          );
        }
      }
    };

    mProc.stdout.on('data', onMountChunk);
    mProc.stderr.on('data', onMountChunk);
    mProc.on('close', (code) => {
      if (activeMountProc === mProc) activeMountProc = null;
      resolve({ code, output: mountBuf });
    });
    mProc.on('error', (err) => {
      if (activeMountProc === mProc) activeMountProc = null;
      resolve({ code: -1, output: err.message });
    });
  });

  if (userCancelled) return { stopped: true };

  const verifyRes = await runWslCommand(
    `echo "import os; print('DRIVE_OK' if os.path.isdir('/content/drive/MyDrive') else 'NO_DRIVE')" | colab exec -s ${DRIVE_SYNC_SESSION} --timeout 30 2>&1`,
    { timeoutMs: 35000 }
  );
  const verifyOut = stripAnsi(`${verifyRes.stdout}\n${verifyRes.stderr}`);
  if (!verifyOut.includes('DRIVE_OK')) {
    if (/different Google account|could not be propagated/i.test(mountResult.output)) {
      return {
        ok: false,
        fatal: true,
        error:
          '挂载 20T 网盘失败：浏览器里同意授权的 Google 账号与当前 Colab 账号不一致！请重新点开始并选同一个账号授权。',
      };
    }
    return {
      ok: false,
      error: '未能成功挂载 /content/drive/MyDrive，请确认在浏览器点过「允许」。',
    };
  }
  return { ok: true };
}

async function runDriveSyncBatch(modelsBatch, hfToken, { onModelOk, onProgress }) {
  driveState.authUrl = '';
  driveState.status = 'running';
  appendDriveLog(
    `✅ 20T Google Drive 挂载成功！本批次共 ${modelsBatch.length} 个模型（启用 Xet 极速与断点续传）...`
  );

  await fs.writeFile(
    DRIVE_SYNC_CONFIG_WIN,
    JSON.stringify({ models: modelsBatch, hfToken: String(hfToken || '').trim() }, null, 2),
    'utf-8'
  );

  const upRes = await runWslCommand(
    `colab upload -s ${DRIVE_SYNC_SESSION} ${shQuote(toWslPath(DRIVE_SYNC_CONFIG_WIN))} /content/drive_sync_config.json 2>&1`,
    { timeoutMs: 30000 }
  );
  if (upRes.code !== 0) {
    return { code: -1, error: `上传同步配置失败：${stripAnsi(upRes.stdout).trim().slice(-200)}` };
  }
  if (userCancelled) return { stopped: true };

  const execCmd = `export PYTHONUNBUFFERED=1; colab exec -s ${DRIVE_SYNC_SESSION} --timeout 0 -f ${shQuote(toWslPath(REMOTE_DRIVE_SYNC_WIN))}`;
  return new Promise((resolve) => {
    const child = spawn(
      'wsl.exe',
      ['-d', WSL_DISTRO, '--', 'bash', '-lc', `${buildWslPrefix()}${execCmd} 2>&1`],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    activeExecProc = child;

    let lineBuf = '';
    let flushedPayload = null;
    let donePayload = null;

    const handleLine = (raw) => {
      const line = stripAnsi(raw).trim();
      if (!line) return;
      if (line.startsWith('NOVEL_DRIVE_PROGRESS::')) {
        try {
          onProgress(JSON.parse(line.slice('NOVEL_DRIVE_PROGRESS::'.length)));
        } catch {}
        return;
      }
      if (line.startsWith('NOVEL_DRIVE_MODEL_OK::')) {
        try {
          const item = JSON.parse(line.slice('NOVEL_DRIVE_MODEL_OK::'.length));
          if (item?.id) onModelOk(item.id, item.sizeGb ?? item.size_gb);
        } catch {}
        return;
      }
      if (line.startsWith('NOVEL_DRIVE_BATCH_FLUSHED::')) {
        try {
          flushedPayload = JSON.parse(line.slice('NOVEL_DRIVE_BATCH_FLUSHED::'.length));
        } catch {}
        return;
      }
      if (line.startsWith('NOVEL_DRIVE_SYNC_DONE::')) {
        try {
          donePayload = JSON.parse(line.slice('NOVEL_DRIVE_SYNC_DONE::'.length));
        } catch {}
        return;
      }
      appendDriveLog(line);
    };

    const onData = (chunk) => {
      lineBuf += chunk.toString('utf-8');
      const parts = lineBuf.split('\n');
      lineBuf = parts.pop() || '';
      for (const part of parts) handleLine(part);
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('close', (code) => {
      if (lineBuf.trim()) handleLine(lineBuf);
      if (activeExecProc === child) activeExecProc = null;
      resolve({ code, flushedPayload, donePayload });
    });
    child.on('error', (err) => {
      if (activeExecProc === child) activeExecProc = null;
      resolve({ code: -1, error: err.message, flushedPayload, donePayload });
    });
  });
}

let syncRunToken = 0;

export async function startDriveSync({ models = [], hfToken = '' } = {}) {
  if (['starting', 'needs_auth', 'mounting', 'running'].includes(driveState.status)) {
    throw new Error('20T 网盘下载任务正在进行中，请先等待完成或点击停止');
  }

  const cleanModels = Array.isArray(models)
    ? [...new Set(models.map((m) => String(m || '').trim()).filter(Boolean))]
    : [];
  if (cleanModels.length === 0) {
    throw new Error('请至少勾选 1 个要预下载到 20T 网盘的模型');
  }

  const mySyncToken = ++syncRunToken;
  userCancelled = false;
  driveState.status = 'starting';
  try {
    await fs.access(REMOTE_DRIVE_SYNC_WIN);
    await fs.mkdir(DATA_DIR, { recursive: true });
  } catch (preErr) {
    if (mySyncToken === syncRunToken) driveState.status = 'idle';
    throw preErr;
  }
  driveState.authUrl = '';
  driveState.currentModel = '';
  driveState.completedCount = 0;
  driveState.totalCount = cleanModels.length;
  driveState.results = null;
  driveState.lastError = '';
  driveState.logs = [];

  appendDriveLog(
    `准备启动高内存省电 CPU 实例（几乎不耗算力单元），预计处理 ${cleanModels.length} 个模型并彻底落盘到 20T Google Drive...`
  );

  (async () => {
    const MAX_ERROR_RETRIES = 6;
    let remainingModels = [...cleanModels];
    const succeededIds = new Set();
    const failedMap = new Map();
    let errorRetries = 0;
    let batchNum = 0;

    try {
      while (remainingModels.length > 0 && !userCancelled) {
        batchNum += 1;
        driveState.status = 'starting';
        if (batchNum > 1) {
          appendDriveLog(
            `🔄 第 ${batchNum} 轮启动：剩余 ${remainingModels.length} 个模型待存入 20T 网盘...`
          );
        }

        const prov = await provisionCpuRuntime();
        if (userCancelled || prov.stopped) break;
        if (!prov.ok) {
          if (prov.fatal || errorRetries >= MAX_ERROR_RETRIES) {
            driveState.status = 'error';
            driveState.lastError = prov.error;
            appendDriveLog(prov.error);
            break;
          }
          errorRetries += 1;
          appendDriveLog(`⚠️ ${prov.error}（10 秒后自动重连，第 ${errorRetries}/${MAX_ERROR_RETRIES} 次）`);
          await sleepMs(10000);
          continue;
        }

        const mounted = await mountDriveForSyncSession();
        if (userCancelled || mounted.stopped) break;
        if (!mounted.ok) {
          if (mounted.fatal || errorRetries >= MAX_ERROR_RETRIES) {
            driveState.status = 'error';
            driveState.lastError = mounted.error;
            appendDriveLog(mounted.error);
            break;
          }
          errorRetries += 1;
          appendDriveLog(`⚠️ ${mounted.error}（10 秒后自动重试挂载，第 ${errorRetries}/${MAX_ERROR_RETRIES} 次）`);
          await cleanupDriveSession();
          await sleepMs(10000);
          continue;
        }

        const outcome = await runDriveSyncBatch(remainingModels, hfToken, {
          onProgress: (p) => {
            driveState.completedCount = succeededIds.size + failedMap.size;
            driveState.totalCount = cleanModels.length;
            driveState.currentModel = String(p.label || p.currentId || '');
          },
          onModelOk: (id, sizeGb) => {
            succeededIds.add(id);
            markModelSynced(id, sizeGb);
            void saveSyncedModels();
            remainingModels = remainingModels.filter((m) => m !== id);
            driveState.completedCount = succeededIds.size + failedMap.size;
          },
        });

        await cleanupDriveSession();
        if (userCancelled || outcome.stopped) break;

        if (outcome.donePayload) {
          for (const okEntry of outcome.donePayload.ok || []) {
            const okId = typeof okEntry === 'string' ? okEntry : okEntry?.id;
            const okSz = typeof okEntry === 'object' ? okEntry?.sizeGb ?? okEntry?.size_gb : undefined;
            if (!okId) continue;
            succeededIds.add(okId);
            markModelSynced(okId, okSz);
            remainingModels = remainingModels.filter((m) => m !== okId);
          }
          for (const failObj of outcome.donePayload.failed || []) {
            if (failObj?.id) {
              failedMap.set(failObj.id, failObj);
              markModelFailed(failObj.id, failObj.error);
              remainingModels = remainingModels.filter((m) => m !== failObj.id);
            }
          }
          await saveSyncedModels();
          driveState.completedCount = succeededIds.size + failedMap.size;
          driveState.currentModel = '';
          if (outcome.donePayload.quotaExceeded) {
            driveState.status = 'error';
            driveState.lastError =
              'Google Drive 触发每日 750 GB 上传上限（429），已自动停机止损，明天额度重置后点「只勾未下载/补下」即可继续。';
            appendDriveLog(driveState.lastError);
          }
          break;
        }

        if (outcome.flushedPayload) {
          for (const okEntry of outcome.flushedPayload.ok || []) {
            const okId = typeof okEntry === 'string' ? okEntry : okEntry?.id;
            const okSz = typeof okEntry === 'object' ? okEntry?.sizeGb ?? okEntry?.size_gb : undefined;
            if (!okId) continue;
            succeededIds.add(okId);
            markModelSynced(okId, okSz);
            remainingModels = remainingModels.filter((m) => m !== okId);
          }
          for (const failObj of outcome.flushedPayload.failed || []) {
            if (failObj?.id) {
              failedMap.set(failObj.id, failObj);
              markModelFailed(failObj.id, failObj.error);
              remainingModels = remainingModels.filter((m) => m !== failObj.id);
            }
          }
          await saveSyncedModels();
          driveState.completedCount = succeededIds.size + failedMap.size;
          if (remainingModels.length > 0) {
            appendDriveLog(
              `✅ 第 ${batchNum} 批已彻底落盘进 20T Google Drive！正在切换干净缓存盘继续下载剩余 ${remainingModels.length} 个模型...`
            );
            continue;
          }
          break;
        }

        // Unexpected disconnect mid-transfer
        errorRetries += 1;
        if (errorRetries > MAX_ERROR_RETRIES) {
          driveState.status = 'error';
          driveState.lastError =
            outcome.error || `下载多次意外中断 (exit ${outcome.code})，已完成 ${succeededIds.size} 个。`;
          appendDriveLog(driveState.lastError);
          break;
        }
        appendDriveLog(
          `⚠️ 云端连接意外中断（已完成 ${succeededIds.size}/${cleanModels.length}），10 秒后自动重连高内存 CPU 并断点续传剩余 ${remainingModels.length} 个模型（第 ${errorRetries}/${MAX_ERROR_RETRIES} 次）...`
        );
        await sleepMs(10000);
      }

      if (!userCancelled && driveState.status !== 'error') {
        const finalResults = {
          ok: [...succeededIds],
          failed: [...failedMap.values()],
          total: cleanModels.length,
        };
        driveState.results = finalResults;
        driveState.completedCount = finalResults.ok.length + finalResults.failed.length;
        driveState.currentModel = '';
        if (finalResults.ok.length === 0 && finalResults.failed.length > 0) {
          driveState.status = 'error';
          driveState.lastError = `全部 ${finalResults.failed.length} 个模型下载失败，请查看上方日志`;
        } else {
          driveState.status = 'done';
          appendDriveLog(
            `🎉 20T 网盘预下载全部完成：成功 ${finalResults.ok.length} 个，失败 ${finalResults.failed.length} 个，全部已安全推送到 Google Drive！`
          );
        }
      }
    } catch (err) {
      if (!userCancelled) {
        driveState.status = 'error';
        driveState.lastError = err.message;
        appendDriveLog(`异常：${err.message}`);
      }
    } finally {
      if (mySyncToken === syncRunToken) {
        appendDriveLog('正在自动关闭 CPU 临时实例（确保停止计费）...');
        await cleanupDriveSession();
        appendDriveLog('⏹ CPU 实例已关机，所有已下完的模型已安全落盘在你的 20T 网盘中。');
      }
    }
  })();

  return getDriveSyncStatus();
}

export async function confirmDriveAuth() {
  if (!activeMountProc || !activeMountProc.stdin || activeMountProc.killed) {
    throw new Error('当前没有等待授权确认的网盘挂载任务');
  }
  driveState.status = 'mounting';
  driveState.authUrl = '';
  appendDriveLog('已收到授权确认，正在完成 Google Drive 凭据验证并挂载...');
  try {
    activeMountProc.stdin.write('\n');
  } catch (err) {
    throw new Error(`提交回车确认失败：${err.message}`);
  }
  return getDriveSyncStatus();
}

export async function stopDriveSync() {
  syncRunToken += 1;
  userCancelled = true;
  driveState.status = 'stopping';
  driveState.authUrl = '';
  appendDriveLog('正在手动中止下载并关闭 Colab CPU 实例...');
  await runWslCommand(`pkill -f '[c]olab drivemount -s ${SYNC_SESSION}' || true`, { timeoutMs: 8000 }).catch(() => {});
  await cleanupDriveSession();
  driveState.status = 'idle';
  driveState.currentModel = '';
  appendDriveLog('✅ 已停止下载任务并销毁 CPU 实例。');
  return getDriveSyncStatus();
}
