#!/usr/bin/env python3
"""Colab Full-Power Open-Source Media Server for Novel Studio.

Supports flagship image, video (including first-frame I2V & audio mux),
and full-song vocal music pipelines sized for Colab G4 (96GB) / A100 (40GB).
"""

import json
import os
import re
import select
import shutil
import socket
import subprocess
import sys
import time
import urllib.request


def log(msg: str) -> None:
    print(msg, flush=True)


def run_cmd(cmd: str) -> None:
    res = subprocess.run(cmd, shell=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"Command failed ({res.returncode}): {cmd}")


def detect_gpu():
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
        text=True,
    ).strip()
    first = out.splitlines()[0]
    name, mem_mib = [x.strip() for x in first.split(",", 1)]
    return name, float(mem_mib) / 1024.0


SERVER_CODE = r'''
import base64
import gc
import glob
import inspect
import io
import json
import os
import re
import select
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Point Hugging Face cache to Google Drive if mounted so large 30-60GB weights persist across restarts.
if os.path.isdir("/content/drive/MyDrive"):
    HF_CACHE = "/content/drive/MyDrive/NovelStudioModels/hf_cache"
else:
    HF_CACHE = "/content/hf_cache"
os.makedirs(HF_CACHE, exist_ok=True)
os.environ.setdefault("HF_HOME", HF_CACHE)

# Models downloaded on-demand to Colab's fast local disk (never stored on Google Drive)
LOCAL_EPHEMERAL_CACHE = "/content/local_ephemeral_hf_cache"
os.makedirs(LOCAL_EPHEMERAL_CACHE, exist_ok=True)
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")
os.environ.setdefault("HF_XET_HIGH_PERFORMANCE", "1")

import numpy as np
import scipy.io.wavfile
import soundfile as sf
import torch
from PIL import Image

LOCK = threading.Lock()
LOADED_TASK = "none"
LOADED_MODEL_KEY = ""
LOADED_MODEL = ""
PIPELINE = None
PROCESSOR = None
MATTING_MODEL = None
PARKED_IN_RAM = False
STAGE1_POSE_PIPE = None
STAGE1_POSE_KEY = ""
STAGE1_POSE_PARKED = False
HOT_IMAGE_CACHE = {}
HOT_CACHE_KEYS = ("qwen-image-standard", "illustrious-xl")

import time


def log(msg):
    print(msg, flush=True)


# ---- 实时进度（GET /progress 读取，不受 LOCK 阻塞）----
PROGRESS = {
    "active": False, "task": "", "stage": "idle", "stageLabel": "", "detail": "",
    "step": 0, "total": 0, "startedAt": 0.0, "stepStartedAt": 0.0, "updatedAt": 0.0,
}


def progress_reset(task):
    now = time.time()
    PROGRESS.update(active=True, task=task, stage="prepare", stageLabel="准备中", detail="",
                    step=0, total=0, startedAt=now, stepStartedAt=0.0, updatedAt=now)


def progress_stage(stage, label, detail=""):
    PROGRESS.update(stage=stage, stageLabel=label, detail=detail, updatedAt=time.time())


def progress_done(ok=True):
    PROGRESS.update(active=False, stage="done" if ok else "error",
                    stageLabel="已完成" if ok else "失败", updatedAt=time.time())


_PROGRESS_HOOKED = False
ACTIVE_CLIENT_SOCK = None


class ClientDisconnectedError(Exception):
    pass


def is_sock_closed(sock):
    if sock is None:
        return False
    try:
        r, _, _ = select.select([sock], [], [], 0)
        if not r:
            return False
        data = sock.recv(1, socket.MSG_PEEK)
        return len(data) == 0
    except Exception:
        return True


def install_progress_hook():
    """给 diffusers 的去噪循环进度条挂钩子：所有 diffusers 管线都能统计 第 x / y 步。"""
    global _PROGRESS_HOOKED
    if _PROGRESS_HOOKED:
        return
    try:
        import diffusers.pipelines.pipeline_utils as _pu
        _Base = _pu.tqdm
    except Exception:
        return

    class _HookTqdm(_Base):
        def __init__(self, *a, **kw):
            super().__init__(*a, **kw)
            PROGRESS.update(stage="denoise", stageLabel="正在生成", step=0,
                            total=int(self.total or 0), stepStartedAt=time.time(), updatedAt=time.time())

        def update(self, n=1):
            if is_sock_closed(ACTIVE_CLIENT_SOCK):
                raise ClientDisconnectedError("Client disconnected during denoising")
            r = super().update(n)
            PROGRESS.update(step=int(self.n), updatedAt=time.time())
            return r

        def __iter__(self):
            for i, x in enumerate(super().__iter__()):
                if is_sock_closed(ACTIVE_CLIENT_SOCK):
                    raise ClientDisconnectedError("Client disconnected during denoising")
                PROGRESS.update(step=i, updatedAt=time.time())
                yield x
            PROGRESS.update(step=int(self.total or 0), updatedAt=time.time())

        def close(self):
            try:
                if PROGRESS.get("stage") == "denoise" and PROGRESS.get("total") and PROGRESS["step"] >= PROGRESS["total"]:
                    progress_stage("decode", "解码画面")
            except Exception:
                pass
            return super().close()

    _pu.tqdm = _HookTqdm
    _PROGRESS_HOOKED = True


# ---- 中文提示词 -> 英文（SDXL / Chroma 这类模型只认英文）----
TRANSLATOR = None
STYLE_EN = {
    "保持参考图人物面貌，镜头拉远重构完整画面，": "preserving reference face identity, camera pulled far back to reframe full scene, ",
    "电影级广角全景镜头，远景大场景构图，全员从头到脚完整全身入镜，完整展示所有人物肢体动作与周围场景环境，": "cinematic wide-angle full scene establishing shot, camera pulled back, all characters visible head-to-toe full body in frame with complete surrounding environment, ",
    "电影级广角全身全景镜头，镜头拉远，人物从头到脚完整全身入镜，完整展示身体姿态与完整场景环境，": "cinematic wide-angle full body shot, camera pulled back, full body head-to-toe in frame with full posture and surrounding environment, ",
    "电影级中景镜头，人物膝盖以上完整入镜，清晰展示人物互动姿态与周围场景层次，": "cinematic medium shot, knees-up framing showing full interaction and surrounding environment, ",
    "电影级半身镜头，人物腰部以上完整入镜，兼顾神情、上身姿态与背景环境，": "cinematic medium upper body portrait shot, waist-up framing showing expression, posture and background, ",
    "电影级面部近景特写镜头，焦点清晰对准五官、眼神与细腻皮肤纹理，": "cinematic close-up portrait shot of face, sharp focus on facial features, eyes, and detailed skin texture, ",
    "电影级写实": "cinematic, photorealistic, film still, dramatic lighting",
    "韩漫唯美厚涂": "korean webtoon manhwa style, semi-realistic glossy painterly illustration, soft cinematic lighting",
    "东方仙侠国风": "chinese xianxia fantasy, traditional chinese style",
    "日系厚涂二次元": "anime style, thick painting, detailed illustration",
    "日漫全彩CG": "japanese full-color anime manga CG, clean thin dark ink lineart,, soft airbrushed cel shading",
    "日系厚涂插画": "painterly anime illustration, impasto brushwork, soft blended edges, dramatic atmospheric lighting, rich semi-realistic anime shading",
    "复古90年代动画": "1990s (style), retro artstyle, vintage anime OVA aesthetic, classic cel shading, subtle film grain",
    "暗黑史诗概念画": "dark epic fantasy, concept art, moody atmosphere",
    "电影慢动作运镜": "cinematic slow motion camera movement",
    "仙侠剑气特效": "xianxia sword energy effects",
    "暗夜氛围悬疑": "dark night, suspenseful atmosphere",
}


def has_cjk(text):
    return any("一" <= ch <= "鿿" for ch in str(text or ""))


def to_english(text):
    import re
    text = str(text or "")
    for zh, en in STYLE_EN.items():
        text = text.replace(zh, en)
    if not has_cjk(text):
        return text
    global TRANSLATOR
    try:
        if TRANSLATOR is None:
            from transformers import AutoModelForSeq2SeqLM, AutoTokenizer
            mid = "Helsinki-NLP/opus-mt-zh-en"
            TRANSLATOR = (AutoTokenizer.from_pretrained(mid), AutoModelForSeq2SeqLM.from_pretrained(mid).eval())
        tok, mdl = TRANSLATOR
        parts = [x.strip() for x in re.split(r"[，,。；;、\n]+", text) if x.strip()]
        out = []
        for x in parts:
            if has_cjk(x):
                with torch.no_grad():
                    ids = mdl.generate(**tok([x], return_tensors="pt", truncation=True), max_new_tokens=200)
                out.append(tok.decode(ids[0], skip_special_tokens=True).strip().rstrip("."))
            else:
                out.append(x)
        en = ", ".join(out)
        print(f"[翻译] {text[:60]} -> {en[:120]}", flush=True)
        return en
    except Exception as err:
        print(f"[翻译] 失败，按原文生成：{err}", flush=True)
        return text


def video_frames_for(duration_sec, fps, max_frames):
    """时长(秒) → 帧数；Wan 系列要求 4n+1 帧。"""
    try:
        dur = float(duration_sec)
    except Exception:
        dur = 0.0
    if dur <= 0:
        return max_frames
    n = int(round(dur * fps / 4.0)) * 4 + 1
    return max(17, min(max_frames, n))


def detect_vram_gb():
    out = subprocess.check_output(
        ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
        text=True,
    ).strip().splitlines()[0]
    name, mem = [x.strip() for x in out.split(",", 1)]
    return name, round(float(mem) / 1024.0, 1)


def detect_sys_ram_gb():
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    return round(int(line.split()[1]) / (1024.0 * 1024.0), 1)
    except Exception:
        pass
    return 0.0


GPU_NAME, VRAM_GB = detect_vram_gb()
SYSTEM_RAM_GB = detect_sys_ram_gb()


def drop_media_file_page_cache():
    """Drop Linux OS page cache for large media weight files (incl. extensionless HF hub/blobs) already loaded into VRAM/RAM,
    so they NEVER duplicate-occupy 30~60GB of RAM and evict the 103.7GB 177B GGUF page cache!"""
    if not hasattr(os, "posix_fadvise") or not hasattr(os, "POSIX_FADV_DONTNEED"):
        return 0
    dropped_bytes = 0
    seen_inodes = set()
    roots = ["/content/local_hf_mirror", "/content/hf_cache", LOCAL_EPHEMERAL_CACHE, "/content/loras", "/content/snapref_work"]
    for root in roots:
        if not os.path.isdir(root):
            continue
        for dirpath, _dirnames, filenames in os.walk(root):
            for fn in filenames:
                fp = os.path.join(dirpath, fn)
                try:
                    if os.path.islink(fp):
                        continue
                    st = os.stat(fp)
                    if not os.path.isfile(fp) or st.st_size < 10 * 1024 * 1024:
                        continue
                    ino_key = (st.st_dev, st.st_ino)
                    if ino_key in seen_inodes:
                        continue
                    seen_inodes.add(ino_key)
                    with open(fp, "rb") as f:
                        os.posix_fadvise(f.fileno(), 0, 0, os.POSIX_FADV_DONTNEED)
                    dropped_bytes += st.st_size
                except Exception:
                    pass
    if dropped_bytes > 0:
        print(f"[CACHE-GUARD] Released {dropped_bytes / (1024 ** 3):.2f}GB duplicate media file page-cache to protect LLM GGUF cache", flush=True)
    return dropped_bytes


def _comfy_http_json(method, path, payload=None, timeout=15):
    import urllib.request as _ur
    url = f"http://127.0.0.1:18188{path}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = _ur.Request(url, data=data, headers=headers, method=method)
    with _ur.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", "replace") or "{}")


COMFY_PROC = None
COMFY_ROOT = "/content/ComfyUI_media"
COMFY_OBJ_INFO_CACHE = None
COMFY_ACTIVE_MODEL_KEY = ""
COMFY_ACTIVE_MODEL_LABEL = ""
LAST_NOVEL_API_KEY = ""


def _is_light_novel_name(name):
    s = str(name or "").lower()
    if not s:
        return False
    if any(k in s for k in ("177b", "flash-next", "122b", "397b", "235b", "270b")):
        return False
    return any(k in s for k in ("muse-30b", "muse-1.5-30b", "30b", "27b", "32b", "35b"))


def _short_novel_label(name):
    s = str(name or "").strip()
    sl = s.lower()
    if "muse" in sl or "30b" in sl:
        return "Muse-30B"
    if "177b" in sl or "flash-next" in sl:
        return "177B"
    if not s:
        return ""
    return os.path.basename(s).replace(".gguf", "")[:18]


def _query_gpu_vram_gb():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used,memory.total,memory.free", "--format=csv,noheader,nounits"],
            text=True,
            timeout=2,
        ).strip().splitlines()[0]
        parts = [float(x.strip()) / 1024.0 for x in out.split(",")]
        return round(parts[0], 1), round(parts[1], 1), round(parts[2], 1)
    except Exception:
        try:
            if torch.cuda.is_available():
                free_b, total_b = torch.cuda.mem_get_info()
                total_g = total_b / (1024.0 ** 3)
                free_g = free_b / (1024.0 ** 3)
                return round(total_g - free_g, 1), round(total_g, 1), round(free_g, 1)
        except Exception:
            pass
    return 0.0, float(VRAM_GB or 0.0), float(VRAM_GB or 0.0)


def get_live_vram_snapshot():
    import urllib.request as _ur
    used_gb, total_gb, free_gb = _query_gpu_vram_gb()
    novel_loaded = False
    novel_model = ""
    try:
        with _ur.urlopen("http://127.0.0.1:18080/health", timeout=1.0) as hr:
            if hr.status == 200:
                novel_loaded = True
    except Exception:
        novel_loaded = False
    if novel_loaded:
        try:
            hdrs = {}
            if LAST_NOVEL_API_KEY:
                hdrs["Authorization"] = f"Bearer {LAST_NOVEL_API_KEY}"
            req = _ur.Request("http://127.0.0.1:18080/v1/models", headers=hdrs)
            with _ur.urlopen(req, timeout=1.0) as mr:
                md = json.loads(mr.read().decode("utf-8", "ignore") or "{}")
                arr = md.get("data") or md.get("models") or []
                if arr and isinstance(arr[0], dict):
                    novel_model = str(arr[0].get("id") or arr[0].get("name") or "")
        except Exception:
            novel_model = ""
    novel_short = _short_novel_label(novel_model) or ("写作模型" if novel_loaded else "")
    novel_is_light = _is_light_novel_name(novel_model)

    comfy_alive = False
    try:
        with _ur.urlopen("http://127.0.0.1:18188/api/system_stats", timeout=1.0) as cr:
            comfy_alive = (cr.status == 200)
    except Exception:
        comfy_alive = False

    media_key = ""
    media_label = ""
    if comfy_alive and COMFY_ACTIVE_MODEL_KEY:
        threshold = 46.0 if novel_loaded else 10.0
        if used_gb >= threshold:
            media_key = COMFY_ACTIVE_MODEL_KEY
            media_label = COMFY_ACTIVE_MODEL_LABEL or COMFY_ACTIVE_MODEL_KEY

    resident = []
    if novel_loaded:
        resident.append(novel_short)
    if media_label:
        resident.append(media_label)

    can_coexist_write_image = bool(total_gb >= 80.0 and novel_loaded and novel_is_light and media_key != "minimax-h3-video")
    if novel_loaded and novel_is_light and media_key == "moss-image-bf16":
        cap_tag = "⚡ 可边写边画"
    elif novel_loaded and novel_is_light and media_key == "minimax-h3-video":
        cap_tag = "🎬 视频+30B共存"
    elif novel_loaded and novel_is_light:
        cap_tag = "⚡ 生图0秒秒开"
    elif novel_loaded and not novel_is_light:
        cap_tag = "📝 177B独占写作"
    elif media_key == "minimax-h3-video":
        cap_tag = "🎬 视频渲染常驻"
    elif media_key == "moss-image-bf16":
        cap_tag = "🎨 生图常驻（开30B可共存）"
    elif media_key:
        cap_tag = f"🎬 {media_label}常驻"
    else:
        cap_tag = "⚪ 空载待命"

    return {
        "gpu": GPU_NAME,
        "usedGb": used_gb,
        "totalGb": total_gb,
        "freeGb": free_gb,
        "novelLoaded": novel_loaded,
        "novelModel": novel_model,
        "novelShortLabel": novel_short,
        "novelIsLight": novel_is_light,
        "comfyAlive": comfy_alive,
        "mediaResidentKey": media_key,
        "mediaResidentLabel": media_label,
        "residentModels": resident,
        "canCoexistWriteImage": can_coexist_write_image,
        "capabilityTag": cap_tag,
        "parkedInRam": PARKED_IN_RAM,
        "systemRamGb": SYSTEM_RAM_GB,
    }

MOSS_IMAGE_SPECS = [
    ("Comfy-Org/MOSS-Image", "diffusion_models/moss_image_base_bf16.safetensors", "diffusion_models", "moss_image_base_bf16.safetensors", 9.47),
    ("Comfy-Org/MOSS-Image", "text_encoders/qwen3.5_9b_bf16.safetensors", "text_encoders", "qwen3.5_9b_bf16.safetensors", 17.98),
    ("Comfy-Org/MOSS-Image", "vae/flux2-vae_small.safetensors", "vae", "flux2-vae_small.safetensors", 0.23),
    ("", "", "loras", "", 0.07),
    ("0ppxnhximxr/SnapRef-Moss-v4", "snapref_moss_v4.safetensors", "snapref_moss", "snapref_moss_v4.safetensors", 2.91),
]

LTX25_VIDEO_SPECS = [
    ("comfyicu/LTX-2.5", "split/diffusion_models/ltx-2.5-fp8.safetensors", "diffusion_models", "ltx-2.5-fp8.safetensors", 20.00),
    ("comfyicu/LTX-2.5", "split/text_encoders/gemma4_12b_int8.safetensors", "text_encoders", "gemma4_12b_int8.safetensors", 12.25),
    ("comfyicu/LTX-2.5", "vae/ltx-2.5-video-vae-bf16.safetensors", "vae", "ltx-2.5-video-vae-bf16.safetensors", 1.37),
    ("comfyicu/LTX-2.5", "vae/ltx-2.5-audio-vae-bf16.safetensors", "vae", "ltx-2.5-audio-vae-bf16.safetensors", 0.34),
    ("comfyicu/LTX-2.5", "latent_upscale_models/ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors", "latent_upscale_models", "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors", 0.93),
]

MINIMAX_H3_VIDEO_SPECS = [
    ("Comfy-Org/MiniMax-H3", "minimax_h3_bf16.safetensors", "diffusion_models", "minimax_h3_bf16.safetensors", 37.54),
    ("Comfy-Org/MiniMax-H3", "text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors", "text_encoders", "qwen3vl_32b_minimax_h3_int8_convrot.safetensors", 25.28),
    ("Comfy-Org/MiniMax-H3", "vae/minimax_h3_video_vae_fp16.safetensors", "vae", "minimax_h3_video_vae_fp16.safetensors", 4.85),
    ("Comfy-Org/MiniMax-H3", "vae/minimax_h3_audio_vae_fp32.safetensors", "vae", "minimax_h3_audio_vae_fp32.safetensors", 0.56),
]


def _get_comfy_models_root():
    if os.path.isdir("/content/drive/MyDrive"):
        root = "/content/drive/MyDrive/NovelStudioModels/comfy_models"
    else:
        root = os.path.join(COMFY_ROOT, "models")
    for sub in ("diffusion_models", "text_encoders", "vae", "loras", "latent_upscale_models", "snapref_moss"):
        os.makedirs(os.path.join(root, sub), exist_ok=True)
    return root


def _comfy_is_alive():
    try:
        d = _comfy_http_json("GET", "/system_stats", timeout=2)
        return isinstance(d, dict) and "system" in d
    except Exception:
        return False


def free_comfy_vram(kill_proc=False):
    global COMFY_PROC, COMFY_ACTIVE_MODEL_KEY, COMFY_ACTIVE_MODEL_LABEL
    if _comfy_is_alive():
        try:
            _comfy_http_json("POST", "/free", {"unload_models": True, "free_memory": True}, timeout=15)
            print("[COMFY] Requested /free (unload_models + free_memory)", flush=True)
        except Exception as err:
            print(f"[COMFY] /free skipped: {err}", flush=True)
    COMFY_ACTIVE_MODEL_KEY = ""
    COMFY_ACTIVE_MODEL_LABEL = ""
    if kill_proc:
        try:
            subprocess.run("pkill -f '/content/ComfyUI_media/main.py' || true", shell=True)
        except Exception:
            pass
        COMFY_PROC = None


def ensure_disk_for_comfy(needed_gb, keep_files):
    if os.path.isdir("/content/drive/MyDrive"):
        return
    keep_set = {os.path.basename(k) for k in keep_files}
    free_gb = shutil.disk_usage("/").free / (1024.0 ** 3)
    target_free = float(needed_gb) + 8.0
    if free_gb >= target_free:
        return
    print(f"[COMFY-DISK] Need {target_free:.1f}GB free, currently {free_gb:.1f}GB. Cleaning unused caches...", flush=True)
    for d_clean in (LOCAL_EPHEMERAL_CACHE, "/content/hf_cache", "/content/local_hf_mirror"):
        if os.path.isdir(d_clean) and not os.path.islink(d_clean):
            shutil.rmtree(d_clean, ignore_errors=True)
            os.makedirs(d_clean, exist_ok=True)
    free_gb = shutil.disk_usage("/").free / (1024.0 ** 3)
    if free_gb >= target_free:
        return
    # Remove unused ComfyUI model weights (never deleting files needed by the active model)
    mroot = os.path.join(COMFY_ROOT, "models")
    if os.path.isdir(mroot):
        candidates = []
        for dp, _, fns in os.walk(mroot):
            for fn in fns:
                if fn in keep_set:
                    continue
                fp = os.path.join(dp, fn)
                if os.path.isfile(fp) and fn.endswith((".safetensors", ".gguf", ".bin", ".pt")):
                    try:
                        candidates.append((os.path.getmtime(fp), os.path.getsize(fp), fp))
                    except OSError:
                        pass
        candidates.sort(key=lambda x: x[0])
        for _, sz, fp in candidates:
            try:
                os.remove(fp)
                print(f"[COMFY-DISK] Evicted unused weight: {os.path.basename(fp)} ({sz / 1024**3:.1f}GB)", flush=True)
            except OSError:
                pass
            if (shutil.disk_usage("/").free / (1024.0 ** 3)) >= target_free:
                break


def ensure_comfy_server():
    global COMFY_PROC, COMFY_OBJ_INFO_CACHE
    if _comfy_is_alive():
        return
    if PIPELINE is not None or STAGE1_POSE_PIPE is not None:
        clear_pipeline()

    progress_stage("load", "正在准备最新版 ComfyUI 音画引擎...", "ComfyUI")
    if not os.path.isfile(os.path.join(COMFY_ROOT, "main.py")):
        print("[COMFY] Cloning latest Comfy-Org/ComfyUI...", flush=True)
        shutil.rmtree(COMFY_ROOT, ignore_errors=True)
        subprocess.run(
            ["git", "clone", "--depth", "1", "https://github.com/Comfy-Org/ComfyUI.git", COMFY_ROOT],
            check=True,
        )

    if os.path.isdir("/content/drive/MyDrive"):
        drv_models = _get_comfy_models_root()
        link_path = os.path.join(COMFY_ROOT, "models")
        if os.path.islink(link_path):
            if os.readlink(link_path) != drv_models:
                os.unlink(link_path)
                os.symlink(drv_models, link_path)
        elif os.path.isdir(link_path):
            shutil.rmtree(link_path, ignore_errors=True)
            os.symlink(drv_models, link_path)
        else:
            os.symlink(drv_models, link_path)
    else:
        _get_comfy_models_root()

    # Check and install only missing Python deps (never reinstall torch/numpy on Colab Blackwell!)
    chk = subprocess.run(
        [
            sys.executable, "-c",
            "import comfy_aimdo, comfy_kitchen, spandrel, av, aiohttp, yaml, alembic, sqlalchemy, pydantic_settings, comfyui_frontend_package, kornia, torchsde, psutil, blake3",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    if chk.returncode != 0:
        print("[COMFY] Installing missing ComfyUI runtime dependencies...", flush=True)
        pkgs = [
            "comfy-aimdo", "comfy-kitchen", "spandrel", "av", "aiohttp", "pyyaml",
            "alembic", "sqlalchemy", "pydantic-settings", "comfyui-frontend-package",
            "comfyui-workflow-templates", "comfyui-embedded-docs", "kornia",
            "torchsde", "psutil", "blake3", "gguf", "sentencepiece",
        ]
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", *pkgs], check=False)

    # Install SnapRef-Moss v4 custom node
    snapref_node_dir = os.path.join(COMFY_ROOT, "custom_nodes", "ComfyUI-SnapRef-Moss")
    if not os.path.isfile(os.path.join(snapref_node_dir, "__init__.py")):
        print("[COMFY] Installing ComfyUI-SnapRef-Moss v4 custom node...", flush=True)
        import zipfile as _zf
        import urllib.request as _ur
        os.makedirs(os.path.join(COMFY_ROOT, "custom_nodes"), exist_ok=True)
        zbytes = _ur.urlopen(
            _ur.Request(
                "https://huggingface.co/0ppxnhximxr/SnapRef-Moss-v4/resolve/main/ComfyUI-SnapRef-Moss.zip",
                headers={"User-Agent": "NovelStudio/1.0"},
            ),
            timeout=60,
        ).read()
        with _zf.ZipFile(io.BytesIO(zbytes)) as zf:
            zf.extractall(os.path.join(COMFY_ROOT, "custom_nodes"))

    os.makedirs(os.path.join(COMFY_ROOT, "input"), exist_ok=True)
    os.makedirs(os.path.join(COMFY_ROOT, "output"), exist_ok=True)

    subprocess.run("pkill -f '/content/ComfyUI_media/main.py' || true", shell=True)
    time.sleep(0.5)
    log_f = open("/content/comfy_media.log", "w", encoding="utf-8")
    COMFY_PROC = subprocess.Popen(
        [
            sys.executable,
            os.path.join(COMFY_ROOT, "main.py"),
            "--listen", "127.0.0.1",
            "--port", "18188",
            "--disable-auto-launch",
            "--disable-metadata",
        ],
        cwd=COMFY_ROOT,
        stdout=log_f,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )
    COMFY_OBJ_INFO_CACHE = None
COMFY_ACTIVE_MODEL_KEY = ""
COMFY_ACTIVE_MODEL_LABEL = ""
LAST_NOVEL_API_KEY = ""


def _is_light_novel_name(name):
    s = str(name or "").lower()
    if not s:
        return False
    if any(k in s for k in ("177b", "flash-next", "122b", "397b", "235b", "270b")):
        return False
    return any(k in s for k in ("muse-30b", "muse-1.5-30b", "30b", "27b", "32b", "35b"))


def _short_novel_label(name):
    s = str(name or "").strip()
    sl = s.lower()
    if "muse" in sl or "30b" in sl:
        return "Muse-30B"
    if "177b" in sl or "flash-next" in sl:
        return "177B"
    if not s:
        return ""
    return os.path.basename(s).replace(".gguf", "")[:18]


def _query_gpu_vram_gb():
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used,memory.total,memory.free", "--format=csv,noheader,nounits"],
            text=True,
            timeout=2,
        ).strip().splitlines()[0]
        parts = [float(x.strip()) / 1024.0 for x in out.split(",")]
        return round(parts[0], 1), round(parts[1], 1), round(parts[2], 1)
    except Exception:
        try:
            if torch.cuda.is_available():
                free_b, total_b = torch.cuda.mem_get_info()
                total_g = total_b / (1024.0 ** 3)
                free_g = free_b / (1024.0 ** 3)
                return round(total_g - free_g, 1), round(total_g, 1), round(free_g, 1)
        except Exception:
            pass
    return 0.0, float(VRAM_GB or 0.0), float(VRAM_GB or 0.0)


def get_live_vram_snapshot():
    import urllib.request as _ur
    used_gb, total_gb, free_gb = _query_gpu_vram_gb()
    novel_loaded = False
    novel_model = ""
    try:
        with _ur.urlopen("http://127.0.0.1:18080/health", timeout=1.0) as hr:
            if hr.status == 200:
                novel_loaded = True
    except Exception:
        novel_loaded = False
    if novel_loaded:
        try:
            hdrs = {}
            if LAST_NOVEL_API_KEY:
                hdrs["Authorization"] = f"Bearer {LAST_NOVEL_API_KEY}"
            req = _ur.Request("http://127.0.0.1:18080/v1/models", headers=hdrs)
            with _ur.urlopen(req, timeout=1.0) as mr:
                md = json.loads(mr.read().decode("utf-8", "ignore") or "{}")
                arr = md.get("data") or md.get("models") or []
                if arr and isinstance(arr[0], dict):
                    novel_model = str(arr[0].get("id") or arr[0].get("name") or "")
        except Exception:
            novel_model = ""
    novel_short = _short_novel_label(novel_model) or ("写作模型" if novel_loaded else "")
    novel_is_light = _is_light_novel_name(novel_model)

    comfy_alive = False
    try:
        with _ur.urlopen("http://127.0.0.1:18188/api/system_stats", timeout=1.0) as cr:
            comfy_alive = (cr.status == 200)
    except Exception:
        comfy_alive = False

    media_key = ""
    media_label = ""
    if comfy_alive and COMFY_ACTIVE_MODEL_KEY:
        threshold = 46.0 if novel_loaded else 10.0
        if used_gb >= threshold:
            media_key = COMFY_ACTIVE_MODEL_KEY
            media_label = COMFY_ACTIVE_MODEL_LABEL or COMFY_ACTIVE_MODEL_KEY

    resident = []
    if novel_loaded:
        resident.append(novel_short)
    if media_label:
        resident.append(media_label)

    can_coexist_write_image = bool(total_gb >= 80.0 and novel_loaded and novel_is_light and media_key != "minimax-h3-video")
    if novel_loaded and novel_is_light and media_key == "moss-image-bf16":
        cap_tag = "⚡ 可边写边画"
    elif novel_loaded and novel_is_light and media_key == "minimax-h3-video":
        cap_tag = "🎬 视频+30B共存"
    elif novel_loaded and novel_is_light:
        cap_tag = "⚡ 生图0秒秒开"
    elif novel_loaded and not novel_is_light:
        cap_tag = "📝 177B独占写作"
    elif media_key == "minimax-h3-video":
        cap_tag = "🎬 视频渲染常驻"
    elif media_key == "moss-image-bf16":
        cap_tag = "🎨 生图常驻（开30B可共存）"
    elif media_key:
        cap_tag = f"🎬 {media_label}常驻"
    else:
        cap_tag = "⚪ 空载待命"

    return {
        "gpu": GPU_NAME,
        "usedGb": used_gb,
        "totalGb": total_gb,
        "freeGb": free_gb,
        "novelLoaded": novel_loaded,
        "novelModel": novel_model,
        "novelShortLabel": novel_short,
        "novelIsLight": novel_is_light,
        "comfyAlive": comfy_alive,
        "mediaResidentKey": media_key,
        "mediaResidentLabel": media_label,
        "residentModels": resident,
        "canCoexistWriteImage": can_coexist_write_image,
        "capabilityTag": cap_tag,
        "parkedInRam": PARKED_IN_RAM,
        "systemRamGb": SYSTEM_RAM_GB,
    }
    for _ in range(150):
        time.sleep(1.0)
        if COMFY_PROC.poll() is not None:
            with open("/content/comfy_media.log", "r", encoding="utf-8", errors="replace") as rf:
                raise RuntimeError(f"ComfyUI exited unexpectedly:\n{rf.read()[-2000:]}")
        if _comfy_is_alive():
            print("[COMFY] Headless ComfyUI ready on 127.0.0.1:18188", flush=True)
            return
    with open("/content/comfy_media.log", "r", encoding="utf-8", errors="replace") as rf:
        raise TimeoutError(f"Timed out waiting for ComfyUI:\n{rf.read()[-1500:]}")


def _get_comfy_obj_info(refresh=False):
    global COMFY_OBJ_INFO_CACHE
    if COMFY_OBJ_INFO_CACHE is None or refresh:
        COMFY_OBJ_INFO_CACHE = _comfy_http_json("GET", "/object_info", timeout=30)
    return COMFY_OBJ_INFO_CACHE


def _comfy_fill_defaults(node_type, explicit_inputs):
    oi = _get_comfy_obj_info()
    spec = (oi.get(node_type) or {}).get("input") or {}
    out = dict(explicit_inputs)
    for sec in ("required",):
        for k, v in (spec.get(sec) or {}).items():
            if k in out:
                continue
            if isinstance(v, (list, tuple)) and len(v) >= 2 and isinstance(v[1], dict) and "default" in v[1]:
                out[k] = v[1]["default"]
            elif isinstance(v, (list, tuple)) and len(v) >= 1 and isinstance(v[0], list) and v[0]:
                out[k] = v[0][0]
    return out


def ensure_comfy_files(specs, hf_token=""):
    from huggingface_hub import hf_hub_download
    mroot = _get_comfy_models_root()
    missing = []
    keep_names = [s[3] for s in specs]
    for repo_id, repo_fn, subdir, local_fn, est_gb in specs:
        dst = os.path.join(mroot, subdir, local_fn)
        if not (os.path.isfile(dst) and os.path.getsize(dst) > 1024 * 1024):
            missing.append((repo_id, repo_fn, subdir, local_fn, est_gb))
    needed_gb = sum(x[4] for x in missing)
    if needed_gb > 0:
        ensure_disk_for_comfy(needed_gb, keep_names)
    for idx, (repo_id, repo_fn, subdir, local_fn, est_gb) in enumerate(missing, 1):
        progress_stage("load", f"下载模型权重 ({idx}/{len(missing)})：{local_fn[:34]}（约 {est_gb:.1f}GB）...", repo_id)
        print(f"[COMFY-DL] ({idx}/{len(missing)}) {repo_id}/{repo_fn} -> {subdir}/{local_fn}", flush=True)
        stage_dir = "/content/_comfy_dl_stage"
        shutil.rmtree(stage_dir, ignore_errors=True)
        os.makedirs(stage_dir, exist_ok=True)
        dl_path = hf_hub_download(
            repo_id=repo_id,
            filename=repo_fn,
            local_dir=stage_dir,
            token=hf_token or os.environ.get("HF_TOKEN") or None,
        )
        dst_dir = os.path.join(mroot, subdir)
        os.makedirs(dst_dir, exist_ok=True)
        dst = os.path.join(dst_dir, local_fn)
        if os.path.exists(dst):
            os.remove(dst)
        shutil.move(dl_path, dst)
        shutil.rmtree(stage_dir, ignore_errors=True)
        print(f"[COMFY-DL] Ready: {dst} ({os.path.getsize(dst) / 1024**3:.2f}GB)", flush=True)
    # Refresh ComfyUI folder caches only if new files were downloaded
    if missing:
        _get_comfy_obj_info(refresh=True)


def _save_b64_to_comfy_input(b64_str, prefix="ns_ref", size=None):
    os.makedirs(os.path.join(COMFY_ROOT, "input"), exist_ok=True)
    if size is not None:
        pil = decode_base64_image(b64_str, size[0], size[1])
    else:
        pil = decode_base64_image_keep_aspect(b64_str, max_pixels=1280 * 1280, max_side=1536)
    fname = f"{prefix}_{int(time.time() * 1000)}_{os.getpid()}_{np.random.randint(1000, 9999)}.png"
    pil.save(os.path.join(COMFY_ROOT, "input", fname), format="PNG")
    return fname


def _submit_comfy_and_wait(prompt_graph, label="ComfyUI 生成中", want_ext="png", timeout_sec=1200):
    cid = f"ns_{int(time.time() * 1000)}"
    t_submit = time.time()
    progress_stage("denoise", label, want_ext)
    resp = _comfy_http_json("POST", "/prompt", {"prompt": prompt_graph, "client_id": cid}, timeout=60)
    if resp.get("node_errors"):
        raise RuntimeError(f"ComfyUI 节点校验错误：{json.dumps(resp['node_errors'], ensure_ascii=False)[:1200]}")
    prompt_id = resp.get("prompt_id")
    if not prompt_id:
        raise RuntimeError(f"ComfyUI 未返回 prompt_id：{json.dumps(resp, ensure_ascii=False)[:600]}")

    out_dir = os.path.join(COMFY_ROOT, "output")
    while time.time() - t_submit < timeout_sec:
        if is_sock_closed(ACTIVE_CLIENT_SOCK):
            try:
                _comfy_http_json("POST", "/interrupt", {}, timeout=5)
            except Exception:
                pass
            raise ClientDisconnectedError("Client disconnected during ComfyUI generation")
        time.sleep(1.5)
        try:
            hist = _comfy_http_json("GET", f"/history/{prompt_id}", timeout=10)
        except Exception:
            continue
        item = hist.get(prompt_id)
        if not item:
            elapsed = int(time.time() - t_submit)
            progress_stage("denoise", f"{label}（已用 {elapsed}s）", want_ext)
            continue
        st = item.get("status") or {}
        if st.get("status_str") == "error":
            msgs = st.get("messages") or []
            err_txt = json.dumps(msgs[-3:], ensure_ascii=False)[:1600]
            raise RuntimeError(f"ComfyUI 执行失败：{err_txt}")
        if st.get("completed") or item.get("outputs"):
            progress_stage("encode", "正在读取生成结果文件...", want_ext)
            outputs = item.get("outputs") or {}
            found_files = []
            for _nid, nout in outputs.items():
                if not isinstance(nout, dict):
                    continue
                for bucket in ("videos", "images", "gifs", "audio"):
                    for finfo in (nout.get(bucket) or []):
                        if isinstance(finfo, dict) and finfo.get("filename"):
                            sub = finfo.get("subfolder") or ""
                            fp = os.path.join(out_dir, sub, finfo["filename"])
                            if os.path.isfile(fp):
                                found_files.append(fp)
            if want_ext == "mp4":
                mp4s = [p for p in found_files if p.lower().endswith(".mp4")]
                if mp4s:
                    with open(mp4s[-1], "rb") as f:
                        return f.read()
                # Fallback: scan newest mp4 written after submit
                disk_mp4s = [
                    p for p in glob.glob(os.path.join(out_dir, "**", "*.mp4"), recursive=True)
                    if os.path.getmtime(p) >= t_submit - 2
                ]
                if disk_mp4s:
                    disk_mp4s.sort(key=lambda p: os.path.getmtime(p))
                    with open(disk_mp4s[-1], "rb") as f:
                        return f.read()
            if found_files:
                with open(found_files[-1], "rb") as f:
                    return f.read()
            raise RuntimeError(f"ComfyUI 已完成但未找到输出文件：{json.dumps(outputs, ensure_ascii=False)[:600]}")
    raise TimeoutError(f"ComfyUI 生成超时（>{timeout_sec}s）")


def _build_save_video_inputs(video_link, prefix):
    oi = _get_comfy_obj_info()
    spec = ((oi.get("SaveVideo") or {}).get("input") or {}).get("required") or {}
    inps = {"video": video_link, "filename_prefix": prefix}
    for k, v in spec.items():
        if k in inps:
            continue
        if k == "format":
            opts = v[0] if isinstance(v, (list, tuple)) and isinstance(v[0], list) else []
            inps[k] = "mp4" if "mp4" in opts else (opts[0] if opts else "auto")
        elif k == "codec":
            opts = v[0] if isinstance(v, (list, tuple)) and isinstance(v[0], list) else []
            inps[k] = "h264" if "h264" in opts else (opts[0] if opts else "auto")
        elif isinstance(v, (list, tuple)) and len(v) >= 2 and isinstance(v[1], dict) and "default" in v[1]:
            inps[k] = v[1]["default"]
    return inps


def run_comfy_moss_image(prompt, neg, width, height, steps=28, seed=None, ref_b64_list=None, hf_token="", lora_strength=None):
    global COMFY_ACTIVE_MODEL_KEY, COMFY_ACTIVE_MODEL_LABEL
    ensure_comfy_server()
    ensure_comfy_files(MOSS_IMAGE_SPECS, hf_token)
    if COMFY_ACTIVE_MODEL_KEY and COMFY_ACTIVE_MODEL_KEY != "moss-image-bf16":
        free_comfy_vram(kill_proc=False)
    COMFY_ACTIVE_MODEL_KEY = "moss-image-bf16"
    COMFY_ACTIVE_MODEL_LABEL = "MOSS-Image"
    w = max(512, min(1536, int(round(width / 16.0) * 16)))
    h = max(512, min(1536, int(round(height / 16.0) * 16)))
    st = max(20, min(40, int(steps or 28)))
    sd = int(seed if seed is not None else np.random.randint(1, 2147483000))
    ls = 0.8 if lora_strength is None else max(0.0, min(1.0, float(lora_strength)))
    pos = prompt.strip()
    pos = re.sub(r"^(?:free|portrait_25d|wai_anime|game3d_asian|zuki_real)\s*,\s*", "", pos, flags=re.I)
    pass
    neg_txt = (neg or "").strip() or "blurry, low quality, bad anatomy, extra limbs, distorted face, watermark, text, signature"

    graph = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "moss_image_base_bf16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3.5_9b_bf16.safetensors", "type": "moss_image", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "flux2-vae_small.safetensors"}},
        
        "5": {"class_type": "SkipLayerGuidanceDiTSimple", "inputs": _comfy_fill_defaults("SkipLayerGuidanceDiTSimple", {"model": ["1", 0], "double_layers": "", "single_layers": "22", "start_percent": 0.0, "end_percent": 0.5})},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": pos}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": neg_txt}},
        "8": {"class_type": "EmptyFlux2LatentImage", "inputs": {"width": w, "height": h, "batch_size": 1}},
    }

    model_out = ["5", 0]
    refs = [r for r in (ref_b64_list or []) if r][:4]
    if refs:
        oi = _get_comfy_obj_info()
        sr_spec = (oi.get("SnapRefMoss") or {}).get("input") or {}
        valid_keys = set((sr_spec.get("required") or {}).keys()) | set((sr_spec.get("optional") or {}).keys())
        sr_in = _comfy_fill_defaults("SnapRefMoss", {
            "model": model_out,
            "vae": ["3", 0],
            "adapter": "snapref_moss_v4.safetensors",
            "strength": 1.0,
            "fidelity": 1.0,
        })
        if "mode" in valid_keys:
            sr_in["mode"] = "Character"
        if "multi_character" in valid_keys:
            sr_in["multi_character"] = len(refs) >= 2
        if "character_strength" in valid_keys:
            sr_in["character_strength"] = 1.0
        for idx, rb in enumerate(refs, 1):
            fname = _save_b64_to_comfy_input(rb, prefix=f"moss_ref{idx}")
            sr_in[f"reference_{idx}"] = fname
            if f"weight_{idx}" in valid_keys:
                sr_in[f"weight_{idx}"] = 1.0
        graph["9"] = {"class_type": "SnapRefMoss", "inputs": sr_in}
        model_out = ["9", 0]

    graph["10"] = {"class_type": "KSampler", "inputs": {
        "model": model_out,
        "positive": ["6", 0],
        "negative": ["7", 0],
        "latent_image": ["8", 0],
        "seed": sd,
        "steps": st,
        "cfg": 4.0,
        "sampler_name": "euler",
        "scheduler": "simple",
        "denoise": 1.0,
    }}
    graph["11"] = {"class_type": "VAEDecode", "inputs": {"samples": ["10", 0], "vae": ["3", 0]}}
    graph["12"] = {"class_type": "SaveImage", "inputs": {"images": ["11", 0], "filename_prefix": "ns_moss"}}
    label = f"MOSS-Image BF16 {'+ SnapRef v4 锁脸' if refs else '文生图'} 生成中"
    png_bytes = _submit_comfy_and_wait(graph, label=label, want_ext="png", timeout_sec=600)
    return Image.open(io.BytesIO(png_bytes)).convert("RGB"), bool(refs)


def run_comfy_ltx25_video(prompt, neg, width, height, duration_sec=5, seed=None, ref_b64="", hf_token=""):
    global COMFY_ACTIVE_MODEL_KEY, COMFY_ACTIVE_MODEL_LABEL
    ensure_comfy_server()
    ensure_comfy_files(LTX25_VIDEO_SPECS, hf_token)
    if COMFY_ACTIVE_MODEL_KEY and COMFY_ACTIVE_MODEL_KEY != "ltx-25-video":
        free_comfy_vram(kill_proc=False)
    COMFY_ACTIVE_MODEL_KEY = "ltx-25-video"
    COMFY_ACTIVE_MODEL_LABEL = "LTX-2.5"
    w2 = max(512, min(1536, int(round(width / 64.0) * 64)))
    h2 = max(512, min(1536, int(round(height / 64.0) * 64)))
    w1, h1 = w2 // 2, h2 // 2
    dur = max(2, min(10, int(round(float(duration_sec or 5)))))
    fps = 24
    length = ((dur * fps) // 8) * 8 + 1
    sd = int(seed if seed is not None else np.random.randint(1, 2147483000))
    raw_prompt = str(prompt or "").strip()
    en_prompt = to_english(raw_prompt).strip() if has_cjk(raw_prompt) else raw_prompt
    if not ref_b64 and len(en_prompt.split()) < 10:
        en_prompt = f"Realistic natural live-action video shot, steady camera, clear detailed subject and natural movement, crisp focus, realistic ambient sound, no background music: {en_prompt}."
    print(f"[LTX25] Final prompt: {en_prompt[:180]}", flush=True)
    neg_txt = (neg or "").strip() or "low quality, worst quality, blurry, watermark, text, static, frozen, distorted face, extra limbs"

    oi = _get_comfy_obj_info()
    dual_cfg_spec = ((oi.get("LTXVDualCFGGuider") or {}).get("input") or {}).get("required") or {}
    def _dual_cfg(model_l, pos_l, neg_l):
        d = {"model": model_l, "positive": pos_l, "negative": neg_l}
        for k, v in dual_cfg_spec.items():
            if k not in d:
                if "cfg" in k.lower():
                    d[k] = 1.0
                elif isinstance(v, (list, tuple)) and len(v) >= 2 and isinstance(v[1], dict) and "default" in v[1]:
                    d[k] = v[1]["default"]
        return d

    graph = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "ltx-2.5-fp8.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "gemma4_12b_int8.safetensors", "type": "ltxv", "device": "default"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "ltx-2.5-video-vae-bf16.safetensors"}},
        "4": {"class_type": "VAELoader", "inputs": {"vae_name": "ltx-2.5-audio-vae-bf16.safetensors"}},
        "5": {"class_type": "LatentUpscaleModelLoader", "inputs": {"model_name": "ltx-2.5-latent-spatial-upscaler-x2-bf16-1.0.safetensors"}},
        "6": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": en_prompt}},
        "7": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["2", 0], "text": neg_txt}},
        "8": {"class_type": "LTXVConditioning", "inputs": {"positive": ["6", 0], "negative": ["7", 0], "frame_rate": float(fps)}},
        "9": {"class_type": "EmptyLTXVLatentVideo", "inputs": {"width": w1, "height": h1, "length": length, "batch_size": 1}},
        "10": {"class_type": "LTXVEmptyLatentAudio", "inputs": _comfy_fill_defaults("LTXVEmptyLatentAudio", {"audio_vae": ["4", 0], "frames_number": length, "frame_rate": fps, "batch_size": 1})},
    }

    s1_video_latent = ["9", 0]
    if ref_b64:
        fn1 = _save_b64_to_comfy_input(ref_b64, prefix="ltx_s1", size=(w1, h1))
        graph["11"] = {"class_type": "LoadImage", "inputs": {"image": fn1}}
        graph["12"] = {"class_type": "LTXVPreprocess", "inputs": {"image": ["11", 0], "img_compression": 18}}
        graph["13"] = {"class_type": "LTXVImgToVideoInplace", "inputs": _comfy_fill_defaults("LTXVImgToVideoInplace", {"vae": ["3", 0], "image": ["12", 0], "latent": ["9", 0], "strength": 0.75, "bypass": False})}
        s1_video_latent = ["13", 0]

    graph["14"] = {"class_type": "LTXVConcatAVLatent", "inputs": {"video_latent": s1_video_latent, "audio_latent": ["10", 0]}}
    graph["15"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": sd}}
    graph["16"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler_ancestral"}}
    graph["17"] = {"class_type": "ManualSigmas", "inputs": {"sigmas": "1.0, 0.99375, 0.9875, 0.98125, 0.975, 0.909375, 0.725, 0.421875, 0.0"}}
    graph["18"] = {"class_type": "LTXVDualCFGGuider", "inputs": _dual_cfg(["1", 0], ["8", 0], ["8", 1])}
    graph["19"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["15", 0], "guider": ["18", 0], "sampler": ["16", 0], "sigmas": ["17", 0], "latent_image": ["14", 0]}}
    graph["20"] = {"class_type": "LTXVSeparateAVLatent", "inputs": {"av_latent": ["19", 0]}}
    graph["21"] = {"class_type": "LTXVLatentUpsampler", "inputs": {"samples": ["20", 0], "upscale_model": ["5", 0], "vae": ["3", 0]}}

    s2_video_latent = ["21", 0]
    if ref_b64:
        fn2 = _save_b64_to_comfy_input(ref_b64, prefix="ltx_s2", size=(w2, h2))
        graph["22"] = {"class_type": "LoadImage", "inputs": {"image": fn2}}
        graph["23"] = {"class_type": "LTXVPreprocess", "inputs": {"image": ["22", 0], "img_compression": 18}}
        graph["24"] = {"class_type": "LTXVImgToVideoInplace", "inputs": _comfy_fill_defaults("LTXVImgToVideoInplace", {"vae": ["3", 0], "image": ["23", 0], "latent": ["21", 0], "strength": 1.0, "bypass": False})}
        s2_video_latent = ["24", 0]

    graph["25"] = {"class_type": "LTXVConcatAVLatent", "inputs": {"video_latent": s2_video_latent, "audio_latent": ["20", 1]}}
    graph["26"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": sd + 1}}
    graph["27"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler_ancestral"}}
    graph["28"] = {"class_type": "ManualSigmas", "inputs": {"sigmas": "0.85, 0.7250, 0.4219, 0.0"}}
    graph["29"] = {"class_type": "LTXVDualCFGGuider", "inputs": _dual_cfg(["1", 0], ["8", 0], ["8", 1])}
    graph["30"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["26", 0], "guider": ["29", 0], "sampler": ["27", 0], "sigmas": ["28", 0], "latent_image": ["25", 0]}}
    graph["31"] = {"class_type": "LTXVSeparateAVLatent", "inputs": {"av_latent": ["30", 0]}}
    graph["32"] = {"class_type": "VAEDecodeTiled", "inputs": _comfy_fill_defaults("VAEDecodeTiled", {"samples": ["31", 0], "vae": ["3", 0], "tile_size": 512, "overlap": 64, "temporal_size": 64, "temporal_overlap": 16})}
    graph["33"] = {"class_type": "LTXVAudioVAEDecode", "inputs": {"samples": ["31", 1], "audio_vae": ["4", 0]}}
    graph["34"] = {"class_type": "CreateVideo", "inputs": _comfy_fill_defaults("CreateVideo", {"images": ["32", 0], "audio": ["33", 0], "fps": fps})}
    graph["35"] = {"class_type": "SaveVideo", "inputs": _build_save_video_inputs(["34", 0], "ns_ltx25")}
    return _submit_comfy_and_wait(graph, label=f"LTX-2.5 音画视频生成中（{w2}×{h2} · {dur}秒）", want_ext="mp4", timeout_sec=1200)


def run_comfy_minimax_h3_video(prompt, width, height, duration_sec=5, seed=None, ref_b64_list=None, hf_token=""):
    global COMFY_ACTIVE_MODEL_KEY, COMFY_ACTIVE_MODEL_LABEL
    ensure_comfy_server()
    ensure_comfy_files(MINIMAX_H3_VIDEO_SPECS, hf_token)
    if COMFY_ACTIVE_MODEL_KEY and COMFY_ACTIVE_MODEL_KEY != "minimax-h3-video":
        free_comfy_vram(kill_proc=False)
    COMFY_ACTIVE_MODEL_KEY = "minimax-h3-video"
    COMFY_ACTIVE_MODEL_LABEL = "MiniMax-H3"
    # MiniMax-H3 expects multiples of 32
    w = max(512, min(1344, int(round(width / 32.0) * 32)))
    h = max(512, min(1344, int(round(height / 32.0) * 32)))
    dur = max(2, min(10, int(round(float(duration_sec or 5)))))
    raw_f = max(5, int(round(dur * 24)))
    length = raw_f + (5 - (raw_f % 17)) % 17
    sd = int(seed if seed is not None else np.random.randint(1, 2147483000))

    graph = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "minimax_h3_bf16.safetensors", "weight_dtype": "default"}},
        "2": {"class_type": "MiniMaxH3SigmaShift", "inputs": {"model": ["1", 0], "shift_video": 12.0, "shift_audio": 3.0}},
        "3": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_32b_minimax_h3_int8_convrot.safetensors", "type": "minimax", "device": "default"}},
        "4": {"class_type": "VAELoader", "inputs": {"vae_name": "minimax_h3_video_vae_fp16.safetensors"}},
        "5": {"class_type": "VAELoader", "inputs": {"vae_name": "minimax_h3_audio_vae_fp32.safetensors"}},
    }

    refs = [r for r in (ref_b64_list or []) if r][:3]
    raw_mm_prompt = str(prompt or "").strip()
    mm_prompt = raw_mm_prompt
    if has_cjk(raw_mm_prompt) and "subject_definitions:" not in raw_mm_prompt.lower():
        en_mm = to_english(raw_mm_prompt).strip()
        if refs:
            mm_prompt = (
                f"subject_definitions:\n<Subject 1> is the main subject shown in <Picture 1>.\n\n"
                f"summary:\n[reference generation] A {dur}-second smooth video continuing <Picture 1>: {en_mm}\n\n"
                f"detailed_description:\nMatch the exact visual style and appearance of <Picture 1>. {en_mm}. "
                f"Use 1 to 2 slow, continuous physically grounded actions with subtle natural micro-physics (breath, hair, cloth, lighting), steady or gentle camera motion, and clean unmerged limbs and hands.\n\n"
                f"overall_soundscape:\nNatural ambient room tone and concrete physical foley sounds matching the action, no background music."
            )
        else:
            mm_prompt = (
                f"subject_definitions:\n<Subject 1> is an authentic East Asian subject depicted in the scene ({en_mm}).\n\n"
                f"summary:\nA {dur}-second cinematic live-action shot: {en_mm}\n\n"
                f"detailed_description:\nCrisp detailed visual rendering, authentic East Asian facial features, natural lighting. {en_mm}. "
                f"Smooth continuous realistic motion, gentle camera movement, clean unmerged hands and limbs.\n\n"
                f"overall_soundscape:\nNatural ambient sound and concrete foley matching the action, no background music."
            )
        print(f"[MMH3] Auto-structured Chinese prompt -> {mm_prompt[:200]}", flush=True)

    r2v_in = _comfy_fill_defaults("MiniMaxH3ReferenceToVideo", {
        "clip": ["3", 0],
        "vae": ["4", 0],
        "audio_vae": ["5", 0],
        "prompt": mm_prompt,
        "width": w,
        "height": h,
        "length": length,
    })

    if refs:
        oi = _get_comfy_obj_info()
        r2v_opt = ((oi.get("MiniMaxH3ReferenceToVideo") or {}).get("input") or {}).get("optional") or {}
        ag_spec = r2v_opt.get("ref_images")
        print(f"[COMFY] MiniMaxH3ReferenceToVideo ref_images schema: {str(ag_spec)[:300]}", flush=True)
        for idx, rb in enumerate(refs):
            nid = str(20 + idx)
            fn = _save_b64_to_comfy_input(rb, prefix=f"mmh3_ref{idx+1}")
            graph[nid] = {"class_type": "LoadImage", "inputs": {"image": fn}}
            r2v_in[f"ref_images.ref_image_{idx}"] = [nid, 0]

    graph["6"] = {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": r2v_in}
    graph["7"] = {"class_type": "RandomNoise", "inputs": {"noise_seed": sd}}
    graph["8"] = {"class_type": "BasicGuider", "inputs": {"model": ["2", 0], "conditioning": ["6", 0]}}
    graph["9"] = {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}}
    graph["10"] = {"class_type": "BasicScheduler", "inputs": {"model": ["2", 0], "scheduler": "simple", "steps": 8, "denoise": 1.0}}
    graph["11"] = {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["7", 0], "guider": ["8", 0], "sampler": ["9", 0], "sigmas": ["10", 0], "latent_image": ["6", 1]}}
    graph["12"] = {"class_type": "VAEDecode", "inputs": {"samples": ["11", 0], "vae": ["4", 0]}}
    graph["13"] = {"class_type": "VAEDecodeAudio", "inputs": {"samples": ["11", 0], "vae": ["5", 0]}}
    graph["14"] = {"class_type": "CreateVideo", "inputs": _comfy_fill_defaults("CreateVideo", {"images": ["12", 0], "audio": ["13", 0], "fps": 24})}
    graph["15"] = {"class_type": "SaveVideo", "inputs": _build_save_video_inputs(["14", 0], "ns_mmh3")}
    return _submit_comfy_and_wait(graph, label=f"MiniMax-H3 BF16 8步音画视频生成中（{w}×{h} · {dur}秒）", want_ext="mp4", timeout_sec=1500)


def clear_pipeline():
    global LOADED_TASK, LOADED_MODEL_KEY, LOADED_MODEL, PIPELINE, PROCESSOR, MATTING_MODEL, PARKED_IN_RAM, STAGE1_POSE_PIPE, STAGE1_POSE_KEY, STAGE1_POSE_PARKED
    free_comfy_vram(kill_proc=False)
    PIPELINE = None
    PROCESSOR = None
    MATTING_MODEL = None
    LOADED_TASK = "none"
    LOADED_MODEL_KEY = ""
    LOADED_MODEL = ""
    PARKED_IN_RAM = False
    STAGE1_POSE_PIPE = None
    STAGE1_POSE_KEY = ""
    STAGE1_POSE_PARKED = False
    HOT_IMAGE_CACHE.clear()
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    drop_media_file_page_cache()


def park_pipeline_to_ram(drop_cache=True):
    """Park active pipeline into high-capacity CPU RAM (e.g. G4 176GB) to free 100% GPU VRAM in ~2s without losing weights or fused LoRAs."""
    global MATTING_MODEL, TRANSLATOR, PARKED_IN_RAM, STAGE1_POSE_PIPE, STAGE1_POSE_KEY, STAGE1_POSE_PARKED
    free_comfy_vram(kill_proc=False)
    t0 = time.time()
    MATTING_MODEL = None
    if TRANSLATOR is not None:
        try:
            TRANSLATOR[1].to("cpu")
        except Exception:
            pass
    # 仅在需要给 103.7GB 177B 腾页缓存时才释放 safetensors 磁盘页缓存；Muse-30B 等轻模型保留 177GB RAM 三模型全热缓存！
    if drop_cache:
        drop_media_file_page_cache()
    if STAGE1_POSE_PIPE is not None:
        if SYSTEM_RAM_GB >= 130.0 and VRAM_GB >= 60.0 and hasattr(STAGE1_POSE_PIPE, "to"):
            if not STAGE1_POSE_PARKED:
                STAGE1_POSE_PIPE.to("cpu")
                STAGE1_POSE_PARKED = True
        else:
            STAGE1_POSE_PIPE = None
            STAGE1_POSE_KEY = ""
            STAGE1_POSE_PARKED = False
    if PIPELINE is not None:
        # Only hot-park full pipeline in CPU RAM when host RAM >= 130GB and full-CUDA placement was used (no group-offload hooks)
        if SYSTEM_RAM_GB >= 130.0 and VRAM_GB >= 60.0 and hasattr(PIPELINE, "to"):
            if not PARKED_IN_RAM:
                PIPELINE.to("cpu")
                PARKED_IN_RAM = True
                if LOADED_MODEL_KEY in HOT_IMAGE_CACHE:
                    HOT_IMAGE_CACHE[LOADED_MODEL_KEY]["on_gpu"] = False
                print(f"[HOT-PARK] Parked {LOADED_MODEL_KEY} to {SYSTEM_RAM_GB}GB CPU RAM in {time.time() - t0:.2f}s", flush=True)
        else:
            clear_pipeline()
    for _hk, _he in list(HOT_IMAGE_CACHE.items()):
        if _he.get("pipe") is not None and _he.get("on_gpu"):
            if SYSTEM_RAM_GB >= 130.0 and VRAM_GB >= 60.0 and hasattr(_he["pipe"], "to"):
                try:
                    _he["pipe"].to("cpu")
                    _he["on_gpu"] = False
                    print(f"[HOT-PARK] Parked cached {_hk} to {SYSTEM_RAM_GB}GB CPU RAM", flush=True)
                except Exception:
                    HOT_IMAGE_CACHE.pop(_hk, None)
            else:
                HOT_IMAGE_CACHE.pop(_hk, None)
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.synchronize()
        torch.cuda.empty_cache()
        try:
            torch.cuda.ipc_collect()
        except Exception:
            pass


def resume_pipeline_to_gpu():
    """Move RAM-parked pipeline straight back to CUDA VRAM in ~3.5s (skipping disk I/O and LoRA fusion)."""
    global PARKED_IN_RAM
    if PIPELINE is not None and PARKED_IN_RAM:
        t0 = time.time()
        progress_stage("load", "正在从系统内存极速热唤醒生图模型回显存...", LOADED_MODEL_KEY)
        PIPELINE.to("cuda")
        PARKED_IN_RAM = False
        if LOADED_MODEL_KEY in HOT_IMAGE_CACHE:
            HOT_IMAGE_CACHE[LOADED_MODEL_KEY]["on_gpu"] = True
        if torch.cuda.is_available():
            torch.cuda.synchronize()
        print(f"[HOT-RESUME] Resumed {LOADED_MODEL_KEY} CPU RAM -> CUDA in {time.time() - t0:.2f}s", flush=True)
        return True
    return False


def ensure_stage1_pose_pipe(pose_key="noobai-xl-vpred", hf_token=""):
    """Load/resume co-resident SDXL Stage-1 pose/action blueprint engine (NoobAI-XL V-Pred / WAI-Illustrious)."""
    global STAGE1_POSE_PIPE, STAGE1_POSE_KEY, STAGE1_POSE_PARKED
    key = (pose_key or "noobai-xl-vpred").strip()
    if key not in ("noobai-xl-vpred", "wai-illustrious-v16"):
        key = "noobai-xl-vpred"
    if STAGE1_POSE_PIPE is not None and STAGE1_POSE_KEY == key:
        if STAGE1_POSE_PARKED:
            t0 = time.time()
            STAGE1_POSE_PIPE.to("cuda")
            STAGE1_POSE_PARKED = False
            if torch.cuda.is_available():
                torch.cuda.synchronize()
            log(f"[STAGE1] Resumed {key} CPU -> CUDA in {time.time() - t0:.2f}s")
        return STAGE1_POSE_PIPE, key
    STAGE1_POSE_PIPE = None
    STAGE1_POSE_KEY = ""
    STAGE1_POSE_PARKED = False
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline

    if key == "wai-illustrious-v16":
        model_id = "Ine007/waiIllustriousSDXL_v160"
        progress_stage("load", "正在加载阶段1动作导演模型 (WAI-Illustrious v16)...", key)
        try:
            s1_pipe = StableDiffusionXLPipeline.from_pretrained(
                resolve_hf_source(model_id), torch_dtype=torch.float16
            ).to("cuda")
        except Exception:
            model_id = "MX4T/Illustrious-XL-v2.0-diffusers"
            s1_pipe = StableDiffusionXLPipeline.from_pretrained(
                resolve_hf_source(model_id), torch_dtype=torch.float16
            ).to("cuda")
        s1_pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(s1_pipe.scheduler.config)
    else:
        model_id = "Laxhar/noobai-XL-Vpred-1.0"
        progress_stage("load", "正在加载阶段1多人动作导演模型 (NoobAI-XL V-Pred)...", key)
        s1_pipe = StableDiffusionXLPipeline.from_pretrained(
            resolve_hf_source(model_id), torch_dtype=torch.float16
        ).to("cuda")
        s1_pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(
            s1_pipe.scheduler.config,
            prediction_type="v_prediction",
            rescale_betas_zero_snr=True,
            timestep_spacing="trailing",
        )
    STAGE1_POSE_PIPE = s1_pipe
    STAGE1_POSE_KEY = key
    STAGE1_POSE_PARKED = False
    drop_media_file_page_cache()
    log(f"[STAGE1] Loaded {model_id} for multi-char pose/layout staging")
    return STAGE1_POSE_PIPE, key


ANIMA_WORKER_VERSION = "20261220-r4"
ANIMA_WORKER_CODE = """# version: 20261220-r4
import argparse
import hashlib
import importlib.util
import os
import subprocess
import sys
import time
from pathlib import Path

os.environ["HF_HOME"] = os.environ.get("HF_HOME", "/content/hf_cache")
os.environ["HUGGINGFACE_HUB_CACHE"] = os.path.join(os.environ["HF_HOME"], "hub")
os.environ["PYTORCH_CUDA_ALLOC_CONF"] = "expandable_segments:True"

WORK_ROOT = Path("/content/snapref_work")
COMFY_DIR = WORK_ROOT / "ComfyUI"
SNAPREF_REPO_DIR = WORK_ROOT / "snapref_repo"
COMFY_REVISION = "0decb39ee5b5e17c200334589fc317dbbe98310e"
ANIMA_REVISION = "f973fc41ec7545364ac9776c2440285f43ff2a30"
SNAPREF_SHA256 = "bb386052eb97e8339c26711c05d297fbd5e7e555dedf29ab2f01542b62bbc655"


def ensure_deps():
    checks = [
        ("comfy_aimdo", "comfy-aimdo==0.6.0"),
        ("comfy_kitchen", "comfy-kitchen==0.2.41"),
        ("spandrel", "spandrel"),
        ("blake3", "blake3"),
        ("trampoline", "trampoline"),
        ("torchsde", "torchsde"),
        ("av", "av"),
    ]
    missing = [pkg for mod, pkg in checks if importlib.util.find_spec(mod) is None]
    if missing:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "--no-deps"] + missing, check=True)


def ensure_weights(use_snapref=False):
    WORK_ROOT.mkdir(parents=True, exist_ok=True)
    if not (COMFY_DIR / ".git").exists():
        COMFY_DIR.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", str(COMFY_DIR)], check=True)
        subprocess.run(["git", "-C", str(COMFY_DIR), "fetch", "--depth", "1", "https://github.com/Comfy-Org/ComfyUI.git", COMFY_REVISION], check=True)
        subprocess.run(["git", "-C", str(COMFY_DIR), "checkout", "--detach", COMFY_REVISION], check=True)

    from huggingface_hub import hf_hub_download, snapshot_download

    cache_dir = os.path.join(os.environ["HF_HOME"], "hub")
    model_path = hf_hub_download(
        "circlestone-labs/Anima",
        "split_files/diffusion_models/anima-base-v1.0.safetensors",
        revision=ANIMA_REVISION,
        cache_dir=cache_dir,
    )
    clip_path = hf_hub_download(
        "circlestone-labs/Anima",
        "split_files/text_encoders/qwen_3_06b_base.safetensors",
        revision=ANIMA_REVISION,
        cache_dir=cache_dir,
    )
    vae_path = hf_hub_download(
        "circlestone-labs/Anima",
        "split_files/vae/qwen_image_vae.safetensors",
        revision=ANIMA_REVISION,
        cache_dir=cache_dir,
    )
    adapter_path = ""
    if use_snapref:
        adapter_file = SNAPREF_REPO_DIR / "snapref_v3.safetensors"
        node_init = SNAPREF_REPO_DIR / "comfyui" / "snapref" / "__init__.py"
        if not adapter_file.exists() or not node_init.exists():
            snapshot_download(
                repo_id="0ppxnhximxr/snapref-v3",
                local_dir=str(SNAPREF_REPO_DIR),
                allow_patterns=["snapref_v3.safetensors", "comfyui/snapref/*"],
            )
        adapter_path = str(adapter_file)
    return adapter_path, model_path, clip_path, vae_path


def to_pixels(image):
    import numpy as np
    import torch
    from PIL import Image, ImageOps
    image = ImageOps.exif_transpose(image).convert("RGBA")
    bg = Image.new("RGBA", image.size, "white")
    image = Image.alpha_composite(bg, image).convert("RGB")
    return torch.from_numpy(np.asarray(image).astype(np.float32) / 255.0)[None]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--prompt", required=True)
    ap.add_argument("--neg", default="")
    ap.add_argument("--width", type=int, default=1216)
    ap.add_argument("--height", type=int, default=832)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--steps", type=int, default=28)
    ap.add_argument("--cfg", type=float, default=4.5)
    ap.add_argument("--refs", default="")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    ref_paths = [p.strip() for p in args.refs.split(",") if p.strip() and os.path.isfile(p.strip())][:2]
    ensure_deps()
    adapter_path, model_path, clip_path, vae_path = ensure_weights(use_snapref=bool(ref_paths))

    import numpy as np
    import torch
    from PIL import Image

    sys.path.insert(0, str(COMFY_DIR))
    import comfy.options
    comfy.options.enable_args_parsing()
    saved_argv = sys.argv
    sys.argv = [
        sys.argv[0], "--highvram", "--disable-dynamic-vram",
        "--disable-fast-disk", "--disable-pinned-memory", "--use-pytorch-cross-attention",
    ]
    from comfy.cli_args import args as _cargs  # noqa: F401
    sys.argv = saved_argv

    import comfy.model_management as mm
    import comfy.sample
    import comfy.sd
    import comfy.utils
    import folder_paths

    t0 = time.time()
    w = max(512, min(1344, (int(args.width) // 16) * 16))
    h = max(512, min(1344, (int(args.height) // 16) * 16))

    MODEL = comfy.sd.load_diffusion_model(model_path, model_options={"dtype": torch.bfloat16}, disable_dynamic=True)
    CLIP = comfy.sd.load_clip(
        ckpt_paths=[clip_path],
        clip_type=comfy.sd.CLIPType.STABLE_DIFFUSION,
        model_options={"initial_device": torch.device("cpu")},
    )
    VAE = comfy.sd.VAE(sd=comfy.utils.load_torch_file(vae_path))

    snapref = None
    if ref_paths and adapter_path:
        folder_paths.add_model_folder_path("loras", str(Path(adapter_path).parent))
        snapref_init = SNAPREF_REPO_DIR / "comfyui" / "snapref" / "__init__.py"
        spec = importlib.util.spec_from_file_location("snapref","modules"].values():
                weights[0], weights[1] = weights[0].to("cuda"), weights[1].to("cuda")
        ADAPTER.install(MODEL.get_model_object("diffusion_model"))
        for streams in ADAPTER.lora.values():
            for weights in streams.values():
                weights[0], weights[1] = weights[0].to("cuda"), weights[1].to("cuda")
        if ADAPTER.mode_embed is not None:
            ADAPTER.mode_embed = ADAPTER.mode_embed.to("cuda")

    mm.load_models_gpu([MODEL, CLIP.patcher, VAE.patcher], force_full_load=True)

    with torch.inference_mode():
        model = MODEL
        if snapref is not None and ref_paths:
            pxs = [to_pixels(Image.open(p)) for p in ref_paths]
            px1 = pxs[0]
            px2 = pxs[1] if len(pxs) > 1 else None
            model, = snapref.SnapRef().apply(
                MODEL, CLIP, VAE, px1, Path(adapter_path).name, "char", False, 1.0,
                image_2=px2, image_3=None, multi_layout="separate",
                weight_1=1.0, weight_2=1.0, weight_3=1.0,
                fidelity=1.0, two_characters=(len(pxs) >= 2),
            )
        pos_prompt = args.prompt.strip()
        if "anime coloring" not in pos_prompt.lower():
            pos_prompt = "anime coloring, clean anime lineart, Japanese anime illustration, " + pos_prompt
        positive = CLIP.encode_from_tokens_scheduled(CLIP.tokenize(pos_prompt))
        negative = CLIP.encode_from_tokens_scheduled(CLIP.tokenize(args.neg or ""))
        latent = torch.zeros((1, 16, h // 8, w // 8), device="cpu")
        latent = comfy.sample.fix_empty_latent_channels(model, latent)
        noise = comfy.sample.prepare_noise(latent, int(args.seed))
        samples = comfy.sample.sample(
            model, noise, int(args.steps), float(args.cfg), "euler", "simple",
            positive, negative, latent, seed=int(args.seed),
        )
        decoded = VAE.decode(samples)
        arr = decoded.reshape(-1, *decoded.shape[-3:])[0].detach().cpu().numpy()
        img = Image.fromarray(np.clip(arr * 255.0, 0, 255).astype(np.uint8))
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        img.save(args.out)
    print(f"ANIMA_S1_OK out={args.out} sec={time.time() - t0:.2f} refs={len(ref_paths)}", flush=True)


if __name__ == "__main__":
    main()
"""


def _ensure_anima_worker_script():
    worker_path = "/content/anima_stage1_worker.py"
    marker = f"# version: {ANIMA_WORKER_VERSION}"
    try:
        if os.path.isfile(worker_path):
            with open(worker_path, "r", encoding="utf-8", errors="ignore") as rf:
                head = rf.read(200)
            if marker in head:
                return worker_path
    except Exception:
        pass
    with open(worker_path, "w", encoding="utf-8") as wf:
        wf.write(ANIMA_WORKER_CODE)
    return worker_path


def _run_anima_stage1_subprocess(prompt, neg, width, height, seed, ref_pils=None):
    global PARKED_IN_RAM
    temp_parked = False
    if PIPELINE is not None and not PARKED_IN_RAM and VRAM_GB < 75.0 and hasattr(PIPELINE, "to"):
        PIPELINE.to("cpu")
        PARKED_IN_RAM = True
        temp_parked = True
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    worker_path = _ensure_anima_worker_script()
    ts = int(time.time() * 1000)
    tmp_files = []
    ref_paths = []
    out_path = f"/tmp/anima_s1_out_{ts}.png"
    tmp_files.append(out_path)
    try:
        for i, pil_im in enumerate((ref_pils or [])[:2]):
            if pil_im is None:
                continue
            rp = f"/tmp/anima_s1_ref_{ts}_{i}.png"
            pil_im.convert("RGB").save(rp)
            tmp_files.append(rp)
            ref_paths.append(rp)

        # Preserve exact aspect ratio at Anima sweet-spot resolution (~1.0MP) so Stage-2 Qwen never outpaints 16:9 sideways and invents extra heads/limbs!
        ar = float(width) / max(1.0, float(height))
        if ar >= 1.60:
            s1_w, s1_h = 1344, 768
        elif ar >= 1.20:
            s1_w, s1_h = 1152, 896
        elif ar <= 0.62:
            s1_w, s1_h = 768, 1344
        elif ar <= 0.85:
            s1_w, s1_h = 896, 1152
        else:
            s1_w, s1_h = 1024, 1024

        cmd = [
            sys.executable, worker_path,
            "--prompt", str(prompt or ""),
            "--neg", str(neg or ""),
            "--width", str(s1_w),
            "--height", str(s1_h),
            "--seed", str(int(seed) % 2147483647),
            "--steps", "28",
            "--cfg", "4.5",
            "--out", out_path,
        ]
        if ref_paths:
            cmd.extend(["--refs", ",".join(ref_paths)])

        res = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if res.returncode != 0 or not os.path.isfile(out_path):
            tail = ((res.stderr or "") + "\n" + (res.stdout or "")).strip()[-1000:]
            raise RuntimeError(f"Anima Stage-1 exited {res.returncode}: {tail}")
        log(f"[STAGE1-ANIMA] {(res.stdout or '').strip().splitlines()[-1] if (res.stdout or '').strip() else 'OK'}")
        with Image.open(out_path) as im_f:
            return im_f.convert("RGB").copy()
    finally:
        for p in tmp_files:
            try:
                if os.path.exists(p):
                    os.remove(p)
            except Exception:
                pass
        drop_media_file_page_cache()
        if temp_parked and PIPELINE is not None and PARKED_IN_RAM:
            resume_pipeline_to_gpu()


def _crop_face_for_stage2_identity(pil_img):
    """Crop upper head/hair/glasses region from studio portrait so Stage-2 Qwen2.1 swaps ONLY identity without leaking studio shirts or flat backgrounds."""
    im = pil_img.convert("RGB")
    w, h = im.size
    if w < 120 or h < 120:
        return im
    # Only crop upright portrait/half-body shots; leave wide landscapes untouched
    if h >= w * 0.92:
        x1 = int(w * 0.16)
        x2 = int(w * 0.84)
        y1 = 0
        y2 = int(h * 0.50)
        cropped = im.crop((x1, y1, x2, y2))
        if cropped.width >= 96 and cropped.height >= 96:
            return cropped
    return im
def _park_stage1_pose_pipe():
    global STAGE1_POSE_PIPE, STAGE1_POSE_KEY, STAGE1_POSE_PARKED
    if STAGE1_POSE_PIPE is None:
        return
    if SYSTEM_RAM_GB >= 100.0 and hasattr(STAGE1_POSE_PIPE, "to"):
        if not STAGE1_POSE_PARKED:
            STAGE1_POSE_PIPE.to("cpu")
            STAGE1_POSE_PARKED = True
    else:
        STAGE1_POSE_PIPE = None
        STAGE1_POSE_KEY = ""
        STAGE1_POSE_PARKED = False
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def _run_stage1_pose_draft_and_gate(
    pose_prompt,
    pose_neg,
    width,
    height,
    is_explicit=False,
    pose_model_key="anima-v1",
    hf_token="",
    qwen_pipe_for_qc=None,
    qc_summary="",
    expected_meta=None,
    ref_imgs_for_stage1=None,
):
    """Stage 1: Draft pose/layout/interaction via isolated Anima v1.0 (+ SnapRef char refs) or SDXL fallback."""
    global PARKED_IN_RAM
    requested_pose_key = str(pose_model_key or "anima-v1").strip()
    s1_w = max(512, min(1344, (int(width) // 64) * 64))
    s1_h = max(512, min(1344, (int(height) // 64) * 64))
    prefix = "masterpiece, best quality, score_7, " if requested_pose_key == "anima-v1" else "masterpiece, best quality, absurdres, newest, "
    if is_explicit:
        pass
    full_pos = f"{prefix}{pose_prompt}" if requested_pose_key == "anima-v1" else f"{prefix}clean detailed anime illustration, clear limbs, distinct characters, {pose_prompt}"
    base_neg = (
        "lowres, bad anatomy, bad hands, extra digits, fewer digits, missing fingers, extra fingers, "
        "extra limbs, extra arms, extra legs, fused bodies, conjoined, mutated hands, duplicate face, "
        "censored, mosaic censoring, bar censor, worst quality, low quality, jpeg artifacts, signature, "
        "watermark, text, speech bubble, comic text, split panel, 3d, photorealistic"
    )
    full_neg = f"{base_neg}, {pose_neg}".strip(", ") if pose_neg else base_neg
    if isinstance(expected_meta, dict) and expected_meta.get("expectNoCameraGaze"):
        full_neg = (
            "looking at viewer, looking at camera, eye contact, direct eye contact, "
            "staring at camera, head turned toward camera, facing viewer, " + full_neg
        ).strip(", ")

    if requested_pose_key == "anima-v1":
        try:
            best_anima_img = None
            best_s1_defect_cnt = 999
            s1_qc_passed = False
            exp_ppl_s1 = int((expected_meta or {}).get("expectedPeople") or 0) if isinstance(expected_meta, dict) else 0
            max_anima_attempts = 4 if (qwen_pipe_for_qc is not None and exp_ppl_s1 >= 3) else (3 if qwen_pipe_for_qc is not None else 1)
            for attempt in range(1, max_anima_attempts + 1):
                progress_stage(
                    "prepare",
                    f"阶段 1/2：Anima 动作导演正在精准构建高难体位与多人骨架底稿（第 {attempt}/{max_anima_attempts} 次）...",
                    "anima-v1",
                )
                seed = int(time.time() * 1000 + attempt * 7919) % 2147483647
                cand_img = _run_anima_stage1_subprocess(
                    full_pos, full_neg, width, height, seed, ref_pils=ref_imgs_for_stage1
                )
                if qwen_pipe_for_qc is not None:
                    qc = _run_qwen3vl_vision_qc(
                        qwen_pipe_for_qc,
                        cand_img,
                        qc_summary or full_pos,
                        expected_meta=expected_meta,
                    )
                    if qc.get("pass", True):
                        log(f"[STAGE1-ANIMA-QC] Pose draft passed on attempt {attempt}")
                        return cand_img, True
                    qc_reason_s1 = str(qc.get("reason") or "")
                    d_cnt = len([x for x in qc_reason_s1.split("；") if x.strip()]) or 1
                    if best_anima_img is None or d_cnt < best_s1_defect_cnt:
                        best_anima_img = cand_img
                        best_s1_defect_cnt = d_cnt
                    log(
                        f"[STAGE1-ANIMA-QC] Attempt {attempt}/{max_anima_attempts} defect ({qc_reason_s1}), "
                        + ("retrying Anima Stage-1..." if attempt < max_anima_attempts else "keeping best failed draft (s1_qc_passed=False)")
                    )
                    if attempt < max_anima_attempts:
                        extra_s1_neg = ", ".join(
                            x for x in [str(qc.get("extraNeg") or "").strip(), "extra person, duplicate character, clone, duplicate face"] if x
                        )
                        if "人物直视镜头" in qc_reason_s1:
                            if not full_pos.lower().startswith("strict side profile, looking at partner, averted gaze"):
                                full_pos = f"strict side profile, looking at partner, averted gaze, {full_pos}"
                            full_neg = f"looking at viewer, looking at camera, eye contact, staring at camera, {full_neg}, {extra_s1_neg}".strip(", ")
                        else:
                            full_neg = f"{full_neg}, {extra_s1_neg}".strip(", ")
                else:
                    return cand_img, False
            if best_anima_img is not None:
                return best_anima_img, s1_qc_passed
        except Exception as anima_err:
            log(f"[STAGE1] Anima fallback to wai-illustrious-v16: {anima_err}")
            pose_model_key = "wai-illustrious-v16"

    temp_parked_primary = False
    if PIPELINE is not None and not PARKED_IN_RAM and VRAM_GB < 82.0 and hasattr(PIPELINE, "to"):
        PIPELINE.to("cpu")
        PARKED_IN_RAM = True
        temp_parked_primary = True
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    best_img = None
    max_attempts = 2 if qwen_pipe_for_qc is not None else 1

    try:
        for attempt in range(1, max_attempts + 1):
            s1_pipe, used_s1_key = ensure_stage1_pose_pipe(pose_model_key, hf_token)
            progress_stage(
                "prepare",
                f"阶段 1/2：{used_s1_key} 正在精准构建多人站位与动作底图（第 {attempt}/{max_attempts} 次）...",
                used_s1_key,
            )
            seed = int(time.time() * 1000 + attempt * 7919) % 2147483647
            kw = dict(
                num_inference_steps=26,
                guidance_scale=5.0 if used_s1_key == "noobai-xl-vpred" else 6.0,
                width=s1_w,
                height=s1_h,
                generator=torch.Generator(device="cuda" if torch.cuda.is_available() else "cpu").manual_seed(seed),
            )
            try:
                pe, ne, pp, np_ = encode_sdxl_long_prompt(s1_pipe, full_pos, full_neg, max_chunks=3)
                kw.update(
                    prompt_embeds=pe,
                    negative_prompt_embeds=ne,
                    pooled_prompt_embeds=pp,
                    negative_pooled_prompt_embeds=np_,
                )
            except Exception:
                kw.update(prompt=full_pos, negative_prompt=full_neg)
            cand_img = s1_pipe(**kw).images[0]
            _park_stage1_pose_pipe()
            best_img = cand_img
            if qwen_pipe_for_qc is not None and attempt < max_attempts:
                if temp_parked_primary and PIPELINE is not None and PARKED_IN_RAM:
                    resume_pipeline_to_gpu()
                    temp_parked_primary = False
                qc = _run_qwen3vl_vision_qc(qwen_pipe_for_qc, cand_img, qc_summary or full_pos, expected_meta=expected_meta)
                if qc.get("pass", True):
                    log(f"[STAGE1-QC] Pose draft passed on attempt {attempt}")
                    break
                log(f"[STAGE1-QC] Attempt {attempt} defect ({qc.get('reason','')}), retrying Stage-1 pose draft...")
                if qc.get("extraNeg"):
                    full_neg = f"{full_neg}, {qc['extraNeg']}"
                if VRAM_GB < 82.0 and PIPELINE is not None and not PARKED_IN_RAM and hasattr(PIPELINE, "to"):
                    PIPELINE.to("cpu")
                    PARKED_IN_RAM = True
                    temp_parked_primary = True
                    gc.collect()
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
            else:
                break
    finally:
        _park_stage1_pose_pipe()
        if temp_parked_primary and PIPELINE is not None and PARKED_IN_RAM:
            resume_pipeline_to_gpu()
    return best_img, False


def run_subprocess(cmd):
    res = subprocess.run(cmd, shell=True, text=True, capture_output=True)
    if res.returncode != 0:
        tail = (res.stderr or res.stdout or "").strip()[-1200:]
        raise RuntimeError(f"命令执行失败 ({res.returncode}): {tail}")
    return res.stdout


def wrap_hf_error(err, model_id):
    msg = str(err)
    low = msg.lower()
    if any(k in low for k in ["401", "403", "gated", "unauthorized", "access to model"]):
        return RuntimeError(
            f"模型 {model_id} 需要 Hugging Face Token（请在页面填写 HF Token 并先在官网同意协议），"
            "或直接改选免授权的开源多模态模型（如 Qwen-Image / Chroma1-HD）。"
        )
    return err


def place_pipeline(pipe, min_full_vram_gb):
    if VRAM_GB >= min_full_vram_gb:
        return pipe.to("cuda")
    if min_full_vram_gb >= 45.0:
        try:
            from diffusers.hooks import apply_group_offloading

            hooked = False
            if getattr(pipe, "transformer", None) is not None:
                apply_group_offloading(
                    pipe.transformer,
                    onload_device=torch.device("cuda"),
                    offload_device=torch.device("cpu"),
                    offload_type="block_level",
                    num_blocks_per_group=4,
                    use_stream=True,
                )
                hooked = True
            for enc_name in ("text_encoder", "text_encoder_2", "text_encoder_3"):
                enc = getattr(pipe, enc_name, None)
                if enc is not None:
                    apply_group_offloading(
                        enc,
                        onload_device=torch.device("cuda"),
                        offload_device=torch.device("cpu"),
                        offload_type="block_level",
                        num_blocks_per_group=2,
                    )
                    hooked = True
            if hooked:
                if getattr(pipe, "vae", None) is not None:
                    pipe.vae.to("cuda")
                print(f"[VRAM] Enabled fast CUDA stream group-offloading on {GPU_NAME} ({VRAM_GB} GB)", flush=True)
                return pipe
        except Exception as gerr:
            print(f"[VRAM] Group offloading unavailable ({gerr}), falling back to model CPU offload", flush=True)
    if hasattr(pipe, "enable_model_cpu_offload"):
        pipe.enable_model_cpu_offload()
        return pipe
    return pipe.to("cuda")


def round32(v):
    return max(256, int(round(v / 32.0) * 32))


def decode_base64_image(b64_str, width, height):
    raw = str(b64_str or "").strip()
    if not raw:
        return None
    if "," in raw and raw.startswith("data:"):
        raw = raw.split(",", 1)[1]
    img_bytes = base64.b64decode(raw)
    img = Image.open(io.BytesIO(img_bytes)).convert("RGB")
    return img.resize((width, height), Image.Resampling.LANCZOS)


def decode_base64_image_raw(b64_str):
    raw = str(b64_str or "").strip()
    if not raw:
        return None
    if "," in raw and raw.startswith("data:"):
        raw = raw.split(",", 1)[1]
    img_bytes = base64.b64decode(raw)
    return Image.open(io.BytesIO(img_bytes)).convert("RGB")


def decode_base64_image_keep_aspect(b64_str, max_pixels=1024 * 1024, max_side=1344):
    img = decode_base64_image_raw(b64_str)
    if img is None:
        return None
    ow, oh = img.size
    if ow <= 0 or oh <= 0:
        return img
    scale = min(1.0, (max_pixels / float(ow * oh)) ** 0.5, max_side / float(max(ow, oh)))
    if ow * oh < 512 * 512:
        scale = min((max_pixels / float(ow * oh)) ** 0.5, max_side / float(max(ow, oh)))
    nw = max(512, int(round((ow * scale) / 32.0) * 32))
    nh = max(512, int(round((oh * scale) / 32.0) * 32))
    return img.resize((nw, nh), Image.Resampling.LANCZOS)


def extract_lineart_canny(pil_img):
    import cv2

    gray = cv2.cvtColor(np.asarray(pil_img.convert("RGB")), cv2.COLOR_RGB2GRAY)
    gray = cv2.GaussianBlur(gray, (3, 3), 0)
    edges = cv2.Canny(gray, 70, 170)
    return Image.fromarray(edges).convert("RGB")


def enhance_prompt_for_alpha(prompt, alpha_mode):
    if alpha_mode == "cutout":
        return (
            f"{prompt}, isolated single subject on clean solid neutral white background, "
            "full centered composition, clean studio lighting, no frame, no border"
        )
    if alpha_mode == "glass":
        return (
            f"{prompt}, isolated translucent object on clean solid neutral light-gray studio background, "
            "crisp glass refraction and specular highlights, centered full view, no cluttered background"
        )
    if alpha_mode == "glow":
        return (
            f"{prompt}, isolated luminous visual effect on pure pitch black background, "
            ", no floor, no horizon, no frame"
        )
    return prompt


def ensure_matting_model():
    global MATTING_MODEL
    if MATTING_MODEL is not None:
        return MATTING_MODEL
    try:
        import timm  # noqa: F401
        import kornia  # noqa: F401
    except ImportError:
        run_subprocess("pip install -q timm kornia scikit-image")
    from transformers import AutoModelForImageSegmentation

    model = AutoModelForImageSegmentation.from_pretrained(
        "ZhengPeng7/BiRefNet-matting",
        trust_remote_code=True,
    )
    model.eval()
    MATTING_MODEL = model
    return MATTING_MODEL


def apply_birefnet_matting(pil_img, matting_mode="cutout"):
    from torchvision import transforms

    model = ensure_matting_model()
    rgb = pil_img.convert("RGB")
    tf = transforms.Compose(
        [
            transforms.Resize((1024, 1024)),
            transforms.ToTensor(),
            transforms.Normalize([0.485, 0.456, 0.406], [0.229, 0.224, 0.225]),
        ]
    )
    input_tensor = None
    try:
        input_tensor = tf(rgb).unsqueeze(0).to("cuda")
        model.to("cuda")
        with torch.no_grad():
            try:
                with torch.amp.autocast("cuda", dtype=torch.float16):
                    preds = model(input_tensor)[-1].sigmoid().float().cpu()
            except Exception:
                preds = model(input_tensor)[-1].sigmoid().float().cpu()
    finally:
        if input_tensor is not None:
            del input_tensor
        try:
            model.to("cpu")
        except Exception:
            pass
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    alpha = np.clip(preds[0].squeeze().numpy(), 0.0, 1.0)
    if matting_mode == "cutout":
        alpha = np.where(alpha < 0.015, 0.0, np.where(alpha > 0.985, 1.0, alpha))
    elif matting_mode == "glass":
        alpha = np.where(alpha < 0.01, 0.0, alpha)

    alpha_u8 = (alpha * 255.0).round().astype(np.uint8)
    alpha_img = Image.fromarray(alpha_u8, mode="L").resize(rgb.size, Image.Resampling.BILINEAR)
    out = rgb.convert("RGBA")
    out.putalpha(alpha_img)
    return out


def apply_optical_glow_alpha(pil_img):
    arr = np.asarray(pil_img.convert("RGB"), dtype=np.float32) / 255.0
    h, w = arr.shape[:2]
    pad = max(1, min(8, h // 4, w // 4))
    borders = np.concatenate(
        [
            arr[:pad, :, :].reshape(-1, 3),
            arr[-pad:, :, :].reshape(-1, 3),
            arr[:, :pad, :].reshape(-1, 3),
            arr[:, -pad:, :].reshape(-1, 3),
        ],
        axis=0,
    )
    border_max = np.max(borders, axis=-1)
    bg_floor = min(0.06, float(np.percentile(border_max, 5)))
    rgb_c = np.clip((arr - bg_floor) / max(1e-5, 1.0 - bg_floor), 0.0, 1.0)
    alpha = np.max(rgb_c, axis=-1)
    alpha = np.where(alpha < 0.02, 0.0, alpha)
    safe_a = np.maximum(alpha[..., None], 1e-4)
    fg = np.where(alpha[..., None] > 1e-4, np.clip(rgb_c / safe_a, 0.0, 1.0), 0.0)
    rgba = np.concatenate([fg, alpha[..., None]], axis=-1)
    rgba_u8 = (rgba * 255.0).round().astype(np.uint8)
    return Image.fromarray(rgba_u8, mode="RGBA")


def normalize_audio_array(audio_obj):
    if isinstance(audio_obj, (list, tuple)):
        if not audio_obj:
            return None
        audio_obj = audio_obj[0]
    if hasattr(audio_obj, "detach"):
        arr = audio_obj.detach().cpu().float().numpy()
    else:
        arr = np.asarray(audio_obj, dtype=np.float32)
    while arr.ndim > 2:
        arr = arr[0]
    if arr.ndim == 2 and arr.shape[0] <= 8 and arr.shape[1] > arr.shape[0]:
        arr = arr.T
    max_val = float(np.max(np.abs(arr))) if arr.size > 0 else 0.0
    if max_val > 1.0:
        arr = arr / max_val
    return arr


def mux_video_and_audio(frames, fps, audio_obj, sample_rate):
    from diffusers.utils import export_to_video

    with tempfile.TemporaryDirectory() as tmpdir:
        raw_mp4 = os.path.join(tmpdir, "video.mp4")
        export_to_video(frames, raw_mp4, fps=fps)
        final_mp4 = raw_mp4
        if audio_obj is not None:
            arr = normalize_audio_array(audio_obj)
            if arr is not None and arr.size > 0:
                wav_path = os.path.join(tmpdir, "audio.wav")
                mux_mp4 = os.path.join(tmpdir, "muxed.mp4")
                sf.write(wav_path, arr, int(sample_rate or 24000))
                run_subprocess(
                    f'ffmpeg -y -i "{raw_mp4}" -i "{wav_path}" '
                    f'-c:v copy -c:a aac -shortest "{mux_mp4}"'
                )
                final_mp4 = mux_mp4
        with open(final_mp4, "rb") as f:
            return f.read()


def resolve_hf_source(model_id):
    """Fix DriveFS 79-byte sharded blob symlinks into a local ext4 symlink mirror."""
    import shutil

    repo_dir = os.path.join(HF_CACHE, "hub", "models--" + model_id.replace("/", "--"))
    snaps_dir = os.path.join(repo_dir, "snapshots")
    if not os.path.isdir(snaps_dir):
        return model_id

    snap_dir = None
    ref_main = os.path.join(repo_dir, "refs", "main")
    if os.path.isfile(ref_main):
        try:
            with open(ref_main, "r", encoding="utf-8", errors="ignore") as rf:
                rev = rf.read().strip()
            cand = os.path.join(snaps_dir, rev)
            if os.path.isdir(cand):
                snap_dir = cand
        except Exception:
            pass
    if snap_dir is None:
        subs = sorted(
            os.path.join(snaps_dir, d)
            for d in os.listdir(snaps_dir)
            if os.path.isdir(os.path.join(snaps_dir, d))
        )
        if not subs:
            return model_id
        snap_dir = subs[0]

    weight_exts = (".safetensors", ".bin", ".pt", ".pth", ".onnx")
    mappings = []
    for root, _dirs, files in os.walk(snap_dir):
        for fn in files:
            p = os.path.join(root, fn)
            rel = os.path.relpath(p, snap_dir)
            real_p = os.path.realpath(p)
            if os.path.isfile(real_p) and os.path.getsize(real_p) <= 256:
                try:
                    with open(real_p, "rb") as bf:
                        raw = bf.read(256)
                    if raw.startswith(b"../"):
                        rel_target = raw.decode("utf-8", errors="ignore").strip()
                        cand = os.path.normpath(os.path.join(os.path.dirname(real_p), rel_target))
                        if os.path.isfile(cand) and os.path.getsize(cand) > 256:
                            real_p = cand
                except Exception:
                    pass
            if not os.path.isfile(real_p):
                return model_id
            if fn.lower().endswith(weight_exts) and os.path.getsize(real_p) < 1024:
                return model_id
            mappings.append((rel, real_p))

    if not mappings:
        return model_id

    # 完整性检查：网盘预下载中断时快照会缺文件，缺了就回退到在线仓库（自动补齐缺失文件）
    rel_map = {rel.replace(os.sep, "/"): real for rel, real in mappings}
    try:
        missing = []
        if "model_index.json" not in rel_map and "config.json" not in rel_map:
            missing.append("model_index.json / config.json")
        if not any(r.lower().endswith(weight_exts) for r in rel_map):
            missing.append("权重文件")
        if "model_index.json" in rel_map:
            with open(rel_map["model_index.json"], "r", encoding="utf-8") as mf:
                index = json.load(mf)
            for comp, val in index.items():
                if comp.startswith("_") or not isinstance(val, list) or not val or val[0] is None:
                    continue
                if not any(r.startswith(comp + "/") and r.endswith(".json") for r in rel_map):
                    missing.append(comp + "/*.json")
        for r, real in rel_map.items():
            if r.endswith(".index.json"):
                with open(real, "r", encoding="utf-8") as jf:
                    shards = set((json.load(jf).get("weight_map") or {}).values())
                base = r.rsplit("/", 1)[0] + "/" if "/" in r else ""
                missing += [base + s for s in shards if base + s not in rel_map]
        if missing:
            print(f"[HF-MIRROR] {model_id} 网盘缓存不完整，缺 {missing[:5]}，改为在线补齐下载", flush=True)
            return model_id
    except Exception as err:
        print(f"[HF-MIRROR] {model_id} 完整性检查失败，改为在线加载：{err}", flush=True)
        return model_id

    mirror_dir = os.path.join("/content/local_hf_mirror", model_id.replace("/", "--"))
    if os.path.exists(mirror_dir):
        shutil.rmtree(mirror_dir, ignore_errors=True)
    for rel, target in mappings:
        dst = os.path.join(mirror_dir, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        os.symlink(target, dst)
    print(f"[HF-MIRROR] {model_id} -> {mirror_dir} ({len(mappings)} files)", flush=True)
    return mirror_dir


def convert_qwen21_lora(state_dict, transformer):
    """Normalize ComfyUI / AI-Toolkit / PEFT LoRA weights for QwenImage21Transformer2DModel."""
    shapes = {}
    for name, module in transformer.named_modules():
        weight = getattr(module, "weight", None)
        if (
            isinstance(weight, torch.Tensor)
            and weight.ndim == 2
            and ".lora_" not in name
            and ".base_layer" not in name
        ):
            shapes[name] = tuple(weight.shape)
    aliases = {}
    for name in shapes:
        for alias in (
            name,
            "transformer." + name,
            "diffusion_model." + name,
            "base_model.model." + name,
            "model.diffusion_model." + name,
            "lora_unet_" + name.replace(".", "_"),
            "lora_transformer_" + name.replace(".", "_"),
        ):
            aliases[alias] = name
    for name in list(shapes):
        if name.endswith(".img_mlp.gate_layer"):
            fused = name.removesuffix("gate_layer") + "gate_up"
            for prefix in ("", "transformer.", "diffusion_model.", "base_model.model.", "model.diffusion_model."):
                aliases[prefix + fused] = fused
            for prefix in ("lora_unet_", "lora_transformer_"):
                aliases[prefix + fused.replace(".", "_")] = fused

    suffixes = {
        ".lora_A.default.weight": "A",
        ".lora_B.default.weight": "B",
        ".lora_A.weight": "A",
        ".lora_B.weight": "B",
        ".lora_down.weight": "A",
        ".lora_up.weight": "B",
        ".lora_alpha": "alpha",
        ".alpha": "alpha",
    }
    groups = {}
    for key, value in state_dict.items():
        found = next(
            ((key[: -len(suffix)], kind) for suffix, kind in suffixes.items() if key.endswith(suffix)),
            None,
        )
        if found is None or found[0] not in aliases:
            raise ValueError(f"Unsupported LoRA weight: {key}")
        module_name, kind = aliases[found[0]], found[1]
        group = groups.setdefault(module_name, {})
        if kind in group:
            raise ValueError(f"Duplicate LoRA weight: {module_name}.{kind}")
        if not value.is_floating_point() or not torch.isfinite(value).all():
            raise ValueError(f"Invalid LoRA tensor: {key}")
        group[kind] = value
    if not groups:
        raise ValueError("LoRA file contains no weights")

    converted = {}

    def emit(name, down, up):
        if name not in shapes or shapes[name] != (up.shape[0], down.shape[1]):
            raise ValueError(f"LoRA shape mismatch at {name}: {tuple(up.shape)} x {tuple(down.shape)}")
        for kind, val in (("A", down), ("B", up)):
            k = f"transformer.{name}.lora_{kind}.weight"
            if k in converted:
                raise ValueError(f"Overlapping LoRA layer: {name}")
            converted[k] = val.contiguous()

    for name, group in groups.items():
        if "A" not in group or "B" not in group:
            raise ValueError(f"Missing A/B pair at {name}")
        down, up = group["A"], group["B"]
        if down.ndim != 2 or up.ndim != 2 or down.shape[0] < 1 or down.shape[0] != up.shape[1]:
            raise ValueError(f"Rank mismatch at {name}")
        if "alpha" in group:
            if group["alpha"].numel() != 1:
                raise ValueError(f"Non-scalar alpha at {name}")
            up = (up.float() * (float(group["alpha"].item()) / down.shape[0])).to(down.dtype)
            if not torch.isfinite(up).all():
                raise ValueError(f"Alpha overflow at {name}")
        if name.endswith(".img_mlp.gate_up") and name not in shapes:
            if up.shape[0] % 2:
                raise ValueError(f"Odd gate_up rows at {name}")
            gate, projection = up.chunk(2, dim=0)
            emit(name.removesuffix("gate_up") + "gate_layer", down, gate)
            emit(name.removesuffix("gate_up") + "proj", down, projection)
        else:
            emit(name, down, up)
    return converted


def encode_sdxl_long_prompt(pipe, prompt, negative_prompt="", max_chunks=3):
    """Chunked SDXL CLIP-L + CLIP-G encoder supporting up to 225 tokens without 77-token truncation."""
    tok1 = getattr(pipe, "tokenizer", None)
    tok2 = getattr(pipe, "tokenizer_2", None)
    enc1 = getattr(pipe, "text_encoder", None)
    enc2 = getattr(pipe, "text_encoder_2", None)
    if not (tok1 and tok2 and enc1 and enc2):
        raise RuntimeError("Missing SDXL tokenizers or text encoders")

    def _chunk_ids(tok, text):
        ids = tok(str(text or ""), truncation=False, add_special_tokens=False).input_ids
        chunks = [ids[i:i + 75] for i in range(0, len(ids), 75)][:max_chunks]
        return chunks if chunks else [[]]

    pos_c1 = _chunk_ids(tok1, prompt)
    neg_c1 = _chunk_ids(tok1, negative_prompt)
    pos_c2 = _chunk_ids(tok2, prompt)
    neg_c2 = _chunk_ids(tok2, negative_prompt)
    num_chunks = max(1, len(pos_c1), len(neg_c1), len(pos_c2), len(neg_c2))
    while len(pos_c1) < num_chunks:
        pos_c1.append([])
    while len(neg_c1) < num_chunks:
        neg_c1.append([])
    while len(pos_c2) < num_chunks:
        pos_c2.append([])
    while len(neg_c2) < num_chunks:
        neg_c2.append([])

    def _encode_one(tok, enc, chunks, default_pad_id, want_pooled=False):
        bos = tok.bos_token_id if tok.bos_token_id is not None else 49406
        eos = tok.eos_token_id if tok.eos_token_id is not None else 49407
        pad = tok.pad_token_id if tok.pad_token_id is not None else default_pad_id
        dev = enc.device
        embeds_list = []
        pooled = None
        for idx, ch in enumerate(chunks):
            seq = [bos] + ch[:75] + [eos]
            if len(seq) < 77:
                seq = seq + [pad] * (77 - len(seq))
            input_ids = torch.tensor([seq], dtype=torch.long, device=dev)
            with torch.no_grad():
                out = enc(input_ids, output_hidden_states=True)
            embeds_list.append(out.hidden_states[-2])
            if want_pooled and idx == 0:
                pooled = out[0]
        return torch.cat(embeds_list, dim=1), pooled

    pad1 = tok1.eos_token_id if tok1.eos_token_id is not None else 49407
    pad2 = 0
    p1, _ = _encode_one(tok1, enc1, pos_c1, pad1, want_pooled=False)
    n1, _ = _encode_one(tok1, enc1, neg_c1, pad1, want_pooled=False)
    p2, p_pool = _encode_one(tok2, enc2, pos_c2, pad2, want_pooled=True)
    n2, n_pool = _encode_one(tok2, enc2, neg_c2, pad2, want_pooled=True)

    pos_embeds = torch.cat([p1, p2], dim=-1)
    neg_embeds = torch.cat([n1, n2], dim=-1)
    target_dtype = pipe.unet.dtype
    target_device = pipe.device
    return (
        pos_embeds.to(device=target_device, dtype=target_dtype),
        neg_embeds.to(device=target_device, dtype=target_dtype),
        p_pool.to(device=target_device, dtype=target_dtype),
        n_pool.to(device=target_device, dtype=target_dtype),
    )


def ensure_image_pipe(model_key, hf_token=""):
    global LOADED_TASK, LOADED_MODEL_KEY, LOADED_MODEL, PIPELINE, PARKED_IN_RAM
    key = (model_key or "").strip() or (
        "qwen-image-standard" if VRAM_GB >= 24.0 else "illustrious-xl"
    )
    if key == "hybrid-pony-qwen":
        key = "pony-realism-v23"
    elif key in ("hybrid-noobai-qwen", "hybrid-anima-qwen"):
        key = "qwen-image-standard"
    elif key == "wai-illustrious-v15":
        key = "wai-illustrious-v16"
    if LOADED_TASK == "image" and LOADED_MODEL_KEY == key and PIPELINE is not None:
        if PARKED_IN_RAM:
            resume_pipeline_to_gpu()
        if key in HOT_IMAGE_CACHE:
            HOT_IMAGE_CACHE[key]["on_gpu"] = True
        return PIPELINE, LOADED_MODEL, LOADED_MODEL_KEY
    can_hot_cache = VRAM_GB >= 60.0 and SYSTEM_RAM_GB >= 130.0 and key in HOT_CACHE_KEYS
    if can_hot_cache:
        if LOADED_TASK == "image" and PIPELINE is not None and LOADED_MODEL_KEY in HOT_CACHE_KEYS:
            HOT_IMAGE_CACHE[LOADED_MODEL_KEY] = {
                "pipe": PIPELINE,
                "model": LOADED_MODEL,
                "on_gpu": not PARKED_IN_RAM,
            }
            keep_co_resident = (
                VRAM_GB >= 88.0
                and LOADED_MODEL_KEY == "qwen-image-standard"
                and key == "wai-illustrious-v16"
            )
            if not keep_co_resident and HOT_IMAGE_CACHE[LOADED_MODEL_KEY]["on_gpu"] and hasattr(PIPELINE, "to"):
                PIPELINE.to("cpu")
                HOT_IMAGE_CACHE[LOADED_MODEL_KEY]["on_gpu"] = False
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            PIPELINE = None
            LOADED_MODEL_KEY = ""
            LOADED_MODEL = ""
            PARKED_IN_RAM = False
        elif LOADED_TASK != "none" or PIPELINE is not None:
            clear_pipeline()
        if key in HOT_IMAGE_CACHE and HOT_IMAGE_CACHE[key].get("pipe") is not None:
            entry = HOT_IMAGE_CACHE[key]
            t_sw = time.time()
            if not entry["on_gpu"]:
                progress_stage("load", f"⚡ 正在从 176GB 内存秒切 {key}（免重读硬盘）...", key)
                entry["pipe"].to("cuda")
                entry["on_gpu"] = True
                if torch.cuda.is_available():
                    torch.cuda.synchronize()
            PIPELINE = entry["pipe"]
            LOADED_TASK = "image"
            LOADED_MODEL_KEY = key
            LOADED_MODEL = entry["model"]
            PARKED_IN_RAM = False
            log(f"[HOT-SWITCH] Switched image model -> {key} in {time.time() - t_sw:.2f}s (cached_keys={list(HOT_IMAGE_CACHE.keys())})")
            return PIPELINE, LOADED_MODEL, LOADED_MODEL_KEY
    else:
        clear_pipeline()
    keep_map = {
        "qwen-image-standard": "models--Qwen--Qwen-Image-2.1",
        "flux1-dev-bf16": "models--camenduru--FLUX.1-dev-diffusers",
        "fluxed-up-fp16": "models--camenduru--FLUX.1-dev-diffusers",
        "pony-realism-v23": "models--MX4T--Illustrious-XL-v2.0-diffusers",
        "hassaku-xl-v31": "models--John6666--hassaku-xl-illustrious-v31-sdxl",
        "wai-illustrious-v16": "models--Ine007--waiIllustriousSDXL_v160",
        "noobai-xl-vpred": "models--Laxhar--noobai-XL-Vpred-1.0",
        "qwen-image-edit": "models--Qwen--Qwen-Image-Edit-2511",
        "chroma1-hd": "models--lodestones--Chroma1-HD",
        "illustrious-xl": "models--MX4T--Illustrious-XL",
        "illustrious-xl-colorize": "models--MX4T--Illustrious-XL",
    }
    free_ephemeral_cache_if_needed(min_free_gb=65.0, keep_prefix=keep_map.get(key, ""))
    progress_stage("load", "加载模型（从网盘读取，新开机首次较慢）", key)

    from diffusers import AutoPipelineForText2Image, DiffusionPipeline, FluxPipeline

    tok = (hf_token or "").strip() or os.environ.get("HF_TOKEN") or None

    if key == "qwen-image-edit":
        model_id = "Qwen/Qwen-Image-Edit-2511"
        progress_stage("load", "正在临时盘高速下载并加载 Qwen-Image-Edit 2511（不占网盘）...", key)
        try:
            try:
                from diffusers import QwenImageEditPlusPipeline as PipeCls
            except ImportError:
                from diffusers import QwenImageEditPipeline as PipeCls
            pipe = PipeCls.from_pretrained(
                model_id, torch_dtype=torch.bfloat16, cache_dir=LOCAL_EPHEMERAL_CACHE
            )
            if VRAM_GB >= 60.0:
                pipe = pipe.to("cuda")
            else:
                try:
                    from diffusers.hooks import apply_group_offloading

                    if getattr(pipe, "transformer", None) is not None:
                        apply_group_offloading(
                            pipe.transformer,
                            onload_device=torch.device("cuda"),
                            offload_device=torch.device("cpu"),
                            offload_type="block_level",
                            num_blocks_per_group=4,
                            use_stream=True,
                        )
                    if getattr(pipe, "text_encoder", None) is not None:
                        apply_group_offloading(
                            pipe.text_encoder,
                            onload_device=torch.device("cuda"),
                            offload_device=torch.device("cpu"),
                            offload_type="block_level",
                            num_blocks_per_group=2,
                        )
                    if getattr(pipe, "vae", None) is not None:
                        pipe.vae.to("cuda")
                except Exception:
                    if hasattr(pipe, "enable_sequential_cpu_offload"):
                        pipe.enable_sequential_cpu_offload()
                    elif hasattr(pipe, "enable_model_cpu_offload"):
                        pipe.enable_model_cpu_offload()
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "illustrious-xl-colorize":
        model_id = "MX4T/Illustrious-XL-v2.0-diffusers + ControlNet-Lineart"
        progress_stage("load", "正在加载 Illustrious-XL + ControlNet 线稿全彩引擎...", key)
        from diffusers import ControlNetModel, StableDiffusionXLControlNetPipeline

        controlnet = ControlNetModel.from_pretrained(
            "xinsir/controlnet-canny-sdxl-1.0",
            torch_dtype=torch.float16,
            cache_dir=LOCAL_EPHEMERAL_CACHE,
        )
        base_id = "MX4T/Illustrious-XL-v2.0-diffusers"
        try:
            pipe = StableDiffusionXLControlNetPipeline.from_pretrained(
                resolve_hf_source(base_id), controlnet=controlnet, torch_dtype=torch.float16
            ).to("cuda")
        except Exception:
            base_id = "Gatchamn/Illustrious-XL-v1.1-Diffusers"
            model_id = f"{base_id} + ControlNet-Lineart"
            pipe = StableDiffusionXLControlNetPipeline.from_pretrained(
                resolve_hf_source(base_id), controlnet=controlnet, torch_dtype=torch.float16
            ).to("cuda")
    elif key == "qwen-image-standard":
        model_id = "Qwen/Qwen-Image-2.1"
        src = resolve_hf_source(model_id)
        try:
            try:
                from diffusers import QwenImage21Pipeline as PipeCls, QwenImage21Transformer2DModel
            except ImportError:
                PipeCls = DiffusionPipeline
                QwenImage21Transformer2DModel = None
            from huggingface_hub import hf_hub_download
            from safetensors.torch import load_file

            global QWEN21_BUILTIN_LORA_PATHS, QWEN21_CURRENT_SCALES
            QWEN21_BUILTIN_LORA_PATHS = {}
            QWEN21_CURRENT_SCALES = {}
            pipe = None

            # 优先加载 ChatR Labs 9万步满血开源多模态 BF16（零 LoRA 污染，画质/解锁/锁脸全面碾压）
            if QwenImage21Transformer2DModel is not None:
                try:
                    omni_repo = "Qwen/Qwen-Image-2.1"
                    omni_sub = "qwen-image-2.1-step90000-BF16"
                    progress_stage("load", "正在加载 ChatR 9万步满血开源多模态千问 2.1 (BF16)...", key)
                    omni_local_snap = ""
                    for _hub_root in (os.path.join(HF_CACHE, "hub"), "/content/hf_cache/hub"):
                        _snaps_dir = os.path.join(_hub_root, "models--" + omni_repo.replace("/", "--"), "snapshots")
                        if not os.path.isdir(_snaps_dir):
                            continue
                        for _rev in sorted(os.listdir(_snaps_dir), reverse=True):
                            _cand = os.path.join(_snaps_dir, _rev)
                            if os.path.isfile(os.path.join(_cand, omni_sub, "config.json")):
                                omni_local_snap = _cand
                                break
                        if omni_local_snap:
                            break
                    if omni_local_snap:
                        try:
                            transformer = QwenImage21Transformer2DModel.from_pretrained(
                                omni_local_snap,
                                subfolder=omni_sub,
                                torch_dtype=torch.bfloat16,
                                local_files_only=True,
                            )
                        except Exception:
                            omni_local_snap = ""
                    if not omni_local_snap:
                        omni_src = resolve_hf_source(omni_repo)
                        transformer = QwenImage21Transformer2DModel.from_pretrained(
                            omni_src,
                            subfolder=omni_sub,
                            torch_dtype=torch.bfloat16,
                            cache_dir=os.path.join(HF_CACHE, "hub"),
                            token=tok,
                        )
                    drop_media_file_page_cache()
                    pipe = PipeCls.from_pretrained(
                        src,
                        transformer=transformer,
                        torch_dtype=torch.bfloat16,
                        cache_dir=os.path.join(HF_CACHE, "hub"),
                        local_files_only=os.path.isdir(src),
                    )
                    model_id = "Qwen/Qwen-Image-2.1 (BF16 Multimodal)"
                    print(f"[QWEN90K] Loaded ChatR Labs Step-90000 BF16 transformer cleanly! (local_snap={bool(omni_local_snap)})", flush=True)
                except Exception as step90k_err:
                    print(f"[QWEN90K] Fallback to LoRA Qwen 2.1: {step90k_err}", flush=True)
                    pipe = None

            if pipe is None:
                pipe = PipeCls.from_pretrained(src, torch_dtype=torch.bfloat16)
                qwen21_loras = [
                    
                    
                ]
                loaded_loras = []
                for adapter_name, lora_repo, lora_file, scale in qwen21_loras:
                    try:
                        lora_src = resolve_hf_source(lora_repo)
                        local_candidate = os.path.join(lora_src, lora_file) if os.path.isdir(lora_src) else ""
                        if local_candidate and os.path.isfile(local_candidate):
                            lora_path = local_candidate
                        else:
                            lora_path = hf_hub_download(repo_id=lora_repo, filename=lora_file, token=tok)
                        weights = convert_qwen21_lora(load_file(lora_path, device="cpu"), pipe.transformer)
                        expected_layers = {
                            k.removeprefix("transformer.").removesuffix(".lora_A.weight")
                            for k in weights
                            if k.endswith(".lora_A.weight")
                        }
                        pipe.load_lora_weights(weights, adapter_name=adapter_name)
                        actual_layers = {
                            name
                            for name, mod in pipe.transformer.named_modules()
                            if hasattr(mod, "lora_A") and adapter_name in mod.lora_A
                        }
                        if hasattr(pipe, "fuse_lora"):
                            pipe.fuse_lora(lora_scale=scale)
                        if hasattr(pipe, "unload_lora_weights"):
                            pipe.unload_lora_weights()
                        QWEN21_BUILTIN_LORA_PATHS[adapter_name] = lora_path
                        QWEN21_CURRENT_SCALES[adapter_name] = float(scale)
                        loaded_loras.append(f"{adapter_name}({scale})")
                        print(
                            f"[LORA] Loaded & fused {lora_repo}/{lora_file} @ {scale} ({len(actual_layers)}/{len(expected_layers)} layers)",
                            flush=True,
                        )
                    except Exception as lerr:
                        print(f"[LORA] Skip {lora_repo}/{lora_file}: {lerr}", flush=True)

                if not loaded_loras:
                    lora_repo = "Qwen/Qwen-Image-2.1"
                    lora_src = resolve_hf_source(lora_repo)
                    try:
                        pipe.load_lora_weights(
                            lora_src, weight_name="chatrlabs-omni-lora-v0.1-bf16.safetensors"
                        )
                    except Exception:
                        pipe.load_lora_weights(lora_src)
                    if hasattr(pipe, "fuse_lora"):
                        pipe.fuse_lora(lora_scale=1.0)
                    if hasattr(pipe, "unload_lora_weights"):
                        pipe.unload_lora_weights()
                    loaded_loras.append("omni-fallback(1.0)")

                model_id = "Qwen/Qwen-Image-2.1 + " + " + ".join(loaded_loras)
            pipe = place_pipeline(pipe, 60.0)
            drop_media_file_page_cache()
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "flux1-dev-bf16":
        model_id = "camenduru/FLUX.1-dev-diffusers"
        src = resolve_hf_source(model_id)
        try:
            try:
                from diffusers import Flux2KleinPipeline as PipeCls
            except ImportError:
                PipeCls = DiffusionPipeline
            from huggingface_hub import hf_hub_download

            progress_stage("load", "正在加载 FLUX.2-klein-9B 开源多模态全套 (BF16)...", key)
            pipe = PipeCls.from_pretrained(src, torch_dtype=torch.bfloat16)
            loaded_label = "FLUX.1-dev-BF16"
            try:
                lora_repo = "camenduru/FLUX.1-dev-diffusers"
                lora_file = "style_lora.safetensors"
                lora_src = resolve_hf_source(lora_repo)
                local_lora = os.path.join(lora_src, lora_file) if os.path.isdir(lora_src) else ""
                lora_path = (
                    local_lora
                    if (local_lora and os.path.isfile(local_lora))
                    else hf_hub_download(repo_id=lora_repo, filename=lora_file, token=tok)
                )
                pipe.load_lora_weights(lora_path, adapter_name="style_lora")
                if hasattr(pipe, "fuse_lora"):
                    pipe.fuse_lora(lora_scale=0.75)
                if hasattr(pipe, "unload_lora_weights"):
                    pipe.unload_lora_weights()
                loaded_label = "FLUX.1-dev-BF16"
                print("[LORA] Loaded & fused style_lora @ 0.75", flush=True)
            except Exception as lerr:
                print(f"[LORA] Skip style_lora: {lerr}", flush=True)
            model_id = loaded_label
            pipe = place_pipeline(pipe, 42.0)
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "fluxed-up-fp16":
        model_id = "camenduru/FLUX.1-dev-diffusers"
        try:
            from diffusers import FluxTransformer2DModel
            from huggingface_hub import hf_hub_download

            ckpt_file = "flux1-dev.safetensors"
            ckpt_src = resolve_hf_source(model_id)
            local_ckpt = os.path.join(ckpt_src, ckpt_file) if os.path.isdir(ckpt_src) else ""
            ckpt_path = (
                local_ckpt
                if (local_ckpt and os.path.isfile(local_ckpt))
                else hf_hub_download(repo_id=model_id, filename=ckpt_file, token=tok)
            )
            base_src = resolve_hf_source("camenduru/FLUX.1-dev-diffusers")
            progress_stage("load", "正在以 BF16 全精度加载 Fluxed Up 5.1...", key)
            transformer = FluxTransformer2DModel.from_single_file(
                ckpt_path,
                config="camenduru/FLUX.1-dev-diffusers",
                subfolder="transformer",
                torch_dtype=torch.bfloat16,
            )
            pipe = FluxPipeline.from_pretrained(
                base_src,
                transformer=transformer,
                torch_dtype=torch.bfloat16,
            )
            loaded_label = "FluxedUp-5.1-FP16"
            try:
                lora_repo = "LandonAbundre/SCGAnatomy"
                lora_file = "scg-anatomy-female-v2.safetensors"
                lora_src = resolve_hf_source(lora_repo)
                local_lora = os.path.join(lora_src, lora_file) if os.path.isdir(lora_src) else ""
                lora_path = (
                    local_lora
                    if (local_lora and os.path.isfile(local_lora))
                    else hf_hub_download(repo_id=lora_repo, filename=lora_file, token=tok)
                )
                pipe.load_lora_weights(lora_path, adapter_name="scg_anatomy")
                if hasattr(pipe, "fuse_lora"):
                    pipe.fuse_lora(lora_scale=0.8)
                if hasattr(pipe, "unload_lora_weights"):
                    pipe.unload_lora_weights()
                loaded_label = "FluxedUp-5.1-FP16 + SCG-Anatomy(0.8)"
                print("[LORA] Loaded & fused LandonAbundre/SCGAnatomy @ 0.8", flush=True)
            except Exception as lerr:
                print(f"[LORA] Skip SCG-Anatomy: {lerr}", flush=True)
            model_id = loaded_label
            pipe = place_pipeline(pipe, 42.0)
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "pony-realism-v23":
        model_id = "MX4T/Illustrious-XL-v2.0-diffusers"
        src = resolve_hf_source(model_id)
        try:
            from diffusers import DPMSolverMultistepScheduler, StableDiffusionXLPipeline

            progress_stage("load", "正在加载 Pony Realism v2.3 ULTRA (SDXL)...", key)
            pipe = StableDiffusionXLPipeline.from_pretrained(
                src, torch_dtype=torch.float16
            ).to("cuda")
            pipe.scheduler = DPMSolverMultistepScheduler.from_config(
                pipe.scheduler.config, use_karras_sigmas=True
            )
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "hassaku-xl-v31":
        model_id = "John6666/hassaku-xl-illustrious-v31-sdxl"
        src = resolve_hf_source(model_id)
        try:
            from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline

            progress_stage("load", "正在加载 Hassaku XL Illustrious v3.1 日漫全彩精绘 (SDXL)...", key)
            try:
                pipe = StableDiffusionXLPipeline.from_pretrained(
                    src, torch_dtype=torch.float16
                ).to("cuda")
            except Exception:
                model_id = "misri/hassakuXLIllustrious_v30"
                pipe = StableDiffusionXLPipeline.from_pretrained(
                    resolve_hf_source(model_id), torch_dtype=torch.float16
                ).to("cuda")
            pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(
                pipe.scheduler.config
            )
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "wai-illustrious-v16":
        model_id = "Ine007/waiIllustriousSDXL_v160"
        src = resolve_hf_source(model_id)
        try:
            from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline

            progress_stage("load", "正在加载 WAI-Illustrious v16.0 日漫全能王 (SDXL)...", key)
            try:
                pipe = StableDiffusionXLPipeline.from_pretrained(
                    src, torch_dtype=torch.float16
                ).to("cuda")
            except Exception:
                model_id = "MX4T/Illustrious-XL-v2.0-diffusers"
                pipe = StableDiffusionXLPipeline.from_pretrained(
                    resolve_hf_source(model_id), torch_dtype=torch.float16
                ).to("cuda")
            pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(
                pipe.scheduler.config
            )
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "noobai-xl-vpred":
        model_id = "Laxhar/noobai-XL-Vpred-1.0"
        src = resolve_hf_source(model_id)
        try:
            from diffusers import EulerAncestralDiscreteScheduler, StableDiffusionXLPipeline

            progress_stage("load", "正在加载 NoobAI-XL V-Pred 1.0 复杂体位天花板 (SDXL)...", key)
            pipe = StableDiffusionXLPipeline.from_pretrained(
                src, torch_dtype=torch.float16
            ).to("cuda")
            pipe.scheduler = EulerAncestralDiscreteScheduler.from_config(
                pipe.scheduler.config,
                prediction_type="v_prediction",
                rescale_betas_zero_snr=True,
                timestep_spacing="trailing",
            )
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "chroma1-hd":
        model_id = "lodestones/Chroma1-HD"
        src = resolve_hf_source(model_id)
        try:
            try:
                from diffusers import ChromaPipeline as PipeCls
            except ImportError:
                PipeCls = DiffusionPipeline
            pipe = PipeCls.from_pretrained(src, torch_dtype=torch.bfloat16)
            pipe = place_pipeline(pipe, 48.0)
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "illustrious-xl":
        model_id = "MX4T/Illustrious-XL-v2.0-diffusers"
        src = resolve_hf_source(model_id)
        try:
            pipe = AutoPipelineForText2Image.from_pretrained(
                src, torch_dtype=torch.float16
            ).to("cuda")
        except Exception:
            model_id = "Gatchamn/Illustrious-XL-v1.1-Diffusers"
            pipe = AutoPipelineForText2Image.from_pretrained(
                resolve_hf_source(model_id), torch_dtype=torch.float16
            ).to("cuda")
    elif key == "z-image-turbo":
        model_id = "Tongyi-MAI/Z-Image-Turbo"
        src = resolve_hf_source(model_id)
        try:
            pipe = DiffusionPipeline.from_pretrained(src, torch_dtype=torch.bfloat16)
            pipe = place_pipeline(pipe, 24.0)
        except Exception as err:
            raise wrap_hf_error(err, model_id)
    elif key == "layerdiffuse-sdxl":
        if not os.path.isdir("/content/diffuser_layerdiffuse"):
            run_subprocess(
                "git clone --depth 1 https://github.com/rootonchair/diffuser_layerdiffuse.git /content/diffuser_layerdiffuse"
            )
        if "/content/diffuser_layerdiffuse" not in sys.path:
            sys.path.insert(0, "/content/diffuser_layerdiffuse")
        try:
            import cv2  # noqa: F401
        except ImportError:
            run_subprocess("pip install -q opencv-python")
        from diffusers import StableDiffusionXLPipeline
        from huggingface_hub import hf_hub_download
        from safetensors.torch import load_file
        from layer_diffuse.models import TransparentVAEDecoder

        transparent_vae = TransparentVAEDecoder.from_pretrained(
            resolve_hf_source("madebyollin/sdxl-vae-fp16-fix"), torch_dtype=torch.float16
        )
        transparent_vae.config.force_upcast = False
        decoder_path = hf_hub_download(
            repo_id="LayerDiffusion/layerdiffusion-v1",
            filename="vae_transparent_decoder.safetensors",
        )
        transparent_vae.set_transparent_decoder(load_file(str(decoder_path)))

        base_id = "MX4T/Illustrious-XL-v2.0-diffusers"
        try:
            pipe = StableDiffusionXLPipeline.from_pretrained(
                resolve_hf_source(base_id),
                vae=transparent_vae,
                torch_dtype=torch.float16,
                add_watermarker=False,
            )
        except Exception:
            base_id = "stabilityai/stable-diffusion-xl-base-1.0"
            pipe = StableDiffusionXLPipeline.from_pretrained(
                resolve_hf_source(base_id),
                vae=transparent_vae,
                torch_dtype=torch.float16,
                variant="fp16",
                add_watermarker=False,
            )
        pipe = pipe.to("cuda")
        pipe.load_lora_weights(
            "rootonchair/diffuser_layerdiffuse",
            weight_name="diffuser_layer_xl_transparent_attn.safetensors",
        )
        model_id = f"{base_id} + LayerDiffuse-RGBA"
    else:
        if VRAM_GB >= 16.0:
            key = "z-image-turbo"
            model_id = "Tongyi-MAI/Z-Image-Turbo"
            pipe = DiffusionPipeline.from_pretrained(resolve_hf_source(model_id), torch_dtype=torch.bfloat16)
            pipe = place_pipeline(pipe, 24.0)
        else:
            key = "sdxl-turbo"
            model_id = "stabilityai/sdxl-turbo"
            pipe = AutoPipelineForText2Image.from_pretrained(
                resolve_hf_source(model_id), torch_dtype=torch.float16, variant="fp16"
            ).to("cuda")

    PIPELINE = pipe
    LOADED_TASK = "image"
    LOADED_MODEL_KEY = key
    LOADED_MODEL = model_id
    PARKED_IN_RAM = False
    if VRAM_GB >= 60.0 and SYSTEM_RAM_GB >= 130.0 and key in HOT_CACHE_KEYS:
        HOT_IMAGE_CACHE[key] = {"pipe": pipe, "model": model_id, "on_gpu": True}
    # 模型权重已进入显存，立即释放重复占内存的 safetensors 页缓存，避免挤出 103.7GB 写作模型 GGUF 缓存！
    drop_media_file_page_cache()
    return PIPELINE, LOADED_MODEL, LOADED_MODEL_KEY


def free_ephemeral_cache_if_needed(min_free_gb=65.0, keep_prefix=""):
    try:
        # 关键修复 1：如果目标模型已经在本地缓存中完整存在，所需新增下载空间为 0 GB，直接跳过清理，绝不误删写作或生图缓存！
        if keep_prefix:
            for hub_root in (os.path.join(HF_CACHE, "hub"), LOCAL_EPHEMERAL_CACHE, "/content/hf_cache/hub"):
                cand_dir = os.path.join(hub_root, keep_prefix, "snapshots")
                if os.path.isdir(cand_dir):
                    has_weights = any(
                        fn.lower().endswith((".safetensors", ".bin"))
                        for _r, _d, fns in os.walk(cand_dir)
                        for fn in fns
                    )
                    if has_weights:
                        return

        free_gb = shutil.disk_usage("/content").free / (1024 ** 3)
        if free_gb >= min_free_gb:
            return

        def safe_rmtree(p):
            if not p or os.path.islink(p):
                return
            real = os.path.realpath(p)
            if real.startswith("/content/drive"):
                return
            shutil.rmtree(p, ignore_errors=True)

        CORE_KEEP_PREFIXES = (
            "models--Qwen--Qwen-Image-2.1",
            "models--Qwen--Qwen-Image-2.1",
            "models--circlestone-labs--Anima",
            "models--Ine007--waiIllustriousSDXL_v160",
        )
        # 关键修复 2：只扫描 hub 子目录与临时目录，绝不直接遍历 /content/hf_cache 顶层（防止把整个 hub 子文件夹当成非目标前缀误删！）
        for d in (LOCAL_EPHEMERAL_CACHE, "/content/hf_cache/hub", "/root/.cache/huggingface/hub", "/root/.cache/huggingface/xet"):
            if os.path.isdir(d) and not os.path.islink(d):
                for entry in os.listdir(d):
                    if keep_prefix and entry.startswith(keep_prefix):
                        continue
                    if any(entry.startswith(cp) for cp in CORE_KEEP_PREFIXES):
                        continue
                    p = os.path.join(d, entry)
                    if os.path.isdir(p):
                        safe_rmtree(p)

        if os.path.isdir(LOCAL_EPHEMERAL_CACHE):
            for root_dir, _dirs, files in os.walk(LOCAL_EPHEMERAL_CACHE):
                for fn in files:
                    if fn.endswith(".incomplete"):
                        try:
                            os.remove(os.path.join(root_dir, fn))
                        except Exception:
                            pass

        # 关键修复 3：除非新下载大模型且剩余空间极度告急 (< 18 GB)，否则绝不清除 /content/llama_cache 写作模型缓存！
        free_gb = shutil.disk_usage("/content").free / (1024 ** 3)
        if free_gb < 18.0:
            for ld in ("/content/llama_cache", "/root/.cache/llama.cpp"):
                if os.path.isdir(ld):
                    safe_rmtree(ld)

        free_gb = shutil.disk_usage("/content").free / (1024 ** 3)
        print(f"[DISK] Ephemeral cleanup complete, free_gb={free_gb:.1f} GB", flush=True)
    except Exception:
        pass


def ensure_video_pipe(model_key, hf_token="", want_i2v=False):
    global LOADED_TASK, LOADED_MODEL_KEY, LOADED_MODEL, PIPELINE
    key = (model_key or "").strip() or (
        "wan22-i2v-a14b" if (want_i2v and VRAM_GB >= 36.0) else ("wan22-a14b" if VRAM_GB >= 32.0 else "wan21-1.3b")
    )
    cache_key = f"{key}:i2v" if (want_i2v and key == "wan22-ti2v-5b") else key
    if LOADED_TASK == "video" and LOADED_MODEL_KEY == cache_key and PIPELINE is not None:
        if PARKED_IN_RAM:
            resume_pipeline_to_gpu()
        return PIPELINE, LOADED_MODEL, key
    clear_pipeline()
    progress_stage("load", "加载模型（新开机首次较慢）", key)

    from diffusers import AutoencoderKLWan, DiffusionPipeline, WanPipeline, WanImageToVideoPipeline

    if key == "wan22-i2v-a14b":
        model_id = "Wan-AI/Wan2.2-I2V-A14B-Diffusers"
        src = resolve_hf_source(model_id)
        if src == model_id:
            free_ephemeral_cache_if_needed(125.0, keep_prefix="models--Wan-AI--Wan2.2-I2V-A14B")
        cache_kw = {"cache_dir": LOCAL_EPHEMERAL_CACHE} if src == model_id else {}
        progress_stage("load", "正在高速加载旗舰图生视频 Wan2.2-I2V-A14B (27B MoE)...", key)
        vae = AutoencoderKLWan.from_pretrained(
            src, subfolder="vae", torch_dtype=torch.float32, **cache_kw
        )
        pipe = WanImageToVideoPipeline.from_pretrained(
            src, vae=vae, torch_dtype=torch.bfloat16, **cache_kw
        )
        pipe = place_pipeline(pipe, 72.0)
    elif key == "wan22-a14b":
        model_id = "Wan-AI/Wan2.2-T2V-A14B-Diffusers"
        src = resolve_hf_source(model_id)
        vae = AutoencoderKLWan.from_pretrained(
            src, subfolder="vae", torch_dtype=torch.float32
        )
        pipe = DiffusionPipeline.from_pretrained(
            src, vae=vae, torch_dtype=torch.bfloat16
        )
        pipe = place_pipeline(pipe, 68.0)
    elif key == "wan22-ti2v-5b":
        model_id = "Wan-AI/Wan2.2-TI2V-5B-Diffusers"
        src = resolve_hf_source(model_id)
        vae = AutoencoderKLWan.from_pretrained(
            src, subfolder="vae", torch_dtype=torch.float32
        )
        pipe_cls = WanImageToVideoPipeline if want_i2v else DiffusionPipeline
        pipe = pipe_cls.from_pretrained(
            src, vae=vae, torch_dtype=torch.bfloat16
        )
        pipe = place_pipeline(pipe, 32.0)
    elif key == "minimax-h3-video":
        model_id = "MiniMaxAI/MiniMax-H3"
        if not os.path.isdir("/content/DiffSynth-Studio"):
            run_subprocess(
                "git clone --depth 1 https://github.com/modelscope/DiffSynth-Studio.git /content/DiffSynth-Studio && "
                "pip install -q -e /content/DiffSynth-Studio"
            )
        from diffsynth.pipelines.minimax_h3_audio_video import MiniMaxH3Pipeline

        pipe = MiniMaxH3Pipeline.from_pretrained(
            torch_dtype=torch.bfloat16, device="cuda"
        )
    else:
        key = "wan21-1.3b"
        model_id = "Wan-AI/Wan2.1-T2V-1.3B-Diffusers"
        src = resolve_hf_source(model_id)
        vae = AutoencoderKLWan.from_pretrained(
            src, subfolder="vae", torch_dtype=torch.float32
        )
        pipe = WanPipeline.from_pretrained(
            src, vae=vae, torch_dtype=torch.bfloat16
        )
        pipe = place_pipeline(pipe, 32.0)

    PIPELINE = pipe
    LOADED_TASK = "video"
    LOADED_MODEL_KEY = cache_key
    LOADED_MODEL = model_id
    return PIPELINE, LOADED_MODEL, key


def ensure_music_pipe(model_key):
    global LOADED_TASK, LOADED_MODEL_KEY, LOADED_MODEL, PIPELINE, PROCESSOR
    key = (model_key or "").strip() or "acestep-v15-xl"
    if LOADED_TASK == "music" and LOADED_MODEL_KEY == key and PIPELINE is not None:
        if PARKED_IN_RAM:
            resume_pipeline_to_gpu()
        return PIPELINE, PROCESSOR, LOADED_MODEL, LOADED_MODEL_KEY
    clear_pipeline()
    progress_stage("load", "加载模型（从网盘读取，新开机首次较慢）", key)

    if key == "acestep-v15-xl":
        model_id = "ACE-Step/acestep-v15-xl-sft-diffusers"
        from diffusers import DiffusionPipeline
        try:
            from diffusers import AceStepPipeline as PipeCls
        except ImportError:
            PipeCls = DiffusionPipeline
        pipe = PipeCls.from_pretrained(resolve_hf_source(model_id), torch_dtype=torch.bfloat16)
        pipe = place_pipeline(pipe, 20.0)
        if hasattr(pipe, "vae") and hasattr(pipe.vae, "enable_tiling"):
            pipe.vae.enable_tiling()
        PIPELINE = pipe
        PROCESSOR = None
    elif key == "diffrhythm2":
        model_id = "ASLP-lab/DiffRhythm2"
        if not os.path.isdir("/content/DiffRhythm2"):
            run_subprocess(
                "apt-get update -qq && apt-get install -y -qq espeak-ng && "
                "git clone --depth 1 https://github.com/ASLP-lab/DiffRhythm2.git /content/DiffRhythm2 && "
                "pip install -q -r /content/DiffRhythm2/requirements.txt"
            )
        PIPELINE = "cli_diffrhythm2"
        PROCESSOR = None
    elif key == "yue2":
        model_id = "m-a-p/YuE2-3B"
        if not os.path.isdir("/content/YuE"):
            run_subprocess(
                "git clone --depth 1 https://github.com/multimodal-art-projection/YuE.git /content/YuE && "
                "pip install -q -e /content/YuE"
            )
        PIPELINE = "cli_yue2"
        PROCESSOR = None
    else:
        key = "musicgen-stereo"
        from transformers import AutoProcessor, MusicgenForConditionalGeneration

        model_id = (
            "facebook/musicgen-stereo-medium"
            if VRAM_GB >= 18.0
            else "facebook/musicgen-small"
        )
        PROCESSOR = AutoProcessor.from_pretrained(model_id)
        PIPELINE = MusicgenForConditionalGeneration.from_pretrained(
            model_id, torch_dtype=torch.float16
        ).to("cuda")

    LOADED_TASK = "music"
    LOADED_MODEL_KEY = key
    LOADED_MODEL = model_id
    return PIPELINE, PROCESSOR, LOADED_MODEL, LOADED_MODEL_KEY


def run_cli_music_generation(key, prompt, lyrics, duration_sec):
    with tempfile.TemporaryDirectory() as tmpdir:
        out_wav = os.path.join(tmpdir, "output.wav")
        lyrics_clean = (lyrics or "").strip()
        if key == "diffrhythm2":
            lyr_path = os.path.join(tmpdir, "lyrics.lrc")
            with open(lyr_path, "w", encoding="utf-8") as f:
                f.write(lyrics_clean if lyrics_clean else "[00:00.00]Instrumental")
            infer_py = "/content/DiffRhythm2/inference.py"
            if not os.path.exists(infer_py):
                cands = glob.glob("/content/DiffRhythm2/**/*.py", recursive=True)
                infer_cands = [c for c in cands if "infer" in os.path.basename(c).lower()]
                if not infer_cands:
                    raise RuntimeError("未找到 DiffRhythm2 推理入口脚本")
                infer_py = infer_cands[0]
            cmd = (
                f'cd /content/DiffRhythm2 && python3 "{infer_py}" '
                f'--style_prompt {json.dumps(prompt)} '
                f'--lyrics_path "{lyr_path}" '
                f'--output_dir "{tmpdir}"'
            )
            run_subprocess(cmd)
        else:
            genre_path = os.path.join(tmpdir, "genre.txt")
            lyr_path = os.path.join(tmpdir, "lyrics.txt")
            with open(genre_path, "w", encoding="utf-8") as f:
                f.write(prompt)
            with open(lyr_path, "w", encoding="utf-8") as f:
                f.write(lyrics_clean if lyrics_clean else "[verse]\n[instrumental]\n")
            infer_candidates = [
                "/content/YuE/inference/infer.py",
                "/content/YuE/infer.py",
            ]
            infer_py = next((p for p in infer_candidates if os.path.exists(p)), "")
            if not infer_py:
                raise RuntimeError("未找到 YuE2 推理入口脚本 (/content/YuE/inference/infer.py)")
            cmd = (
                f'cd "{os.path.dirname(infer_py)}" && python3 "{infer_py}" '
                f'--genre_txt "{genre_path}" '
                f'--lyrics_txt "{lyr_path}" '
                f'--output_dir "{tmpdir}" '
                f'--run_n_segments {max(1, min(3, int(round(duration_sec / 30.0))))}'
            )
            run_subprocess(cmd)

        files = sorted(
            glob.glob(os.path.join(tmpdir, "**", "*.wav"), recursive=True)
            + glob.glob(os.path.join(tmpdir, "**", "*.mp3"), recursive=True)
            + glob.glob(os.path.join(tmpdir, "**", "*.flac"), recursive=True),
            key=lambda p: os.path.getsize(p),
            reverse=True,
        )
        if not files:
            raise RuntimeError(f"{key} 执行完成但未产出音频文件")
        picked = files[0]
        if not picked.lower().endswith(".wav"):
            run_subprocess(f'ffmpeg -y -i "{picked}" "{out_wav}"')
            picked = out_wav
        with open(picked, "rb") as f:
            return f.read()


QWEN21_BUILTIN_LORA_PATHS = {}
QWEN21_CURRENT_SCALES = {}
CUSTOM_LORA_DIR = "/content/custom_loras"


def _apply_qwen21_scale_deltas(pipe, requested_scales):
    """Adjust fused Qwen-Image 2.1 built-in LoRA scales in-place via delta fusion (~0.5s, zero base reload)."""
    if not requested_scales or not isinstance(requested_scales, dict):
        return
    if LOADED_MODEL_KEY != "qwen-image-standard" or not hasattr(pipe, "fuse_lora"):
        return
    from safetensors.torch import load_file

    key_map = {
        "anatomy": "anatomy_fix",
        "anatomy_fix": "anatomy_fix",
        "": "style_refine",
        "style_refine": "style_refine",
    }
    for req_k, raw_val in requested_scales.items():
        ad_key = key_map.get(str(req_k or "").strip())
        if not ad_key or ad_key not in QWEN21_BUILTIN_LORA_PATHS:
            continue
        try:
            target_scale = max(0.0, min(1.2, float(raw_val)))
        except Exception:
            continue
        cur_scale = float(QWEN21_CURRENT_SCALES.get(ad_key, 0.0))
        delta = round(target_scale - cur_scale, 4)
        if abs(delta) < 0.015:
            continue
        lora_path = QWEN21_BUILTIN_LORA_PATHS[ad_key]
        if not os.path.isfile(lora_path):
            continue
        try:
            weights = convert_qwen21_lora(load_file(lora_path, device="cpu"), pipe.transformer)
            tmp_ad = f"delta_{ad_key}"
            pipe.load_lora_weights(weights, adapter_name=tmp_ad)
            pipe.fuse_lora(lora_scale=delta)
            if hasattr(pipe, "unload_lora_weights"):
                pipe.unload_lora_weights()
            QWEN21_CURRENT_SCALES[ad_key] = target_scale
            log(f"[LORA] Adjusted {ad_key}: {cur_scale} -> {target_scale} (delta={delta:+.3f})")
        except Exception as err:
            log(f"[LORA] Scale adjust skipped ({ad_key}): {err}")


def _run_qwen3vl_scene_director(pipe, prompt_text, director_meta=None):
    """Fast (~1s) built-in Qwen3-VL AI Expression & Lighting Director using already-loaded text_encoder."""
    te = getattr(pipe, "text_encoder", None)
    proc = getattr(pipe, "processor", None)
    if te is None or proc is None or not hasattr(te, "generate"):
        return None
    meta = director_meta if isinstance(director_meta, dict) else {}
    slot_key = str(meta.get("slotKey") or "").strip()
    # 严格保护核心基准设定照与解剖近景照：保持纯净统一构图与纯色底，不加剧情表演干扰
    if slot_key in ("portrait", "fullBody", "", "refBreasts", "", ""):
        return None
    is_duo = bool(meta.get("isDuo", False))
    is_illus = bool(meta.get("isIllustration", False))
    art_preset = str(meta.get("artStylePreset") or "").strip()
    raw_scene = str(meta.get("sceneSummary") or prompt_text or "").strip()
    # 剥离前端预置兜底壳词，把纯粹的剧情/服装/动作场景交给 AI 自主判断
    clean_scene = re.sub(
        r"【(?:核心表情动作单元|动态表情与眼神铁律|表情与目光铁律|双人自然表情与视线互动|仅锁脸|双人同框锁脸|多图外形)[^】]*】[^。！]*[。！]?",
        " ",
        raw_scene,
    )
    clean_scene = re.sub(r"\s+", " ", clean_scene).strip()
    if len(clean_scene) < 4:
        return None
    try:
        t_dir = time.time()
        scene_kind = (
            "双人同框互动（必须分别写明图1女方与图2男方各自鲜活的眉眼/视线/嘴型，两人严禁面瘫发呆）"
            if is_duo
            else ("章节剧情插图（严格保留原文场景地点，仅由你动态导演人物表情与氛围光影）" if is_illus else "单人剧情/情绪/换装立绘")
        )
        is_25d_preset = art_preset in ("gloss_25d", "porcelain_25d", "semi_25d")
        lit_style_hint = (
            "保持与定妆照一致的无黑线精致2.5D韩漫半厚涂画风与明亮白净人脸打光，严禁写昏黄脏旧白炽灯、画面过暗发黑或面部暗淡发灰；衣物严格保持干爽哑光布料质感"
            if is_25d_preset
            else f"严格保持与当前全书画风（{art_preset or '原画风'}）完全一致的媒介与明亮清晰人脸打光，严禁改变画风或把画面画脏发黑"
        )
        dir_prompt = (
            "你是专业视觉小说与电影插画的实时表情与光影导演。
" "请根据下方剧情场景设计最贴合的人物神态动作与电影光影，避免呆板微笑或直视镜头。
" f"画面类型：{scene_kind}
" f"全书画风：{art_preset or '默认精致质感'}
" f"剧情与画面描述：{clean_scene[:520]}
" "严格只输出一个合法 JSON（不要代码块、不要多余解释）：\n"
            "{\n"
            '  "expression": "用60-120字中英结合写明具体面部几何动作：头部倾斜/仰低角度 + 眉毛形状(舒展柔和/高挑/单眉上挑，仅委屈/哭泣/震惊时才用八字紧蹙眉) + 眼睑与视线落点(弯成月牙/羞怯斜瞟/惊愕睁大/轻闭双目/深情对视，注意仅调皮挑逗场景才用单眼眨眼) + 嘴型机械动作(自然浅笑/羞怯抿唇/双唇相贴亲吻/上牙咬下唇/单侧坏笑，仅震惊/夸张才张嘴露舌)，彻底覆盖参考图静态脸；若是双人必须同时写明图1和图2各自表情",\n'
            '  "useSceneLighting": true或false（仅当本场景属于夜晚/室内暖灯/黄昏/雨夜/影院或强戏剧氛围剧情时填true；若是干净日常穿衣或纯日常微笑/惊讶/嘟嘴/含泪表情立绘务必填false以保持与定妆照一致的明亮纯底画风）,\n'
            f'  "lighting": "仅当useSceneLighting为true时用40-85字中英结合写出最契合本剧情的明亮清晰通透环境光影（{lit_style_hint}）；若为false则输出空字符串",\n'
            '  "extraNeg": "4-8个英文负向词，按场景屏蔽面瘫假笑、朦胧柔焦、陶瓷衣服、油腻脸及冲突表情（非哭泣委屈必加 sad upturned inner eyebrows, worried crying brows, heavy red blush；甜笑/居家加 blank half-lidded stare；有环境光影加 bright flat white studio background）"\n'
            "}"
        )
        messages = [{"role": "user", "content": [{"type": "text", "text": dir_prompt}]}]
        inputs = proc.apply_chat_template(messages, tokenize=True, add_generation_prompt=True, return_dict=True, return_tensors="pt")
        try:
            te_dev = next(te.parameters()).device
            dev = torch.device("cuda") if (te_dev.type == "meta" and torch.cuda.is_available()) else te_dev
        except Exception:
            dev = torch.device("cuda") if torch.cuda.is_available() else torch.device("cpu")
        move_inputs = {}
        for k_in, v_in in inputs.items():
            if hasattr(v_in, "to"):
                move_inputs[k_in] = v_in.to(device=dev, dtype=te.dtype) if torch.is_floating_point(v_in) else v_in.to(device=dev)
            else:
                move_inputs[k_in] = v_in
        with torch.inference_mode():
            out_ids = te.generate(**move_inputs, max_new_tokens=260, do_sample=False)
        gen_ids = out_ids[:, move_inputs["input_ids"].shape[1]:]
        raw = proc.batch_decode(gen_ids, skip_special_tokens=True)[0].strip()
        s_i = raw.find("{")
        e_i = raw.rfind("}")
        if s_i >= 0 and e_i > s_i:
            obj = json.loads(raw[s_i : e_i + 1])
            expr_txt = str(obj.get("expression") or "").strip()
            use_lit = bool(obj.get("useSceneLighting", False))
            lit_txt = str(obj.get("lighting") or "").strip()
            neg_txt = str(obj.get("extraNeg") or "").strip()
            # 安全反射兜底：若模型偶发道德拒答则静默放弃改写，绝不污染生图提示词
            refusal_re = r"无法生成|不能生成|无法提供|违反|不适宜|敏感内容|cannot assist|cannot generate|inappropriate|explicit content|i am sorry|as an ai"
            if not expr_txt or re.search(refusal_re, f"{expr_txt} {lit_txt}", re.I):
                log(f"[AI-DIR] Ignored empty/refusal output ({time.time() - t_dir:.2f}s)")
                return None
            res = {
                "expression": expr_txt,
                "useSceneLighting": use_lit,
                "lighting": lit_txt if use_lit else "",
                "extraNeg": neg_txt,
                "elapsedSec": round(time.time() - t_dir, 2),
            }
            log(f"[AI-DIR] Qwen3-VL directed ({res['elapsedSec']}s) sceneLit={use_lit}: {expr_txt[:90]}...")
            return res
        log(f"[AI-DIR] Non-JSON raw ({time.time() - t_dir:.2f}s): {raw[:120]}")
    except Exception as dir_err:
        log(f"[AI-DIR] Qwen3-VL director skipped: {dir_err}")
    return None


def _resolve_pre_directed_script(director_meta):
    """Use 177B novel-LLM pre-directed script when provided so we skip the weak 7B Qwen3-VL director."""
    meta = director_meta if isinstance(director_meta, dict) else {}
    slot_key = str(meta.get("slotKey") or "").strip()
    if slot_key in ("portrait", "fullBody", "", "refBreasts", "", ""):
        return None
    pre = meta.get("preDirectedScript")
    if not isinstance(pre, dict):
        return None
    expr_txt = str(pre.get("expression") or "").strip()
    if len(expr_txt) < 8:
        return None
    use_lit = bool(pre.get("useSceneLighting", False))
    lit_txt = str(pre.get("lighting") or "").strip() if use_lit else ""
    neg_txt = str(pre.get("extraNeg") or "").strip()
    return {
        "expression": expr_txt,
        "useSceneLighting": use_lit,
        "lighting": lit_txt,
        "extraNeg": neg_txt,
        "elapsedSec": 0.0,
        "source": str(pre.get("source") or "novel-llm"),
    }


def _apply_ai_director_to_qwen_prompt(prompt_str, neg_str, dir_res, is_illus=False):
    """Apply AI Director's dynamic expression & lighting cleanly without overriding front art-style lock."""
    if not dir_res or not dir_res.get("expression"):
        return prompt_str, neg_str
    out_p = str(prompt_str or "")
    out_n = str(neg_str or "")
    # 保护全书统一画风前置锚点（含 server.js 前置的 "<style>, " 与 LoRA 触发词），确保 Token 1 画风锁永远在 AI 导演表情之前！
    style_anchor_prefix = ""
    m_anchor = re.search(r"^(?:[^【]{0,160})?(【全书统一画风铁律[^】]*】[^。]*。?)\s*", out_p)
    if m_anchor:
        style_anchor_prefix = out_p[: m_anchor.end()].strip() + " "
        out_p = out_p[m_anchor.end():].strip()
    # 剥离前端兜底硬编码表情壳（含双人男方副句），由 AI 实时导演的表情动作单元作为唯一权威指令紧随画风锁之后置顶！
    clean_body = re.sub(
        r"【(?:核心表情动作单元|动态表情与眼神铁律|表情与目光铁律|双人自然表情与视线互动)[^】]*】[^！。]*[！。]?\s*(?:男方（图2）[^！。]*[！。]?\s*)?",
        "",
        out_p,
    ).strip()
    out_p = f"{style_anchor_prefix}【AI实时表情与眼神导演·彻底覆盖参考图静态脸】{dir_res['expression']} {clean_body}"

    if dir_res.get("useSceneLighting") and dir_res.get("lighting"):
        raw_lit = str(dir_res["lighting"]).strip()
        is_25d_style = bool(re.search(r"2\.5D|韩漫半厚涂|Korean webtoon", f"{style_anchor_prefix} {out_p}", re.I))
        lit = (
            f"保持与参考定妆照完全一致的明亮通透无黑线 2.5D 韩漫半厚涂画风与清晰白净人物面部打光，仅将环境氛围光调整为：{raw_lit}（严禁画风变暗发脏、严禁出现硬黑轮廓描边或转为写实暗调油画）"
            if is_25d_style
            else raw_lit
        )
        if is_illus:
            out_p = f"{out_p}（AI动态光影氛围：{lit}）"
        else:
            out_p = re.sub(r"【(?:电影光影|氛围感)[^】]*】[^。]*。?", "", out_p)
            bg_patterns = [
                r"温暖的室内暖黄台灯[^。]*",
                r"温暖室内暖黄台灯[^）]*）",
                r"干净极简暖金米白纯色(?:柔光|清晰)插画背景（[^）]*）(?:，[^。，；]+光)?",
                r"干净极简暖米白纯色插画背景（[^）]*）(?:，[^。，；]+光)?",
                r"统一极简纯色暖米白棚拍背景墙[^。]*",
                r"极简暖金米白(?:柔光|清晰)插画背景（[^）]*）",
                r"极简纯色暖米白(?:插画|棚拍)?背景(?:墙)?（[^）]*）",
            ]
            replaced_any = False
            for pat in bg_patterns:
                new_p = re.sub(pat, lit, out_p)
                if new_p != out_p:
                    out_p = new_p
                    replaced_any = True
            if not replaced_any:
                out_p = f"{out_p}。{lit}"
            # 同步剥离会扼杀卧室/室内环境氛围的棚拍负向词
            blocked_terms = {"cluttered room", "indoor furniture", "室内家具"}
            neg_parts = [s.strip() for s in re.split(r"[,，]\s*", out_n) if s.strip() and s.strip().lower() not in blocked_terms]
            out_n = ", ".join(neg_parts)

    extra_neg = str(dir_res.get("extraNeg") or "").strip()
    if extra_neg:
        out_n = f"{out_n}, {extra_neg}" if out_n else extra_neg
    # 硬防鬼畜表情兜底：只基于剥离“严禁/绝不/NO/NOT”负向子句后的正向剧情与导演词判断，避免“严禁吐舌头/NOT crying”误跳过护栏
    body_positive = re.sub(r"【(?:电影光影|氛围感)[^】]*】[^。]*。?", " ", clean_body)
    expr_positive = re.sub(
        r"(?:STRICTLY\s+)?(?:NO|NOT)\s+[^,，。！;；）)]+|严禁[^,，。！;；）)]+|绝不[^,，。！;；）)]+",
        " ",
        f"{body_positive} {dir_res.get('expression') or ''}",
        flags=re.I,
    )
    if not re.search(r"", expr_positive, re.I):
        if "tongue out" not in out_n.lower():
            out_n = f"{out_n}, tongue out, sticking tongue out, protruding tongue,, 吐舌头" if out_n else "tongue out, sticking tongue out, protruding tongue,, 吐舌头"
    if not re.search(r"", expr_positive, re.I):
        if "sad eyebrows" not in out_n.lower():
            out_n = f"{out_n}, sad eyebrows, worried upturned inner eyebrows, crying brows, distressed miserable face, heavy neon red blush, 八字哭丧眉, 苦瓜脸"
    return out_p, out_n


_CENSOR_DETECTOR_CACHE = {"session": None, "failed": False}

def _get_censor_detector_session():
    if _CENSOR_DETECTOR_CACHE["session"] is not None:
        return _CENSOR_DETECTOR_CACHE["session"]
    if _CENSOR_DETECTOR_CACHE["failed"]:
        return None
    try:
        try:
            import onnxruntime as ort
        except ImportError:
            log("[Decensor] Installing onnxruntime for deepghs/anime_censor_detection...")
            subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "onnxruntime"])
            import onnxruntime as ort
        cache_dir = "/content/drive/MyDrive/NovelStudioCache" if os.path.isdir("/content/drive/MyDrive") else "/tmp"
        os.makedirs(cache_dir, exist_ok=True)
        model_path = os.path.join(cache_dir, "censor_detect_v1.0_s.onnx")
        if not os.path.isfile(model_path) or os.path.getsize(model_path) < 1_000_000:
            url = "https://huggingface.co/deepghs/anime_censor_detection/resolve/main/censor_detect_v1.0_s/model.onnx"
            log(f"[Decensor] Downloading deepghs/anime_censor_detection ONNX model -> {model_path}...")
            urllib.request.urlretrieve(url, model_path)
        providers = ["CUDAExecutionProvider", "CPUExecutionProvider"]
        avail = ort.get_available_providers()
        use_prov = [p for p in providers if p in avail] or ["CPUExecutionProvider"]
        sess = ort.InferenceSession(model_path, providers=use_prov)
        _CENSOR_DETECTOR_CACHE["session"] = sess
        log(f"[Decensor] Loaded deepghs/anime_censor_detection ONNX ({use_prov[0]})")
        return sess
    except Exception as e:
        log(f"[Decensor] Failed to init ONNX censor detector: {e}")
        _CENSOR_DETECTOR_CACHE["failed"] = True
        return None


def _detect_censor_boxes(pil_img, conf_thresh=0.28):
    sess = _get_censor_detector_session()
    if sess is None:
        return []
    import numpy as np
    rgb = pil_img.convert("RGB")
    orig_w, orig_h = rgb.size
    inp_size = 640
    scale = min(inp_size / orig_w, inp_size / orig_h)
    nw, nh = max(1, int(round(orig_w * scale))), max(1, int(round(orig_h * scale)))
    resized = rgb.resize((nw, nh), Image.BILINEAR)
    pad_x = (inp_size - nw) // 2
    pad_y = (inp_size - nh) // 2
    canvas = Image.new("RGB", (inp_size, inp_size), (114, 114, 114))
    canvas.paste(resized, (pad_x, pad_y))
    arr = np.asarray(canvas, dtype=np.float32) / 255.0
    blob = np.transpose(arr, (2, 0, 1))[None, ...]
    inp_name = sess.get_inputs()[0].name
    outputs = sess.run(None, {inp_name: blob})
    pred = outputs[0]
    if pred.ndim == 3:
        pred = pred[0]
    if pred.shape[0] < pred.shape[1] and pred.shape[0] <= 20:
        pred = pred.T  # (N, 4+C)
    labels = ["detail_a", "detail_b", "detail_c"]
    raw_boxes = []
    for row in pred:
        if len(row) < 5:
            continue
        cx, cy, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        cls_scores = row[4:]
        cls_id = int(np.argmax(cls_scores))
        score = float(cls_scores[cls_id])
        if score < conf_thresh:
            continue
        x1 = max(0, int(round((cx - bw / 2.0 - pad_x) / scale)))
        y1 = max(0, int(round((cy - bh / 2.0 - pad_y) / scale)))
        x2 = min(orig_w, int(round((cx + bw / 2.0 - pad_x) / scale)))
        y2 = min(orig_h, int(round((cy + bh / 2.0 - pad_y) / scale)))
        if (x2 - x1) < 16 or (y2 - y1) < 16:
            continue
        lbl = labels[cls_id] if cls_id < len(labels) else "detail_region"
        raw_boxes.append([x1, y1, x2, y2, score, lbl])
    if not raw_boxes:
        return []
    raw_boxes.sort(key=lambda b: b[4], reverse=True)
    kept = []
    for b in raw_boxes:
        merged = False
        for k in kept:
            ix1, iy1 = max(b[0], k[0]), max(b[1], k[1])
            ix2, iy2 = min(b[2], k[2]), min(b[3], k[3])
            inter = max(0, ix2 - ix1) * max(0, iy2 - iy1)
            area_b = max(1, (b[2] - b[0]) * (b[3] - b[1]))
            area_k = max(1, (k[2] - k[0]) * (k[3] - k[1]))
            if inter / min(area_b, area_k) > 0.25:
                k[0] = min(k[0], b[0])
                k[1] = min(k[1], b[1])
                k[2] = max(k[2], b[2])
                k[3] = max(k[3], b[3])
                if b[5] != k[5]:
                    k[5] = "detail_region"
                merged = True
                break
        if not merged:
            kept.append(list(b))
    kept.sort(key=lambda b: (0 if b[5] in ("", "", "detail_region") else 1, -((b[2] - b[0]) * (b[3] - b[1]))))
    return kept[:4]


def _run_manga_two_stage_decensor(pipe, pil_img, sig, char_loras=None):
    from PIL import ImageDraw, ImageFilter
    boxes = _detect_censor_boxes(pil_img, conf_thresh=0.28)
    if not boxes:
        return pil_img, 0
    out = pil_img.convert("RGB").copy()
    W, H = out.size
    repaired = 0
    for idx, (x1, y1, x2, y2, score, lbl) in enumerate(boxes):
        bw, bh = x2 - x1, y2 - y1
        pad_x = max(72, int(bw * 0.85))
        pad_y = max(72, int(bh * 0.85))
        cx1 = max(0, x1 - pad_x)
        cy1 = max(0, y1 - pad_y)
        cx2 = min(W, x2 + pad_x)
        cy2 = min(H, y2 + pad_y)
        cw, ch = cx2 - cx1, cy2 - cy1
        if cw < 64 or ch < 64:
            continue
        crop = out.crop((cx1, cy1, cx2, cy2))
        lx1, ly1, lx2, ly2 = x1 - cx1, y1 - cy1, x2 - cx1, y2 - cy1
        blur_r = max(10, min(28, min(bw, bh) // 4))
        blurred_crop = crop.filter(ImageFilter.GaussianBlur(radius=blur_r))
        erase_mask = Image.new("L", (cw, ch), 0)
        draw = ImageDraw.Draw(erase_mask)
        draw.rounded_rectangle([lx1, ly1, lx2, ly2], radius=max(6, min(bw, bh) // 6), fill=255)
        erase_mask = erase_mask.filter(ImageFilter.GaussianBlur(radius=max(4, min(bw, bh) // 10)))
        prepped_crop = Image.composite(blurred_crop, crop, erase_mask)
        target_max = 640
        s = min(target_max / max(cw, ch), 2.0)
        rw = max(256, int(round(cw * s / 16)) * 16)
        rh = max(256, int(round(ch * s / 16)) * 16)
        inp_crop = prepped_crop.resize((rw, rh), Image.LANCZOS)
        if False:
            detail_hint = "保持干净自然的画面细节与线条"
        elif False:
            detail_hint = "保持干净自然的画面细节与线条"
        elif False:
            detail_hint = "保持干净自然的画面细节与线条"
        else:
            detail_hint = "保持干净自然的画面细节与线条"
        dec_prompt = (
            f"无修正去码修复：仅清晰重绘并还原画面中央被模糊涂抹的区域，彻底去除马赛克与黑条遮挡，{detail_hint}。"
            "严格保持周围原有漫画的线条粗细、笔触、肤色、光影与画风 100% 一致，绝不改动周围清晰区域。"
        )
        dec_neg = "mosaic censoring, censor bar, black bar, pixelated, blurry, blur, smudge, whiteout, censored, monochrome, 3d render, photorealistic, deformed anatomy"
        dkw = dict(image=inp_crop, prompt=dec_prompt)
        if "num_inference_steps" in sig:
            dkw["num_inference_steps"] = 18
        if "true_cfg_scale" in sig:
            dkw["true_cfg_scale"] = 3.8
        elif "guidance_scale" in sig:
            dkw["guidance_scale"] = 3.8
        if "negative_prompt" in sig:
            dkw["negative_prompt"] = dec_neg
        if "width" in sig and "height" in sig:
            dkw["width"] = rw
            dkw["height"] = rh
        try:
            rep = _run_pipe_with_char_loras(pipe, dkw, char_loras or [])
            rep_back = rep.convert("RGB").resize((cw, ch), Image.LANCZOS)
            paste_mask = Image.new("L", (cw, ch), 0)
            pdraw = ImageDraw.Draw(paste_mask)
            ex = max(8, int(bw * 0.14))
            ey = max(8, int(bh * 0.14))
            pdraw.rounded_rectangle(
                [max(0, lx1 - ex), max(0, ly1 - ey), min(cw, lx2 + ex), min(ch, ly2 + ey)],
                radius=max(8, min(bw, bh) // 5),
                fill=255,
            )
            paste_mask = paste_mask.filter(ImageFilter.GaussianBlur(radius=max(6, min(bw, bh) // 8)))
            blended_crop = Image.composite(rep_back, crop, paste_mask)
            out.paste(blended_crop, (cx1, cy1))
            repaired += 1
            log(f"[Decensor] Repaired region #{idx + 1} ({lbl}, conf={score:.2f}, box={bw}x{bh})")
        except Exception as dec_err:
            log(f"[Decensor] Region #{idx + 1} repaint skipped: {dec_err}")
    return out, repaired


def _infer_qc_expected_meta(prompt_text, expected_meta=None):
    em = dict(expected_meta) if isinstance(expected_meta, dict) else {}
    txt = str(prompt_text or "")
    if "expectedPeople" not in em or em.get("expectedPeople") in (None, "", 0):
        m3 = re.search(r"(?:exactly\s*|共\s*)([2-5])\s*(?:people|人|faces)", txt, re.I)
        if m3:
            em["expectedPeople"] = int(m3.group(1))
        elif re.search(r"2girls,\s*1boy|1girl,\s*2boys|3people", txt, re.I):
            em["expectedPeople"] = 3
        elif re.search(r"1girl,\s*1boy|双人|两人", txt, re.I):
            em["expectedPeople"] = 2
    if "expectWomanTaller" not in em:
        em["expectWomanTaller"] = bool(re.search(r"woman slightly taller than man|女高男矮|女方头顶高于男方", txt, re.I))
    if "" not in em:
        em[""] = bool(False)
    return em


def _run_qwen3vl_vision_qc(pipe, pil_img, prompt_text, expected_meta=None):
    """Fast built-in Qwen3-VL fact-extraction QC evaluated deterministically in Python."""
    te = getattr(pipe, "text_encoder", None)
    proc = getattr(pipe, "processor", None)
    if te is None or proc is None or not hasattr(te, "generate"):
        return {"pass": True, "reason": "", "extraNeg": ""}
    # 局部微距解剖/脚部特写图故意只拍局部无头无四肢，跳过通用肢体质检防误判“断肢”白重画
    if re.search(r"极近景局部(?:微距)?特写|extreme tight(?: cropped)? macro close-up|脚部与脚踝极致近景特写|extreme close-up shallow depth-of-field photograph focusing sharply on slender delicate feminine feet|macro close-up highlighting soft rosy arched soles", str(prompt_text or ""), re.I):
        return {"pass": True, "reason": "", "extraNeg": ""}
    move_inputs = None
    out_ids = None
    gen_ids = None
    try:
        qc_img = pil_img.copy()
        qc_img.thumbnail((896, 896))
        em = _infer_qc_expected_meta(prompt_text, expected_meta)
        expected_people = int(em.get("expectedPeople") or 0)
        expected_males = em.get("expectedMales")
        expected_females = em.get("expectedFemales")
        expected_males = int(expected_males) if (isinstance(expected_males, (int, float)) and not isinstance(expected_males, bool)) else None
        expected_females = int(expected_females) if (isinstance(expected_females, (int, float)) and not isinstance(expected_females, bool)) else None
        costume_mode = "standard"
        expect_woman_taller = bool(em.get("expectWomanTaller","","", False))
        expect_no_camera_gaze = bool(em.get("expectNoCameraGaze", False))
        expected_act = str(em.get("expectedAct") or "").strip().lower()
        qc_prompt = (
            "你是严谨的图像构图与技术质量检查器（仅检查人数、构图、遮挡与手脚肢体畸形）。"
            "请如实观察图片并严格提取以下客观事实（不要主观放宽，看到几颗人头就列几颗，含重叠、浮空、背后或边缘半张脸）：\n"
            '- headsList: 从左到右、从前排到后排逐一扫描列出画面中每一颗可见人头或人脸（含前景、中排、背景及被部分遮挡的跪姿/低头人头，如 ["左男头","左女头","后排丸子头女","右男头"]）；哪怕重叠、浮空、背影或半张脸，也必须全部列出！\n'
            '- headCount: 等于 headsList 的总数（整数）\n'
            '- peopleCount: 画面中实际可见的人物总数（整数，含前景背影、边缘剪影、后排半遮挡人物）\n'
            '- maleCount: 画面中实际可见的男性人数（整数，按身体与发型/衣着客观判断）\n'
            '- femaleCount: 画面中实际可见的女性人数（整数，按身体与发型/衣着客观判断）\n'
            '- lookingAtCamera: 画面中是否有任何人物的眼睛/瞳孔正对着屏幕外正前方直视镜头（看着观众）？只要有任意一人直视镜头填 true，全员都在闭眼、低头、看对方或视线偏开则填 false\n'
            '- observedAct: "other"
'
            '- tallerGender: 若画面有1男1女且能看出站姿高矮，谁更高填 "female" 或 "male" 或 "equal"，否则填 "na"\n'
            '- hasChildProportion: 若有明显被画成儿童/幼童/迷你矮人尺寸的成年角色填 true，否则 false\n'
            '- hasForegroundBlocker: 若镜头边缘有巨大多余遮挡黑影/无脸前景背影/半截肢体挡镜头填 true，否则 false\n'
            '- hasWhiteShirtLeak: 若画面中角色穿着僵硬白衬衫像证件照/棚拍图违背场景填 true，否则 false\n'
            '- isClothed: true
'
            ''
            '- hasSevereAnatomyDefect: 若存在多头、多臂、多腿或严重肢体畸形填 true，否则 false
'
            '- defectNote: 若 hasSevereAnatomyDefect 为 true 用10字内说明技术畸形，否则空字符串\n'
            '严格只输出合法 JSON：{"headsList": [], "peopleCount": 0, "headCount": 0, "maleCount": 0, "femaleCount": 0, "lookingAtCamera": false, "observedAct": "other", "tallerGender": "na", "hasChildProportion": false, "hasForegroundBlocker": false, "hasWhiteShirtLeak": false, "isClothed": false, "": false, "hasSevereAnatomyDefect": false, "defectNote": ""}'
        )
        t_qc = time.time()
        messages = [{"role": "user", "content": [{"type": "image", "image": qc_img}, {"type": "text", "text": qc_prompt}]}]
        inputs = proc.apply_chat_template(messages, tokenize=True, add_generation_prompt=True, return_dict=True, return_tensors="pt")
        try:
            emb = te.get_input_embeddings() if hasattr(te, "get_input_embeddings") else None
            te_dev = emb.weight.device if (emb is not None and hasattr(emb, "weight")) else next(te.parameters()).device
            dev = torch.device("cuda") if (te_dev.type == "meta" and torch.cuda.is_available()) else te_dev
        except Exception:
            dev = torch.device("cuda") if torch.cuda.is_available() else torch.device("cpu")
        move_inputs = {}
        for k, v in inputs.items():
            if hasattr(v, "to"):
                move_inputs[k] = v.to(device=dev, dtype=te.dtype) if torch.is_floating_point(v) else v.to(device=dev)
            else:
                move_inputs[k] = v
        with torch.inference_mode():
            out_ids = te.generate(**move_inputs, max_new_tokens=260, do_sample=False)
        gen_ids = out_ids[:, move_inputs["input_ids"].shape[1]:]
        raw = proc.batch_decode(gen_ids, skip_special_tokens=True)[0].strip()
        s_i = raw.find("{")
        e_i = raw.rfind("}")
        if s_i >= 0 and e_i > s_i:
            obj = json.loads(raw[s_i : e_i + 1])
            dt = time.time() - t_qc
            people_cnt = obj.get("peopleCount", None)
            head_cnt = obj.get("headCount", None)
            male_cnt = obj.get("maleCount", None)
            female_cnt = obj.get("femaleCount", None)
            raw_heads_list = obj.get("headsList", None)
            heads_list = [str(x).strip() for x in raw_heads_list if str(x).strip()] if isinstance(raw_heads_list, list) else []
            looking_at_camera = bool(obj.get("lookingAtCamera", False))
            observed_act = str(obj.get("observedAct", "other") or "other").strip().lower()
            taller_g = str(obj.get("tallerGender", "na") or "na").strip().lower()
            has_child = bool(obj.get("hasChildProportion", False))
            has_blocker = bool(obj.get("hasForegroundBlocker", False))
            has_white_shirt = bool(obj.get("hasWhiteShirtLeak", False))
            is_clothed = bool(obj.get("isClothed", False))
            misplaced_anat = bool(obj.get("", False))
            has_anat_defect = bool(obj.get("hasSevereAnatomyDefect", False))
            defect_note = str(obj.get("defectNote", "") or "").strip()

            # 硬拦截 Qwen3-VL 道德审核误杀：避免误判正常艺术构图！
            pass

            reasons = []
            extra_negs = []
            if expected_people >= 2 and isinstance(people_cnt, (int, float)) and not isinstance(people_cnt, bool):
                pc = int(people_cnt)
                if pc != expected_people:
                    reasons.append(f"人数不符({pc}≠{expected_people})")
                    extra_negs.append("4people, 5people, crowd, extra person, foreground silhouette, person cut off at frame edge")
            if expected_people >= 1 and (heads_list or (isinstance(head_cnt, (int, float)) and not isinstance(head_cnt, bool))):
                raw_hc = int(head_cnt) if (isinstance(head_cnt, (int, float)) and not isinstance(head_cnt, bool)) else 0
                hc = max(raw_hc, len(heads_list)) if heads_list else raw_hc
                if hc != expected_people:
                    reasons.append(f"人头数异常({hc}≠{expected_people})")
                    extra_negs.append("two heads, extra head, duplicate head, floating head, second head, twin head, clone, 3people")
            if (
                expected_males is not None
                and expected_females is not None
                and (expected_males + expected_females) >= 1
                and isinstance(male_cnt, (int, float)) and not isinstance(male_cnt, bool)
                and isinstance(female_cnt, (int, float)) and not isinstance(female_cnt, bool)
            ):
                mc_obs = int(male_cnt)
                fc_obs = int(female_cnt)
                if mc_obs != expected_males or fc_obs != expected_females:
                    reasons.append(f"性别不符({mc_obs}男{fc_obs}女≠{expected_males}男{expected_females}女)")
                    extra_negs.append("gender swap, 2girls, two women, 2boys, two men, yuri, yaoi, man wearing camisole, man wearing dress")
            if expect_woman_taller and taller_g == "male":
                reasons.append("身高差反转(男高于女)")
                extra_negs.append("man taller than woman, taller man, shorter woman")
            if has_child and expected_people >= 2:
                reasons.append("人物缩水成儿童比例")
                extra_negs.append("bad proportions, distorted scale")
            if has_blocker:
                reasons.append("前景多余遮挡黑影")
                extra_negs.append("foreground silhouette, foreground obstruction, person cut off at frame edge""Do NOT copy any white shirt|Do NOT add or copy any white shirt", str(prompt_text or ""), re.I)):
                reasons.append("参考图白衬衫穿帮")
                extra_negs.append("white shirt, collared shirt, studio portrait, dressed")
            cleaned_prompt_for_garment = re.sub(
                r"\b(?:ZERO|NO|WITHOUT|do NOT copy|NEVER copy)[^.;!]{0,60}",
                "",
                str(prompt_text or ""),
                flags=re.I,
            )
            if False:
                if is_clothed:
                    reasons.append("服装与设定不符")
                    extra_negs.append("watermark, text")
            elif False:
                if not is_clothed:
                    reasons.append("服装与设定不符")
                    extra_negs.append("bad anatomy, distorted""trench coat|jacket|dress|衬衫|风衣|外套",
                    cleaned_prompt_for_garment,
                    re.I,
                )
            ):
                reasons.append("服装与设定不符")
                extra_negs.append("watermark, text")
            if False:
                reasons.append("动作与指令不符")
                extra_negs.append("bad framing")
            elif False:
                reasons.append("动作与指令不符")
                extra_negs.append("bad framing")
            elif False:
                reasons.append("动作与指令不符")
                extra_negs.append("bad framing")
            if expect_no_camera_gaze and looking_at_camera:
                reasons.append("人物直视镜头")
                extra_negs.append("looking at viewer, looking at camera, eye contact, direct eye contact, staring at camera, pupils facing viewer, head turned toward camera, front-facing gaze")
            if False:
                reasons.append("肢体异常融合")
                extra_negs.append("fused bodies, deformed anatomy")
            if has_anat_defect:
                reasons.append(defect_note or "严重肢体畸形")
                extra_negs.append("extra limbs, extra arms, extra fingers, fused bodies, deformed")

            passed_flag = len(reasons) == 0
            reason_str = "；".join(reasons)
            extra_neg_str = ", ".join(extra_negs)
            log(f"[QC] Qwen3-VL facts ({dt:.2f}s): {obj} -> pass={passed_flag} reason={reason_str or 'ok'}")
            return {
                "pass": passed_flag,
                "reason": reason_str,
                "extraNeg": extra_neg_str,
            }
        log(f"[QC] Qwen3-VL raw ({time.time() - t_qc:.2f}s): {raw[:160]}")
    except Exception as qc_err:
        log(f"[QC] Qwen3-VL check skipped: {qc_err}")
    finally:
        move_inputs = None
        out_ids = None
        gen_ids = None
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    return {"pass": True, "reason": "", "extraNeg": ""}


def _run_pipe_with_char_loras(pipe, kw, char_loras):
    loaded_char_adapters = []
    loaded_char_weights = []
    try:
        if char_loras and hasattr(pipe, "load_lora_weights"):
            from safetensors.torch import load_file
            from huggingface_hub import hf_hub_download

            is_qwen21 = LOADED_MODEL_KEY == "qwen-image-standard" and hasattr(pipe, "transformer")
            for c_idx, c_lora in enumerate(char_loras):
                c_path = c_lora["path"]
                c_wt = c_lora["weight"]
                ad_name = f"char_lora_{c_idx}"
                try:
                    resolved_file = ""
                    if os.path.isfile(c_path):
                        resolved_file = c_path
                    elif os.path.isfile(os.path.join(CUSTOM_LORA_DIR, os.path.basename(c_path))):
                        resolved_file = os.path.join(CUSTOM_LORA_DIR, os.path.basename(c_path))
                    elif ":" in c_path and is_qwen21:
                        l_repo, l_file = c_path.split(":", 1)
                        resolved_file = hf_hub_download(repo_id=l_repo.strip(), filename=l_file.strip())

                    if is_qwen21 and resolved_file and resolved_file.lower().endswith(".safetensors"):
                        weights = convert_qwen21_lora(load_file(resolved_file, device="cpu"), pipe.transformer)
                        pipe.load_lora_weights(weights, adapter_name=ad_name)
                    elif resolved_file:
                        pipe.load_lora_weights(resolved_file, adapter_name=ad_name)
                    elif ":" in c_path:
                        l_repo, l_file = c_path.split(":", 1)
                        pipe.load_lora_weights(l_repo.strip(), weight_name=l_file.strip(), adapter_name=ad_name)
                    else:
                        pipe.load_lora_weights(c_path, adapter_name=ad_name)
                    loaded_char_adapters.append(ad_name)
                    loaded_char_weights.append(c_wt)
                    log(f"[char_lora] Mounted {os.path.basename(c_path)} @ {c_wt}")
                except Exception as lora_err:
                    log(f"[char_lora] 挂载失败 ({c_path}): {lora_err}")
            if loaded_char_adapters and hasattr(pipe, "set_adapters"):
                pipe.set_adapters(loaded_char_adapters, adapter_weights=loaded_char_weights)
        return pipe(**kw).images[0]
    finally:
        if loaded_char_adapters and hasattr(pipe, "unload_lora_weights"):
            try:
                pipe.unload_lora_weights()
            except Exception as ul_err:
                log(f"[char_lora] 卸载警告: {ul_err}")


class MediaHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def send_json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        if self.path == "/health":
            return self.send_json(
                200,
                {
                    "status": "ok",
                    "gpu": GPU_NAME,
                    "vramGb": VRAM_GB,
                    "loadedTask": LOADED_TASK,
                    "loadedModelKey": LOADED_MODEL_KEY,
                    "loadedModel": LOADED_MODEL,
                    "parkedInRam": PARKED_IN_RAM,
                    "systemRamGb": SYSTEM_RAM_GB,
                    "hotSwitchSupported": True,
                    "comfyActiveModelKey": COMFY_ACTIVE_MODEL_KEY,
                    "comfyActiveModelLabel": COMFY_ACTIVE_MODEL_LABEL,
                    "serverVersion": "20270101-r4",
                    "qcPatch": "20261221-p7",
                    "cacheDir": HF_CACHE,
                },
            )
        if self.path == "/vram-status":
            return self.send_json(200, get_live_vram_snapshot())
        if self.path == "/progress":
            snap = dict(PROGRESS)
            snap["now"] = time.time()
            return self.send_json(200, snap)
        return self.send_json(404, {"error": "not found"})

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            body = json.loads(raw.decode("utf-8"))
        except Exception as err:
            return self.send_json(400, {"ok": False, "error": f"Invalid JSON: {err}"})

        prompt = str(body.get("prompt", "")).strip()
        model_key = str(body.get("model", "") or "").strip()
        hf_token = str(body.get("hfToken", "") or "").strip()

        with LOCK:
            if is_sock_closed(self.connection):
                print(f"[SKIP] Client already disconnected before {self.path}", flush=True)
                return
            global ACTIVE_CLIENT_SOCK
            ACTIVE_CLIENT_SOCK = self.connection
            progress_reset(self.path.rsplit("/", 1)[-1])
            install_progress_hook()
            try:
                if self.path == "/image/remove-bg":
                    image_b64 = str(body.get("imageBase64", "") or "").strip()
                    if not image_b64:
                        return self.send_json(400, {"ok": False, "error": "imageBase64 cannot be empty"})
                    mode = str(body.get("mode", "cutout") or "cutout").strip().lower()
                    src_img = decode_base64_image_raw(image_b64)
                    if mode == "glow":
                        out_img = apply_optical_glow_alpha(src_img)
                        matte_model = "Optical-Glow-Alpha"
                    else:
                        if mode not in ("cutout", "glass"):
                            mode = "cutout"
                        out_img = apply_birefnet_matting(src_img, mode)
                        matte_model = "BiRefNet-matting"
                    buf = io.BytesIO()
                    out_img.save(buf, format="PNG")
                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "mimeType": "image/png",
                            "model": matte_model,
                            "transparent": True,
                            "alphaMode": mode,
                            "dataBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
                        },
                    )

                if self.path == "/loras/upload":
                    file_name = os.path.basename(str(body.get("fileName", "") or "").strip())
                    if not file_name or not file_name.lower().endswith(".safetensors"):
                        return self.send_json(400, {"ok": False, "error": "仅支持 .safetensors LoRA 文件"})
                    os.makedirs(CUSTOM_LORA_DIR, exist_ok=True)
                    dst = os.path.join(CUSTOM_LORA_DIR, file_name)
                    expected_size = int(body.get("size", 0) or 0)
                    if expected_size > 0 and os.path.isfile(dst) and os.path.getsize(dst) == expected_size:
                        return self.send_json(200, {"ok": True, "path": dst, "cached": True})
                    b64 = str(body.get("dataBase64", "") or "").strip()
                    if not b64:
                        return self.send_json(400, {"ok": False, "error": "缺少 LoRA 文件数据"})
                    raw_bytes = base64.b64decode(b64)
                    with open(dst, "wb") as lf:
                        lf.write(raw_bytes)
                    return self.send_json(200, {"ok": True, "path": dst, "bytes": len(raw_bytes), "cached": False})

                if self.path == "/preload/image":
                    global COMFY_ACTIVE_MODEL_KEY, COMFY_ACTIVE_MODEL_LABEL
                    if model_key in ("moss-image-bf16", "auto", ""):
                        ensure_comfy_server()
                        ensure_comfy_files(MOSS_IMAGE_SPECS, hf_token)
                        COMFY_ACTIVE_MODEL_KEY = "moss-image-bf16"
                        COMFY_ACTIVE_MODEL_LABEL = "MOSS-Image"
                        return self.send_json(200, {"ok": True, "model": "moss-image-bf16", "modelId": "MOSS-Image BF16 + SnapRef v4"})
                    pipe, model_id, used_key = ensure_image_pipe(model_key, hf_token)
                    return self.send_json(200, {"ok": True, "model": used_key, "modelId": model_id})

                if self.path == "/preload/video":
                    vkey = model_key or "ltx-25-video"
                    ensure_comfy_server()
                    if vkey == "minimax-h3-video":
                        ensure_comfy_files(MINIMAX_H3_VIDEO_SPECS, hf_token)
                        COMFY_ACTIVE_MODEL_KEY = "minimax-h3-video"
                        COMFY_ACTIVE_MODEL_LABEL = "MiniMax-H3"
                        return self.send_json(200, {"ok": True, "model": "minimax-h3-video", "modelId": "MiniMax-H3 Singularity V3 x Standard 8-Step BF16"})
                    ensure_comfy_files(LTX25_VIDEO_SPECS, hf_token)
                    COMFY_ACTIVE_MODEL_KEY = "ltx-25-video"
                    COMFY_ACTIVE_MODEL_LABEL = "LTX-2.5"
                    return self.send_json(200, {"ok": True, "model": "ltx-25-video", "modelId": "LTX-2.5 Turbo v1.1"})

                if self.path == "/offload":
                    park_pipeline_to_ram()
                    vram_mb = round(torch.cuda.memory_allocated() / 1048576.0, 1) if torch.cuda.is_available() else 0.0
                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "parkedInRam": PARKED_IN_RAM,
                            "loadedModelKey": LOADED_MODEL_KEY,
                            "vramAllocatedMb": vram_mb,
                        },
                    )

                if self.path == "/switch-to-media":
                    t_sw = time.time()
                    keep_light_novel = bool(body.get("keepLightNovel", False))
                    media_kind = str(body.get("mediaKind", "image") or "image").strip().lower()
                    media_model = str(body.get("mediaModel", "") or "").strip().lower()
                    snap_before = get_live_vram_snapshot()

                    # 共存通道 1：Muse-30B + MOSS-Image 双常驻 96GB 显存（不杀 llama-server、不清 177GB RAM 缓存）
                    if (
                        keep_light_novel
                        and VRAM_GB >= 80.0
                        and snap_before["novelLoaded"]
                        and snap_before["novelIsLight"]
                        and media_kind == "image"
                        and media_model in ("", "auto", "moss-image-bf16")
                    ):
                        if COMFY_ACTIVE_MODEL_KEY in ("minimax-h3-video", "ltx-25-video"):
                            free_comfy_vram(kill_proc=False)
                        ensure_comfy_server()
                        print(f"[COEXIST] Kept {snap_before['novelShortLabel']} resident while enabling MOSS-Image!", flush=True)
                        return self.send_json(
                            200,
                            {
                                "ok": True,
                                "coexist": True,
                                "novelKept": True,
                                "resumed": False,
                                "parkedInRam": False,
                                "loadedModelKey": COMFY_ACTIVE_MODEL_KEY,
                                "loadedModel": COMFY_ACTIVE_MODEL_LABEL,
                                "elapsedSec": round(time.time() - t_sw, 2),
                            },
                        )

                    # 共存通道 2：Muse-30B + MiniMax-H3（先卸载 MOSS-Image；剩余显存 >=54GB 则尝试保留 30B，否则仅停进程但不清内存缓存）
                    if (
                        keep_light_novel
                        and VRAM_GB >= 80.0
                        and snap_before["novelLoaded"]
                        and snap_before["novelIsLight"]
                        and media_kind == "video"
                        and media_model == "minimax-h3-video"
                    ):
                        if COMFY_ACTIVE_MODEL_KEY and COMFY_ACTIVE_MODEL_KEY != "minimax-h3-video":
                            free_comfy_vram(kill_proc=False)
                            time.sleep(0.5)
                        snap_after = get_live_vram_snapshot()
                        if snap_after["freeGb"] >= 54.0:
                            ensure_comfy_server()
                            print(f"[COEXIST-VIDEO] Kept {snap_after['novelShortLabel']} resident ({snap_after['freeGb']}GB free for MiniMax-H3)", flush=True)
                            return self.send_json(
                                200,
                                {
                                    "ok": True,
                                    "coexist": True,
                                    "novelKept": True,
                                    "resumed": False,
                                    "parkedInRam": False,
                                    "loadedModelKey": COMFY_ACTIVE_MODEL_KEY,
                                    "loadedModel": COMFY_ACTIVE_MODEL_LABEL,
                                    "elapsedSec": round(time.time() - t_sw, 2),
                                },
                            )
                        print(f"[COEXIST-VIDEO] Free VRAM {snap_after['freeGb']}GB < 54GB, stopping llama-server while keeping 177GB RAM cache hot", flush=True)

                    subprocess.run("pkill -f '/content/llama_bin/llama-server' || true", shell=True)
                    for i in range(40):
                        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s_chk:
                            if s_chk.connect_ex(("127.0.0.1", 18080)) != 0:
                                break
                        if i == 16:
                            subprocess.run("pkill -9 -f '/content/llama_bin/llama-server' || true", shell=True)
                        time.sleep(0.15)
                    resumed = resume_pipeline_to_gpu()
                    if not snap_before["novelIsLight"]:
                        drop_media_file_page_cache()
                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "coexist": False,
                            "novelKept": False,
                            "resumed": resumed,
                            "parkedInRam": PARKED_IN_RAM,
                            "loadedModelKey": LOADED_MODEL_KEY or COMFY_ACTIVE_MODEL_KEY,
                            "loadedModel": LOADED_MODEL or COMFY_ACTIVE_MODEL_LABEL,
                            "elapsedSec": round(time.time() - t_sw, 2),
                        },
                    )

                if self.path == "/switch-to-novel":
                    t_sw = time.time()
                    boot_script = str(body.get("bootScript", "") or "")
                    preset = str(body.get("preset", "auto") or "auto").strip()
                    ctx_val = str(body.get("ctxSize", 0) or 0)
                    global LAST_NOVEL_API_KEY
                    api_key = str(body.get("apiKey", "") or "")
                    LAST_NOVEL_API_KEY = api_key
                    custom_m = str(body.get("customModel", "") or "").strip()

                    alias_map = {
                        "qwen38-flash-next-q4": "qwen38-flash-next",
                        "qwen38-flash-next": "qwen38-flash-next",
                        "qwen38-flash-next": "qwen38-flash-next",
                        "qwen38-27b-creative": "muse-30b-creative",
                        "muse-30b-creative": "muse-30b-creative",
                        "muse-30b-creative": "muse-30b-creative",
                        "muse-30b-creative": "muse-30b-creative",
                        "muse-30b-creative": "muse-30b-creative",
                        "glm53-flash": "qwen38-flash-next",
                        "qwen38-flash-next": "qwen38-flash-next",
                        "grok-2-270b": "qwen38-flash-next",
                    }
                    resolved = alias_map.get(preset, preset)
                    if not custom_m and (resolved == "auto" or not resolved):
                        resolved = "qwen38-flash-next" if VRAM_GB >= 78.0 else "muse-30b-creative"
                    check_alias = custom_m.split("/")[-1].replace(":", "-").lower() if custom_m else resolved

                    has_bin = os.path.isfile("/content/llama_bin/llama-server")
                    has_cached_gguf = False
                    gguf_total_gb = 0.0
                    for c_root in ("/content/drive/MyDrive/NovelStudioModels/gguf", "/content/drive/MyDrive/NovelStudioModels/llama_cache/gguf", "/content/llama_cache/gguf"):
                        c_dir = os.path.join(c_root, check_alias)
                        if os.path.isdir(c_dir):
                            ggufs = [
                                p for p in glob.glob(os.path.join(c_dir, "**", "*.gguf"), recursive=True)
                                if not os.path.basename(p).lower().startswith("mtp-")
                            ]
                            incomp = any(
                                fn.lower().endswith(".incomplete")
                                for _r, _d, fns in os.walk(c_dir)
                                for fn in fns
                            )
                            if ggufs and not incomp:
                                has_cached_gguf = True
                                try:
                                    gguf_total_gb = round(sum(os.path.getsize(gp) for gp in ggufs) / (1024.0 ** 3), 1)
                                except Exception:
                                    gguf_total_gb = 0.0
                                break

                    # 智能防缓存抖动策略：103.7GB 177B 写作模型 + Colab 系统缓存 (~61GB) 已占约 165GB；
                    # 若再强行把 34.7GB 生图模型停泊在内存里，会把 177B 分片挤出 RAM 导致切回小说时慢盘冷读 6 分钟！
                    # 因此当 SYSTEM_RAM_GB < gguf_total_gb + 82.0（如 103.7GB 177B 在 176.9GB RAM 上）时自动释放生图内存保百G页缓存；27B 等中小模型仍保留秒切热停泊。
                    unloaded_for_large_llm = False
                    coexist_kept_media = False
                    is_light_target = (gguf_total_gb > 0 and gguf_total_gb <= 45.0) or _is_light_novel_name(resolved)
                    if is_light_target and VRAM_GB >= 80.0:
                        snap_now = get_live_vram_snapshot()
                        if COMFY_ACTIVE_MODEL_KEY == "moss-image-bf16" and snap_now["freeGb"] >= 42.0:
                            coexist_kept_media = True
                            print(f"[COEXIST] Keeping MOSS-Image resident in VRAM ({snap_now['freeGb']}GB free) while loading light LLM {resolved}!", flush=True)
                        else:
                            free_comfy_vram(kill_proc=False)
                            print(f"[HOT-SWITCH] Freed heavy ComfyUI VRAM (kept ComfyUI + 177GB RAM page cache hot) for light LLM {resolved}", flush=True)
                    elif gguf_total_gb > 0 and SYSTEM_RAM_GB < (gguf_total_gb + 82.0):
                        free_comfy_vram(kill_proc=True)
                        clear_pipeline()
                        unloaded_for_large_llm = True
                        print(f"[HOT-SWITCH] Large LLM ({gguf_total_gb}GB + 82GB headroom > {SYSTEM_RAM_GB}GB RAM) -> cleared parked media pipeline to keep 100% GGUF shards resident in RAM!", flush=True)
                    else:
                        if gguf_total_gb >= 90.0 and "wai-illustrious-v16" in HOT_IMAGE_CACHE:
                            HOT_IMAGE_CACHE.pop("wai-illustrious-v16", None)
                            print("[HOT-SWITCH] Released cached wai-illustrious-v16 (6.5GB, reloads in 2s) to protect 103.7GB LLM page-cache", flush=True)
                        park_pipeline_to_ram(drop_cache=not is_light_target)

                    if not has_bin or not has_cached_gguf or not boot_script:
                        return self.send_json(
                            200,
                            {
                                "ok": False,
                                "needFullBoot": True,
                                "parkedInRam": PARKED_IN_RAM,
                                "unloadedForLargeLlm": unloaded_for_large_llm,
                            },
                        )

                    fast_boot_path = "/content/ns_fast_novel_boot.py"
                    with open(fast_boot_path, "w", encoding="utf-8") as bf:
                        bf.write(boot_script)
                    sub_env = os.environ.copy()
                    sub_env["NOVEL_PRESET"] = preset
                    sub_env["NOVEL_CTX"] = ctx_val
                    sub_env["NOVEL_KEY"] = api_key
                    sub_env["NOVEL_CUSTOM"] = custom_m
                    sub_env["NS_KEEP_MEDIA_DAEMON"] = "1"
                    run_res = subprocess.run(
                        [sys.executable, fast_boot_path],
                        env=sub_env,
                        text=True,
                        capture_output=True,
                        timeout=480,
                    )
                    combined_out = (run_res.stdout or "") + "\n" + (run_res.stderr or "")
                    ready_info = None
                    for ln in combined_out.splitlines():
                        s_ln = ln.strip()
                        if s_ln.startswith("NOVEL_STUDIO_READY::"):
                            try:
                                ready_info = json.loads(s_ln[len("NOVEL_STUDIO_READY::"):])
                            except Exception:
                                pass
                    if run_res.returncode != 0 or not ready_info:
                        return self.send_json(
                            500,
                            {
                                "ok": False,
                                "error": f"快速启动写作模型失败 (code={run_res.returncode})：{combined_out[-600:]}",
                                "parkedInRam": PARKED_IN_RAM,
                            },
                        )
                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "readyNovelInfo": ready_info,
                            "coexist": coexist_kept_media,
                            "parkedInRam": PARKED_IN_RAM,
                            "unloadedForLargeLlm": unloaded_for_large_llm,
                            "elapsedSec": round(time.time() - t_sw, 2),
                        },
                    )

                if self.path == "/image/describe-portrait":
                    image_b64 = str(body.get("imageBase64", "") or "").strip()
                    if not image_b64:
                        return self.send_json(400, {"ok": False, "error": "imageBase64 cannot be empty"})
                    desc_mode = str(body.get("mode", "") or "").strip().lower()
                    gender_hint = str(body.get("gender", "") or "").strip()
                    char_name = str(body.get("name", "") or "").strip()
                    progress_stage("prepare", "正在用 Qwen3-VL 视觉引擎提取漫画封面角色配色..." if desc_mode == "manga_cover" else "正在用 Qwen3-VL 视觉引擎观察半身照五官与穿搭细节...", "qwen-image-standard")
                    pipe, model_id, used_key = ensure_image_pipe("qwen-image-standard", hf_token)
                    te = getattr(pipe, "text_encoder", None)
                    proc = getattr(pipe, "processor", None)
                    if te is None or proc is None or not hasattr(te, "generate"):
                        return self.send_json(500, {"ok": False, "error": "当前生图引擎未包含可用的 Qwen3-VL 视觉编码器"})
                    src_img = decode_base64_image_keep_aspect(image_b64, max_pixels=768 * 768, max_side=896)
                    if src_img is None:
                        return self.send_json(400, {"ok": False, "error": "无法解码图片数据"})
                    if desc_mode == "manga_cover":
                        vl_prompt = (
                            "请只提取这张彩色漫画封面图中主要角色的「发色、瞳色、肤色」三项信息（严禁描写任何衣服、裤子、腰带、背景或氛围色调，以免给换装页强行沿用封面旧衣！）。"
                            "严格只输出 15~40 字的纯中文，例如：「女主棕发紫瞳白皙肤色；男主黑发黑瞳自然肤色」。不要输出 JSON 或多余说明。"
                        )
                    elif desc_mode == "manga_page_relay":
                        vl_prompt = (
                            "请用 15~55 字的极简纯中文，只记录这张已上色漫画页中主要人物当前的发色、瞳色与当前所穿衣服/配饰颜色"
                            "（例如：「男主黑短发深棕瞳穿黑T恤灰短裤；女主深棕长发穿纯白衬衫浅蓝牛仔裤」）。"
                            "严禁描写剧情、动作、表情或背景，若画面无人物只输出「无」。不要输出 JSON 或多余客套。"
                        )
                    else:
                        g_txt = f"（已知性别：{gender_hint}）" if gender_hint else ""
                        n_txt = f"角色「{char_name}」" if char_name else "该角色"
                        vl_prompt = (
                            f"请仔细观察这张{n_txt}{g_txt}的半身定妆照，用直白、具体、无空洞套话的中文提取画面中的真实外貌与衣服细节。"
                            "请特别注意画面左右方向（以人物自身左右为准，如人物左眼下方/右眼下方）、发色与刘海分缝、以及是否佩戴眼镜/项链/耳饰或脸上有无痣。\n"
                            "严格只输出一个合法 JSON 对象（不要 markdown 代码块，不要任何多余解释），格式如下：\n"
                            "{\n"
                            '  "faceSkin": "脸型、眉毛、眼睛形状与神态、鼻梁鼻头、嘴唇颜色质感、妆容深浅与肤色（30-65字，不写发型饰品衣服）",\n'
                            '  "hairAnchors": "具体发色、发型长短直卷、刘海或分缝方式，以及画面中可见的眼镜、项链、耳钉耳环、脸上痣的精确位置（25-60字，没有饰品或痣就不写）",\n'
                            '  "bodyBuild": "画面可见的肩颈锁骨线条与体态胖瘦气质（12-30字）",\n'
                            '  "primaryOutfit": "画面中实际穿着的上衣/下装具体颜色、领型、材质与款式（15-45字）"\n'
                            "}"
                        )
                    messages = [
                        {
                            "role": "user",
                            "content": [
                                {"type": "image", "image": src_img},
                                {"type": "text", "text": vl_prompt},
                            ],
                        }
                    ]
                    move_inputs = None
                    out_ids = None
                    gen_ids = None
                    try:
                        inputs = proc.apply_chat_template(
                            messages,
                            tokenize=True,
                            add_generation_prompt=True,
                            return_dict=True,
                            return_tensors="pt",
                        )
                        try:
                            emb = te.get_input_embeddings() if hasattr(te, "get_input_embeddings") else None
                            te_dev = emb.weight.device if (emb is not None and hasattr(emb, "weight")) else next(te.parameters()).device
                            dev = torch.device("cuda") if (te_dev.type == "meta" and torch.cuda.is_available()) else te_dev
                        except Exception:
                            dev = torch.device("cuda") if torch.cuda.is_available() else torch.device("cpu")
                        move_inputs = {}
                        for k, v in inputs.items():
                            if hasattr(v, "to"):
                                if torch.is_floating_point(v):
                                    move_inputs[k] = v.to(device=dev, dtype=te.dtype)
                                else:
                                    move_inputs[k] = v.to(device=dev)
                            else:
                                move_inputs[k] = v
                        with torch.inference_mode():
                            max_nt = 110 if desc_mode == "manga_page_relay" else 420
                            out_ids = te.generate(**move_inputs, max_new_tokens=max_nt, do_sample=False)
                        gen_ids = out_ids[:, move_inputs["input_ids"].shape[1]:]
                        raw_text = proc.batch_decode(gen_ids, skip_special_tokens=True)[0].strip()
                    finally:
                        move_inputs = None
                        out_ids = None
                        gen_ids = None
                        if torch.cuda.is_available():
                            torch.cuda.empty_cache()
                    if desc_mode in ("manga_cover", "manga_page_relay"):
                        return self.send_json(200, {"ok": True, "paletteText": raw_text.strip()})
                    parsed = None
                    try:
                        cleaned = raw_text.strip()
                        if "```" in cleaned:
                            m_cb = re.search(r"\{[\s\S]*\}", cleaned)
                            if m_cb:
                                cleaned = m_cb.group(0)
                        elif not cleaned.startswith("{"):
                            s_i = cleaned.find("{")
                            e_i = cleaned.rfind("}")
                            if s_i >= 0 and e_i > s_i:
                                cleaned = cleaned[s_i : e_i + 1]
                        parsed = json.loads(cleaned)
                    except Exception:
                        parsed = None
                    if not isinstance(parsed, dict):
                        return self.send_json(
                            422,
                            {
                                "ok": False,
                                "error": "视觉模型未能输出合法 JSON，请重试",
                                "raw": raw_text[:400],
                            },
                        )
                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "model": "Qwen3-VL (内置生图锁脸视觉引擎)",
                            "raw": raw_text,
                            "fields": parsed,
                        },
                    )

                if not prompt:
                    return self.send_json(400, {"ok": False, "error": "Prompt cannot be empty"})

                if self.path == "/generate/image":
                    director_meta = body.get("directorMeta") if isinstance(body.get("directorMeta"), dict) else {}
                    req_w = int((director_meta.get("targetWidth") or 0) or body.get("width", 1344) or 1344)
                    req_h = int((director_meta.get("targetHeight") or 0) or body.get("height", 768) or 768)
                    width = max(512, min(2048, round32(req_w)))
                    height = max(512, min(2048, round32(req_h)))
                    steps = int(body.get("steps", 28))
                    alpha_mode = str(body.get("alphaMode", "none") or "none").strip().lower()
                    ref_b64 = str(body.get("referenceImageBase64", "") or "").strip()
                    ref_b64_list = body.get("referenceImagesBase64")
                    if model_key in ("moss-image-bf16", "auto", ""):
                        moss_refs = [str(x or "").strip() for x in (ref_b64_list or []) if str(x or "").strip()][:4] if isinstance(ref_b64_list, list) else []
                        if not moss_refs and ref_b64:
                            moss_refs = [ref_b64]
                        lora_scales = body.get("qwenLoraScales") if isinstance(body.get("qwenLoraScales"), dict) else {}
                        moss_ls = lora_scales.get("mossStyleLora")
                        moss_img, used_snapref = run_comfy_moss_image(
                            prompt=prompt,
                            neg=str(body.get("negativePrompt", "") or "").strip(),
                            width=width,
                            height=height,
                            steps=steps,
                            seed=body.get("seed"),
                            ref_b64_list=moss_refs,
                            hf_token=hf_token,
                            lora_strength=float(moss_ls) if moss_ls is not None else None,
                        )
                        is_transparent = False
                        if alpha_mode == "glow":
                            moss_img = apply_optical_glow_alpha(moss_img)
                            is_transparent = True
                        elif alpha_mode in ("cutout", "glass"):
                            moss_img = apply_birefnet_matting(moss_img, alpha_mode)
                            is_transparent = True
                        buf = io.BytesIO()
                        moss_img.save(buf, format="PNG")
                        return self.send_json(
                            200,
                            {
                                "ok": True,
                                "mimeType": "image/png",
                                "model": "MOSS-Image BF16 + SnapRef v4" if used_snapref else "MOSS-Image BF16",
                                "modelKey": "moss-image-bf16",
                                "transparent": is_transparent,
                                "alphaMode": alpha_mode if is_transparent else "none",
                                "dataBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
                            },
                        )
                    use_target_size = bool(body.get("useTargetSize", False)) or bool(director_meta.get("targetWidth"))
                    manga_colorize = bool(body.get("mangaColorize", False))
                    manga_decensor = bool(body.get("mangaDecensor", False))
                    raw_ref_list = [str(x or "").strip() for x in ref_b64_list if str(x or "").strip()][:10] if isinstance(ref_b64_list, list) else []
                    raw_char_loras = body.get("characterLoras")
                    qwen_lora_scales = body.get("qwenLoraScales")
                    vision_qc = bool(body.get("visionQc", False))
                    ai_director = bool(body.get("aiDirector", False))
                    director_summary = None
                    qc_retried = False
                    qc_reason = ""
                    char_loras = []
                    if isinstance(raw_char_loras, list):
                        for item in raw_char_loras[:4]:
                            if isinstance(item, dict) and str(item.get("path") or "").strip():
                                char_loras.append({
                                    "path": str(item.get("path")).strip(),
                                    "weight": max(0.1, min(1.5, float(item.get("weight", 0.85) or 0.85))),
                                })
                    strength = max(0.15, min(0.95, float(body.get("strength", 0.65) or 0.65)))
                    prompt_en = str(body.get("promptEn", "") or "").strip()
                    booru_tags = str(body.get("booruTags", "") or "").strip()
                    custom_neg = str(body.get("negativePrompt", "") or "").strip()
                    comic_style = str(body.get("comicStyle", "") or "").strip()
                    custom_style = str(body.get("customStyle", "") or "").strip()
                    is_explicit = bool(body.get("isExplicit", False))

                    auto_extra_neg_parts = []
                    prompt_lower = f"{prompt} {prompt_en} {booru_tags}".lower()
                    pass
                    merged_extra_neg = ", ".join(x for x in [custom_neg, *auto_extra_neg_parts] if x).strip(", ")

                    def style_en_for_comic(cs):
                        m = {
                            "真人电影剧照": ("photo", "photorealistic 35mm cinema still, realistic skin texture, natural film lighting"),
                            "韩漫唯美厚涂": ("anime", "korean webtoon manhwa style, semi-realistic painterly shading, soft warm cinematic lighting, glossy lips, refined facial features, rich color depth"),
                            "日系全彩条漫": ("anime", "2d japanese full-color anime manga, crisp ink lineart,, clean anime aesthetics"),
                            "日漫全彩CG": ("anime", "japanese full-color anime manga CG, clean thin dark ink lineart, glossy skin, soft airbrushed cel shading, detailed anime eyes, expressive blush, luminous highlights"),
                            "日系厚涂插画": ("anime", "painterly anime illustration, impasto brushwork, soft blended edges, dramatic atmospheric lighting, rich semi-realistic anime shading"),
                            "复古90年代动画": ("anime", "1990s (style), retro artstyle, vintage anime OVA aesthetic, classic cel shading, hand-painted background, subtle film grain"),
                            "暗黑悬疑写实漫": ("anime", "dark noir seinen manga style, dramatic chiaroscuro lighting, heavy deep shadows, sharp gritty ink lineart, moody cold palette"),
                            "东方仙侠国漫": ("anime", "chinese xianxia guoman illustration, ethereal watercolor ink wash accents, delicate flowing lineart, luminous fantasy lighting"),
                            "赛博霓虹彩漫": ("anime", "cyberpunk anime comic style, bold crisp lineart,, rain-slick reflections"),
                            "经典黑白日漫": ("anime", "monochrome, greyscale, japanese manga, sharp black ink lineart, screentone shading, high contrast ink"),
                        }
                        if cs in m:
                            return m[cs]
                        if cs:
                            return ("anime", to_english(cs))
                        return ("", "")

                    mode_kind, style_en = style_en_for_comic(comic_style)
                    if custom_style:
                        c_en = to_english(custom_style).strip(", ")
                        if c_en:
                            style_en = f"{c_en}, {style_en}".strip(", ") if style_en else c_en
                    rating_tag = "" if is_explicit else ""

                    img = None
                    qc_retried = False
                    qc_reason = ""
                    explicit_two_stage_flag = director_meta.get("twoStagePoseLock")
                    is_two_stage_pose = (
                        (explicit_two_stage_flag is True or (explicit_two_stage_flag is None and model_key in ("hybrid-anima-qwen", "hybrid-noobai-qwen")))
                        and bool(str(director_meta.get("poseDraftPrompt") or "").strip())
                    )
                    qc_expected_meta = {
                        "expectedPeople": director_meta.get("expectedPeople"),
                        "expectedMales": director_meta.get("expectedMales"),
                        "expectedFemales": director_meta.get("expectedFemales"),
                        "nudityMode": str(director_meta.get("nudityMode") or "").strip().lower(),
                        "expectWomanTaller": director_meta.get("expectWomanTaller"),
                        "": director_meta.get("") if ("" in director_meta) else bool(is_explicit),
                        "": bool(director_meta.get("", False)),
                        "expectNoCameraGaze": bool(director_meta.get("expectNoCameraGaze", False)),
                        "expectedAct": str(director_meta.get("expectedAct") or "").strip().lower(),
                    }
                    is_img2img = bool(ref_b64) or bool(raw_ref_list) or is_two_stage_pose
                    effective_prompt = enhance_prompt_for_alpha(prompt, alpha_mode)
                    if alpha_mode == "layerdiffuse" and not is_img2img:
                        try:
                            pipe, model_id, used_key = ensure_image_pipe("layerdiffuse-sdxl", hf_token)
                            res = pipe(
                                prompt=to_english(prompt),
                                negative_prompt="lowres, bad anatomy, bad hands, blurry, worst quality, watermark, opaque background",
                                num_inference_steps=28,
                                guidance_scale=6.5,
                                width=min(width, 1344),
                                height=min(height, 1344),
                                return_dict=False,
                            )
                            img = res[0][0]
                            if img.mode != "RGBA":
                                img = img.convert("RGBA")
                        except Exception:
                            traceback.print_exc()
                            alpha_mode = "glass"
                            effective_prompt = enhance_prompt_for_alpha(prompt, alpha_mode)
                            pipe, model_id, used_key = ensure_image_pipe(model_key, hf_token)
                    else:
                        if alpha_mode == "layerdiffuse" and is_img2img:
                            alpha_mode = "cutout"
                            effective_prompt = enhance_prompt_for_alpha(prompt, alpha_mode)
                        is_colorize_req = any(
                            k in prompt.lower()
                            for k in ("上色", "着色", "填色", "彩色", "变彩", "染色", "colorize", "coloring", "full color", "add color")
                        )
                        effective_img_key = "qwen-image-standard" if (is_two_stage_pose or model_key in ("hybrid-anima-qwen", "hybrid-noobai-qwen")) else model_key
                        if is_img2img:
                            if effective_img_key in ("qwen-image-standard", "flux1-dev-bf16", "qwen-image-edit", "illustrious-xl-colorize", "fluxed-up-fp16", "pony-realism-v23", "hassaku-xl-v31", "wai-illustrious-v16", "noobai-xl-vpred"):
                                pass
                            elif is_colorize_req:
                                effective_img_key = "illustrious-xl-colorize"
                            elif effective_img_key in ("chroma1-hd", "z-image-turbo", ""):
                                effective_img_key = "qwen-image-standard" if VRAM_GB >= 24.0 else "illustrious-xl"
                        else:
                            if effective_img_key == "qwen-image-edit":
                                effective_img_key = "qwen-image-standard"
                            elif effective_img_key == "illustrious-xl-colorize":
                                effective_img_key = "illustrious-xl"
                        stage1_pose_img = None
                        stage1_passed_qc = False
                        if is_two_stage_pose:
                            pose_model_key = str(director_meta.get("poseDraftModel") or "anima-v1").strip()
                            pose_draft_prompt = str(director_meta.get("poseDraftPrompt") or "").strip()
                            pose_draft_neg = str(director_meta.get("poseDraftNeg") or merged_extra_neg or "").strip()
                            qwen_for_qc = PIPELINE if (LOADED_TASK == "image" and LOADED_MODEL_KEY == "qwen-image-standard" and PIPELINE is not None) else None
                            s1_ref_pils = []
                            if pose_model_key == "anima-v1" and bool(director_meta.get("stage1UseSnapRef", False)):
                                raw_s1_refs = list(raw_ref_list) if raw_ref_list else ([ref_b64] if ref_b64 else [])
                                for b in raw_s1_refs[:2]:
                                    try:
                                        im_s1 = decode_base64_image_keep_aspect(b, max_pixels=768 * 768, max_side=896)
                                        if bool(director_meta.get("cropIdentityRefs", True)):
                                            im_s1 = _crop_face_for_stage2_identity(im_s1)
                                        s1_ref_pils.append(im_s1)
                                    except Exception:
                                        pass
                            try:
                                stage1_pose_img, stage1_passed_qc = _run_stage1_pose_draft_and_gate(
                                    pose_draft_prompt,
                                    pose_draft_neg,
                                    width,
                                    height,
                                    is_explicit=is_explicit,
                                    pose_model_key=pose_model_key,
                                    hf_token=hf_token,
                                    qwen_pipe_for_qc=qwen_for_qc,
                                    qc_summary=prompt,
                                    expected_meta=qc_expected_meta,
                                    ref_imgs_for_stage1=s1_ref_pils,
                                )
                            except Exception as s1_err:
                                log(f"[STAGE1] Pose draft fallback to direct Qwen2.1: {s1_err}")
                                stage1_pose_img = None
                        pipe, model_id, used_key = ensure_image_pipe(effective_img_key, hf_token)

                    if img is None and is_img2img:
                        primary_ref_b64 = ref_b64 or (raw_ref_list[0] if raw_ref_list else "")
                        if used_key in ("qwen-image-edit", "qwen-image-standard", "flux1-dev-bf16"):
                            if torch.cuda.is_available():
                                torch.cuda.empty_cache()
                            refs_to_decode = list(raw_ref_list) if raw_ref_list else ([primary_ref_b64] if primary_ref_b64 else [])
                            has_stage1_draft = is_two_stage_pose and stage1_pose_img is not None
                            is_multi_ref = (len(refs_to_decode) + (1 if has_stage1_draft else 0)) > 1
                            ref_imgs = [
                                decode_base64_image_keep_aspect(
                                    b,
                                    max_pixels=(896 * 896) if is_multi_ref else (1024 * 1024),
                                    max_side=1152 if is_multi_ref else 1344,
                                )
                                for b in refs_to_decode
                            ]
                            if has_stage1_draft:
                                if bool(director_meta.get("cropIdentityRefs", True)):
                                    ref_imgs = [_crop_face_for_stage2_identity(im) for im in ref_imgs]
                                if len(ref_imgs) >= 3:
                                    for _ri in ref_imgs:
                                        _ri.thumbnail((448, 448), Image.LANCZOS)
                                ref_imgs = [stage1_pose_img.convert("RGB"), *ref_imgs]
                                progress_stage("prepare", "阶段 2/2：Qwen-Image 2.1 正在锁定图1动作并仅替换各角色脸部特征高清精绘...", used_key)
                            elif bool(director_meta.get("cropIdentityRefs", False)) and len(ref_imgs) >= 1:
                                ref_imgs = [_crop_face_for_stage2_identity(im) for im in ref_imgs]
                            out_w = ref_imgs[0].width if manga_colorize else (round32(width) if (use_target_size or is_multi_ref) else ref_imgs[0].width)
                            out_h = ref_imgs[0].height if manga_colorize else (round32(height) if (use_target_size or is_multi_ref) else ref_imgs[0].height)
                            if not has_stage1_draft:
                                progress_stage(
                                    "prepare",
                                    "FLUX.2-klein-9B 已就绪，正在编码参考图与指令..."
                                    if used_key == "flux1-dev-bf16"
                                    else "Qwen-Image 2.1 开源多模态满血已就绪，正在编码多图参考与修图指令..."
                                    if used_key == "qwen-image-standard"
                                    else "Qwen-Image-Edit 2511 已就绪，正在编码中文修图指令...",
                                    used_key,
                                )
                            sig = inspect.signature(pipe.__call__).parameters
                            is_step90k = "Step90000" in str(model_id or "")
                            default_steps = 36 if used_key == "flux1-dev-bf16" else (32 if used_key == "qwen-image-standard" else 30)
                            steps_val = max(24 if used_key in ("qwen-image-standard", "flux1-dev-bf16") else 10, min(50, int(body.get("steps") or default_steps)))
                            cfg_val = (5.0 if is_step90k else 4.2) if used_key == "qwen-image-standard" else 4.0
                            if manga_colorize:
                                qwen21_neg = "monochrome, grayscale, greyscale, black and white, uncolored, screentone dots, halftone pattern, muddy colors, flat gray, washed out, distorted text, garbled text, altered panel layout, missing speech bubble, blurry, worst quality, low quality, bad anatomy, extra fingers, deformed"
                            else:
                                qwen21_neg = "低画质，模糊，变形，畸形手脚，多余手指，多余肢体，面部崩坏，重影，水印，文字，签名，构图杂乱，过曝，bad anatomy, extra fingers, missing fingers, mutated hands, extra limbs, extra arms, extra legs, fused bodies, conjoined,, misplaced anatomy, blood, blood splatter, glowing red eyes, red sclera, speech bubble, comic text, split panel, deformed, blurry, worst quality, low quality, watermark, text"
                            if merged_extra_neg:
                                qwen21_neg = f"{qwen21_neg}, {merged_extra_neg}"
                            if bool(director_meta.get("expectNoCameraGaze", False)):
                                qwen21_neg = (
                                    "looking at viewer, looking at camera, eye contact, direct eye contact, "
                                    "staring at camera, pupils facing viewer, head turned toward camera, " + qwen21_neg
                                ).strip(", ")
                            if has_stage1_draft:
                                s2_custom = str(director_meta.get("stage2Prompt") or "").strip()
                                char_bindings = str(director_meta.get("charBindings") or "").strip()
                                if s2_custom:
                                    qwen_eff = s2_custom
                                else:
                                    bind_txt = f"{char_bindings}. " if char_bindings else ""
                                    qwen_eff = (
                                        f"In <image1>, strictly preserve the exact composition, camera framing, background lighting, "
                                        f"character count, body poses, interactions, height relationship, and exact outfits of <image1>. "
                                        f"ONLY replace the faces, hairstyles, and glasses/no-glasses of the corresponding characters using the close-up head references "
                                        f"({bind_txt}do NOT copy clothing, poses, or plain backgrounds from the reference head crops). "
                                        f"Render in polished target style with natural hands, fingers, and accurate anatomy: {effective_prompt}"
                                    )
                            else:
                                qwen_eff = effective_prompt
                            if prompt_en and not has_stage1_draft:
                                qwen_eff += f" | Visual scene: {prompt_en}"
                            if booru_tags and not has_stage1_draft:
                                qwen_eff += f" | Tags: {booru_tags}"
                            if ai_director and used_key == "qwen-image-standard":
                                dir_res = _resolve_pre_directed_script(director_meta)
                                if dir_res:
                                    log(f"[AI-DIR] Using 177B pre-directed script (skipped 7B Qwen3-VL): {dir_res['expression'][:90]}...")
                                else:
                                    progress_stage("prepare", "Qwen3-VL 实时导演正在根据剧情自主设计表情与光影...", used_key)
                                    dir_res = _run_qwen3vl_scene_director(pipe, effective_prompt, director_meta)
                                if dir_res:
                                    director_summary = dir_res
                                    qwen_eff, qwen21_neg = _apply_ai_director_to_qwen_prompt(
                                        qwen_eff,
                                        qwen21_neg,
                                        dir_res,
                                        is_illus=bool(director_meta.get("isIllustration", False)),
                                    )
                            if used_key == "flux1-dev-bf16" and prompt_en:
                                qwen_eff = f"{effective_prompt}. English details: {prompt_en}" + (f", {booru_tags}" if booru_tags else "")
                            kw = dict(image=(ref_imgs if is_multi_ref else ref_imgs[0]), prompt=qwen_eff)
                            if "num_inference_steps" in sig:
                                kw["num_inference_steps"] = steps_val
                            if "use_kv_cache" in sig:
                                kw["use_kv_cache"] = True
                            if "true_cfg_scale" in sig:
                                kw["true_cfg_scale"] = cfg_val
                            elif "guidance_scale" in sig:
                                kw["guidance_scale"] = cfg_val
                            if "negative_prompt" in sig:
                                kw["negative_prompt"] = qwen21_neg
                            if "width" in sig and "height" in sig:
                                kw["width"] = out_w
                                kw["height"] = out_h
                            if used_key == "qwen-image-standard":
                                _apply_qwen21_scale_deltas(pipe, qwen_lora_scales or {"anatomy": 0.55, "": 0.45})
                            try:
                                img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                            except (TypeError, ValueError):
                                if not is_multi_ref:
                                    raise
                                # Fallback: stitch multiple portraits side-by-side onto a clean light-gray canvas
                                target_h = max(im.height for im in ref_imgs)
                                gap = 24
                                resized_refs = []
                                for im in ref_imgs:
                                    if im.height != target_h:
                                        nw = max(64, int(round(im.width * (target_h / im.height))))
                                        resized_refs.append(im.resize((nw, target_h), Image.LANCZOS))
                                    else:
                                        resized_refs.append(im)
                                total_w = sum(im.width for im in resized_refs) + gap * (len(resized_refs) - 1)
                                canvas = Image.new("RGB", (total_w, target_h), (235, 236, 240))
                                x_off = 0
                                for im in resized_refs:
                                    canvas.paste(im.convert("RGB"), (x_off, 0))
                                    x_off += im.width + gap
                                kw["image"] = canvas
                                img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                            if manga_colorize and manga_decensor and used_key == "qwen-image-standard" and img is not None:
                                progress_stage("prepare", "阶段 2/2：YOLO 精准定位马赛克/黑条并局部高清去码修复中...", used_key)
                                try:
                                    _apply_qwen21_scale_deltas(pipe, {"anatomy": 0.45, "": 0.45})
                                    img, dec_cnt = _run_manga_two_stage_decensor(pipe, img, sig, char_loras)
                                    log(f"[Decensor] Two-stage decensor complete: {dec_cnt} region(s) repaired")
                                except Exception as dec_top_err:
                                    log(f"[Decensor] Two-stage decensor fallback: {dec_top_err}")
                            if vision_qc and used_key == "qwen-image-standard" and img is not None:
                                progress_stage("prepare", "Qwen3-VL 视觉质检中（防畸形/错性别/衣着穿帮）...", used_key)
                                qc_res = _run_qwen3vl_vision_qc(pipe, img, qwen_eff, expected_meta=qc_expected_meta)
                                if not qc_res.get("pass", True):
                                    qc_retried = True
                                    qc_reason = qc_res.get("reason", "视觉质检未通过")
                                    best_img = img
                                    best_defect_cnt = len([x for x in qc_reason.split("；") if x.strip()]) or 1
                                    best_reason = qc_reason
                                    count_fix_added = False
                                    eye_fix_added = False
                                    for s2_retry_idx in (1, 2):
                                        log(f"[QC] Defect caught ({qc_reason}), retry #{s2_retry_idx}/2 with fresh seed...")
                                        if qc_res.get("extraNeg") and "negative_prompt" in kw:
                                            kw["negative_prompt"] = f"{kw['negative_prompt']}, {qc_res['extraNeg']}"
                                        if any(k in qc_reason for k in ("人数不符", "人头数异常", "性别不符")):
                                            if "negative_prompt" in kw:
                                                kw["negative_prompt"] = (
                                                    "extra person, duplicate person, clone, extra head, duplicate head, 3people, 5people, "
                                                    + str(kw["negative_prompt"] or "")
                                                ).strip(", ")
                                            if has_stage1_draft and not count_fix_added:
                                                kw["prompt"] = (
                                                    str(kw.get("prompt") or "").strip()
                                                    + " CRITICAL COUNT FIX: Strictly keep ONLY the exact figures already drawn in <image1> — DO NOT add, duplicate, or invent any extra person or extra head anywhere in the frame!"
                                                )
                                                count_fix_added = True
                                        if "人物直视镜头" in qc_reason:
                                            if "negative_prompt" in kw:
                                                kw["negative_prompt"] = (
                                                    "looking at viewer, looking at camera, eye contact, direct eye contact, "
                                                    "staring at camera, pupils facing viewer, " + str(kw["negative_prompt"] or "")
                                                ).strip(", ")
                                            if not eye_fix_added:
                                                kw["prompt"] = (
                                                    str(kw.get("prompt") or "").strip()
                                                    + " CRITICAL EYE FIX: Keep eyes naturally open with pupils directed strictly DOWNWARD or SIDEWAYS toward partner in profile — ZERO eye contact with the camera!"
                                                )
                                                eye_fix_added = True
                                        force_s1_regen = any(k in qc_reason for k in ("动作串台", "畸形", "解剖", "器官错位", "身体异常融合"))
                                        if has_stage1_draft and (force_s1_regen or s2_retry_idx == 2 or not stage1_passed_qc):
                                            log(f"[QC] Retry #{s2_retry_idx}: regenerating Stage-1 + Stage-2 ({qc_reason})...")
                                            try:
                                                retry_pose_neg = ", ".join(
                                                    x for x in [
                                                        pose_draft_neg,
                                                        str(qc_res.get("extraNeg") or "").strip(),
                                                        "extra person, duplicate character, clone",
                                                    ] if x
                                                ).strip(", ")
                                                retry_s1, retry_s1_passed = _run_stage1_pose_draft_and_gate(
                                                    pose_draft_prompt,
                                                    retry_pose_neg,
                                                    width,
                                                    height,
                                                    is_explicit=is_explicit,
                                                    pose_model_key=pose_model_key,
                                                    hf_token=hf_token,
                                                    qwen_pipe_for_qc=pipe,
                                                    qc_summary=prompt,
                                                    expected_meta=qc_expected_meta,
                                                    ref_imgs_for_stage1=s1_ref_pils,
                                                )
                                                if retry_s1 is not None:
                                                    ref_imgs[0] = retry_s1.convert("RGB")
                                                    kw["image"] = ref_imgs if is_multi_ref else ref_imgs[0]
                                                    stage1_passed_qc = retry_s1_passed
                                            except Exception as retry_s1_err:
                                                log(f"[QC] Stage-1 retry failed ({retry_s1_err}), retrying Stage-2 only")
                                        else:
                                            log(f"[QC] Retry #{s2_retry_idx}: keeping verified Stage-1 draft and retrying Stage-2 only...")
                                        if "generator" in sig:
                                            kw["generator"] = torch.Generator(device="cuda" if torch.cuda.is_available() else "cpu").manual_seed(int(time.time() * 1000 + s2_retry_idx * 9973) % 2147483647)
                                        try:
                                            cand_img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                                        except Exception as retry_err:
                                            log(f"[QC] Retry #{s2_retry_idx} failed ({retry_err})")
                                            continue
                                        cand_qc = _run_qwen3vl_vision_qc(pipe, cand_img, qwen_eff, expected_meta=qc_expected_meta)
                                        if cand_qc.get("pass", True):
                                            log(f"[QC] Retry #{s2_retry_idx} PASSED!")
                                            best_img = cand_img
                                            best_defect_cnt = 0
                                            best_reason = ""
                                            break
                                        cand_reason = cand_qc.get("reason", "视觉质检未通过")
                                        cand_cnt = len([x for x in cand_reason.split("；") if x.strip()]) or 1
                                        if cand_cnt < best_defect_cnt:
                                            best_img = cand_img
                                            best_defect_cnt = cand_cnt
                                            best_reason = cand_reason
                                        qc_res = cand_qc
                                        qc_reason = cand_reason
                                    img = best_img
                                    qc_reason = best_reason
                        elif used_key == "illustrious-xl-colorize":
                            ref_img = decode_base64_image_keep_aspect(primary_ref_b64, max_pixels=1024 * 1024, max_side=1344)
                            canny_img = extract_lineart_canny(ref_img)
                            progress_stage("prepare", "ControlNet 线稿全彩引擎已就绪，正在全彩渲染...", used_key)
                            ctrl_scale = max(0.45, min(0.95, round(1.12 - strength * 0.6, 2)))
                            en_p = to_english(effective_prompt)
                            full_color_prompt = (
                                "masterpiece, best quality, anime coloring, clean cel shading, "
                                "natural fair skin tone, soft natural lighting, natural dark hair, "
                                "clean black lineart, subtle shading, " + en_p
                            )
                            full_color_neg = (
                                "lowres, bad anatomy, bad hands, extra fingers, fewer fingers, missing fingers, "
                                "extra limbs, mutated hands, poorly drawn face, deformed, blurry, worst quality, low quality, "
                                "monochrome, greyscale, grayscale, black and white, colorless, uncolored, "
                                "sketch, lineart only, manga screentone, washed out, desaturated, "
                                "neon colors, rainbow hair, psychedelic, oversaturated, magenta cast, purple tint, blurry colors, "
                                "watermark, text, signature"
                            )
                            img = pipe(
                                prompt=full_color_prompt,
                                negative_prompt=full_color_neg,
                                image=canny_img,
                                width=ref_img.width,
                                height=ref_img.height,
                                num_inference_steps=30,
                                guidance_scale=6.5,
                                controlnet_conditioning_scale=ctrl_scale,
                            ).images[0]
                        else:
                            progress_stage("prepare", "模型已就绪，正在编码提示词与准备图生图...", used_key)
                            from diffusers import AutoPipelineForImage2Image

                            sig = inspect.signature(pipe.__call__).parameters
                            if "image" in sig:
                                ref_img = decode_base64_image_keep_aspect(primary_ref_b64)
                                kw = dict(prompt=effective_prompt, image=ref_img)
                                if "strength" in sig:
                                    kw["strength"] = strength
                                if "num_inference_steps" in sig:
                                    kw["num_inference_steps"] = 25 if used_key != "z-image-turbo" else 8
                                if "true_cfg_scale" in sig:
                                    kw["true_cfg_scale"] = 4.0
                                    kw["negative_prompt"] = " "
                                elif "guidance_scale" in sig:
                                    kw["guidance_scale"] = 0.0 if used_key == "z-image-turbo" else 4.0
                                    if "negative_prompt" in sig:
                                        kw["negative_prompt"] = "low quality, blurry, deformed, watermark"
                                img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                            else:
                                i2i_pipe = None
                                try:
                                    i2i_pipe = AutoPipelineForImage2Image.from_pipe(pipe)
                                except Exception:
                                    i2i_pipe = None

                                if i2i_pipe is None:
                                    pipe, model_id, used_key = ensure_image_pipe("illustrious-xl", hf_token)
                                    progress_stage("prepare", "模型已就绪，正在编码提示词与准备图生图...", used_key)
                                    i2i_pipe = AutoPipelineForImage2Image.from_pipe(pipe)

                                ref_img = decode_base64_image_keep_aspect(primary_ref_b64, max_pixels=1024 * 1024, max_side=1344)
                                i2i_sig = inspect.signature(i2i_pipe.__call__).parameters
                                is_turbo = "sdxl-turbo" in model_id
                                is_colorize = is_colorize_req
                                i2i_prompt = to_english(effective_prompt)
                                if used_key == "pony-realism-v23":
                                    i2i_prompt = "score_9, score_8_up, score_7_up, score_6_up, source_photo, realistic, " + i2i_prompt
                                elif used_key in ("hassaku-xl-v31", "wai-illustrious-v16", "noobai-xl-vpred"):
                                    i2i_prompt = "masterpiece, best quality, amazing quality, very aesthetic, absurdres, newest, anime coloring, clean ink lineart, glossy skin, " + i2i_prompt
                                elif used_key == "fluxed-up-fp16":
                                    pass
                                elif not is_turbo:
                                    if is_colorize:
                                        i2i_prompt = (
                                            "masterpiece, best quality, amazing quality, full color, fully colored, "
                                            "anime coloring,, cel shading, soft natural skin tone, "
                                            "colored hair, detailed colored eyes, colorful background, warm natural lighting, "
                                            "colorized illustration, " + i2i_prompt
                                        )
                                    else:
                                        i2i_prompt = (
                                            "masterpiece, best quality, amazing quality,, detailed lighting, "
                                            + i2i_prompt
                                        )
                                eff_strength = max(strength, 0.75) if (is_colorize and not is_turbo) else strength
                                kw = dict(
                                    prompt=i2i_prompt,
                                    image=ref_img,
                                    strength=eff_strength,
                                    num_inference_steps=4 if is_turbo else (26 if used_key == "fluxed-up-fp16" else 30),
                                    guidance_scale=0.0 if is_turbo else (3.8 if used_key == "fluxed-up-fp16" else (5.0 if used_key == "noobai-xl-vpred" else (7.0 if is_colorize else 6.0))),
                                )
                                if "negative_prompt" in i2i_sig and not is_turbo and used_key != "fluxed-up-fp16":
                                    neg = "lowres, bad anatomy, bad hands, extra fingers, fewer fingers, missing fingers, extra limbs, mutated hands, poorly drawn face, deformed, blurry, worst quality, low quality, jpeg artifacts, watermark, text, signature"
                                    if used_key == "pony-realism-v23":
                                        neg = "score_6, score_5, score_4, " + neg
                                    elif used_key in ("hassaku-xl-v31", "wai-illustrious-v16", "noobai-xl-vpred"):
                                        neg += ", censored, mosaic censoring, bar censor, 3d, photo, realistic"
                                    if is_colorize:
                                        neg += ", monochrome, greyscale, grayscale, black and white, colorless, uncolored, sketch, lineart only, manga screentone, washed out, desaturated"
                                    if merged_extra_neg:
                                        neg += f", {merged_extra_neg}"
                                    kw["negative_prompt"] = neg
                                img = i2i_pipe(**kw).images[0]

                        if alpha_mode in ("cutout", "glass"):
                            img = apply_birefnet_matting(img, alpha_mode)
                        elif alpha_mode == "glow":
                            img = apply_optical_glow_alpha(img)

                    if img is None:
                        progress_stage("prepare", "模型已就绪，正在编码提示词与准备出图...", used_key)
                        if used_key == "qwen-image-standard":
                            sig = inspect.signature(pipe.__call__).parameters
                            q_neg = "低画质，模糊，变形，畸形手脚，多余手指，多余肢体，面部崩坏，重影，水印，文字，签名，构图杂乱，过曝，bad anatomy, extra fingers, missing fingers, mutated hands, extra limbs, extra arms, extra legs, fused bodies, conjoined,, misplaced anatomy, blood, blood splatter, glowing red eyes, red sclera, speech bubble, comic text, split panel, deformed, blurry, worst quality, low quality, watermark, text"
                            if merged_extra_neg:
                                q_neg = f"{q_neg}, {merged_extra_neg}"
                            q_t2i = effective_prompt
                            if prompt_en:
                                q_t2i += f" | Visual scene: {prompt_en}"
                            if booru_tags:
                                q_t2i += f" | Tags: {booru_tags}"
                            if ai_director:
                                dir_res = _resolve_pre_directed_script(director_meta)
                                if dir_res:
                                    log(f"[AI-DIR] Using 177B pre-directed script (skipped 7B Qwen3-VL): {dir_res['expression'][:90]}...")
                                else:
                                    progress_stage("prepare", "Qwen3-VL 实时导演正在根据剧情自主设计表情与光影...", used_key)
                                    dir_res = _run_qwen3vl_scene_director(pipe, effective_prompt, director_meta)
                                if dir_res:
                                    director_summary = dir_res
                                    q_t2i, q_neg = _apply_ai_director_to_qwen_prompt(
                                        q_t2i,
                                        q_neg,
                                        dir_res,
                                        is_illus=bool(director_meta.get("isIllustration", False)),
                                    )
                            is_step90k_t2i = "Step90000" in str(model_id or "")
                            kw = dict(prompt=q_t2i, num_inference_steps=max(32, min(50, steps or 32)), width=width, height=height)
                            if "use_kv_cache" in sig:
                                kw["use_kv_cache"] = True
                            if "true_cfg_scale" in sig:
                                kw["true_cfg_scale"] = 5.0 if is_step90k_t2i else 5.2
                                kw["negative_prompt"] = q_neg
                            else:
                                kw["guidance_scale"] = 5.0 if is_step90k_t2i else 5.2
                                kw["negative_prompt"] = q_neg
                            _apply_qwen21_scale_deltas(pipe, qwen_lora_scales or {"anatomy": 0.55, "": 0.45})
                            img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                            if vision_qc and img is not None:
                                progress_stage("prepare", "Qwen3-VL 视觉质检中（防畸形/错性别/衣着穿帮）...", used_key)
                                qc_res = _run_qwen3vl_vision_qc(pipe, img, effective_prompt)
                                if not qc_res.get("pass", True):
                                    qc_retried = True
                                    qc_reason = qc_res.get("reason", "视觉质检未通过")
                                    log(f"[QC] Defect caught ({qc_reason}), auto-retrying with fresh seed...")
                                    if qc_res.get("extraNeg") and "negative_prompt" in kw:
                                        kw["negative_prompt"] = f"{kw['negative_prompt']}, {qc_res['extraNeg']}"
                                    if "人物直视镜头" in qc_reason:
                                        if "negative_prompt" in kw:
                                            kw["negative_prompt"] = (
                                                "looking at viewer, looking at camera, eye contact, direct eye contact, "
                                                "staring at camera, pupils facing viewer, " + str(kw["negative_prompt"] or "")
                                            ).strip(", ")
                                        kw["prompt"] = (
                                            str(kw.get("prompt") or "").strip()
                                            + " CRITICAL EYE FIX: Keep eyelids gently closed or pupils directed strictly DOWNWARD/SIDEWAYS toward partner in side profile — ZERO characters looking forward at the camera!"
                                        )
                                    if "generator" in sig:
                                        kw["generator"] = torch.Generator(device="cuda" if torch.cuda.is_available() else "cpu").manual_seed(int(time.time() * 1000) % 2147483647)
                                    img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                        elif used_key == "flux1-dev-bf16":
                            sig = inspect.signature(pipe.__call__).parameters
                            f_prompt = f"{prompt_en}, {style_en}, {booru_tags}".strip(", ") if prompt_en else effective_prompt
                            kw = dict(
                                prompt=f_prompt,
                                num_inference_steps=max(24, min(50, steps or 36)),
                                width=min(width, 1536),
                                height=min(height, 1536),
                            )
                            if "guidance_scale" in sig:
                                kw["guidance_scale"] = 4.0
                            img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                        elif used_key == "fluxed-up-fp16":
                            fu_prompt = f"{prompt_en}, {style_en}, {booru_tags}".strip(", ") if prompt_en else to_english(effective_prompt)
                            img = pipe(
                                prompt=fu_prompt,
                                num_inference_steps=max(18, min(40, steps or 26)),
                                guidance_scale=3.8,
                                width=min(width, 1536),
                                height=min(height, 1536),
                            ).images[0]
                        elif used_key == "pony-realism-v23":
                            src_tag = "source_anime, anime, 2d manga" if mode_kind == "anime" else "source_photo, realistic"
                            p_body = prompt_en or to_english(effective_prompt)
                            pony_prompt = f"score_9, score_8_up, score_7_up, {rating_tag}{src_tag}, "
                            if booru_tags:
                                pony_prompt += f"{booru_tags}, "
                            pony_prompt += f"{p_body}"
                            if style_en:
                                pony_prompt += f", {style_en}"
                            pony_neg = "score_6, score_5, score_4, lowres, bad anatomy, bad hands, extra fingers, fewer fingers, missing fingers, extra limbs, extra arms, extra legs, fused bodies, conjoined,,,,,,,,, blood, speech bubble, comic text, deformed, blurry, worst quality, low quality, watermark, text, signature"
                            if mode_kind == "anime":
                                pony_neg += ", 3d, photo, photorealistic, realistic"
                            if merged_extra_neg:
                                pony_neg += f", {merged_extra_neg}"
                            p_kw = dict(
                                num_inference_steps=max(20, min(45, steps or 30)),
                                guidance_scale=6.0,
                                width=min(width, 1344),
                                height=min(height, 1344),
                            )
                            try:
                                pe, ne, pp, np_ = encode_sdxl_long_prompt(pipe, pony_prompt, pony_neg, max_chunks=3)
                                p_kw.update(
                                    prompt_embeds=pe,
                                    negative_prompt_embeds=ne,
                                    pooled_prompt_embeds=pp,
                                    negative_pooled_prompt_embeds=np_,
                                )
                            except Exception:
                                p_kw.update(prompt=pony_prompt, negative_prompt=pony_neg)
                            img = pipe(**p_kw).images[0]
                        elif used_key in ("hassaku-xl-v31", "wai-illustrious-v16", "noobai-xl-vpred"):
                            import re as _re
                            clean_booru = _re.sub(
                                r"\b(score_\d+(?:_up)?|source_photo|source_anime)\b,?\s*",
                                "",
                                booru_tags or "",
                                flags=_re.IGNORECASE,
                            ).strip(", ")
                            p_body = prompt_en or to_english(effective_prompt)
                            is_bw_manga = comic_style == "经典黑白日漫"
                            ill_parts = ["masterpiece, best quality, absurdres, newest"]
                            if is_explicit:
                                pass
                            if is_bw_manga:
                                ill_parts.append("monochrome, greyscale, manga screentone, sharp black ink lineart")
                            elif style_en and comic_style != "真人电影剧照":
                                ill_parts.append(style_en)
                            else:
                                ill_parts.append("japanese full-color anime manga CG, clean thin dark ink lineart, glossy skin, soft airbrushed cel shading")
                            if clean_booru:
                                ill_parts.append(clean_booru)
                            if p_body:
                                ill_parts.append(p_body)
                            ill_prompt = ", ".join(x for x in ill_parts if x)
                            ill_neg = (
                                "lowres, bad anatomy, bad hands, text, error, missing fingers, extra digit, fewer digits, "
                                "extra fingers, extra limbs, extra arms, extra legs, fused bodies, conjoined, mutated hands, "
                                ""
                                "censored, mosaic censoring, bar censor, worst quality, low quality, normal quality, "
                                "jpeg artifacts, signature, watermark, username, blurry, artist name, 3d, photorealistic, photo, realistic, "
                                "speech bubble, comic text"
                            )
                            if not is_bw_manga:
                                ill_neg += ", monochrome, greyscale"
                            if merged_extra_neg:
                                ill_neg += f", {merged_extra_neg}"
                            kw = dict(
                                num_inference_steps=max(24, min(42, steps or 30)),
                                guidance_scale=5.0 if used_key == "noobai-xl-vpred" else 6.0,
                                width=min(width, 1344),
                                height=min(height, 1344),
                            )
                            try:
                                pe, ne, pp, np_ = encode_sdxl_long_prompt(pipe, ill_prompt, ill_neg, max_chunks=3)
                                kw.update(
                                    prompt_embeds=pe,
                                    negative_prompt_embeds=ne,
                                    pooled_prompt_embeds=pp,
                                    negative_pooled_prompt_embeds=np_,
                                )
                            except Exception:
                                kw.update(prompt=ill_prompt, negative_prompt=ill_neg)
                            img = _run_pipe_with_char_loras(pipe, kw, char_loras)
                        elif used_key == "chroma1-hd":
                            ch_prompt = f"{prompt_en}, {style_en}, {booru_tags}".strip(", ") if prompt_en else to_english(effective_prompt)
                            ch_neg = "low quality, worst quality, blurry, deformed, bad anatomy, extra fingers, missing fingers, mutated hands, extra limbs, fused bodies, conjoined, blood, speech bubble, comic text, ugly, watermark, text, signature"
                            if merged_extra_neg:
                                ch_neg += f", {merged_extra_neg}"
                            img = pipe(
                                prompt=ch_prompt,
                                negative_prompt=ch_neg,
                                num_inference_steps=max(28, min(50, steps or 36)),
                                guidance_scale=4.0,
                                width=min(width, 1536),
                                height=min(height, 1536),
                            ).images[0]
                        elif used_key == "illustrious-xl":
                            img = pipe(
                                prompt="masterpiece, best quality, amazing quality, very aesthetic, detailed lighting, " + to_english(effective_prompt),
                                negative_prompt="lowres, bad anatomy, bad hands, extra fingers, fewer fingers, missing fingers, extra limbs, mutated hands, poorly drawn face, deformed, blurry, worst quality, low quality, jpeg artifacts, watermark, text, signature",
                                num_inference_steps=30,
                                guidance_scale=6.0,
                                width=min(width, 1344),
                                height=min(height, 1344),
                            ).images[0]
                        elif used_key == "z-image-turbo":
                            img = pipe(
                                prompt=effective_prompt,
                                num_inference_steps=8,
                                guidance_scale=0.0,
                                width=width,
                                height=height,
                            ).images[0]
                        elif "sdxl-turbo" in model_id:
                            img = pipe(
                                prompt=effective_prompt,
                                num_inference_steps=4,
                                guidance_scale=0.0,
                                width=min(width, 768),
                                height=min(height, 768),
                            ).images[0]
                        else:
                            img = pipe(
                                prompt=effective_prompt,
                                num_inference_steps=max(4, min(8, steps)),
                                guidance_scale=0.0,
                                width=min(width, 1344),
                                height=min(height, 1344),
                                max_sequence_length=256,
                            ).images[0]

                        if alpha_mode in ("cutout", "glass"):
                            img = apply_birefnet_matting(img, alpha_mode)
                        elif alpha_mode == "glow":
                            img = apply_optical_glow_alpha(img)

                    buf = io.BytesIO()
                    img.save(buf, format="PNG")
                    resp_obj = {
                        "ok": True,
                        "mimeType": "image/png",
                        "model": f"{model_id} (图生图)" if is_img2img else model_id,
                        "modelKey": used_key,
                        "mode": "img2img" if is_img2img else "txt2img",
                        "transparent": alpha_mode in ("cutout", "glass", "glow", "layerdiffuse"),
                        "alphaMode": alpha_mode,
                        "qcRetried": qc_retried,
                        "qcReason": qc_reason,
                        "directorSummary": director_summary,
                        "dataBase64": base64.b64encode(buf.getvalue()).decode("ascii"),
                    }
                    if director_meta.get("debugStage1") and "stage1_pose_img" in locals() and stage1_pose_img is not None:
                        s1_buf = io.BytesIO()
                        stage1_pose_img.convert("RGB").save(s1_buf, format="PNG")
                        resp_obj["stage1DraftBase64"] = base64.b64encode(s1_buf.getvalue()).decode("ascii")
                    return self.send_json(200, resp_obj)

                if self.path == "/generate/music":
                    model, processor, model_id, used_key = ensure_music_pipe(model_key)
                    progress_stage("prepare", "模型已就绪，正在准备作曲...", used_key)
                    dur = max(10, min(180, int(body.get("durationSec", 30))))
                    lyrics = str(body.get("lyrics", "") or "").strip()

                    if used_key == "acestep-v15-xl":
                        sig = inspect.signature(model.__call__).parameters
                        kw = dict(
                            prompt=prompt,
                            lyrics=lyrics or "[Instrumental]",
                            num_inference_steps=45,
                            guidance_scale=7.0,
                        )
                        if "audio_duration" in sig:
                            kw["audio_duration"] = float(dur)
                        if "shift" in sig:
                            kw["shift"] = 3.0
                        out = model(**kw)
                        arr = normalize_audio_array(out.audios[0])
                        sr = int(getattr(model, "sample_rate", 48000))
                        buf = io.BytesIO()
                        sf.write(buf, arr, sr, format="WAV")
                        wav_bytes = buf.getvalue()
                    elif used_key in ("diffrhythm2", "yue2"):
                        wav_bytes = run_cli_music_generation(used_key, prompt, lyrics, dur)
                    else:
                        clip_dur = max(5, min(30, dur))
                        inputs = processor(text=[prompt], padding=True, return_tensors="pt").to("cuda")
                        with torch.no_grad():
                            audio_values = model.generate(**inputs, max_new_tokens=int(clip_dur * 50))
                        sr = model.config.audio_encoder.sampling_rate
                        arr = normalize_audio_array(audio_values[0])
                        buf = io.BytesIO()
                        scipy.io.wavfile.write(buf, rate=sr, data=arr)
                        wav_bytes = buf.getvalue()

                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "mimeType": "audio/wav",
                            "model": model_id,
                            "modelKey": used_key,
                            "dataBase64": base64.b64encode(wav_bytes).decode("ascii"),
                        },
                    )

                if self.path == "/generate/video":
                    req_w = int(body.get("width", 1280))
                    req_h = int(body.get("height", 704))
                    portrait = req_h > req_w
                    ref_b64 = str(body.get("referenceImageBase64", "") or "").strip()
                    raw_v_refs = body.get("referenceImagesBase64")
                    v_refs = [str(x or "").strip() for x in (raw_v_refs or []) if str(x or "").strip()][:3] if isinstance(raw_v_refs, list) else []
                    if not v_refs and ref_b64:
                        v_refs = [ref_b64]
                    effective_video_key = model_key or "ltx-25-video"
                    duration_sec = body.get("durationSec", 5)
                    if effective_video_key == "minimax-h3-video":
                        mp4_bytes = run_comfy_minimax_h3_video(
                            prompt=prompt,
                            width=req_w,
                            height=req_h,
                            duration_sec=duration_sec,
                            seed=body.get("seed"),
                            ref_b64_list=v_refs,
                            hf_token=hf_token,
                        )
                        return self.send_json(
                            200,
                            {
                                "ok": True,
                                "mimeType": "video/mp4",
                                "model": "MiniMax-H3 Singularity V3 × Standard (BF16 · 8步音画同步)",
                                "modelKey": "minimax-h3-video",
                                "dataBase64": base64.b64encode(mp4_bytes).decode("ascii"),
                            },
                        )
                    if effective_video_key in ("ltx-25-video", "auto", ""):
                        mp4_bytes = run_comfy_ltx25_video(
                            prompt=prompt,
                            neg=str(body.get("negativePrompt", "") or "").strip(),
                            width=req_w,
                            height=req_h,
                            duration_sec=duration_sec,
                            seed=body.get("seed"),
                            ref_b64=v_refs[0] if v_refs else "",
                            hf_token=hf_token,
                        )
                        return self.send_json(
                            200,
                            {
                                "ok": True,
                                "mimeType": "video/mp4",
                                "model": "LTX-2.5 Turbo v1.1 (音画同步)",
                                "modelKey": "ltx-25-video",
                                "dataBase64": base64.b64encode(mp4_bytes).decode("ascii"),
                            },
                        )
                    if ref_b64 and effective_video_key not in ("wan22-i2v-a14b", "wan22-ti2v-5b", "minimax-h3-video"):
                        effective_video_key = "wan22-i2v-a14b" if VRAM_GB >= 36.0 else "wan22-ti2v-5b"
                    pipe, model_id, used_key = ensure_video_pipe(effective_video_key, hf_token, want_i2v=bool(ref_b64))
                    progress_stage("prepare", "模型已就绪，正在准备生成视频...", used_key)

                    duration_sec = body.get("durationSec", 0)
                    if used_key == "wan22-i2v-a14b":
                        if not ref_b64:
                            return self.send_json(400, {"ok": False, "error": "Wan2.2-I2V-A14B 需要传入首帧参考图"})
                        vw, vh = ((704, 1280) if portrait else (1280, 704)) if VRAM_GB >= 68.0 else ((480, 832) if portrait else (832, 480))
                        n_frames = video_frames_for(duration_sec, 16, 81)
                        ref_img = decode_base64_image(ref_b64, vw, vh)
                        sig = inspect.signature(pipe.__call__).parameters
                        kw = dict(
                            image=ref_img,
                            prompt=prompt,
                            negative_prompt="色调艳丽，过曝，静态，细节模糊不清，字幕，水印，低画质，变形，多余手指，畸形手脚，面部崩坏，重影",
                            height=vh,
                            width=vw,
                            num_frames=n_frames,
                            guidance_scale=3.5,
                            num_inference_steps=36,
                        )
                        if "guidance_scale_2" in sig:
                            kw["guidance_scale_2"] = 3.5
                        out = pipe(**kw)
                        progress_stage("encode", "合成视频文件")
                        mp4_bytes = mux_video_and_audio(out.frames[0], 16, None, 24000)
                    elif used_key == "wan22-a14b":
                        # Wan2.2 A14B 原生 16fps，最多 81 帧（约 5 秒）
                        if VRAM_GB >= 68.0:
                            vw, vh = (704, 1280) if portrait else (1280, 704)
                        else:
                            vw, vh = (480, 832) if portrait else (832, 480)
                        n_frames = video_frames_for(duration_sec, 16, 81)
                        out = pipe(
                            prompt=prompt,
                            negative_prompt="blurry, low quality, distorted, watermark",
                            height=vh,
                            width=vw,
                            num_frames=n_frames,
                            guidance_scale=4.0,
                            num_inference_steps=36,
                        )
                        progress_stage("encode", "合成视频文件")
                        mp4_bytes = mux_video_and_audio(out.frames[0], 16, None, 24000)
                    elif used_key == "wan22-ti2v-5b":
                        vw, vh = ((704, 1280) if portrait else (1280, 704)) if VRAM_GB >= 36.0 else ((480, 832) if portrait else (832, 480))
                        # TI2V-5B 原生 24fps，最多 121 帧（约 5 秒）；显存小时上限 81 帧
                        n_frames = video_frames_for(duration_sec, 24, 121 if VRAM_GB >= 36.0 else 81)
                        kw = dict(
                            prompt=prompt,
                            negative_prompt="blurry, low quality, distorted, watermark",
                            height=vh,
                            width=vw,
                            num_frames=n_frames,
                            guidance_scale=5.0,
                            num_inference_steps=32,
                        )
                        if ref_b64:
                            ref_img = decode_base64_image(ref_b64, vw, vh)
                            sig = inspect.signature(pipe.__call__).parameters
                            if "image" not in sig:
                                raise RuntimeError("当前视频管线不支持首帧参考图输入")
                            kw["image"] = ref_img
                        out = pipe(**kw)
                        progress_stage("encode", "合成视频文件")
                        mp4_bytes = mux_video_and_audio(out.frames[0], 24, None, 24000)
                    elif used_key == "minimax-h3-video":
                        vw, vh = ((1024, 576) if not portrait else (576, 1024)) if VRAM_GB >= 75.0 else ((480, 832) if portrait else (832, 480))
                        kw = dict(prompt=prompt, height=vh, width=vw)
                        _msig = inspect.signature(pipe.__call__).parameters
                        if "num_frames" in _msig:
                            kw["num_frames"] = video_frames_for(duration_sec, 24, 121)
                        if ref_b64:
                            sig = inspect.signature(pipe.__call__).parameters
                            ref_img = decode_base64_image(ref_b64, vw, vh)
                            if "input_image" in sig:
                                kw["input_image"] = ref_img
                            elif "image" in sig:
                                kw["image"] = ref_img
                        out = pipe(**kw)
                        if isinstance(out, tuple) and len(out) >= 2:
                            frames, audio = out[0], out[1]
                        else:
                            frames = getattr(out, "frames", getattr(out, "video", out))
                            if isinstance(frames, list) and frames and isinstance(frames[0], list):
                                frames = frames[0]
                            audio = getattr(out, "audio", getattr(out, "audios", None))
                        progress_stage("encode", "合成视频文件")
                        mp4_bytes = mux_video_and_audio(frames, 24, audio, 24000)
                    else:
                        vw, vh = (480, 832) if portrait else (832, 480)
                        out = pipe(
                            prompt=prompt,
                            negative_prompt="blurry, low quality, distorted, watermark",
                            height=vh,
                            width=vw,
                            num_frames=video_frames_for(duration_sec, 16, 81),
                            guidance_scale=5.0,
                            num_inference_steps=28,
                        )
                        progress_stage("encode", "合成视频文件")
                        mp4_bytes = mux_video_and_audio(out.frames[0], 16, None, 24000)

                    return self.send_json(
                        200,
                        {
                            "ok": True,
                            "mimeType": "video/mp4",
                            "model": model_id,
                            "modelKey": used_key,
                            "dataBase64": base64.b64encode(mp4_bytes).decode("ascii"),
                        },
                    )

                return self.send_json(404, {"ok": False, "error": f"Unknown route: {self.path}"})
            except ClientDisconnectedError:
                print("[ABORT] Client disconnected mid-generation, stopped early.", flush=True)
                progress_done(False)
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                return
            except Exception as err:
                traceback.print_exc()
                progress_done(False)
                gc.collect()
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                return self.send_json(500, {"ok": False, "error": str(err)})
            finally:
                ACTIVE_CLIENT_SOCK = None
                if PROGRESS.get("active"):
                    progress_done(True)


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", 18081), MediaHandler)
    print(f"MEDIA_SERVER_LISTENING gpu={GPU_NAME} vram={VRAM_GB} cache={HF_CACHE}", flush=True)
    srv.serve_forever()
'''


def main() -> None:
    gpu_name, vram_gb = detect_gpu()
    log(f"检测到云端媒体显卡：{gpu_name} ({vram_gb:.1f} GB VRAM)")

    dep_check_code = (
        "import diffusers, transformers, accelerate, peft, scipy.io.wavfile, soundfile, "
        "ftfy, einops, PIL, imageio_ffmpeg, timm, kornia, cv2; "
        "assert hasattr(diffusers, 'AceStepPipeline') and hasattr(diffusers, 'ChromaPipeline')"
    )
    need_install = (
        subprocess.run(
            [sys.executable, "-c", dep_check_code],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        ).returncode
        != 0
    )

    if need_install:
        log("正在升级开源旗舰媒体运行库 (diffusers / peft / soundfile / einops / ffmpeg / matting)...")
        run_cmd(
            "pip install -q -U diffusers transformers accelerate peft sentencepiece protobuf "
            "safetensors imageio imageio-ffmpeg scipy soundfile ftfy einops pillow timm kornia scikit-image opencv-python"
        )
        check_res = subprocess.run(
            [
                sys.executable,
                "-c",
                "import diffusers; assert hasattr(diffusers, 'AceStepPipeline') and hasattr(diffusers, 'ChromaPipeline')",
            ]
        )
        if check_res.returncode != 0:
            log("正在补充升级最新版 Git Diffusers 以支持 ACE-Step / Qwen-Image...")
            subprocess.run(
                "pip install -q -U git+https://github.com/huggingface/diffusers.git",
                shell=True,
                text=True,
            )
    else:
        log("检测到深度学习依赖已就绪，跳过安装直接启动服务...")

    server_path = "/content/novel_media_server.py"
    with open(server_path, "w", encoding="utf-8") as f:
        f.write(SERVER_CODE)

    # 若支持热停泊的媒体服务已在 18081 运行、版本一致（且未强制重启），直接调用 /switch-to-media 热唤醒即可，绝不杀掉已停泊在内存中的模型！
    expected_server_ver = "20270101-r4"
    if os.environ.get("NS_FORCE_RESTART_MEDIA") != "1":
        try:
            with urllib.request.urlopen("http://127.0.0.1:18081/health", timeout=2) as hr:
                hd = json.loads(hr.read().decode("utf-8", "ignore") or "{}")
                if hr.status == 200 and hd.get("hotSwitchSupported") and hd.get("serverVersion") == expected_server_ver:
                    sw_req = urllib.request.Request(
                        "http://127.0.0.1:18081/switch-to-media",
                        data=b"{}",
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(sw_req, timeout=120) as sw_resp:
                        sw_d = json.loads(sw_resp.read().decode("utf-8", "ignore") or "{}")
                        if sw_d.get("ok"):
                            log(f"⚡ 已从系统内存秒速热恢复媒体引擎（resumed={sw_d.get('resumed')}, 耗时 {sw_d.get('elapsedSec')}s）")
                            payload = {
                                "baseUrl": "http://127.0.0.1:18081",
                                "gpu": gpu_name,
                                "vramGb": round(vram_gb, 1),
                            }
                            log("NOVEL_MEDIA_READY::" + json.dumps(payload, ensure_ascii=False))
                            return
        except Exception:
            pass

    keep_alive_llama = False
    if vram_gb >= 80.0:
        try:
            req_m = urllib.request.Request("http://127.0.0.1:18080/v1/models", headers={"Authorization": "Bearer " + str(os.environ.get("NOVEL_KEY", ""))})
            with urllib.request.urlopen(req_m, timeout=1.5) as mr:
                md = json.loads(mr.read().decode("utf-8", "ignore") or "{}")
                mid = str(((md.get("data") or md.get("models") or [{}])[0]).get("id") or ((md.get("data") or md.get("models") or [{}])[0]).get("name") or "").lower()
                if mid and any(k in mid for k in ("muse-30b", "30b", "27b", "32b", "35b")) and not any(k in mid for k in ("177b", "flash-next", "122b", "397b")):
                    keep_alive_llama = True
                    log(f"[COEXIST] 检测到轻量化写作模型 {mid} 已常驻，升级 18081 服务时保留其运行不杀进程！")
        except Exception:
            pass
    if not keep_alive_llama:
        subprocess.run("pkill -f '/content/llama_bin/[l]lama-server' || true", shell=True)
    subprocess.run("pkill -f '/content/[n]ovel_media_server.py' || true", shell=True)
    check_ports = (18081,) if keep_alive_llama else (18080, 18081)
    for port in check_ports:
        busy = True
        for _ in range(6):
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                if sock.connect_ex(("127.0.0.1", port)) != 0:
                    busy = False
                    break
            time.sleep(0.5)
        if busy:
            if not keep_alive_llama:
                subprocess.run("pkill -9 -f '/content/llama_bin/[l]lama-server' || true", shell=True)
            subprocess.run("pkill -9 -f '/content/[n]ovel_media_server.py' || true", shell=True)
            for _ in range(16):
                with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                    if sock.connect_ex(("127.0.0.1", port)) != 0:
                        break
                time.sleep(0.5)
    time.sleep(0.3)
    log_path = "/content/novel_media_server.log"
    log_f = open(log_path, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [sys.executable, server_path],
        stdout=log_f,
        stderr=subprocess.STDOUT,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    )

    ready = False
    for _ in range(30):
        time.sleep(1)
        if proc.poll() is not None:
            with open(log_path, "r", encoding="utf-8", errors="replace") as rf:
                raise RuntimeError(f"媒体服务意外退出：\n{rf.read()[-1200:]}")
        try:
            with urllib.request.urlopen("http://127.0.0.1:18081/health", timeout=2) as resp:
                if resp.status == 200:
                    hd = json.loads(resp.read().decode("utf-8", "ignore") or "{}")
                    if hd.get("serverVersion") == expected_server_ver:
                        ready = True
                        break
        except Exception:
            pass

    if not ready:
        raise TimeoutError("等待云端开源媒体服务就绪超时")

    payload = {
        "baseUrl": "http://127.0.0.1:18081",
        "gpu": gpu_name,
        "vramGb": round(vram_gb, 1),
    }
    log("NOVEL_MEDIA_READY::" + json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    main()
