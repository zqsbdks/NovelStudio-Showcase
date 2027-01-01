// 模块 3：后端持久化批量生图队列客户端（跨设备同步、关网页/锁屏不中断）
(function () {
  const queueState = {
    jobs: [],
    runningCount: 0,
    queuedCount: 0,
    liveProgress: null, // { percent, step, totalSteps, text }
    seenDoneIds: new Set(),
    seenErrorIds: new Set(),
    pollTimer: null,
    pollIntervalMs: 0,
    progressTimer: null,
    syncInFlight: false,
    progressInFlight: false,
    visBound: false,
    onUpdate: null,
    onJobDone: null,
    onJobError: null,
  };

  async function reqJson(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function applyServerState(data, notifyEvents = true) {
    if (!data || !Array.isArray(data.jobs)) return;
    const newlyDone = [];
    const newlyErrored = [];
    if (notifyEvents) {
      for (const j of data.jobs) {
        if (j.status === 'done' && !queueState.seenDoneIds.has(j.id)) {
          queueState.seenDoneIds.add(j.id);
          newlyDone.push(j);
        } else if (j.status === 'error' && !queueState.seenErrorIds.has(j.id)) {
          queueState.seenErrorIds.add(j.id);
          newlyErrored.push(j);
        }
      }
    }
    queueState.jobs = data.jobs;
    queueState.runningCount = Number(data.runningCount || 0);
    queueState.queuedCount = Number(data.queuedCount || 0);
    ensurePolling();
    if (typeof queueState.onUpdate === 'function') {
      queueState.onUpdate(queueState);
    }
    if (newlyDone.length > 0 && typeof queueState.onJobDone === 'function') {
      for (const j of newlyDone) {
        try {
          queueState.onJobDone(j);
        } catch {}
      }
    }
    if (newlyErrored.length > 0 && typeof queueState.onJobError === 'function') {
      for (const j of newlyErrored) {
        try {
          queueState.onJobError(j);
        } catch {}
      }
    }
  }

  async function sync(initial = false) {
    if (queueState.syncInFlight && !initial) return null;
    queueState.syncInFlight = true;
    try {
      const data = await reqJson('/api/media/queue');
      if (initial && Array.isArray(data.jobs)) {
        for (const j of data.jobs) {
          if (j.status === 'done') queueState.seenDoneIds.add(j.id);
          else if (j.status === 'error') queueState.seenErrorIds.add(j.id);
        }
      }
      applyServerState(data, !initial);
      return data;
    } catch {
      return null;
    } finally {
      queueState.syncInFlight = false;
    }
  }

  async function enqueue(jobOrJobs) {
    const payload = Array.isArray(jobOrJobs) ? { jobs: jobOrJobs } : { jobs: [jobOrJobs] };
    const data = await reqJson('/api/media/queue/enqueue', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    applyServerState(data, true);
    ensurePolling(true);
    return data;
  }

  async function cancel(jobId) {
    const data = await reqJson('/api/media/queue/cancel', {
      method: 'POST',
      body: JSON.stringify({ jobId }),
    });
    applyServerState(data, false);
    return data;
  }

  async function retry(jobId) {
    queueState.seenDoneIds.delete(jobId);
    queueState.seenErrorIds.delete(jobId);
    const data = await reqJson('/api/media/queue/retry', {
      method: 'POST',
      body: JSON.stringify({ jobId }),
    });
    applyServerState(data, false);
    ensurePolling(true);
    return data;
  }

  async function clearFinished() {
    const data = await reqJson('/api/media/queue/clear', { method: 'POST', body: '{}' });
    if (Array.isArray(data?.jobs)) {
      const liveIds = new Set(data.jobs.map((j) => j.id));
      for (const id of [...queueState.seenDoneIds]) {
        if (!liveIds.has(id)) queueState.seenDoneIds.delete(id);
      }
      for (const id of [...queueState.seenErrorIds]) {
        if (!liveIds.has(id)) queueState.seenErrorIds.delete(id);
      }
    }
    applyServerState(data, false);
    return data;
  }

  function formatLiveProgress(prog) {
    if (!prog) return null;
    const rem = prog.remote;
    const task = prog.task;
    if (rem && typeof rem === 'object') {
      const step = Number(rem.step ?? rem.current_step ?? 0);
      const total = Number(rem.total_steps ?? rem.total ?? rem.steps ?? 0);
      const stage = String(rem.stage || rem.status || rem.message || '').trim();
      if (total > 0 && step >= 0) {
        const pct = Math.max(1, Math.min(99, Math.round((step / total) * 100)));
        return {
          step,
          totalSteps: total,
          percent: pct,
          text: `第 ${step}/${total} 步 (${pct}%)${stage ? ` · ${stage}` : ''}`,
          shortText: `${step}/${total} (${pct}%)`,
        };
      }
      if (typeof rem.percent === 'number' && rem.percent >= 0) {
        const pct = Math.max(1, Math.min(99, Math.round(rem.percent)));
        return {
          step: 0,
          totalSteps: 0,
          percent: pct,
          text: `${stage || '云端渲染中'} (${pct}%)`,
          shortText: `${pct}%`,
        };
      }
      if (stage) {
        return { step: 0, totalSteps: 0, percent: null, text: stage, shortText: '生成中' };
      }
    }
    if (task && task.stageLabel) {
      return {
        step: 0,
        totalSteps: 0,
        percent: null,
        text: `${task.stageLabel}${task.stageDetail ? ` · ${task.stageDetail}` : ''}`,
        shortText: '准备中',
      };
    }
    return null;
  }

  async function pollLiveProgress() {
    if (queueState.progressInFlight) return;
    if (queueState.runningCount <= 0) {
      if (queueState.liveProgress) {
        queueState.liveProgress = null;
        if (typeof queueState.onUpdate === 'function') queueState.onUpdate(queueState);
      }
      return;
    }
    queueState.progressInFlight = true;
    try {
      const prog = await reqJson('/api/progress');
      queueState.liveProgress = formatLiveProgress(prog);
      if (typeof queueState.onUpdate === 'function') queueState.onUpdate(queueState);
    } catch {
    } finally {
      queueState.progressInFlight = false;
    }
  }

  function ensurePolling(forceFast = false) {
    const hasActive = forceFast || queueState.runningCount > 0 || queueState.queuedCount > 0;
    const desiredPollMs = hasActive ? 3000 : 20000;
    if (!queueState.pollTimer || queueState.pollIntervalMs !== desiredPollMs) {
      if (queueState.pollTimer) clearInterval(queueState.pollTimer);
      queueState.pollIntervalMs = desiredPollMs;
      queueState.pollTimer = setInterval(async () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        await sync(false);
      }, desiredPollMs);
    }

    if (queueState.runningCount > 0) {
      if (!queueState.progressTimer) {
        queueState.progressTimer = setInterval(async () => {
          if (typeof document !== 'undefined' && document.hidden) return;
          if (queueState.runningCount > 0) {
            await pollLiveProgress();
          } else {
            clearInterval(queueState.progressTimer);
            queueState.progressTimer = null;
            if (queueState.liveProgress) {
              queueState.liveProgress = null;
              if (typeof queueState.onUpdate === 'function') queueState.onUpdate(queueState);
            }
          }
        }, 1500);
      }
    } else {
      if (queueState.progressTimer) {
        clearInterval(queueState.progressTimer);
        queueState.progressTimer = null;
      }
      if (queueState.liveProgress) {
        queueState.liveProgress = null;
      }
    }

    if (!queueState.visBound && typeof document !== 'undefined') {
      queueState.visBound = true;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          void sync(false);
        }
      });
    }
  }

  function getSnapshot() {
    return {
      jobs: queueState.jobs,
      runningCount: queueState.runningCount,
      queuedCount: queueState.queuedCount,
      liveProgress: queueState.liveProgress,
    };
  }

  function start({ onUpdate, onJobDone, onJobError } = {}) {
    queueState.onUpdate = onUpdate || null;
    queueState.onJobDone = onJobDone || null;
    queueState.onJobError = onJobError || null;
    sync(true).then(() => ensurePolling());
  }

  window.ServerMediaQueue = {
    state: queueState,
    getSnapshot,
    sync,
    enqueue,
    cancel,
    retry,
    clearFinished,
    start,
  };
})();
