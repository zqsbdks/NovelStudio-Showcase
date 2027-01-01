import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confirmSessionDriveAuth, mountDriveInteractive, skipSessionDriveMount } from './colab-drive-manager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WSL_DISTRO = 'Ubuntu-24.04';
const SESSION_NAME = 'novel-studio';
const ALLOWED_GPUS = new Set(['G4', 'A100', 'L4', 'T4', 'H100', 'CPU']);
const REMOTE_BOOT_WIN = path.join(__dirname, 'colab', 'remote_boot.py');
const REMOTE_MEDIA_BOOT_WIN = path.join(__dirname, 'colab', 'remote_media_boot.py');
const EXPECTED_MEDIA_SERVER_VERSION = '20270101-r4';

// 原生 node:http JSON POST（绕开 Node fetch/undici 内置 300s headersTimeout 硬上限，避免长时切换误报 fetch failed）
function postLocalJsonNoUndiciLimit(port, pathname, payload, timeoutMs = 540000) {
  return new Promise((resolve, reject) => {
    const rawBody = Buffer.from(JSON.stringify(payload || {}), 'utf-8');
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': rawBody.length,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf-8');
          let data = {};
          try {
            data = JSON.parse(text || '{}');
          } catch {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode || 0, data });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`本地请求超时 (${Math.round(timeoutMs / 1000)}s)`));
    });
    req.on('error', (err) => reject(err));
    req.write(rawBody);
    req.end();
  });
}
const BIN_CACHE_DIR = path.join(
  process.env.DATA_DIR
    ? path.resolve(process.env.DATA_DIR)
    : (existsSync(path.resolve(__dirname, '..', 'data'))
        ? path.resolve(__dirname, '..', 'data')
        : (existsSync('F:\\NovelStudio\\data') ? 'F:\\NovelStudio\\data' : 'D:\\NovelStudioData')),
  'bin'
);

function sanitizeColabApiKey(rawKey, fallback = '') {
  const s = String(rawKey || '').trim();
  return s && /^[\x21-\x7E]+$/.test(s) ? s : fallback;
}

const state = {
  cliInstalled: false,
  authenticated: null, // null | true | false
  accountEmail: '',
  usageSummary: '',
  status: 'idle', // 'idle' | 'logging_in' | 'starting' | 'running' | 'stopping' | 'error'
  sessionName: SESSION_NAME,
  gpu: 'G4',
  modelPreset: 'auto',
  authUrl: '',
  needsAuthCode: false,
  driveAuthUrl: '',
  driveMounted: false,
  activeEndpoint: '',
  activeModel: '',
  activeApiKey: '',
  activeGpuInfo: '',
  gpuMode: 'none', // 'none' | 'novel' | 'media' | 'coexist' | 'switching'
  activeTask: null, // null | { kind, label, startedAt, model }
  activeTasks: [],
  vramStatus: null,
  sessionsRaw: [],
  hasActiveSessions: false,
  ctxSize: 0,
  customModel: '',
  lastError: '',
  logs: [],
};

let activeSessionName = SESSION_NAME;
const activeProvisionProcs = new Set();
let activeBootProc = null;
let activeLoginProc = null;
let activeTunnelProc = null;
let startRunToken = 0;
let keepAliveTimer = null;
let keepAliveTicks = 0;
let remoteBootBusy = false;
let uploadedLlamaEngineSession = '';
let inFlightNovelBoot = null; // { modelKey, promise }

function buildNovelBootKey(preset, custom = '') {
  return String(custom || preset || 'auto').trim().toLowerCase();
}

// 给当前显卡任务标注所处阶段（任务卡片用来显示“切换模式/安装依赖/加载模型”等）
export function setActiveTaskStage(stageLabel, detail = '') {
  if (!state.activeTask) return;
  state.activeTask.stageLabel = stageLabel;
  state.activeTask.stageDetail = detail;
  state.activeTask.stageAt = Date.now();
}

function stageFromBootLine(line) {
  if (/pip install|升级|运行库|依赖/.test(line)) return '安装云端运行库（首次较久）';
  if (/下载|download/i.test(line)) return '下载模型';
  if (/加载|load/i.test(line)) return '加载模型';
  if (/编译|cmake/i.test(line)) return '编译推理引擎（首次较久）';
  return '';
}

function stopKeepAliveHeartbeat() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
  keepAliveTicks = 0;
}

function startKeepAliveHeartbeat() {
  stopKeepAliveHeartbeat();
  keepAliveTimer = setInterval(async () => {
    if (state.status !== 'running') {
      stopKeepAliveHeartbeat();
      return;
    }
    keepAliveTicks += 1;
    if (state.gpuMode === 'media' || state.gpuMode === 'novel') {
      try {
        const healthPort = state.gpuMode === 'media' ? 18081 : 18080;
        await fetch(`http://127.0.0.1:${healthPort}/health`, { signal: AbortSignal.timeout(4000) });
      } catch {}
    }
    // 切换模式 / 远程启动期间不发保活 exec，避免与启动脚本抢同一个内核连接；
    // 且必须先确认会话仍存在于 colab sessions，防止会话被外部终止后 colab exec 自动新建幽灵 CPU 会话扣费！
    if (keepAliveTicks % 3 === 0 && state.gpuMode !== 'switching' && !remoteBootBusy) {
      const targetSess = activeSessionName;
      await runWslCommand(
        `colab sessions 2>&1 | grep -Fq ${shQuote(`[${targetSess}]`)} && echo "_ = 1" | colab exec -s ${shQuote(targetSess)} --timeout 15 >/dev/null 2>&1 || true`,
        { timeoutMs: 25000 }
      ).catch(() => {});
    }
  }, 4 * 60 * 1000);
}

function appendLog(line) {
  const clean = String(line || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\r/g, '')
    .trimEnd();
  if (!clean) return;
  const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  state.logs.push(`[${ts}] ${clean}`);
  if (state.logs.length > 250) {
    state.logs.splice(0, state.logs.length - 250);
  }
}

export function toWslPath(winPath) {
  return String(winPath)
    .replace(/^([A-Za-z]):/, (_, drive) => `/mnt/${drive.toLowerCase()}`)
    .replace(/\\/g, '/');
}

export function shQuote(val) {
  return `'${String(val || '').replace(/'/g, `'\\''`)}'`;
}

export function buildWslPrefix() {
  return 'export PATH="$HOME/.local/bin:$PATH"; export PYTHON_KEYRING_BACKEND=keyrings.alt.file.PlaintextKeyring; ';
}

export function runWslCommand(bashCmd, { closeStdin = true, timeoutMs = 60000, onChild = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(
      'wsl.exe',
      ['-d', WSL_DISTRO, '--', 'bash', '-lc', `${buildWslPrefix()}${bashCmd}`],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    if (typeof onChild === 'function') {
      onChild(child);
    }

    if (closeStdin && child.stdin) {
      child.stdin.end();
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer = null;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {}
      }, timeoutMs);
    }

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf-8');
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString('utf-8');
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message, timedOut });
    });
  });
}

export function buildRacePlan(baseSessionName, requestedGpus, concurrencyPerGpu = 1, maxTotalWorkers = 4) {
  const rawList = Array.isArray(requestedGpus) ? requestedGpus : [requestedGpus];
  const gpuList = [];
  for (const g of rawList) {
    const norm = String(g || '').trim().toUpperCase();
    if (norm && ALLOWED_GPUS.has(norm) && !gpuList.includes(norm)) {
      gpuList.push(norm);
    }
  }
  if (gpuList.length === 0) gpuList.push('G4');

  const perGpu = Math.max(1, Math.min(4, Math.floor(Number(concurrencyPerGpu) || 1)));
  const totalWorkers = Math.min(
    gpuList.length * perGpu,
    Math.max(1, Math.floor(Number(maxTotalWorkers) || 4))
  );

  const workers = [];
  for (let i = 0; i < totalWorkers; i += 1) {
    const gpu = gpuList[i % gpuList.length];
    workers.push({
      id: i + 1,
      gpu,
      sessionName: totalWorkers === 1 ? baseSessionName : `${baseSessionName}-r${i + 1}`,
    });
  }
  return workers;
}

function parseSessionEntries(text) {
  return parseSessionLines(text)
    .map((line) => {
      const m = line.match(/^\[([^\]]+)\]\s+(\S+)/);
      return m ? { name: m[1], endpoint: m[2], raw: line } : null;
    })
    .filter(Boolean);
}

async function stopMatchingSessions(baseSessionName, { keepSessionName = '', onLog = () => {} } = {}) {
  const sessRes = await runWslCommand('colab sessions 2>&1', { timeoutMs: 20000 });
  const entries = parseSessionEntries(`${sessRes.stdout}\n${sessRes.stderr}`);
  const escaped = baseSessionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const raceRe = new RegExp(`^${escaped}(?:-r\\d+)?$`);
  for (const entry of entries) {
    if (raceRe.test(entry.name) && entry.name !== keepSessionName) {
      onLog(`🧹 正在清理多余会话 ${entry.name}...`);
      await runWslCommand(`colab stop -s ${shQuote(entry.name)} >/dev/null 2>&1 || true`, {
        timeoutMs: 20000,
      });
    }
  }
}

export async function provisionColabWithRetry({
  sessionName,
  requestedGpu,
  requestedGpus = null,
  concurrencyPerGpu = 1,
  isStopping,
  onLog,
  onChildAdd = null,
  onChildRemove = null,
  retryDelayMs = 8000,
}) {
  const gpusArg = Array.isArray(requestedGpus) && requestedGpus.length > 0 ? requestedGpus : [requestedGpu || 'G4'];
  const workers = buildRacePlan(sessionName, gpusArg, concurrencyPerGpu, 4);
  const isRacing = workers.length > 1;

  // Snapshot pre-existing endpoints so we never touch unrelated sessions (e.g. novel-drive-sync / novel-media)
  const preRes = await runWslCommand('colab sessions 2>&1', { timeoutMs: 20000 });
  const preEntries = parseSessionEntries(`${preRes.stdout}\n${preRes.stderr}`);
  const preExistingEndpoints = new Set(preEntries.map((e) => e.endpoint));

  // Pre-clean any leftover sessions belonging to this base session name
  await stopMatchingSessions(sessionName, { onLog });
  if (isStopping()) {
    return { ok: false, stopped: true, gpu: workers[0].gpu, sessionName };
  }

  let winner = null;
  let needsLogin = false;
  const liveChildren = new Set();
  const isDone = () => Boolean(winner) || needsLogin || isStopping();

  const sleepInterruptible = async (ms) => {
    const deadline = Date.now() + Math.max(0, Number(ms) || 0);
    while (!isDone() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(1, deadline - Date.now()))));
    }
  };

  const killWslRaceProcs = async (baseName) => {
    await runWslCommand(`pkill -f ${shQuote(`colab new -s ${baseName}`)} || true`, { timeoutMs: 8000 }).catch(() => {});
  };

  if (isRacing) {
    const desc = workers.map((w) => `#${w.id}:${w.gpu}`).join(' / ');
    onLog(`🚀 已开启 ${workers.length} 路并发抢卡（${desc}），先抢到哪张立刻用哪张，其余自动停掉...`);
  }

  await Promise.all(
    workers.map(async (w) => {
      if (w.id > 1) {
        await sleepInterruptible((w.id - 1) * 1500);
      }
      let attempt = 0;
      while (!isDone()) {
        attempt += 1;
        const prefix = isRacing ? `[通道#${w.id} · ${w.gpu}] ` : '';
        onLog(
          isRacing
            ? `${prefix}第 ${attempt} 次申请 ${w.gpu} 显卡...`
            : `第 ${attempt} 次尝试向 Google Colab 申请 ${w.gpu} 显卡...`
        );
        const gpuFlag = w.gpu === 'CPU' ? '' : `--gpu ${w.gpu}`;
        let ownChild = null;
        const res = await runWslCommand(
          `timeout -k 5 85 colab new -s ${shQuote(w.sessionName)} ${gpuFlag} 2>&1`,
          {
            timeoutMs: 95000,
            onChild: (c) => {
              ownChild = c;
              if (c) {
                liveChildren.add(c);
                if (typeof onChildAdd === 'function') onChildAdd(c);
              }
            },
          }
        );
        if (ownChild) {
          liveChildren.delete(ownChild);
          if (typeof onChildRemove === 'function') onChildRemove(ownChild);
        }

        const out = `${res.stdout}\n${res.stderr}`.trim();
        if (extractOAuthUrl(out)) {
          if (!needsLogin) {
            needsLogin = true;
            for (const c of liveChildren) {
              try {
                c.kill();
              } catch {}
            }
            await killWslRaceProcs(sessionName);
          }
          return;
        }

        if (res.code === 0) {
          if (!isDone()) {
            winner = { gpu: w.gpu, sessionName: w.sessionName, workerId: w.id };
            onLog(
              isRacing
                ? `🏆 [通道#${w.id}] 抢到 ${w.gpu} 显卡（会话：${w.sessionName}）！立刻中止其余抢卡通道...`
                : `✅ 成功申请到 ${w.gpu} 显卡！`
            );
            for (const c of liveChildren) {
              try {
                c.kill();
              } catch {}
            }
            await killWslRaceProcs(sessionName);
            return;
          }
          onLog(`🧹 ${prefix}已有胜出或已停止，立即销毁多余会话 ${w.sessionName}...`);
          await runWslCommand(`colab stop -s ${shQuote(w.sessionName)} >/dev/null 2>&1 || true`, {
            timeoutMs: 20000,
          });
          return;
        }

        if (isDone()) return;

        let lastError = '';
        if (res.code === 124 || res.timedOut) {
          const logProbe = await runWslCommand(
            'tail -n 45 ~/.config/colab-cli/colab.log 2>/dev/null || true',
            { timeoutMs: 4000 }
          ).catch(() => ({ stdout: '' }));
          if (/503 Service Unavailable/i.test(logProbe.stdout || '')) {
            lastError = 'Google Colab 机房当前 503 繁忙 / 暂时无卡（自动重试中）';
          } else {
            lastError = '请求超时（85 秒内未分配到显卡）';
          }
        } else {
          lastError = translateAllocateError(out, w.gpu);
        }
        onLog(`⚠️ ${prefix}第 ${attempt} 次申请 ${w.gpu} 未成功：${lastError}`);
        if (isDone()) return;
        onLog(
          `🔄 ${prefix}${Math.round(retryDelayMs / 1000)} 秒后继续重试 ${w.gpu}（第 ${attempt + 1} 次；点停止可随时取消）...`
        );
        await sleepInterruptible(retryDelayMs);
      }
    })
  );

  await killWslRaceProcs(sessionName);

  if (winner) {
    if (isRacing) {
      await new Promise((r) => setTimeout(r, 1500));
      const postRes = await runWslCommand('colab sessions 2>&1', { timeoutMs: 20000 });
      const postEntries = parseSessionEntries(`${postRes.stdout}\n${postRes.stderr}`);
      const winnerEntry = postEntries.find((e) => e.name === winner.sessionName);
      const winnerEndpoint = winnerEntry?.endpoint || '';
      const escaped = sessionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const raceRe = new RegExp(`^${escaped}(?:-r\\d+)?$`);
      for (const entry of postEntries) {
        const isExtraNamed = raceRe.test(entry.name) && entry.name !== winner.sessionName;
        const isNewOrphan =
          entry.name === '?' && !preExistingEndpoints.has(entry.endpoint) && entry.endpoint !== winnerEndpoint;
        if (isExtraNamed || isNewOrphan) {
          const stopTarget = entry.name === '?' ? entry.endpoint : entry.name;
          onLog(`🧹 发现并发撞车多余实例 (${stopTarget})，已自动销毁止损！`);
          await runWslCommand(`colab stop -s ${shQuote(stopTarget)} >/dev/null 2>&1 || true`, {
            timeoutMs: 20000,
          });
        }
      }
    }
    return { ok: true, gpu: winner.gpu, sessionName: winner.sessionName };
  }

  if (needsLogin) {
    return { ok: false, needsLogin: true, gpu: workers[0].gpu, sessionName };
  }

  // Stopped by user: ensure none of the worker sessions survived
  await Promise.all(
    [...new Set([sessionName, ...workers.map((w) => w.sessionName)])].map((sName) =>
      runWslCommand(`colab stop -s ${shQuote(sName)} >/dev/null 2>&1 || true`, { timeoutMs: 15000 })
    )
  );
  return { ok: false, stopped: true, gpu: workers[0].gpu, sessionName };
}

export async function openResilientSshTunnel({
  sessionName,
  localPort,
  remotePort,
  extraForwards = [],
  healthPath = '/health',
  isShouldStayAlive,
  getChild,
  setChild,
  onLog,
}) {
  const forwards = [
    { localPort, remotePort },
    ...(Array.isArray(extraForwards) ? extraForwards : []),
  ];
  const pkillCmd = forwards
    .map((f) => {
      const ps = String(f.localPort);
      const pat = `[${ps[0]}]${ps.slice(1)}:127.0.0.1:${f.remotePort}`;
      return `pkill -f ${shQuote(pat)} || true`;
    })
    .join('; ');
  const forwardFlags = forwards
    .map((f) => `-L 127.0.0.1:${f.localPort}:127.0.0.1:${f.remotePort}`)
    .join(' ');

  const connectOnce = async (reconnectAttempt = 0) => {
    const prev = getChild();
    if (prev) {
      try {
        prev.kill();
      } catch {}
      setChild(null);
    }

    await runWslCommand(
      `mkdir -p ~/.ssh && chmod 700 ~/.ssh && ([ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519 -q) && (${pkillCmd})`,
      { timeoutMs: 15000 }
    );

    const proxyCmd = `env PYTHON_KEYRING_BACKEND=keyrings.alt.file.PlaintextKeyring $HOME/.local/bin/colab ssh --proxy-mode --force -s ${sessionName} -i $HOME/.ssh/id_ed25519.pub`;
    const sshCmd =
      `${buildWslPrefix()}exec ssh -N ` +
      `-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null ` +
      `-o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 ` +
      `-o ProxyCommand=${shQuote(proxyCmd)} ` +
      `-i "$HOME/.ssh/id_ed25519" ` +
      `${forwardFlags} ` +
      `root@colab-runtime`;

    const child = spawn('wsl.exe', ['-d', WSL_DISTRO, '--', 'bash', '-lc', sshCmd], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    setChild(child);

    let exited = false;
    let exitCode = null;
    let connected = false;
    let lastErr = '';
    const collect = (chunk) => {
      const text = chunk.toString('utf-8');
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('Warning: Permanently added')) continue;
        lastErr = line;
        onLog(`[SSH隧道:${localPort}] ${line}`);
      }
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    child.on('close', (code) => {
      exited = true;
      exitCode = code;
      if (getChild() === child) setChild(null);
      if (connected && isShouldStayAlive()) {
        const delayMs = Math.min(15000, 3000 + reconnectAttempt * 2000);
        onLog(
          `🔄 云端 SSH 隧道 (${localPort}) 意外断开，${Math.round(delayMs / 1000)} 秒后自动重连（第 ${reconnectAttempt + 1} 次）...`
        );
        setTimeout(() => {
          if (isShouldStayAlive()) {
            connectOnce(reconnectAttempt + 1).catch((err) => {
              onLog(`⚠️ SSH 自动重连失败：${err.message}`);
            });
          }
        }, delayMs);
      }
    });
    child.on('error', (err) => {
      exited = true;
      lastErr = err.message;
      if (getChild() === child) setChild(null);
    });

    const probePorts = Array.from(
      new Set([localPort, ...(Array.isArray(extraForwards) ? extraForwards.map((f) => f.localPort) : [])].filter(Boolean))
    );
    for (let i = 0; i < 30; i += 1) {
      if (exited) {
        throw new Error(`Colab SSH 隧道退出 (exit ${exitCode})${lastErr ? `：${lastErr}` : ''}`);
      }
      for (const p of probePorts) {
        try {
          const res = await fetch(`http://127.0.0.1:${p}${healthPath}`, {
            signal: AbortSignal.timeout(2000),
          });
          if (res.ok) {
            connected = true;
            if (reconnectAttempt > 0) {
              onLog(`✅ SSH 隧道 (${p}) 自动重连成功！`);
            }
            return;
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    try {
      child.kill();
    } catch {}
    if (getChild() === child) setChild(null);
    throw new Error(`等待 Colab SSH 本地端口 (${localPort}) 超时${lastErr ? `：${lastErr}` : ''}`);
  };

  let lastInitErr = null;
  for (let tryIdx = 0; tryIdx < 3; tryIdx += 1) {
    if (!isShouldStayAlive()) {
      throw new Error('已取消连接');
    }
    try {
      await connectOnce(0);
      return;
    } catch (err) {
      lastInitErr = err;
      if (tryIdx < 2 && isShouldStayAlive()) {
        onLog(`🔄 SSH 建链受阻，3 秒后自动重试 (${tryIdx + 2}/3)：${err.message}`);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }
  throw lastInitErr || new Error('建立 SSH 隧道失败');
}

export async function checkInstalled() {
  const res = await runWslCommand('command -v colab >/dev/null 2>&1 && echo INSTALLED || echo MISSING', {
    timeoutMs: 10000,
  });
  state.cliInstalled = res.stdout.includes('INSTALLED');
  return state.cliInstalled;
}

function extractOAuthUrl(text) {
  const m = String(text || '').match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth\S+/);
  return m ? m[0] : '';
}

function parseSessionLines(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('[') && !l.startsWith('[colab]'));
  return lines;
}

export async function refreshSessions() {
  await checkInstalled();
  if (!state.cliInstalled) {
    state.lastError = 'WSL2 中未检测到 google-colab-cli';
    return getStatus();
  }

  const res = await runWslCommand('colab sessions 2>&1', { timeoutMs: 25000 });
  const combined = `${res.stdout}\n${res.stderr}`;
  const oauthUrl = extractOAuthUrl(combined);

  if (oauthUrl || combined.includes('Enter the authorization code')) {
    state.authenticated = false;
    state.accountEmail = '';
    state.sessionsRaw = [];
    state.hasActiveSessions = false;
    return getStatus();
  }

  if (res.code === 0) {
    state.authenticated = true;
    const lines = parseSessionLines(combined);
    state.sessionsRaw = lines;
    state.hasActiveSessions = lines.length > 0;
    if (!state.hasActiveSessions && state.status === 'running') {
      state.status = 'idle';
      state.activeEndpoint = '';
      state.activeGpuInfo = '';
    }

    // Best-effort account & CU usage summary
    const [whoRes, usageRes] = await Promise.all([
      runWslCommand('colab whoami 2>&1', { timeoutMs: 12000 }),
      runWslCommand('colab usage 2>&1', { timeoutMs: 12000 }),
    ]);
    const emailMatch = `${whoRes.stdout}\n${whoRes.stderr}`.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    if (emailMatch) state.accountEmail = emailMatch[0];
    if (usageRes.code === 0) {
      state.usageSummary = usageRes.stdout.replace(/\s+/g, ' ').trim();
    }
  } else {
    state.lastError = combined.trim().slice(0, 300);
  }

  return getStatus();
}

export async function startLogin() {
  await checkInstalled();
  if (!state.cliInstalled) {
    throw new Error('WSL2 中未安装 google-colab-cli');
  }

  if (activeLoginProc) {
    try {
      activeLoginProc.kill();
    } catch {}
    activeLoginProc = null;
  }
  if (activeTunnelProc) {
    try {
      activeTunnelProc.kill();
    } catch {}
    activeTunnelProc = null;
  }
  await runWslCommand(
    `pkill -f ${shQuote(`[c]olab new -s ${SESSION_NAME}`)} || true; pkill -f '[1]8080:127.0.0.1:18080' || true; pkill -f '[1]8081:127.0.0.1:18081' || true`,
    { timeoutMs: 10000 }
  );

  // Clear old token first so user can cleanly sign in or switch accounts
  await runWslCommand('colab logout >/dev/null 2>&1 || true', { timeoutMs: 10000 });

  state.status = 'logging_in';
  state.authUrl = '';
  state.needsAuthCode = false;
  state.lastError = '';
  appendLog('正在向 Google 请求登录授权链接...');

  const child = spawn(
    'wsl.exe',
    ['-d', WSL_DISTRO, '--', 'bash', '-lc', `${buildWslPrefix()}colab whoami`],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );
  activeLoginProc = child;

  return new Promise((resolve) => {
    let buffer = '';
    let resolved = false;

    const finishEarly = (payload) => {
      if (resolved) return;
      resolved = true;
      resolve(payload);
    };

    const timeout = setTimeout(() => {
      if (!state.authUrl) {
        state.status = 'error';
        state.lastError = '获取 Google 登录链接超时，请重试';
        try {
          child.kill();
        } catch {}
        finishEarly(getStatus());
      }
    }, 15000);

    const onChunk = (chunk) => {
      const str = chunk.toString('utf-8');
      buffer += str;
      const url = extractOAuthUrl(buffer);
      if (url && !state.authUrl) {
        state.authUrl = url;
        state.needsAuthCode = true;
        clearTimeout(timeout);
        appendLog('已生成谷歌官方登录链接，请在弹出的提示中打开并粘贴授权码。');
        finishEarly(getStatus());
      }
    };

    child.stdout.on('data', onChunk);
    child.stderr.on('data', onChunk);

    child.on('close', async (code) => {
      clearTimeout(timeout);
      if (activeLoginProc === child) activeLoginProc = null;
      if (code === 0 && !state.needsAuthCode) {
        state.authenticated = true;
        state.status = 'idle';
        await refreshSessions();
        finishEarly(getStatus());
      } else if (!resolved) {
        state.status = 'error';
        state.lastError = buffer.trim().slice(0, 300) || '登录流程已中断';
        finishEarly(getStatus());
      }
    });
  });
}

export async function submitAuthCode(code) {
  const trimmed = String(code || '').trim();
  if (!trimmed) {
    throw new Error('请先粘贴谷歌页面显示的授权码');
  }
  if (!activeLoginProc || !activeLoginProc.stdin || activeLoginProc.killed) {
    throw new Error('登录会话已失效，请重新点击「登录谷歌账号」');
  }

  appendLog('正在提交授权码给 Google 验证...');

  return new Promise((resolve, reject) => {
    let outBuf = '';
    const child = activeLoginProc;

    const onData = (d) => {
      outBuf += d.toString('utf-8');
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    const timer = setTimeout(() => {
      reject(new Error('验证授权码超时，请重试'));
    }, 20000);

    child.once('close', async (exitCode) => {
      clearTimeout(timer);
      if (activeLoginProc === child) activeLoginProc = null;
      if (exitCode === 0) {
        state.authenticated = true;
        state.authUrl = '';
        state.needsAuthCode = false;
        state.status = 'idle';
        state.lastError = '';
        await refreshSessions();
        appendLog(`登录成功！账号：${state.accountEmail || '已认证'}`);
        resolve(getStatus());
      } else {
        state.status = 'error';
        state.authUrl = '';
        state.needsAuthCode = false;
        state.lastError = `授权码无效或已过期，请重新点击登录。(${outBuf.trim().slice(0, 160)})`;
        appendLog(state.lastError);
        reject(new Error(state.lastError));
      }
    });

    child.stdin.write(`${trimmed}\n`);
    child.stdin.end();
  });
}

function translateAllocateError(rawText, gpu) {
  const txt = String(rawText || '');
  if (txt.includes('Allocation refused') || txt.includes('503') || txt.includes('502') || txt.includes('504') || txt.includes('capacity')) {
    return `当前时段 ${gpu} 显卡资源紧张或暂时无货，将继续自动重试 ${gpu}（如需换卡请先点停止）。`;
  }
  if (txt.includes('400') || txt.includes('rejected accelerator')) {
    return `账号暂不支持或拒绝分配 ${gpu}，请尝试改选 L4、A100 或 T4。`;
  }
  if (txt.includes('accounts.google.com/o/oauth2/auth')) {
    return '尚未登录或授权已过期，请先点击「登录谷歌账号」完成一次登录。';
  }
  return txt.trim().slice(-300) || `启动 ${gpu} 失败`;
}

export async function startRuntime({
  gpu = 'G4',
  gpus = null,
  concurrency = 1,
  modelPreset = 'auto',
  ctxSize = 0,
  apiKey = '',
  customModel = '',
  mountDrive = false,
  onReady,
}) {
  if (['starting', 'running', 'stopping'].includes(state.status)) {
    throw new Error(
      state.status === 'running'
        ? '云端显卡已在运行中，无需重复抢卡'
        : '云端显卡正在启动或停止中，请稍候'
    );
  }

  const rawGpus = Array.isArray(gpus) && gpus.length > 0 ? gpus : [gpu || 'G4'];
  const gpuList = [];
  for (const g of rawGpus) {
    const norm = String(g || '').trim().toUpperCase();
    if (!norm) continue;
    if (!ALLOWED_GPUS.has(norm)) {
      throw new Error(`不支持的显卡类型：${g}`);
    }
    if (!gpuList.includes(norm)) gpuList.push(norm);
  }
  if (gpuList.length === 0) gpuList.push('G4');
  const perGpu = Math.max(1, Math.min(4, Math.floor(Number(concurrency) || 1)));

  // 同步抢占 starting 锁，彻底消除双击「抢显卡」并发开两张卡的 TOCTOU 竞态！
  const runToken = ++startRunToken;
  activeSessionName = SESSION_NAME;
  state.sessionName = activeSessionName;
  state.status = 'starting';
  try {
    await checkInstalled();
    if (!state.cliInstalled) {
      throw new Error('WSL2 中未安装 google-colab-cli');
    }
    // Ensure remote_boot.py exists
    await fs.access(REMOTE_BOOT_WIN);
  } catch (preErr) {
    if (runToken === startRunToken) state.status = 'idle';
    throw preErr;
  }
  state.gpu = gpuList.join('/');
  state.modelPreset = modelPreset;
  state.driveAuthUrl = '';
  state.driveMounted = false;
  state.lastError = '';
  state.activeEndpoint = '';
  state.activeModel = '';
  state.activeGpuInfo = '';
  state.logs = [];
  appendLog(
    `准备向 Google Colab 申请 ${gpuList.join(' / ')} 显卡（每卡 ${perGpu} 路${gpuList.length * perGpu > 1 ? ` · 共 ${Math.min(gpuList.length * perGpu, 4)} 路并发抢卡` : ''}）...`
  );

  // Run provisioning + remote_boot asynchronously while updating state
  (async () => {
    try {
      const prov = await provisionColabWithRetry({
        sessionName: SESSION_NAME,
        requestedGpu: gpuList[0],
        requestedGpus: gpuList,
        concurrencyPerGpu: perGpu,
        isStopping: () => state.status === 'stopping' || state.status === 'idle' || runToken !== startRunToken,
        onLog: appendLog,
        onChildAdd: (c) => activeProvisionProcs.add(c),
        onChildRemove: (c) => activeProvisionProcs.delete(c),
      });

      if (prov.stopped || runToken !== startRunToken || state.status === 'stopping') return;
      if (prov.needsLogin) {
        state.authenticated = false;
        state.status = 'error';
        state.lastError = 'Google 登录授权未完成或已过期，请点击上方「登录谷歌账号」。';
        appendLog(state.lastError);
        return;
      }
      if (!prov.ok) {
        state.status = 'error';
        state.lastError = prov.error || `启动 ${gpuList.join('/')} 失败`;
        appendLog(`分配失败：${state.lastError}`);
        return;
      }

      const activeGpuType = prov.gpu;
      activeSessionName = prov.sessionName || SESSION_NAME;
      state.sessionName = activeSessionName;
      state.gpu = activeGpuType;
      state.authenticated = true;
      state.hasActiveSessions = true;
      appendLog(`${activeGpuType} 显卡分配成功（会话：${activeSessionName}）！正在检查 20T 网盘缓存与 D 盘加速引擎...`);

      if (mountDrive !== false) {
        const mRes = await mountDriveInteractive(activeSessionName, {
          onLog: appendLog,
          onNeedsAuth: (url) => {
            state.driveAuthUrl = url;
          },
          onMounting: () => {
            state.driveAuthUrl = '';
          },
          isStopping: () => state.status === 'stopping',
        });
        state.driveAuthUrl = '';
        state.driveMounted = Boolean(mRes.ok);
        if (state.status === 'stopping') return;
      } else {
        appendLog('⏭ 已选择跳过 20T 网盘挂载，本次直接使用临时高速盘启动...');
      }

      uploadedLlamaEngineSession = '';

      // Probe GPU name & VRAM only — enter zero-VRAM standby without preloading any model
      let gpuInfoText = activeGpuType || 'GPU';
      let vramGb = 0;
      if (activeGpuType !== 'CPU') {
        const gpuProbe = await execRemoteSnippet(
          activeSessionName,
          "import subprocess\nout=subprocess.check_output(['nvidia-smi','--query-gpu=name,memory.total','--format=csv,noheader,nounits'],text=True).strip().splitlines()[0]\nprint('GPU_PROBE::' + out)",
          { timeoutSec: 20, retries: 1 }
        ).catch(() => ({ ok: false, text: '' }));
        const gm = (gpuProbe.text || '').match(/GPU_PROBE::([^\r\n]+)/);
        if (gm) {
          const [gName, gMem] = gm[1].split(',').map((x) => x.trim());
          vramGb = Math.round((Number(gMem) || 0) / 102.4) / 10;
          gpuInfoText = vramGb > 0 ? `${gName} (${vramGb} GB)` : gName || gpuInfoText;
        }
      }
      if (runToken !== startRunToken || state.status === 'stopping' || state.status === 'idle') return;

      state.status = 'running';
      state.gpuMode = 'none';
      state.activeEndpoint = 'http://127.0.0.1:18080/v1';
      state.modelPreset = modelPreset || 'auto';
      state.activeModel = customModel || modelPreset || 'auto';
      state.ctxSize = Number(ctxSize) || 0;
      state.customModel = customModel || '';
      state.activeApiKey = sanitizeColabApiKey(apiKey);
      state.activeGpuInfo = gpuInfoText;
      state.lastError = '';
      startKeepAliveHeartbeat();
      appendLog(
        `🎉 云端显卡抢占成功 (${gpuInfoText})，已进入【空载待命】模式！暂不加载任何小说或生图模型，将在你实际点击「写小说 / 生图 / 转漫画」时按需自动加载。`
      );
      if (typeof onReady === 'function') {
        await onReady({
          baseUrl: state.activeEndpoint,
          apiKey: state.activeApiKey,
          model: state.activeModel,
          gpu: state.activeGpuInfo,
          vramGb,
        });
      }
    } catch (err) {
      state.status = 'error';
      state.lastError = err.message;
      appendLog(`启动异常：${err.message}`);
    }
  })();

  return getStatus();
}

async function ensurePrebuiltLlamaUploaded(sess) {
  if (uploadedLlamaEngineSession === sess) return;
  try {
    const probeRes = await execRemoteSnippet(
      sess,
      "import subprocess\nout=subprocess.check_output(['nvidia-smi','--query-gpu=compute_cap','--format=csv,noheader'],text=True).strip().splitlines()[0].replace('.','')\nprint('ARCH_PROBE::' + out)",
      { timeoutSec: 25, retries: 1 }
    ).catch(() => ({ ok: false, text: '' }));
    const archMatch = (probeRes.text || '').match(/ARCH_PROBE::(\d{2,3})/);
    if (archMatch) {
      const arch = archMatch[1];
      const localBinPath = path.join(BIN_CACHE_DIR, `llama-server-sm${arch}.tar.gz`);
      try {
        await fs.access(localBinPath);
        appendLog(`发现 D 盘已缓存 sm_${arch} 加速引擎，正在极速上传（本次免编译）...`);
        const upRes = await runWslCommand(
          `colab upload -s ${shQuote(sess)} ${shQuote(toWslPath(localBinPath))} /content/llama-server-cache.tar.gz 2>&1`,
          { timeoutMs: 120000 }
        );
        if (upRes.code === 0) {
          appendLog('✅ 加速引擎上传完成，将跳过编译直接加载模型！');
          uploadedLlamaEngineSession = sess;
        }
      } catch {
        appendLog(`D 盘暂未缓存 sm_${arch} 引擎，本次编译后将自动备份到 D 盘。`);
        uploadedLlamaEngineSession = sess;
      }
    }
  } catch {}
}

async function runBootScriptOnSession({
  modelPreset,
  ctxSize,
  apiKey,
  customModel,
  runToken,
  reuseHealthyTunnel = false,
  isSwitch = false,
  onReady,
}) {
  const sess = activeSessionName || SESSION_NAME;
  const myRunToken = startRunToken;
  const isAborted = () =>
    runToken !== startRunToken || state.status === 'stopping' || state.status === 'idle';

  try {
    await ensurePrebuiltLlamaUploaded(sess);
    if (isAborted()) return;
    let bootRes = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (isAborted()) return;
      bootRes = await runRemotePythonScript(
        sess,
        REMOTE_BOOT_WIN,
        {
          NOVEL_PRESET: modelPreset || 'auto',
          NOVEL_CTX: Number(ctxSize) || 0,
          NOVEL_KEY: apiKey || '',
          NOVEL_CUSTOM: customModel || '',
        },
        {
          onLog: appendLog,
          isAborted,
        }
      );

      if (bootRes.aborted || isAborted()) return;
      if (bootRes.readyNovelInfo) break;

      // Rescue probe: check if llama-server actually came up on 18080 despite a log/poll glitch
      const healthProbe = await execRemoteSnippet(
        sess,
        "import urllib.request, json\ntry:\n    r=urllib.request.urlopen('http://127.0.0.1:18080/health', timeout=2)\n    if r.status==200:\n        m=json.loads(urllib.request.urlopen('http://127.0.0.1:18080/v1/models', timeout=3).read())\n        mid=(m.get('data') or [{}])[0].get('id') or 'local-model'\n        print('RESCUE_OK::' + mid)\nexcept Exception: pass",
        { timeoutSec: 15, retries: 1 }
      ).catch(() => ({ ok: false, text: '' }));
      const rescueMatch = (healthProbe.text || '').match(/RESCUE_OK::([^\r\n]+)/);
      if (rescueMatch) {
        bootRes.readyNovelInfo = {
          baseUrl: 'http://127.0.0.1:18080/v1',
          apiKey: apiKey || '',
          model: rescueMatch[1].trim(),
          gpu: state.gpu || 'GPU',
          vramGb: 0,
        };
        appendLog(`✅ 云端健康检查恢复成功，模型已就绪：${bootRes.readyNovelInfo.model}`);
        break;
      }

      if (attempt < 2) {
        appendLog('🔄 检测到云端启动中断，正在当前已抢到的显卡上自动重试（不会销毁显卡）...');
        await new Promise((r) => setTimeout(r, 3000));
      }
    }

    if (isAborted() || !bootRes) return;
    if (!bootRes.readyNovelInfo) {
      state.status = 'error';
      state.lastError = bootRes.error
        ? `云端启动中断：${bootRes.error}`
        : `云端启动脚本中断 (exit ${bootRes.code})，请查看下方日志；如果显存不足请换用更轻的模型或改选 G4/A100。`;
      appendLog(state.lastError);
      return;
    }

    const info = bootRes.readyNovelInfo;
    let tunnelHealthy = false;
    if (reuseHealthyTunnel && activeTunnelProc) {
      try {
        const hRes = await fetch('http://127.0.0.1:18080/health', {
          signal: AbortSignal.timeout(2000),
        });
        tunnelHealthy = hRes.ok;
      } catch {}
    }
    if (!tunnelHealthy) {
      appendLog('正在建立 Google Colab 官方 SSH 加密端口转发 (127.0.0.1:18080 & 18081)...');
      await openResilientSshTunnel({
        sessionName: sess,
        localPort: 18080,
        remotePort: 18080,
        extraForwards: [{ localPort: 18081, remotePort: 18081 }],
        healthPath: '/health',
        isShouldStayAlive: () => state.status !== 'stopping' && state.status !== 'idle',
        getChild: () => activeTunnelProc,
        setChild: (c) => {
          activeTunnelProc = c;
        },
        onLog: appendLog,
      });
    }
    if (isAborted()) return;

    state.status = 'running';
    state.gpuMode = 'novel';
    state.activeEndpoint = info.baseUrl;
    state.activeModel = info.model;
    state.activeApiKey = info.apiKey;
    state.activeGpuInfo =
      info.vramGb > 0 ? `${info.gpu} (${info.vramGb} GB)` : state.activeGpuInfo || info.gpu;
    state.lastError = '';
    startKeepAliveHeartbeat();
    appendLog(
      isSwitch
        ? `🎉 模型热切换完成：${info.model}`
        : `🎉 云端就绪！接口：${info.baseUrl} | 模型：${info.model}`
    );
    if (typeof onReady === 'function') {
      await onReady(info);
    }

    const pendingBinBackup = bootRes.pendingBinBackup;
    if (pendingBinBackup?.remotePath && pendingBinBackup?.arch) {
      try {
        await fs.mkdir(BIN_CACHE_DIR, { recursive: true });
        const localDest = path.join(BIN_CACHE_DIR, `llama-server-sm${pendingBinBackup.arch}.tar.gz`);
        appendLog(`正在把编译好的 sm_${pendingBinBackup.arch} 加速引擎自动保存到 D 盘 (${localDest})...`);
        const dlRes = await runWslCommand(
          `colab download -s ${shQuote(sess)} ${shQuote(pendingBinBackup.remotePath)} ${shQuote(toWslPath(localDest))} 2>&1`,
          { timeoutMs: 120000 }
        );
        if (dlRes.code === 0) {
          appendLog(`✅ 加速引擎已永久备份到 D 盘：${localDest}（下次开机将自动跳过编译！）`);
        } else {
          appendLog(`⚠️ 引擎备份到 D 盘失败，不影响本次写作 (${dlRes.stdout.trim().slice(0, 120)})`);
        }
      } catch (err) {
        appendLog(`⚠️ 引擎备份异常，不影响本次写作：${err.message}`);
      }
    }
  } catch (err) {
    if (!isAborted()) {
      state.status = 'error';
      state.lastError = `建立云端连接失败：${err.message}`;
      appendLog(state.lastError);
    }
  }
}

export function isLightNovelModelName(name) {
  const s = String(name || '').toLowerCase();
  if (!s) return false;
  if (/(177b|flash-next|122b|397b|235b|270b)/.test(s)) return false;
  return /(muse-30b|muse-1\.5-30b|30b|27b|32b|35b)/.test(s);
}

function isHighVramGpu() {
  if (Number(state.vramStatus?.totalGb || 0) >= 80) return true;
  const m = String(state.activeGpuInfo || '').match(/(\d+(?:\.\d+)?)\s*GB/i);
  if (m && Number(m[1]) >= 80) return true;
  return String(state.gpu || '').toUpperCase() === 'G4';
}

export function canRunTaskConcurrently(kind, opts = {}) {
  const tasks = state.activeTasks || [];
  if (tasks.length === 0) return true;
  if (kind === 'video') return false;
  if (tasks.some((t) => t.kind === 'video')) return false;
  if (tasks.some((t) => t.kind === kind)) return false;
  if (!isHighVramGpu()) return false;
  if (kind === 'image') {
    const imgModel = String(opts.model || '').trim().toLowerCase();
    if (imgModel && imgModel !== 'moss-image-bf16' && imgModel !== 'auto') return false;
    const novelTask = tasks.find((t) => t.kind === 'novel');
    if (novelTask) {
      return isLightNovelModelName(novelTask.model || state.activeModel || state.vramStatus?.novelModel);
    }
    return false;
  }
  if (kind === 'novel') {
    if (!isLightNovelModelName(opts.model || state.activeModel || state.vramStatus?.novelModel)) return false;
    const imgTask = tasks.find((t) => t.kind === 'image');
    if (imgTask) {
      const m = String(imgTask.model || '').trim().toLowerCase();
      return !m || m === 'moss-image-bf16' || m === 'auto';
    }
    return false;
  }
  return false;
}

export function acquireGpuTask(kind, label, opts = {}) {
  if (!canRunTaskConcurrently(kind, opts)) {
    const blocker = state.activeTasks[0] || state.activeTask;
    throw new Error(
      `当前显卡正在执行【${blocker?.label || '其他任务'}】，该组合不能同时并发运行（防爆显存），请等当前任务完成后再试。`
    );
  }
  const taskToken = {
    kind,
    label,
    model: String(opts.model || (kind === 'novel' ? state.activeModel : '') || '').trim(),
    startedAt: Date.now(),
  };
  state.activeTasks.push(taskToken);
  state.activeTask = state.activeTasks[0] || null;
  return () => {
    const idx = state.activeTasks.indexOf(taskToken);
    if (idx >= 0) state.activeTasks.splice(idx, 1);
    state.activeTask = state.activeTasks[0] || null;
  };
}

// 在云端执行一小段 Python（base64 传输，免转义），连接偶发中断时自动重试
async function execRemoteSnippet(sess, pyCode, { timeoutSec = 40, retries = 2 } = {}) {
  const b64 = Buffer.from(pyCode, 'utf-8').toString('base64');
  let last = null;
  for (let i = 0; i <= retries; i += 1) {
    last = await runWslCommand(
      `echo ${b64} | base64 -d | colab exec -s ${shQuote(sess)} --timeout ${timeoutSec} 2>&1`,
      { timeoutMs: (timeoutSec + 15) * 1000 }
    );
    const text = `${last.stdout}\n${last.stderr}`;
    if (last.code === 0 && !/Connection was lost/i.test(text)) return { ok: true, text };
    if (i < retries) await new Promise((r) => setTimeout(r, 3000));
  }
  return { ok: false, text: `${last?.stdout || ''}\n${last?.stderr || ''}` };
}

/**
 * 远程启动脚本（防断连版）：
 * 旧做法是 `colab exec -f 脚本` 一直挂着长连接，安装依赖/下载模型要好几分钟，
 * 期间连接一断（Connection was lost）本地就永远卡在「切换中」。
 * 新做法：上传脚本 → 用短命令在云端后台启动 → 每 5 秒用短命令查询日志与是否就绪。
 */
async function runRemotePythonScript(
  sess,
  scriptWinPath,
  envVars = {},
  { onLog = appendLog, maxWaitMs = 60 * 60 * 1000, onStage = null, isAborted = null } = {}
) {
  remoteBootBusy = true;
  try {
    if (typeof isAborted === 'function' && isAborted()) {
      return { code: -2, aborted: true };
    }
    const base = path.basename(scriptWinPath);
    const remoteScript = `/content/ns_${base}`;
    const remoteLog = `/content/ns_${base}.log`;

    let upRes = null;
    for (let i = 0; i < 3; i += 1) {
      if (typeof isAborted === 'function' && isAborted()) {
        return { code: -2, aborted: true };
      }
      upRes = await runWslCommand(
        `colab upload -s ${shQuote(sess)} ${shQuote(toWslPath(scriptWinPath))} ${remoteScript} 2>&1`,
        { timeoutMs: 90000 }
      );
      if (upRes.code === 0) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (!upRes || upRes.code !== 0) {
      return { code: -1, error: `上传启动脚本失败：${(upRes?.stdout || '').trim().slice(-200)}` };
    }
    if (typeof isAborted === 'function' && isAborted()) {
      return { code: -2, aborted: true };
    }

    const launchPy = [
      'import subprocess, os, sys, json',
      `env = dict(os.environ); env.update(json.loads(${JSON.stringify(JSON.stringify(Object.fromEntries(Object.entries(envVars).map(([k, v]) => [k, String(v ?? '')]))))}))`,
      "env['PYTHONUNBUFFERED'] = '1'",
      `subprocess.run(['pkill', '-f', ${JSON.stringify(remoteScript)}], check=False)`,
      `log = open(${JSON.stringify(remoteLog)}, 'w')`,
      `p = subprocess.Popen([sys.executable, ${JSON.stringify(remoteScript)}], stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True, env=env, cwd='/content')`,
      "print('NS_LAUNCHED::%d' % p.pid)",
    ].join('\n');
    const launched = await execRemoteSnippet(sess, launchPy, { timeoutSec: 40, retries: 3 });
    const pidMatch = launched.text.match(/NS_LAUNCHED::(\d+)/);
    if (!pidMatch) {
      return { code: -1, error: `云端后台启动失败：${launched.text.trim().slice(-300)}` };
    }
    const pid = Number(pidMatch[1]);

    let offset = 0;
    let readyNovelInfo = null;
    let readyMediaInfo = null;
    let pendingBinBackup = null;
    let failStreak = 0;
    const startedAt = Date.now();
    const handleLine = (raw) => {
      const line = raw.replace(/\r/g, '').trim();
      if (!line) return;
      if (line.startsWith('NOVEL_STUDIO_READY::')) {
        try {
          readyNovelInfo = JSON.parse(line.slice('NOVEL_STUDIO_READY::'.length));
        } catch {}
        return;
      }
      if (line.startsWith('NOVEL_MEDIA_READY::')) {
        try {
          readyMediaInfo = JSON.parse(line.slice('NOVEL_MEDIA_READY::'.length));
        } catch {}
        return;
      }
      if (line.startsWith('NOVEL_STUDIO_BIN_READY::')) {
        try {
          pendingBinBackup = JSON.parse(line.slice('NOVEL_STUDIO_BIN_READY::'.length));
        } catch {}
        return;
      }
      onLog(line);
      if (typeof onStage === 'function') onStage(line);
    };

    let pollRound = 0;
    while (Date.now() - startedAt < maxWaitMs) {
      const waitTicks = pollRound === 0 ? 1 : 2;
      pollRound += 1;
      for (let s = 0; s < waitTicks; s += 1) {
        if (typeof isAborted === 'function' && isAborted()) {
          return { code: -2, aborted: true, readyNovelInfo, readyMediaInfo, pendingBinBackup };
        }
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (typeof isAborted === 'function' && isAborted()) {
        return { code: -2, aborted: true, readyNovelInfo, readyMediaInfo, pendingBinBackup };
      }

      const pollPy = [
        'import os',
        `P = ${pid}; off = ${offset}`,
        'try:',
        `    d = open(${JSON.stringify(remoteLog)}, 'rb').read()`,
        'except Exception:',
        "    d = b''",
        "cut = d.rfind(b'\\n') + 1",
        'alive = True',
        'try:',
        "    st = open('/proc/%d/stat' % P).read().rsplit(')', 1)[1].split()[0]",
        "    if st == 'Z':",
        '        alive = False',
        '        try: os.waitpid(P, os.WNOHANG)',
        '        except Exception: pass',
        'except Exception:',
        '    alive = False',
        'if not alive: cut = len(d)',
        "print('NS_POLL::%d::%s' % (max(cut, off), alive))",
        "print(d[off:cut].decode('utf-8', 'replace'))",
      ].join('\n');
      const polled = await execRemoteSnippet(sess, pollPy, { timeoutSec: 30, retries: 0 });
      const m = polled.text.match(/NS_POLL::(\d+)::(True|False)/);
      if (!m) {
        failStreak += 1;
        if (failStreak === 3) {
          onLog('⚠️ 与云端通信短暂波动，正在自动重连查询模型加载进度（不会丢掉已抢到的显卡）...');
        }
        if (failStreak >= 36) {
          return { code: -1, error: '与云端失联超过 3 分钟，请检查 Colab 会话是否还在', readyNovelInfo, readyMediaInfo, pendingBinBackup };
        }
        continue;
      }
      failStreak = 0;
      offset = Number(m[1]);
      const after = polled.text.slice(polled.text.indexOf(m[0]) + m[0].length);
      for (const ln of after.split('\n')) handleLine(ln);
      if (readyNovelInfo || readyMediaInfo) {
        return { code: 0, readyNovelInfo, readyMediaInfo, pendingBinBackup };
      }
      if (m[2] === 'False') {
        return { code: 1, readyNovelInfo, readyMediaInfo, pendingBinBackup };
      }
    }
    return { code: -1, error: '云端启动超时（超过 60 分钟）', readyNovelInfo, readyMediaInfo, pendingBinBackup };
  } finally {
    remoteBootBusy = false;
  }
}

async function checkLocalHealth(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}

async function fetchLocalHealthJson(port, timeoutMs = 2000) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return await r.json().catch(() => null);
  } catch {
    return null;
  }
}

export async function ensureGpuMode(
  targetMode,
  {
    onNovelReady,
    preferredModel = '',
    preferredCtxSize = 0,
    forceReloadNovel = false,
    mediaKind = 'image',
    mediaModel = '',
  } = {}
) {
  if (state.status !== 'running' && state.status !== 'starting') {
    if (state.status === 'error' && (state.hasActiveSessions || activeSessionName)) {
      appendLog('🔄 检测到云端处于报错态但会话可能仍在运行，正在尝试自动无损重连...');
      try {
        await attachExistingSession({
          sessionName: activeSessionName,
          apiKey: state.activeApiKey || '',
          onReady: onNovelReady,
        });
      } catch (reErr) {
        appendLog(`⚠️ 自动重连未成功：${reErr?.message || reErr}`);
      }
    }
    if (state.status !== 'running' && state.status !== 'starting') {
      throw new Error(
        '云端全能显卡未开机，请先点击顶部「☁️ 云端显卡」连接一张显卡（小说 / 生图 / 视频 / 音乐共用）'
      );
    }
  }
  const sess = activeSessionName || SESSION_NAME;
  const myRunToken = startRunToken;

  if (targetMode === 'media') {
    const mediaHd = await fetchLocalHealthJson(18081, 2000);
    const versionMatches = Boolean(mediaHd && mediaHd.serverVersion === EXPECTED_MEDIA_SERVER_VERSION);
    const normMediaModel = String(mediaModel || '').trim().toLowerCase();
    const isMossImage = mediaKind === 'image' && (!normMediaModel || normMediaModel === 'moss-image-bf16' || normMediaModel === 'auto');
    const isMiniMaxVideo = mediaKind === 'video' && normMediaModel === 'minimax-h3-video';
    const wantCoexist = isHighVramGpu() && isLightNovelModelName(state.activeModel || state.vramStatus?.novelModel) && (isMossImage || isMiniMaxVideo);
    if ((state.gpuMode === 'media' || (state.gpuMode === 'coexist' && isMossImage)) && mediaHd && !mediaHd.parkedInRam && versionMatches) {
      return { ok: true, mode: state.gpuMode };
    }
    const prevMode = state.gpuMode;
    state.gpuMode = 'switching';

    // ===== 极速热唤醒 / 双常驻通道：优先保留轻量化 30B 写作模型实现 0 秒切换 + 边写边画 =====
    if (mediaHd && mediaHd.hotSwitchSupported && versionMatches) {
      appendLog(wantCoexist ? '⚡ 正在开启 30B + 媒体模型双常驻/热配合模式（不杀写作进程、不清内存热缓存）...' : '⚡ 正在通过内存热停泊通道秒切至生图模式（免杀进程 / 免读硬盘 / 免重融 LoRA）...');
      setActiveTaskStage(wantCoexist ? '保留写作模型并准备媒体引擎' : '从系统内存极速热唤醒生图模型');
      try {
        const swRes = await fetch('http://127.0.0.1:18081/switch-to-media', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ keepLightNovel: wantCoexist, mediaKind, mediaModel: normMediaModel }),
          signal: AbortSignal.timeout(180000),
        });
        const swData = await swRes.json().catch(() => ({}));
        if (swRes.ok && swData.ok) {
          state.gpuMode = swData.novelKept ? 'coexist' : 'media';
          appendLog(
            swData.novelKept
              ? `✅ 已进入双常驻共存模式（${swData.elapsedSec}s）：30B 写作模型继续留在显存，无需切换！`
              : `✅ 已秒切至生图模式（${swData.resumed ? `已从 176GB 系统内存热推回显存，仅耗时 ${swData.elapsedSec}s` : `显存已腾空就绪，耗时 ${swData.elapsedSec}s`}）！`
          );
          return { ok: true, mode: state.gpuMode, coexist: Boolean(swData.novelKept), hotSwitched: true };
        }
      } catch (hotErr) {
        appendLog(`⚠️ 热唤醒通道未响应（${hotErr.message}），自动回退常规启动...`);
      }
    }

    appendLog(
      prevMode === 'none'
        ? '🚀 正在按需首次启动云端媒体生图引擎（未占用小说模型显存）...'
        : '🔄 正在自动释放小说模型显存并切换至媒体生成模式（生图 / 视频 / 音乐共用当前显卡）...'
    );
    try {
      if (prevMode !== 'none') {
        await execRemoteSnippet(
          sess,
          "import subprocess, time, socket\nsubprocess.run('pkill -f /content/llama_bin/llama-server || true', shell=True)\nfor i in range(12):\n    with socket.socket() as s:\n        if s.connect_ex(('127.0.0.1', 18080)) != 0: break\n    if i == 5: subprocess.run('pkill -9 -f /content/llama_bin/llama-server || true', shell=True)\n    time.sleep(0.3)",
          { timeoutSec: 25, retries: 2 }
        );
      }
      await fs.access(REMOTE_MEDIA_BOOT_WIN);
      setActiveTaskStage('切换显卡到媒体模式');
      const bootRes = await runRemotePythonScript(sess, REMOTE_MEDIA_BOOT_WIN, {}, {
        isAborted: () => myRunToken !== startRunToken || state.status === 'stopping' || state.status === 'idle',
        onStage: (line) => {
          const s = stageFromBootLine(line);
          if (s) setActiveTaskStage(s, line.slice(0, 120));
        },
      });
      const postUpgradeHd = await fetchLocalHealthJson(18081, 2000);
      const postUpgradeReady = Boolean(postUpgradeHd && postUpgradeHd.serverVersion === EXPECTED_MEDIA_SERVER_VERSION);
      if (bootRes.aborted || (!bootRes.readyMediaInfo && !postUpgradeReady)) {
        throw new Error(`切换媒体生成模式失败${bootRes.error ? `：${bootRes.error}` : ` (exit ${bootRes.code})`}`);
      }
      if (!(await checkLocalHealth(18081))) {
        await openResilientSshTunnel({
          sessionName: sess,
          localPort: 18081,
          remotePort: 18081,
          extraForwards: [{ localPort: 18080, remotePort: 18080 }],
          healthPath: '/health',
          isShouldStayAlive: () => state.status === 'starting' || state.status === 'running',
          getChild: () => activeTunnelProc,
          setChild: (c) => {
            activeTunnelProc = c;
          },
          onLog: appendLog,
        });
      }
      state.gpuMode = 'media';
      appendLog('✅ 已切换至开源媒体模式（完整显存已释放给生图 / 视频 / 音乐）！');
      return { ok: true, mode: 'media' };
    } catch (err) {
      state.gpuMode = 'none';
      throw err;
    }
  }

  if (targetMode === 'novel') {
    const targetPresetInit =
      preferredModel ||
      (state.modelPreset && state.modelPreset !== 'auto' ? state.modelPreset : '') ||
      state.activeModel ||
      'auto';
    const targetCustomInit = state.customModel || '';
    const requestedBootKey = buildNovelBootKey(targetPresetInit, targetCustomInit);

    if (inFlightNovelBoot) {
      appendLog(`⏳ 已有小说模型载入任务正在进行（${inFlightNovelBoot.modelKey}），当前请求将直接复用本次载入，避免重复拉起互杀...`);
      try {
        await inFlightNovelBoot.promise;
      } catch {}
      const postMismatch = Boolean(
        preferredModel &&
          preferredModel !== 'auto' &&
          state.activeModel &&
          preferredModel !== state.activeModel
      );
      if (!forceReloadNovel && !postMismatch && state.status === 'running' && state.gpuMode === 'novel' && (await checkLocalHealth(18080))) {
        return { ok: true, mode: 'novel' };
      }
    }

    const wantModelMismatch = Boolean(
      preferredModel &&
        preferredModel !== 'auto' &&
        state.activeModel &&
        preferredModel !== state.activeModel
    );
    if (!forceReloadNovel && !wantModelMismatch && (state.gpuMode === 'novel' || state.gpuMode === 'coexist') && (await checkLocalHealth(18080))) {
      return { ok: true, mode: state.gpuMode };
    }
    const prevMode = state.gpuMode;
    state.gpuMode = 'switching';
    state.lastError = '';
    const targetPreset = targetPresetInit;
    const targetCtx = Number(preferredCtxSize) || Number(state.ctxSize) || 0;
    const targetCustom = targetCustomInit;
    const targetKey = sanitizeColabApiKey(state.activeApiKey);
    appendLog(
      prevMode === 'none'
        ? `🚀 正在按需首次加载小说写作模型（${targetCustom || targetPreset}）...`
        : `⚡ 正在将生图模型热停泊至系统内存并切回小说写作模式（${targetCustom || targetPreset}）...`
    );
    const bootPromise = (async () => {
    try {
      let alreadyParkedViaDaemon = false;
      const mediaHd = await fetchLocalHealthJson(18081, 2000);

      // ===== 方案 B 极速热停泊 + 秒启写作模型通道（全程走已有 SSH 隧道，0 次 colab exec 握手！） =====
      if (mediaHd && mediaHd.hotSwitchSupported) {
        setActiveTaskStage('热停泊生图模型至内存并切回写作模型（命中内存缓存约15~30秒；首次或缓存被挤出需3~5分钟）');
        try {
          const bootScriptCode = await fs.readFile(REMOTE_BOOT_WIN, 'utf-8');
          const fastRes = await postLocalJsonNoUndiciLimit(
            18081,
            '/switch-to-novel',
            {
              bootScript: bootScriptCode,
              preset: targetPreset,
              ctxSize: targetCtx,
              apiKey: targetKey,
              customModel: targetCustom,
            },
            540000
          );
          const fastData = fastRes.data || {};
          if (fastData && (fastData.parkedInRam || fastData.needFullBoot || fastData.ok)) {
            alreadyParkedViaDaemon = true;
          }
          if (fastRes.ok && fastData.ok && fastData.readyNovelInfo) {
            const info = fastData.readyNovelInfo;
            if (!(await checkLocalHealth(18080))) {
              await openResilientSshTunnel({
                sessionName: sess,
                localPort: 18080,
                remotePort: 18080,
                extraForwards: [{ localPort: 18081, remotePort: 18081 }],
                healthPath: '/health',
                isShouldStayAlive: () => state.status !== 'stopping' && state.status !== 'idle',
                getChild: () => activeTunnelProc,
                setChild: (c) => {
                  activeTunnelProc = c;
                },
                onLog: appendLog,
              });
            }
            state.status = 'running';
            state.gpuMode = fastData.coexist ? 'coexist' : 'novel';
            state.lastError = '';
            state.activeEndpoint = info.baseUrl;
            state.activeModel = info.model;
            state.activeApiKey = info.apiKey;
            state.activeGpuInfo = `${info.gpu} (${info.vramGb} GB)`;
            if (typeof onNovelReady === 'function') {
              await onNovelReady(info);
            }
            appendLog(
              `✅ 小说写作模型已热切就绪（${info.model} | 耗时 ${fastData.elapsedSec}s${
                fastData.parkedInRam
                  ? ' | 生图引擎已停泊在 176GB 内存中待命'
                  : fastData.unloadedForLargeLlm
                    ? ' | 已自动释放生图内存保 177B 系统缓存，来回切换更快更稳'
                    : ''
              }）！`
            );
            return { ok: true, mode: 'novel', info, hotSwitched: true };
          }
        } catch (fastErr) {
          appendLog(`ℹ️ 快速通道回退常规流式启动（${fastErr.message}）...`);
        }
      }

      if (prevMode !== 'none' && !alreadyParkedViaDaemon) {
        // 先检查是否快速通道其实已在后台拉起 llama-server；若未起，再清理残留快启脚本并尝试热停泊
        if (await checkLocalHealth(18080)) {
          state.status = 'running';
          state.gpuMode = 'novel';
          state.lastError = '';
          appendLog('✅ 检测到写作模型端口 18080 已就绪，直接复用无需重复冷启！');
          return { ok: true, mode: 'novel' };
        }
        await execRemoteSnippet(
          sess,
          "import subprocess, time, socket, urllib.request\nsubprocess.run(['pkill', '-9', '-f', '[n]s_fast_novel_boot.py'], check=False)\nparked=False\ntry:\n    req=urllib.request.Request('http://127.0.0.1:18081/offload',data=b'{}',headers={'Content-Type':'application/json'},method='POST')\n    with urllib.request.urlopen(req,timeout=30) as r: parked=(r.status==200)\nexcept Exception: parked=False\nif not parked:\n    subprocess.run(['pkill', '-f', '/content/[n]ovel_media_server.py'], check=False)\n    for i in range(12):\n        with socket.socket() as s:\n            if s.connect_ex(('127.0.0.1', 18081)) != 0: break\n        if i == 5: subprocess.run(['pkill', '-9', '-f', '/content/[n]ovel_media_server.py'], check=False)\n        time.sleep(0.3)",
          { timeoutSec: 35, retries: 1 }
        );
      }
      await fs.access(REMOTE_BOOT_WIN);
      await ensurePrebuiltLlamaUploaded(sess);
      setActiveTaskStage(prevMode === 'none' ? '首次加载小说写作模型' : '切回小说写作模式');
      const bootRes = await runRemotePythonScript(
        sess,
        REMOTE_BOOT_WIN,
        {
          NOVEL_PRESET: targetPreset,
          NOVEL_CTX: targetCtx,
          NOVEL_KEY: targetKey,
          NOVEL_CUSTOM: targetCustom,
        },
        {
          isAborted: () => myRunToken !== startRunToken || state.status === 'stopping' || state.status === 'idle',
          onStage: (line) => {
            const s = stageFromBootLine(line);
            if (s) setActiveTaskStage(s, line.slice(0, 120));
          },
        }
      );
      if (!bootRes.readyNovelInfo) {
        throw new Error(`加载小说写作模型失败${bootRes.error ? `：${bootRes.error}` : ` (exit ${bootRes.code})`}`);
      }
      if (!(await checkLocalHealth(18080))) {
        await openResilientSshTunnel({
          sessionName: sess,
          localPort: 18080,
          remotePort: 18080,
          extraForwards: [{ localPort: 18081, remotePort: 18081 }],
          healthPath: '/health',
          isShouldStayAlive: () => state.status !== 'stopping' && state.status !== 'idle',
          getChild: () => activeTunnelProc,
          setChild: (c) => {
            activeTunnelProc = c;
          },
          onLog: appendLog,
        });
      }
      const info = bootRes.readyNovelInfo;
      state.status = 'running';
      state.gpuMode = 'novel';
      state.lastError = '';
      state.activeEndpoint = info.baseUrl;
      state.activeModel = info.model;
      state.activeApiKey = info.apiKey;
      state.activeGpuInfo = `${info.gpu} (${info.vramGb} GB)`;
      if (typeof onNovelReady === 'function') {
        await onNovelReady(info);
      }
      appendLog(`✅ 小说写作模型已就绪（${info.model}）！`);
      if (bootRes.pendingBinBackup?.remotePath && bootRes.pendingBinBackup?.arch) {
        const pendingBinBackup = bootRes.pendingBinBackup;
        void (async () => {
          try {
            await fs.mkdir(BIN_CACHE_DIR, { recursive: true });
            const localDest = path.join(BIN_CACHE_DIR, `llama-server-sm${pendingBinBackup.arch}.tar.gz`);
            const dlRes = await runWslCommand(
              `colab download -s ${shQuote(sess)} ${shQuote(pendingBinBackup.remotePath)} ${shQuote(toWslPath(localDest))} 2>&1`,
              { timeoutMs: 120000 }
            );
            if (dlRes.code === 0) {
              appendLog(`✅ 加速引擎已永久备份到 D 盘：${localDest}（下次开机将自动跳过编译！）`);
            }
          } catch {}
        })();
      }
      return { ok: true, mode: 'novel', info };
    } catch (err) {
      state.gpuMode = 'none';
      throw err;
    }
    })();

    inFlightNovelBoot = { modelKey: requestedBootKey, promise: bootPromise };
    try {
      return await bootPromise;
    } finally {
      if (inFlightNovelBoot?.promise === bootPromise) {
        inFlightNovelBoot = null;
      }
    }
  }

  return { ok: true, mode: state.gpuMode };
}

export async function attachExistingSession({
  sessionName = '',
  apiKey = '',
  onReady,
} = {}) {
  const sessRes = await runWslCommand('colab sessions 2>&1', { timeoutMs: 20000 });
  const entries = parseSessionEntries(`${sessRes.stdout}\n${sessRes.stderr}`);
  const picked = sessionName
    ? entries.find((e) => e.name === sessionName)
    : entries.find((e) => /^novel-studio(?:-r\d+)?$/.test(e.name));
  if (!picked) {
    throw new Error('未找到活跃的 novel-studio 云端会话');
  }

  activeSessionName = picked.name;
  state.sessionName = activeSessionName;
  state.authenticated = true;
  state.hasActiveSessions = true;
  state.sessionsRaw = entries.map((e) => e.raw);

  const probeRes = await runWslCommand(
    `echo "import subprocess, os, urllib.request\ngpu=subprocess.check_output(['nvidia-smi','--query-gpu=name,memory.total','--format=csv,noheader,nounits'],text=True).strip().splitlines()[0]\ndrv=os.path.isdir('/content/drive/MyDrive')\ntry: h80=urllib.request.urlopen('http://127.0.0.1:18080/health',timeout=2).status==200\nexcept Exception: h80=False\ntry: h81=urllib.request.urlopen('http://127.0.0.1:18081/health',timeout=2).status==200\nexcept Exception: h81=False\nprint(f'ATTACH_INFO::{gpu}||{drv}||{h80}||{h81}')" | colab exec -s ${shQuote(activeSessionName)} --timeout 30 2>&1`,
    { timeoutMs: 35000 }
  );
  const m = `${probeRes.stdout}\n${probeRes.stderr}`.match(
    /ATTACH_INFO::([^,\r\n]+),\s*([\d.]+)\|\|(True|False)\|\|(True|False)\|\|(True|False)/
  );
  const gpuName = m ? m[1].trim() : 'GPU';
  const vramGb = m ? Number((Number(m[2]) / 1024).toFixed(1)) : 0;
  const drvOk = m ? m[3] === 'True' : false;
  const h80 = m ? m[4] === 'True' : false;
  const h81 = m ? m[5] === 'True' : false;

  const gpuShortMatch = gpuName.match(/\b(A100|H100|L4|T4|G4)\b/i) || String(picked.raw || '').match(/Hardware:\s*(A100|H100|L4|T4|G4|CPU)\b/i);
  if (gpuShortMatch) state.gpu = gpuShortMatch[1].toUpperCase();
  state.driveMounted = drvOk;
  state.activeGpuInfo = vramGb > 0 ? `${gpuName} (${vramGb} GB)` : gpuName;

  state.status = 'starting';
  if (h80 || h81) {
    const primaryPort = h80 ? 18080 : 18081;
    const extraPort = h80 ? 18081 : 18080;
    await openResilientSshTunnel({
      sessionName: activeSessionName,
      localPort: primaryPort,
      remotePort: primaryPort,
      extraForwards: [{ localPort: extraPort, remotePort: extraPort }],
      healthPath: '/health',
      isShouldStayAlive: () => state.status === 'starting' || state.status === 'running',
      getChild: () => activeTunnelProc,
      setChild: (c) => {
        activeTunnelProc = c;
      },
      onLog: appendLog,
    });
  }

  let detectedModel = '';
  if (h80) {
    state.gpuMode = 'novel';
    try {
      const mRes = await fetch('http://127.0.0.1:18080/v1/models', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(4000),
      });
      if (mRes.ok) {
        const md = await mRes.json();
        detectedModel = md?.data?.[0]?.id || '';
      }
    } catch {}
  } else if (h81) {
    state.gpuMode = 'media';
  } else {
    state.gpuMode = 'none';
  }

  state.activeEndpoint = 'http://127.0.0.1:18080/v1';
  state.activeApiKey = sanitizeColabApiKey(apiKey);
  if (detectedModel) state.activeModel = detectedModel;
  state.status = 'running';
  state.lastError = '';
  startKeepAliveHeartbeat();
  appendLog(
    `♻️ 已重连至云端全能显卡 ${state.activeGpuInfo}（会话：${activeSessionName} | 模式：${state.gpuMode}${detectedModel ? ` | 模型：${detectedModel}` : ''}）`
  );

  if (detectedModel && typeof onReady === 'function') {
    await onReady({
      baseUrl: state.activeEndpoint,
      apiKey,
      model: detectedModel,
      gpu: gpuName,
      vramGb,
    });
  }

  return getStatus();
}

export async function switchModel({
  modelPreset = 'auto',
  ctxSize = 0,
  apiKey = '',
  customModel = '',
  forceLoad = false,
  onReady,
} = {}) {
  const reqKey = buildNovelBootKey(modelPreset, customModel);
  if (state.status === 'error' && (state.hasActiveSessions || activeSessionName)) {
    appendLog('🔄 检测到云端处于报错态，正在尝试自动无损重连现有会话...');
    try {
      await attachExistingSession({
        sessionName: activeSessionName,
        apiKey: apiKey || state.activeApiKey || '',
        onReady,
      });
    } catch {}
    if (
      state.status === 'running' &&
      state.gpuMode === 'novel' &&
      !forceLoad &&
      reqKey === buildNovelBootKey(state.activeModel, state.customModel)
    ) {
      return getStatus();
    }
  }
  if (state.status !== 'running') {
    throw new Error('云端显卡未在运行中，请先开机后再热切换模型');
  }
  if (state.activeTask) {
    throw new Error(`当前显卡正在执行【${state.activeTask.label}】，请等当前任务完成后再切换模型`);
  }
  if (inFlightNovelBoot) {
    if (inFlightNovelBoot.modelKey === reqKey) {
      appendLog(`⏳ 目标模型 ${reqKey} 正在载入中，直接复用当前载入进度...`);
      return getStatus();
    }
    throw new Error('云端正在载入模型中，请等当前载入完成或点击停止后再切换');
  }
  if (activeBootProc || remoteBootBusy) {
    throw new Error('云端显卡正在切换或启动模型中，请稍候...');
  }

  await fs.access(REMOTE_BOOT_WIN);

  // If GPU is currently in standby ('none') or 'media' and not forceLoad, just record the selected novel model
  if (state.gpuMode !== 'novel' && !forceLoad) {
    state.modelPreset = modelPreset || 'auto';
    state.activeModel = customModel || modelPreset || 'auto';
    state.ctxSize = Number(ctxSize) || 0;
    state.customModel = customModel || '';
    state.activeApiKey = sanitizeColabApiKey(apiKey || state.activeApiKey);
    appendLog(`📌 已选定小说写作模型：${state.activeModel}（当前未加载显存，点击生成小说时再按需启动）`);
    if (typeof onReady === 'function') {
      await onReady({
        baseUrl: state.activeEndpoint || 'http://127.0.0.1:18080/v1',
        apiKey: state.activeApiKey,
        model: state.activeModel,
        gpu: state.activeGpuInfo || state.gpu,
        vramGb: 0,
      });
    }
    return getStatus();
  }

  const runToken = ++startRunToken;
  state.modelPreset = modelPreset;
  state.ctxSize = Number(ctxSize) || 0;
  state.customModel = customModel || '';
  state.activeApiKey = sanitizeColabApiKey(apiKey || state.activeApiKey);
  state.lastError = '';

  // 若 18081 热停泊守护进程已在线，优先走零杀进程极速热切通道（保留内存中的生图模型！）
  const mediaHd = await fetchLocalHealthJson(18081, 1800);
  if (mediaHd && mediaHd.hotSwitchSupported) {
    const releaseSwitchTask = acquireGpuTask('novel', `热切换小说模型 · ${String(customModel || modelPreset).slice(0, 24)}`);
    state.gpuMode = 'switching';
    appendLog(
      `⚡ 正在当前显卡 (${state.activeGpuInfo || state.gpu}) 上执行内存热停泊极速切换：${customModel || modelPreset}...`
    );
    void (async () => {
      try {
        await ensureGpuMode('novel', {
          onNovelReady: onReady,
          preferredModel: modelPreset,
          preferredCtxSize: ctxSize,
          forceReloadNovel: true,
        });
        if (runToken === startRunToken) {
          state.status = 'running';
        }
      } catch (err) {
        if (runToken === startRunToken) {
          state.status = 'running';
          state.gpuMode = 'none';
          state.lastError = err.message || '切换写作模型失败';
          appendLog(`❌ 热切换写作模型失败：${state.lastError}`);
        }
      } finally {
        releaseSwitchTask();
      }
    })();
    return getStatus();
  }

  state.status = 'starting';
  state.gpuMode = 'switching';
  appendLog(
    `🔄 正在当前显卡 (${state.activeGpuInfo || state.gpu}) 上热切换模型：${customModel || modelPreset}（不重启显卡、保留 20T 网盘）...`
  );

  await runWslCommand(
    `echo "import subprocess, urllib.request\nparked=False\ntry:\n    req=urllib.request.Request('http://127.0.0.1:18081/offload',data=b'{}',headers={'Content-Type':'application/json'},method='POST')\n    with urllib.request.urlopen(req,timeout=30) as r: parked=(r.status==200)\nexcept Exception: parked=False\nif not parked: subprocess.run('pkill -9 -f /content/novel_media_server.py || true', shell=True)" | colab exec -s ${shQuote(activeSessionName || SESSION_NAME)} --timeout 35 >/dev/null 2>&1 || true`,
    { timeoutMs: 40000 }
  ).catch(() => {});

  const bootP = runBootScriptOnSession({
    modelPreset,
    ctxSize,
    apiKey,
    customModel,
    runToken,
    reuseHealthyTunnel: true,
    isSwitch: true,
    onReady,
  });
  inFlightNovelBoot = { modelKey: reqKey, promise: bootP };
  bootP.finally(() => {
    if (inFlightNovelBoot?.promise === bootP) {
      inFlightNovelBoot = null;
    }
  });

  return getStatus();
}

export async function cancelModelLoading() {
  startRunToken += 1;
  inFlightNovelBoot = null;
  if (activeBootProc) {
    try {
      activeBootProc.kill();
    } catch {}
    activeBootProc = null;
  }
  remoteBootBusy = false;
  state.activeTasks = [];
  state.activeTask = null;
  state.lastError = '';
  if (state.status === 'starting' || state.gpuMode === 'switching') {
    state.status = activeSessionName ? 'running' : 'idle';
    state.gpuMode = 'none';
  }
  appendLog('🛑 用户已手动终止云端模型载入（已保留云端显卡会话，可随时重新选择模型载入）');

  if (activeSessionName) {
    const sess = activeSessionName;
    void runWslCommand(
      `echo "import subprocess; [subprocess.run(['pkill', '-9', '-f', p], check=False) for p in ('[n]s_remote_boot.py', '[n]s_remote_media_boot.py', '[l]lama-server', '[n]ovel_media_server.py')]" | colab exec -s ${shQuote(sess)} --timeout 15 >/dev/null 2>&1 || true`,
      { timeoutMs: 20000 }
    ).catch(() => {});
  }
  return getStatus();
}

export function confirmColabDriveAuth() {
  confirmSessionDriveAuth(activeSessionName || SESSION_NAME);
  state.driveAuthUrl = '';
  return getStatus();
}

export function skipColabDriveMount() {
  skipSessionDriveMount(activeSessionName || SESSION_NAME);
  state.driveAuthUrl = '';
  return getStatus();
}

export async function stopRuntime({ stopAll = false } = {}) {
  startRunToken += 1;
  inFlightNovelBoot = null;
  state.status = 'stopping';
  stopKeepAliveHeartbeat();
  skipSessionDriveMount(activeSessionName || SESSION_NAME);
  if (activeSessionName && activeSessionName !== SESSION_NAME) {
    skipSessionDriveMount(SESSION_NAME);
  }
  state.driveAuthUrl = '';
  state.driveMounted = false;
  appendLog('正在向 Google Colab 发送关机销毁指令...');

  for (const p of activeProvisionProcs) {
    try {
      p.kill();
    } catch {}
  }
  activeProvisionProcs.clear();
  if (activeBootProc) {
    try {
      activeBootProc.kill();
    } catch {}
    activeBootProc = null;
  }
  if (activeLoginProc) {
    try {
      activeLoginProc.kill();
    } catch {}
    activeLoginProc = null;
  }
  if (activeTunnelProc) {
    try {
      activeTunnelProc.kill();
    } catch {}
    activeTunnelProc = null;
  }
  await runWslCommand(
    `pkill -f ${shQuote(`[c]olab new -s ${SESSION_NAME}`)} || true; pkill -f '[1]8080:127.0.0.1:18080' || true; pkill -f '[1]8081:127.0.0.1:18081' || true`,
    { timeoutMs: 10000 }
  );

  const targetSess = activeSessionName || SESSION_NAME;
  const res = await runWslCommand(
    stopAll ? `colab stop --all 2>&1` : `colab stop -s ${shQuote(targetSess)} 2>&1`,
    { timeoutMs: 30000 }
  );
  for (const ln of `${res.stdout}\n${res.stderr}`.split(/\r?\n/)) {
    if (ln.trim()) appendLog(ln);
  }

  if (!stopAll) {
    await stopMatchingSessions(SESSION_NAME, { onLog: appendLog });
  } else {
    const sessRes = await runWslCommand('colab sessions 2>&1', { timeoutMs: 20000 });
    const orphanLines = parseSessionLines(`${sessRes.stdout}\n${sessRes.stderr}`);
    for (const line of orphanLines) {
      const m = line.match(/^\[[^\]]+\]\s+(\S+)/);
      if (m && m[1]) {
        appendLog(`发现残余会话 ${m[1]}，正在强制销毁...`);
        await runWslCommand(`colab stop -s ${shQuote(m[1])} 2>&1`, { timeoutMs: 20000 });
      }
    }
  }

  activeSessionName = SESSION_NAME;
  uploadedLlamaEngineSession = '';
  state.sessionName = SESSION_NAME;
  state.status = 'idle';
  state.gpuMode = 'none';
  state.activeTasks = [];
  state.activeTask = null;
  state.vramStatus = null;
  state.activeEndpoint = '';
  state.activeModel = '';
  state.activeApiKey = '';
  state.activeGpuInfo = '';
  state.lastError = '';

  await refreshSessions();
  if (!state.hasActiveSessions) {
    appendLog('✅ 云端显卡已彻底关闭（0 个运行中会话），已停止扣除算力单元！');
  } else {
    appendLog('⚠️ 仍有其他会话在运行，请点击「全部停止」或查看下方会话列表。');
  }

  return getStatus();
}

export async function fetchLiveVramStatus() {
  if (state.status !== 'running') {
    state.vramStatus = null;
    return null;
  }
  try {
    const resp = await fetch('http://127.0.0.1:18081/vram-status', {
      signal: AbortSignal.timeout(2000),
    });
    if (!resp.ok) return state.vramStatus;
    const data = await resp.json().catch(() => null);
    if (!data) return state.vramStatus;
    state.vramStatus = data;
    if (data.novelModel) {
      state.activeModel = data.novelModel;
    }
    if (state.gpuMode !== 'switching') {
      if (data.novelLoaded && data.mediaResidentKey) {
        state.gpuMode = 'coexist';
      } else if (data.novelLoaded) {
        state.gpuMode = 'novel';
      } else if (data.mediaResidentKey) {
        state.gpuMode = 'media';
      }
    }
    return data;
  } catch {
    return state.vramStatus;
  }
}

export function getStatus() {
  return {
    cliInstalled: state.cliInstalled,
    authenticated: state.authenticated,
    accountEmail: state.accountEmail,
    usageSummary: state.usageSummary,
    status: state.status,
    sessionName: state.sessionName,
    gpu: state.gpu,
    modelPreset: state.modelPreset,
    authUrl: state.authUrl,
    needsAuthCode: state.needsAuthCode,
    driveAuthUrl: state.driveAuthUrl,
    driveMounted: state.driveMounted,
    activeEndpoint: state.activeEndpoint,
    activeModel: state.activeModel,
    activeApiKey: state.activeApiKey,
    activeGpuInfo: state.activeGpuInfo,
    gpuMode: state.gpuMode,
    activeTask: state.activeTask,
    activeTasks: [...state.activeTasks],
    vramStatus: state.vramStatus,
    sessionsRaw: [...state.sessionsRaw],
    hasActiveSessions: state.hasActiveSessions,
    lastError: state.lastError,
    logs: [...state.logs],
  };
}
