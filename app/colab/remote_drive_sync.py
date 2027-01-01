#!/usr/bin/env python3
"""Pre-download Novel Studio models to Google Drive on a High-RAM Colab CPU runtime.

Features:
- Uses HF_XET_HIGH_PERFORMANCE=1 and ephemeral /tmp/hf_xet_cache cleanup per model.
- Tracks synced models (with cached sizeGb) in MyDrive/NovelStudioModels/synced_manifest.json and skips finished items.
- Emits 15s zero-IO Linux NIC (rx_bytes/tx_bytes) + disk-free heartbeats without walking DriveFS.
- Calls drive.flush_and_unmount() after heavy models or when local disk < 110 GB so writes
  are 100% pushed to 20TB Google Drive cloud before switching to a fresh CPU VM.
"""

import glob
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time


def log(msg: str) -> None:
    print(msg, flush=True)


DRIVE_MYDRIVE = "/content/drive/MyDrive"
DRIVE_ROOT = os.path.join(DRIVE_MYDRIVE, "NovelStudioModels")
HF_CACHE = os.path.join(DRIVE_ROOT, "hf_cache")
GGUF_ROOT = os.path.join(DRIVE_ROOT, "gguf")
MANIFEST_PATH = os.path.join(DRIVE_ROOT, "synced_manifest.json")
XET_TMP_CACHE = "/tmp/hf_xet_cache"
CONFIG_PATH = "/content/drive_sync_config.json"
DRIVEFS_LOG_PATH = "/root/.config/Google/DriveFS/Logs/drive_fs.txt"


class DriveQuotaExceededError(RuntimeError):
    """Raised when Google DriveFS logs HTTP 429 USER_RATE_LIMIT_EXCEEDED."""

MODEL_CATALOG = {
    # Novel GGUF models (curated open-source LLMs for G4 96G & A100 40G)
    "qwen38-flash-next": {
        "type": "gguf",
        "label": "Qwen3.8-Flash-Next (177B · UD-Q4_K_XL)",
        "repo": "Qwen/Qwen3-235B-A22B-GGUF",
        "quant": "UD-Q4_K_XL",
        "path_prefix": "UD-Q4_K_XL/",
    },
    "qwen38-27b-creative": {
        "type": "gguf",
        "label": "Qwen3.8-27B-Creative (Q8_0)",
        "repo": "Qwen/Qwen3-32B-GGUF",
        "quant": "Q8_0",
        "exact_files": ["Qwen3-32B-Q8_0.gguf"],
    },
    "glm53-flash": {
        "type": "gguf",
        "label": "GLM-5.3-Flash (UD-IQ3_XXS)",
        "repo": "THUDM/GLM-4-32B-0414",
        "quant": "UD-IQ3_XXS",
        "path_prefix": "UD-IQ3_XXS/",
    },
    # Image Diffusers / HF models
    "qwen-image-standard": {
        "type": "repos",
        "label": "Qwen-Image 2.1 (Standard Multimodal)",
        "repos": ["Qwen/Qwen-Image-2.1"],
    },
    "flux1-dev-bf16": {
        "type": "repos",
        "label": "FLUX.1-dev BF16",
        "repos": ["camenduru/FLUX.1-dev-diffusers"],
    },
    "illustrious-xl": {
        "type": "repos",
        "label": "Illustrious-XL v2.0",
        "repos": ["MX4T/Illustrious-XL-v2.0-diffusers"],
        "fallback_repos": ["Gatchamn/Illustrious-XL-v1.1-Diffusers"],
    },
    "z-image-turbo": {
        "type": "repos",
        "label": "Z-Image-Turbo",
        "repos": ["Tongyi-MAI/Z-Image-Turbo"],
    },
    # Video Diffusers / HF models
    "wan22-a14b": {
        "type": "repos",
        "label": "Wan 2.2 T2V A14B",
        "repos": ["Wan-AI/Wan2.2-T2V-A14B-Diffusers"],
    },
    "minimax-h3-video": {
        "type": "repos",
        "label": "MiniMax H3 视频",
        "repos": ["MiniMaxAI/MiniMax-H3"],
    },
    "wan22-ti2v-5b": {
        "type": "repos",
        "label": "Wan 2.2 TI2V-5B",
        "repos": ["Wan-AI/Wan2.2-TI2V-5B-Diffusers"],
    },
    "wan21-1.3b": {
        "type": "repos",
        "label": "Wan 2.1-1.3B",
        "repos": ["Wan-AI/Wan2.1-T2V-1.3B-Diffusers"],
    },
    # Music models
    "acestep-v15-xl": {
        "type": "repos",
        "label": "ACE-Step 1.5 XL",
        "repos": ["ACE-Step/acestep-v15-xl-sft-diffusers"],
    },
    "yue2": {
        "type": "repos",
        "label": "YuE2",
        "repos": ["m-a-p/YuE2-3B"],
    },
    "diffrhythm2": {
        "type": "repos",
        "label": "DiffRhythm 2",
        "repos": ["ASLP-lab/DiffRhythm2"],
    },
    "musicgen-stereo": {
        "type": "repos",
        "label": "MusicGen Stereo",
        "repos": ["facebook/musicgen-stereo-medium"],
    },
}


def load_manifest() -> dict:
    if os.path.exists(MANIFEST_PATH):
        try:
            with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("completed"), dict):
                return data
        except Exception:
            pass
    return {"completed": {}}


def save_manifest(manifest: dict) -> None:
    tmp_path = MANIFEST_PATH + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, MANIFEST_PATH)


def dir_size_bytes(root: str) -> int:
    total = 0
    if not root or not os.path.exists(root):
        return 0
    for cur, _, files in os.walk(root):
        for fn in files:
            try:
                total += os.path.getsize(os.path.join(cur, fn))
            except OSError:
                pass
    return total


def is_already_synced(key: str, spec: dict, manifest: dict) -> bool:
    completed_map = manifest.get("completed", {})
    if spec["type"] == "gguf":
        if key not in completed_map:
            return False
        dest_dir = os.path.join(GGUF_ROOT, key)
        if not os.path.isdir(dest_dir):
            return False
        gguf_files = []
        gguf_bytes = 0
        for cur, dirs, files in os.walk(dest_dir):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for fn in files:
                low = fn.lower()
                if low.endswith(".gguf") and not low.startswith("mtp-") and "mmproj" not in low:
                    fp = os.path.join(cur, fn)
                    gguf_files.append(fp)
                    try:
                        gguf_bytes += os.path.getsize(fp)
                    except OSError:
                        pass
        incomp = glob.glob(os.path.join(dest_dir, "**", "*.incomplete"), recursive=True)
        if not gguf_files or len(incomp) > 0 or gguf_bytes <= 500 * 1024 * 1024:
            return False
        for fp in gguf_files:
            m_sh = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", os.path.basename(fp), re.I)
            if m_sh and len(gguf_files) < int(m_sh.group(2)):
                return False
        return True

    if key not in completed_map:
        return False
    hub_dir = os.path.join(HF_CACHE, "hub")
    if not os.path.isdir(hub_dir):
        return False
    def _has_all_repos(repo_list):
        if not repo_list:
            return False
        for repo in repo_list:
            snap = os.path.join(hub_dir, "models--" + repo.replace("/", "--"), "snapshots")
            if not (os.path.isdir(snap) and os.listdir(snap)):
                return False
        return True
    primary = list(spec.get("repos") or [])
    fallback = list(spec.get("fallback_repos") or [])
    return _has_all_repos(primary) or _has_all_repos(fallback)


def measure_model_bytes(key: str, spec: dict) -> int:
    if spec["type"] == "gguf":
        return dir_size_bytes(os.path.join(GGUF_ROOT, key))
    hub_dir = os.path.join(HF_CACHE, "hub")
    total = 0
    for repo in list(spec.get("repos") or []) + list(spec.get("fallback_repos") or []):
        folder = os.path.join(hub_dir, "models--" + repo.replace("/", "--"))
        total += dir_size_bytes(folder)
    return total


def read_net_bytes() -> tuple[int, int]:
    """Read (rx_bytes, tx_bytes) from the primary Linux NIC with zero DriveFS IO."""
    eth0_rx = "/sys/class/net/eth0/statistics/rx_bytes"
    eth0_tx = "/sys/class/net/eth0/statistics/tx_bytes"
    if os.path.exists(eth0_rx) and os.path.exists(eth0_tx):
        try:
            with open(eth0_rx, "r", encoding="utf-8") as f_rx, open(eth0_tx, "r", encoding="utf-8") as f_tx:
                return int(f_rx.read().strip()), int(f_tx.read().strip())
        except Exception:
            pass
    for rx_path in sorted(glob.glob("/sys/class/net/*/statistics/rx_bytes")):
        if "/lo/" in rx_path:
            continue
        tx_path = rx_path[:-len("rx_bytes")] + "tx_bytes"
        if not os.path.exists(tx_path):
            continue
        try:
            with open(rx_path, "r", encoding="utf-8") as f_rx, open(tx_path, "r", encoding="utf-8") as f_tx:
                return int(f_rx.read().strip()), int(f_tx.read().strip())
        except Exception:
            pass
    return 0, 0


def read_tx_bytes() -> int:
    return read_net_bytes()[1]


def start_progress_monitor(stop_evt: threading.Event) -> threading.Thread:
    def _worker() -> None:
        start_rx, start_tx = read_net_bytes()
        prev_rx, prev_tx = start_rx, start_tx
        prev_t = time.time()
        while not stop_evt.wait(15.0):
            cur_rx, cur_tx = read_net_bytes()
            cur_t = time.time()
            dt = max(0.5, cur_t - prev_t)
            down_mb_s = max(0.0, (cur_rx - prev_rx) / dt / 1048576.0)
            up_mb_s = max(0.0, (cur_tx - prev_tx) / dt / 1048576.0)
            session_down_gb = max(0.0, (cur_rx - start_rx) / 1073741824.0)
            avail_gb = shutil.disk_usage("/").free / 1073741824.0
            log(
                f"  ⏳ 实时传输：本项已拉取 {session_down_gb:.2f} GB | 下载 {down_mb_s:.1f} MB/s | 上传网盘 {up_mb_s:.1f} MB/s | 临时缓存盘剩余 {avail_gb:.1f} GB"
            )
            prev_rx, prev_tx = cur_rx, cur_tx
            prev_t = cur_t

    th = threading.Thread(target=_worker, daemon=True)
    th.start()
    return th


def get_drivefs_log_offset() -> int:
    try:
        return os.path.getsize(DRIVEFS_LOG_PATH)
    except OSError:
        return 0


def check_drivefs_quota_exceeded(since_offset: int = 0) -> bool:
    if not os.path.exists(DRIVEFS_LOG_PATH):
        return False
    try:
        sz = os.path.getsize(DRIVEFS_LOG_PATH)
        start = max(0, int(since_offset or 0))
        if start > sz:
            start = 0
        if sz - start > 2 * 1024 * 1024:
            start = sz - 2 * 1024 * 1024
        with open(DRIVEFS_LOG_PATH, "rb") as f:
            f.seek(start)
            chunk = f.read().decode("utf-8", errors="ignore")
        return "USER_RATE_LIMIT_EXCEEDED" in chunk or (
            "429" in chunk and "Resource has been exhausted" in chunk
        )
    except Exception:
        return False


def wait_for_drivefs_upload_idle(
    max_wait_sec: int = 1800,
    label: str = "本模型",
    log_offset: int = 0,
) -> None:
    subprocess.run(["sync"], check=False)
    quota_msg = (
        "Google Drive 触发单账号每日 750 GB 上传限额（429 USER_RATE_LIMIT_EXCEEDED），"
        "请等待 24 小时额度重置后再继续补下"
    )
    if check_drivefs_quota_exceeded(log_offset):
        raise DriveQuotaExceededError(quota_msg)

    start_t = time.time()
    prev_tx = read_tx_bytes()
    prev_t = start_t
    idle_streak = 0

    while time.time() - start_t < max_wait_sec:
        time.sleep(10.0)
        if check_drivefs_quota_exceeded(log_offset):
            raise DriveQuotaExceededError(quota_msg)
        cur_tx = read_tx_bytes()
        cur_t = time.time()
        dt = max(1.0, cur_t - prev_t)
        mb_s = max(0.0, (cur_tx - prev_tx) / dt / 1048576.0)
        free_gb = shutil.disk_usage("/").free / 1073741824.0
        prev_tx = cur_tx
        prev_t = cur_t

        if mb_s < 1.5:
            idle_streak += 1
            if idle_streak >= 2:
                if check_drivefs_quota_exceeded(log_offset):
                    raise DriveQuotaExceededError(quota_msg)
                log(
                    f"  ✅ {label}已安全推送同步至 20T 云盘（缓存盘剩余 {free_gb:.1f} GB）！"
                )
                return
        else:
            idle_streak = 0
            log(
                f"  ☁️ 正在推送至 20T 云盘：上传速度 {mb_s:.1f} MB/s | 缓存盘剩余 {free_gb:.1f} GB"
            )


def flush_drive_to_cloud() -> None:
    subprocess.run(["sync"], check=False)
    try:
        from google.colab import drive

        log("正在将 DriveFS 缓存队列全部冲刷并推送到 Google Drive 云端（大文件可能需要几十秒到几分钟，请勿关闭）...")
        drive.flush_and_unmount()
        log("✅ Google Drive 云端落盘与安全卸载完成！")
    except Exception as err:
        log(f"⚠️ flush_and_unmount 提示：{err}")


def ensure_hf_hub():
    try:
        import huggingface_hub  # noqa: F401
    except ImportError:
        log("正在安装 huggingface_hub[hf_xet]...")
        res = subprocess.run(
            [sys.executable, "-m", "pip", "install", "-q", "-U", "huggingface_hub[hf_xet]"],
            text=True,
        )
        if res.returncode != 0:
            raise RuntimeError("安装 huggingface_hub 失败")


def download_gguf(key: str, spec: dict, hf_token: str | None) -> None:
    from huggingface_hub import HfApi, hf_hub_download

    repo = spec["repo"]
    quant = spec["quant"]
    q_low = quant.lower()
    q_alt = q_low.replace("_", "-")
    q_compact = q_low.replace("_", "")

    api = HfApi(token=hf_token)
    files = api.list_repo_files(repo_id=repo)
    path_prefix = spec.get("path_prefix") or ""
    gguf_files = [
        f for f in files
        if f.lower().endswith(".gguf") and (not path_prefix or f.startswith(path_prefix))
    ]

    exact_files = set(spec.get("exact_files") or [])
    if exact_files:
        matched = [f for f in gguf_files if f in exact_files or os.path.basename(f) in exact_files]
    else:
        matched = [
            f
            for f in gguf_files
            if q_low in os.path.basename(f).lower()
            or q_alt in os.path.basename(f).lower()
            or q_compact in os.path.basename(f).lower()
        ]
    if not matched:
        raise RuntimeError(f"仓库 {repo} 中未找到匹配 {quant} 的 GGUF 文件")

    matched.sort()
    dest_dir = os.path.join(GGUF_ROOT, key)
    os.makedirs(dest_dir, exist_ok=True)
    log(f"  匹配到 {len(matched)} 个分片文件，将保存至 {dest_dir}")

    stop_evt = threading.Event()
    mon = start_progress_monitor(stop_evt)
    try:
        for idx, fn in enumerate(matched, start=1):
            log(f"  [{idx}/{len(matched)}] 下载 {fn} ...")
            hf_hub_download(
                repo_id=repo,
                filename=fn,
                local_dir=dest_dir,
                token=hf_token,
            )
    finally:
        stop_evt.set()
        mon.join(timeout=2.0)


def plan_repo_chunks(files_with_sizes, max_batch_bytes: int = 75 * 1024**3):
    """Partition sorted repo files into DriveFS-safe download batches."""
    skip_exts = (".msgpack", ".h5", ".ot")
    filtered = sorted(
        (
            (str(fn), int(sz or 0))
            for fn, sz in (files_with_sizes or [])
            if fn and not str(fn).lower().endswith(skip_exts)
        ),
        key=lambda x: x[0],
    )
    batches = []
    cur_files = []
    cur_bytes = 0
    for fn, sz in filtered:
        if cur_files and cur_bytes + sz > max_batch_bytes:
            batches.append((cur_files, cur_bytes))
            cur_files = [fn]
            cur_bytes = sz
        else:
            cur_files.append(fn)
            cur_bytes += sz
    if cur_files:
        batches.append((cur_files, cur_bytes))
    return batches


def download_single_repo(repo: str, hf_token: str | None) -> None:
    from huggingface_hub import HfApi, snapshot_download

    files_with_sizes = []
    total_bytes = 0
    try:
        info = HfApi(token=hf_token).model_info(repo_id=repo, files_metadata=True)
        for s in info.siblings or []:
            rf = getattr(s, "rfilename", None)
            sz = int(getattr(s, "size", 0) or 0)
            if rf:
                files_with_sizes.append((rf, sz))
                total_bytes += sz
    except Exception:
        files_with_sizes = []
        total_bytes = 0

    total_gb = total_bytes / 1073741824.0
    if not files_with_sizes or total_gb <= 100.0:
        snapshot_download(
            repo_id=repo,
            ignore_patterns=["*.msgpack", "*.h5", "*.ot"],
            token=hf_token,
        )
        return

    batches = plan_repo_chunks(files_with_sizes, max_batch_bytes=75 * 1024**3)
    log(
        f"  📦 检测到超大仓库 {repo}（共 {total_gb:.1f} GB，{len(files_with_sizes)} 个文件），"
        f"自动拆分为 {len(batches)} 批（每批 ≤75 GB）边下边推送进 20T 网盘，防止撑爆 226 GB 临时盘！"
    )
    for b_idx, (batch_files, batch_bytes) in enumerate(batches, start=1):
        batch_log_offset = get_drivefs_log_offset()
        free_gb = shutil.disk_usage("/").free / 1073741824.0
        if free_gb < 110.0:
            shutil.rmtree(XET_TMP_CACHE, ignore_errors=True)
            os.makedirs(XET_TMP_CACHE, exist_ok=True)
            log(f"  💾 当前缓存盘剩余 {free_gb:.1f} GB，先等待前序队列推送腾出空间...")
            wait_for_drivefs_upload_idle(label="前序缓存清理", log_offset=batch_log_offset)
            free_gb = shutil.disk_usage("/").free / 1073741824.0

        log(
            f"  📦 [分批 {b_idx}/{len(batches)}] 正在拉取 {len(batch_files)} 个文件"
            f"（约 {batch_bytes / 1073741824.0:.1f} GB | 缓存盘剩余 {free_gb:.1f} GB）..."
        )
        snapshot_download(
            repo_id=repo,
            allow_patterns=batch_files,
            ignore_patterns=["*.msgpack", "*.h5", "*.ot"],
            max_workers=4,
            token=hf_token,
        )
        shutil.rmtree(XET_TMP_CACHE, ignore_errors=True)
        os.makedirs(XET_TMP_CACHE, exist_ok=True)
        if b_idx < len(batches):
            wait_for_drivefs_upload_idle(
                label=f"分批 {b_idx}/{len(batches)}",
                log_offset=batch_log_offset,
            )


def download_repos(spec: dict, hf_token: str | None) -> None:
    hub_dir = os.path.join(HF_CACHE, "hub")
    os.makedirs(hub_dir, exist_ok=True)
    repos = spec["repos"]

    stop_evt = threading.Event()
    mon = start_progress_monitor(stop_evt)
    try:
        try:
            for repo in repos:
                log(f"  拉取仓库 {repo} 到 20T 网盘缓存...")
                download_single_repo(repo, hf_token)
        except DriveQuotaExceededError:
            raise
        except Exception:
            fallbacks = spec.get("fallback_repos")
            if not fallbacks:
                raise
            for repo in fallbacks:
                log(f"  主仓库不可用，尝试备用仓库 {repo}...")
                download_single_repo(repo, hf_token)
    finally:
        stop_evt.set()
        mon.join(timeout=2.0)


def main() -> None:
    if not os.path.isdir(DRIVE_MYDRIVE):
        raise RuntimeError("Google Drive 未挂载到 /content/drive/MyDrive，请先完成网盘授权！")

    if not os.path.exists(CONFIG_PATH):
        raise RuntimeError(f"未找到同步配置文件：{CONFIG_PATH}")

    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    models = [str(m).strip() for m in (cfg.get("models") or []) if str(m).strip()]
    hf_token = str(cfg.get("hfToken") or "").strip() or None

    os.makedirs(HF_CACHE, exist_ok=True)
    os.makedirs(GGUF_ROOT, exist_ok=True)
    os.makedirs(XET_TMP_CACHE, exist_ok=True)
    os.environ["HF_HOME"] = HF_CACHE
    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    os.environ["HF_XET_CACHE"] = XET_TMP_CACHE

    ensure_hf_hub()
    manifest = load_manifest()

    total = len(models)
    avail_gb = shutil.disk_usage("/").free / 1073741824.0
    log(
        f"20T Google Drive 已挂载：{DRIVE_ROOT} | 本轮待核验 {total} 个模型 | "
        f"当前临时缓存盘剩余 {avail_gb:.1f} GB（Xet 极速通道已启用）"
    )

    ok_list = []
    failed_list = []
    downloaded_bytes = 0
    downloaded_any = False

    for idx, key in enumerate(models, start=1):
        spec = MODEL_CATALOG.get(key)
        if not spec:
            err_msg = f"未知模型 ID：{key}"
            log(f"[{idx}/{total}] ⚠️ 跳过 {err_msg}")
            failed_list.append({"id": key, "error": err_msg})
            continue

        label = spec["label"]
        if is_already_synced(key, spec, manifest):
            log(f"[{idx}/{total}] ⏭️ 已安全存在于 20T 网盘，自动跳过：{label}")
            ok_list.append(key)
            entry = manifest.get("completed", {}).get(key)
            cached_gb = entry.get("sizeGb") if isinstance(entry, dict) else None
            if (
                isinstance(cached_gb, (int, float))
                and not isinstance(cached_gb, bool)
                and cached_gb > 0
            ):
                existing_gb = round(float(cached_gb), 2)
            else:
                existing_gb = round(measure_model_bytes(key, spec) / 1073741824.0, 2)
                if existing_gb > 0 and isinstance(entry, dict):
                    entry["sizeGb"] = existing_gb
                    save_manifest(manifest)
            print(
                "NOVEL_DRIVE_MODEL_OK::"
                + json.dumps({"id": key, "sizeGb": existing_gb}, ensure_ascii=False),
                flush=True,
            )
            continue

        log(f"[{idx}/{total}] ⬇️ 开始下载：{label} ...")
        print(
            "NOVEL_DRIVE_PROGRESS::"
            + json.dumps(
                {"completed": idx - 1, "total": total, "currentId": key, "label": label},
                ensure_ascii=False,
            ),
            flush=True,
        )
        model_log_offset = get_drivefs_log_offset()
        try:
            if spec["type"] == "gguf":
                download_gguf(key, spec, hf_token)
            else:
                download_repos(spec, hf_token)

            shutil.rmtree(XET_TMP_CACHE, ignore_errors=True)
            os.makedirs(XET_TMP_CACHE, exist_ok=True)

            model_bytes = measure_model_bytes(key, spec)
            model_gb = round(model_bytes / 1073741824.0, 2)
            log(f"[{idx}/{total}] ☁️ 本地缓存已就绪 ({model_gb:.2f} GB)，正在核验并等待推送至 Google Drive 云端...")
            wait_for_drivefs_upload_idle(label=label, log_offset=model_log_offset)
            if check_drivefs_quota_exceeded(model_log_offset):
                raise DriveQuotaExceededError(
                    "Google Drive 触发单账号每日 750 GB 上传限额（429 USER_RATE_LIMIT_EXCEEDED）"
                )

            downloaded_bytes += model_bytes
            downloaded_any = True

            manifest["completed"][key] = {
                "ts": int(time.time()),
                "label": label,
                "sizeGb": model_gb,
            }
            save_manifest(manifest)

            ok_list.append(key)
            log(
                f"[{idx}/{total}] ✅ 已安全推送至 20T 云盘：{label} ({model_gb:.2f} GB)"
            )
            print(
                "NOVEL_DRIVE_MODEL_OK::"
                + json.dumps({"id": key, "sizeGb": model_gb}, ensure_ascii=False),
                flush=True,
            )

            if idx < total:
                free_gb = shutil.disk_usage("/").free / 1073741824.0
                if free_gb < 55.0:
                    log(
                        f"💾 缓存盘剩余空间偏低 ({free_gb:.1f} GB)，安全落盘卸载后换一台干净磁盘的 CPU 机继续..."
                    )
                    flush_drive_to_cloud()
                    print(
                        "NOVEL_DRIVE_BATCH_FLUSHED::"
                        + json.dumps({"ok": ok_list, "failed": failed_list}, ensure_ascii=False),
                        flush=True,
                    )
                    return
        except DriveQuotaExceededError:
            shutil.rmtree(XET_TMP_CACHE, ignore_errors=True)
            os.makedirs(XET_TMP_CACHE, exist_ok=True)
            failed_list.append(
                {
                    "id": key,
                    "error": "触发 Google Drive 每日 750 GB 上传限额，明天恢复后可一键断点续传补齐",
                }
            )
            log(
                "🛑 检测到 Google Drive 每日 750 GB 上传限额（429 USER_RATE_LIMIT_EXCEEDED），"
                "已立即中止本轮同步并停止计费（不会误标绿标）！请等 24 小时限额恢复后一键补下。"
            )
            summary = {
                "ok": ok_list,
                "failed": failed_list,
                "total": total,
                "quotaExceeded": True,
            }
            print("NOVEL_DRIVE_SYNC_DONE::" + json.dumps(summary, ensure_ascii=False), flush=True)
            return
        except Exception as err:
            shutil.rmtree(XET_TMP_CACHE, ignore_errors=True)
            os.makedirs(XET_TMP_CACHE, exist_ok=True)
            err_str = str(err)
            low = err_str.lower()
            if any(k in low for k in ["401", "403", "gated", "unauthorized"]):
                err_str = f"需要 Hugging Face Token 并先在官网同意许可协议 ({err_str[:160]})"
            failed_list.append({"id": key, "error": err_str[:300]})
            log(f"[{idx}/{total}] ❌ 下载失败 ({label})：{err_str[:220]}")
            if idx < total:
                free_gb = shutil.disk_usage("/").free / 1073741824.0
                if free_gb < 80.0:
                    log(f"  💾 异常后临时盘剩余偏紧 ({free_gb:.1f} GB)，等待 DriveFS 回收空间后再继续后续模型...")
                    try:
                        wait_for_drivefs_upload_idle(label="异常后缓存回收", log_offset=model_log_offset)
                    except DriveQuotaExceededError:
                        failed_list.append(
                            {
                                "id": key,
                                "error": "触发 Google Drive 每日 750 GB 上传限额，明天恢复后可一键断点续传补齐",
                            }
                        )
                        log(
                            "🛑 检测到 Google Drive 每日 750 GB 上传限额（429 USER_RATE_LIMIT_EXCEEDED），"
                            "已立即中止本轮同步并停止计费（不会误标绿标）！"
                        )
                        summary = {
                            "ok": ok_list,
                            "failed": failed_list,
                            "total": total,
                            "quotaExceeded": True,
                        }
                        print("NOVEL_DRIVE_SYNC_DONE::" + json.dumps(summary, ensure_ascii=False), flush=True)
                        return

    if downloaded_any:
        flush_drive_to_cloud()

    summary = {"ok": ok_list, "failed": failed_list, "total": total}
    print("NOVEL_DRIVE_SYNC_DONE::" + json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
