import glob
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request

MODEL_PRESET = os.environ.get("NOVEL_PRESET", "auto").strip() or "auto"
CTX_SIZE = int(os.environ.get("NOVEL_CTX", "0") or "0")
API_KEY = os.environ.get("NOVEL_KEY", "").strip()
CUSTOM_HF_MODEL = os.environ.get("NOVEL_CUSTOM", "").strip()

BIN_DIR = "/content/llama_bin"
SERVER_BIN = os.path.join(BIN_DIR, "llama-server")
DRIVE_MODELS_DIR = "/content/drive/MyDrive/NovelStudioModels"
if os.path.isdir("/content/drive/MyDrive"):
    LOCAL_CACHE = os.path.join(DRIVE_MODELS_DIR, "llama_cache")
else:
    LOCAL_CACHE = "/content/llama_cache"

PRESETS = {
    "qwen38-flash-next": (
        "Qwen/Qwen3-235B-A22B-GGUF:Q4_K_M",
        "qwen38-flash-next",
        80,
        262144,
        False,
    ),
    "muse-30b-creative": (
        "Qwen/Qwen3-30B-A3B-GGUF:Q8_0",
        "muse-30b-creative",
        32,
        131072,
        False,
    ),
    "qwen38-27b-creative": (
        "Qwen/Qwen3-32B-GGUF:Q8_0",
        "qwen38-27b-creative",
        28,
        65536,
        False,
    ),
    "glm53-flash": (
        "THUDM/GLM-4-32B-0414-GGUF:Q4_K_M",
        "glm53-flash",
        80,
        131072,
        False,
    ),
    "grok-2-270b": (
        "unsloth/grok-2-GGUF:UD-IQ3_XXS",
        "grok-2-270b",
        80,
        32768,
        False,
    ),
}

PRESET_ALIASES = {
    "qwen38-flash-next-q4": "qwen38-flash-next",
    "qwen35-122b": "qwen38-flash-next",
    "qwen35-397b": "qwen38-flash-next",
    "qwen38-27b-creative": "muse-30b-creative",
    "qwen38-27b-v2": "muse-30b-creative",
    "qwen38-27b": "muse-30b-creative",
    "qwen4-35b": "muse-30b-creative",
    "qwen4-35b-q8": "muse-30b-creative",
    "glm53-flash": "qwen38-flash-next",
    "glm47-flash": "qwen38-flash-next",
    "grok-2-270b": "qwen38-flash-next",
}

MODEL_SIZE_GB = {
    "qwen38-flash-next": 103.70,
    "muse-30b-creative": 27.58,
    "qwen38-27b-creative": 26.63,
    "glm53-flash": 112.11,
    "grok-2-270b": 117.33,
}


def get_system_ram_gb():
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    kb = int(line.split()[1])
                    return kb / (1024.0 * 1024.0)
    except Exception:
        pass
    return 0.0


def log(msg):
    print(msg, flush=True)


def detect_driver_cuda_version():
    try:
        out = subprocess.check_output(["nvidia-smi"], text=True, stderr=subprocess.STDOUT)
        m = re.search(r"CUDA Version:\s*(\d+)\.(\d+)", out)
        if m:
            return (int(m.group(1)), int(m.group(2)))
    except Exception:
        pass
    return None


def pick_prebuilt_cuda_assets(releases, driver_cuda_ver):
    if not isinstance(releases, list):
        return None
    main_pat = re.compile(r"^llama-[^/]+-bin-ubuntu-cuda-(\d+)\.(\d+)-x64\.tar\.gz$")
    for rel in releases:
        assets = rel.get("assets") or []
        candidates = []
        for asset in assets:
            name = str(asset.get("name") or "")
            m = main_pat.match(name)
            if m and asset.get("browser_download_url"):
                ver = (int(m.group(1)), int(m.group(2)))
                candidates.append((ver, asset))
        if not candidates:
            continue
        if driver_cuda_ver is not None:
            compat = [c for c in candidates if c[0] <= driver_cuda_ver]
            if not compat:
                continue
            picked_ver, main_asset = max(compat, key=lambda x: x[0])
        else:
            picked_ver, main_asset = min(candidates, key=lambda x: x[0])
        cudart_pat = re.compile(
            rf"^cudart-llama-[^/]+-bin-ubuntu-cuda-{picked_ver[0]}\.{picked_ver[1]}-x64\.tar\.gz$"
        )
        cudart_asset = next(
            (a for a in assets if cudart_pat.match(str(a.get("name") or "")) and a.get("browser_download_url")),
            None,
        )
        return (str(rel.get("tag_name") or ""), main_asset, cudart_asset)
    return None


def try_download_prebuilt_cuda(bin_dir, driver_cuda_ver):
    log("正在尝试极速下载 llama.cpp 官方预编译 CUDA 加速引擎（免编译，约 5–15 秒）...")
    tmp_dir = "/tmp/llama_prebuilt"
    shutil.rmtree(tmp_dir, ignore_errors=True)
    os.makedirs(tmp_dir, exist_ok=True)
    try:
        req = urllib.request.Request(
            "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10",
            headers={"User-Agent": "NovelStudio/1.0"},
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            releases = json.loads(resp.read().decode("utf-8"))
        picked = pick_prebuilt_cuda_assets(releases, driver_cuda_ver)
        if not picked:
            raise RuntimeError("未找到匹配当前 CUDA 版本的官方预编译包")
        tag_name, main_asset, cudart_asset = picked
        ext_dir = os.path.join(tmp_dir, "extracted")
        os.makedirs(ext_dir, exist_ok=True)

        for idx, asset in enumerate([a for a in (cudart_asset, main_asset) if a]):
            tgz_path = os.path.join(tmp_dir, f"pkg_{idx}.tar.gz")
            url = asset["browser_download_url"]
            run_cmd(f'curl -fSL --retry 2 -o "{tgz_path}" "{url}"')
            run_cmd(f'tar -xzf "{tgz_path}" -C "{ext_dir}"')

        copied = 0
        for root, _, files in os.walk(ext_dir):
            for fn in files:
                if fn == "llama-server" or fn.endswith(".so") or ".so." in fn:
                    src_p = os.path.join(root, fn)
                    run_cmd(f'cp -af "{src_p}" "{bin_dir}/"')
                    copied += 1

        srv_bin = os.path.join(bin_dir, "llama-server")
        if not os.path.exists(srv_bin) or copied == 0:
            raise RuntimeError("解压包中未找到 llama-server")
        run_cmd(f'chmod +x "{srv_bin}"')

        env = os.environ.copy()
        env["LD_LIBRARY_PATH"] = f"{bin_dir}:{env.get('LD_LIBRARY_PATH', '')}"
        chk = subprocess.run(
            [srv_bin, "--list-devices"],
            env=env,
            text=True,
            capture_output=True,
            timeout=20,
        )
        dev_out = (chk.stdout or "") + "\n" + (chk.stderr or "")
        if chk.returncode != 0 or "cuda" not in dev_out.lower():
            tail = dev_out.strip()[-300:]
            raise RuntimeError(f"预编译包 CUDA 自检未通过 ({chk.returncode}): {tail}")

        log(f"✅ 官方预编译 CUDA 引擎 ({tag_name} · {main_asset['name']}) 校验通过，彻底跳过编译！")
        return True
    except Exception as err:
        shutil.rmtree(bin_dir, ignore_errors=True)
        os.makedirs(bin_dir, exist_ok=True)
        log(f"⚠️ 官方预编译版不适配当前环境，自动回落为源码编译：{err}")
        return False
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def fast_download_hf_gguf(hf_model, model_alias, cache_root, est_size_gb=0.0):
    local_cache_dir = os.path.join(cache_root, "gguf", model_alias)
    os.makedirs(local_cache_dir, exist_ok=True)
    cached = sorted(
        p
        for p in glob.glob(os.path.join(local_cache_dir, "**", "*.gguf"), recursive=True)
        if not os.path.basename(p).lower().startswith("mtp-")
        and "mmproj" not in os.path.basename(p).lower()
        and "imatrix" not in os.path.basename(p).lower()
    )
    has_incomplete = any(
        fn.lower().endswith(".incomplete")
        for _, _, fns in os.walk(local_cache_dir)
        for fn in fns
    )
    if cached and not has_incomplete:
        first = next((p for p in cached if "00001-of-" in os.path.basename(p).lower()), cached[0])
        m_sh = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", os.path.basename(first), re.I)
        shards_complete = (not m_sh) or (len(cached) >= int(m_sh.group(2)))
        total_cached_bytes = sum(os.path.getsize(p) for p in cached if os.path.exists(p))
        if shards_complete and total_cached_bytes > 100 * 1024 * 1024:
            log(f"✅ 命中本机缓存模型（免重新下载）：{first}")
            return first

    if ":" in hf_model:
        repo_id, quant_tag = hf_model.split(":", 1)
    else:
        repo_id, quant_tag = hf_model, ""

    os.environ["HF_XET_HIGH_PERFORMANCE"] = "1"
    try:
        import huggingface_hub  # noqa: F401
    except Exception:
        subprocess.run([sys.executable, "-m", "pip", "install", "-q", "huggingface_hub"], check=False)

    from huggingface_hub import HfApi, hf_hub_download

    api = HfApi()
    all_files = api.list_repo_files(repo_id, token=os.environ.get("HF_TOKEN") or None)
    ggufs = [
        f for f in all_files
        if f.lower().endswith(".gguf")
        and "mmproj" not in os.path.basename(f).lower()
        and "imatrix" not in os.path.basename(f).lower()
        and not os.path.basename(f).lower().startswith("mtp-")
    ]
    if not ggufs:
        raise RuntimeError(f"仓库 {repo_id} 中未找到 .gguf 文件")

    q_low = quant_tag.strip().lower()
    q_alt = q_low.replace("_", "-")
    matched = []
    if q_low:
        if q_low.endswith(".gguf"):
            matched = [f for f in ggufs if os.path.basename(f).lower() == q_low]
        if not matched:
            # Prefer folder match or exact non-IQ token match
            for f in ggufs:
                fl = f.lower()
                parts = fl.replace("\\", "/").split("/")
                if any(p == q_low or p == q_alt for p in parts[:-1]):
                    matched.append(f)
        if not matched:
            for f in ggufs:
                bn = os.path.basename(f).lower()
                if (q_low in bn or q_alt in bn) and ("iq" in q_low or f"i{q_low}" not in bn):
                    matched.append(f)
    if not matched:
        matched = ggufs[:1]
    matched = sorted(matched)

    log(f"⚡ 启用多线程极速下载 {repo_id}（{len(matched)} 个分片，预计 {est_size_gb:.1f} GB）...")
    stop_evt = threading.Event()

    def _progress_watch():
        while not stop_evt.wait(5.0):
            total_b = 0
            for root, _, fns in os.walk(local_cache_dir):
                for fn in fns:
                    if ".gguf" in fn.lower() or ".incomplete" in fn.lower():
                        try:
                            total_b += os.path.getsize(os.path.join(root, fn))
                        except OSError:
                            pass
            gb = total_b / (1024.0 ** 3)
            if est_size_gb > 0:
                pct = min(99, int((gb / est_size_gb) * 100))
                log(f"[极速下载] {model_alias}：已下载 {gb:.2f} / {est_size_gb:.1f} GB ({pct}%) ...")
            else:
                log(f"[极速下载] {model_alias}：已下载 {gb:.2f} GB ...")

    mon = threading.Thread(target=_progress_watch, daemon=True)
    mon.start()
    local_paths = []
    try:
        for fn in matched:
            p = hf_hub_download(
                repo_id=repo_id,
                filename=fn,
                local_dir=local_cache_dir,
                token=os.environ.get("HF_TOKEN") or None,
            )
            local_paths.append(p)
    finally:
        stop_evt.set()

    first = next((p for p in local_paths if "00001-of-" in os.path.basename(p).lower()), local_paths[0])
    log(f"✅ 模型下载完成，准备载入显存：{first}")
    return first


def run_cmd(cmd_str):
    proc = subprocess.Popen(
        cmd_str,
        shell=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
    )
    assert proc.stdout is not None
    for line in proc.stdout:
        s = line.rstrip()
        if s:
            # Keep build noise compact while always showing activity
            if any(k in s for k in ["Building", "Linking", "Cloning", "Setting up", "error", "Error", "WARN"]):
                log(s[-140:])
    ret = proc.wait()
    if ret != 0:
        raise RuntimeError(f"命令执行失败 (exit {ret}): {cmd_str}")


def main():
    gpu_name = "未知 GPU"
    vram_gb = 0.0
    cuda_arch = "native"
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=name,memory.total,compute_cap", "--format=csv,noheader,nounits"],
            text=True,
        ).strip().splitlines()[0]
        parts = [p.strip() for p in out.split(",")]
        gpu_name = parts[0]
        vram_gb = float(parts[1]) / 1024.0
        if len(parts) >= 3 and "." in parts[2]:
            cuda_arch = parts[2].replace(".", "")
    except Exception as e:
        raise RuntimeError(f"未检测到云端 GPU：{e}")

    resolved_preset = PRESET_ALIASES.get(MODEL_PRESET, MODEL_PRESET)
    if CUSTOM_HF_MODEL:
        hf_model = CUSTOM_HF_MODEL
        model_alias = hf_model.split("/")[-1].replace(":", "-").lower()
        default_ctx = 32768
        is_qwen4 = "qwen4" in hf_model.lower()
    elif resolved_preset == "auto" or resolved_preset not in PRESETS:
        if vram_gb >= 78:
            chosen = "qwen38-flash-next"
        else:
            chosen = "muse-30b-creative"
        hf_model, model_alias, _, default_ctx, is_qwen4 = PRESETS[chosen]
        log(f"[显卡就绪] {gpu_name} ({vram_gb:.1f} GB) -> 自动选择开源创作模型：{model_alias}")
    else:
        hf_model, model_alias, min_vram, default_ctx, is_qwen4 = PRESETS[resolved_preset]
        log(f"[显卡就绪] {gpu_name} ({vram_gb:.1f} GB) -> 已选模型：{model_alias}")
        if min_vram > 0 and vram_gb < min_vram:
            log(f"[⚠️ 显存提醒] 当前显卡仅 {vram_gb:.1f} GB，而该模型建议至少 {min_vram} GB，可能会显存不足！")

    final_ctx = CTX_SIZE if CTX_SIZE > 0 else default_ctx
    log(f"[配置] 模型={hf_model} | 上下文={final_ctx}")

    os.makedirs(BIN_DIR, exist_ok=True)
    os.makedirs(LOCAL_CACHE, exist_ok=True)

    driver_cuda_ver = detect_driver_cuda_version()
    drive_bin = f"/content/drive/MyDrive/NovelStudioModels/bin/llama-server-sm{cuda_arch}.tar.gz"
    uploaded_bin = "/content/llama-server-cache.tar.gz"
    if not os.path.exists(SERVER_BIN):
        got_bin = False
        if os.path.exists(uploaded_bin):
            log("已从 D 盘缓存秒速恢复 CUDA 加速引擎（本次跳过编译）！")
            run_cmd(f'tar -xzf "{uploaded_bin}" -C "{BIN_DIR}" && chmod +x "{SERVER_BIN}"')
            got_bin = True
        elif os.path.exists(drive_bin):
            log("发现云盘预编译引擎，正在恢复...")
            run_cmd(f'tar -xzf "{drive_bin}" -C "{BIN_DIR}" && chmod +x "{SERVER_BIN}"')
            got_bin = True
        elif try_download_prebuilt_cuda(BIN_DIR, driver_cuda_ver):
            got_bin = True

        if not got_bin:
            log("首次在该 GPU 实例编译 CUDA 加速版 llama-server（完成后会自动备份到你电脑 D 盘）...")
            run_cmd("apt-get update -qq && apt-get install -y -qq cmake build-essential libcurl4-openssl-dev")
            if not os.path.exists("/content/llama.cpp"):
                run_cmd("git clone --depth 1 https://github.com/ggml-org/llama.cpp /content/llama.cpp")
            arch_flag = "native" if cuda_arch == "native" else cuda_arch
            run_cmd(
                f"cd /content/llama.cpp && cmake -B build -DGGML_CUDA=ON -DLLAMA_CURL=ON -DCMAKE_CUDA_ARCHITECTURES={arch_flag} "
                "&& cmake --build build --target llama-server -j$(nproc)"
            )
            run_cmd(
                f'cp -f /content/llama.cpp/build/bin/llama-server "{BIN_DIR}/" && '
                f'cp -f /content/llama.cpp/build/bin/*.so* "{BIN_DIR}/" 2>/dev/null || true && '
                f'chmod +x "{SERVER_BIN}"'
            )

        if not os.path.exists(uploaded_bin) and os.path.exists(SERVER_BIN):
            built_tar = f"/content/llama-server-built-sm{cuda_arch}.tar.gz"
            run_cmd(f'tar -czf "{built_tar}" -C "{BIN_DIR}" .')
            if os.path.isdir("/content/drive/MyDrive"):
                os.makedirs(os.path.dirname(drive_bin), exist_ok=True)
                try:
                    shutil.copy2(built_tar, drive_bin)
                except Exception:
                    pass
            log("NOVEL_STUDIO_BIN_READY::" + json.dumps({"arch": cuda_arch, "remotePath": built_tar}, ensure_ascii=False))

    is_muse_30b = (
        "muse-30b" in model_alias.lower()
        or "muse-1.5" in hf_model.lower()
        or "muse-glimmer" in hf_model.lower()
    )
    if is_muse_30b and os.path.exists(SERVER_BIN):
        has_muse_arch = False
        scan_files = [SERVER_BIN] + sorted(glob.glob(os.path.join(BIN_DIR, "libllama*.so*")))
        for sf in scan_files:
            if not os.path.isfile(sf):
                continue
            try:
                with open(sf, "rb") as bf:
                    if b"muse-glimmer" in bf.read():
                        has_muse_arch = True
                        break
            except Exception:
                pass
        if not has_muse_arch:
            log("检测到当前缓存的 llama-server 较旧、尚不支持 muse-glimmer 架构，正在自动升级最新官方预编译 CUDA 引擎...")
            if try_download_prebuilt_cuda(BIN_DIR, driver_cuda_ver) and os.path.exists(SERVER_BIN):
                built_tar = f"/content/llama-server-built-sm{cuda_arch}.tar.gz"
                run_cmd(f'tar -czf "{built_tar}" -C "{BIN_DIR}" .')
                if os.path.isdir("/content/drive/MyDrive"):
                    os.makedirs(os.path.dirname(drive_bin), exist_ok=True)
                    try:
                        shutil.copy2(built_tar, drive_bin)
                    except Exception:
                        pass
                log("NOVEL_STUDIO_BIN_READY::" + json.dumps({"arch": cuda_arch, "remotePath": built_tar}, ensure_ascii=False))
            else:
                raise RuntimeError("自动升级支持 muse-glimmer 架构的 llama.cpp 失败")

    # 若生图常驻进程 (18081) 正在运行且尚未卸载显存，先通知其热停泊至系统内存（免杀进程，秒放显存）
    if os.environ.get("NS_KEEP_MEDIA_DAEMON") != "1":
        try:
            off_req = urllib.request.Request(
                "http://127.0.0.1:18081/offload",
                data=b"{}",
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(off_req, timeout=35) as off_resp:
                off_data = json.loads(off_resp.read().decode("utf-8", "ignore") or "{}")
                log(f"[热停泊] 已通知媒体引擎释放显存 (parkedInRam={off_data.get('parkedInRam')})")
        except Exception:
            pass

    subprocess.run("pkill -f '/content/llama_bin/llama-server' || true", shell=True)
    port_busy = True
    for _ in range(12):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            if sock.connect_ex(("127.0.0.1", 18080)) != 0:
                port_busy = False
                break
        time.sleep(0.2)
    if port_busy:
        subprocess.run("pkill -9 -f '/content/llama_bin/llama-server' || true", shell=True)
        for _ in range(25):
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
                if sock.connect_ex(("127.0.0.1", 18080)) != 0:
                    port_busy = False
                    break
            time.sleep(0.2)
    time.sleep(0.1)

    env = os.environ.copy()
    env["LD_LIBRARY_PATH"] = f"{BIN_DIR}:{env.get('LD_LIBRARY_PATH', '')}"
    env["LLAMA_CACHE"] = LOCAL_CACHE

    help_text = subprocess.check_output(
        [SERVER_BIN, "--help"], env=env, text=True, stderr=subprocess.STDOUT
    )

    local_gguf_path = ""
    gguf_dir = os.path.join(DRIVE_MODELS_DIR, "gguf", model_alias)
    if os.path.isdir(gguf_dir):
        gguf_candidates = sorted(
            p
            for p in glob.glob(os.path.join(gguf_dir, "**", "*.gguf"), recursive=True)
            if not os.path.basename(p).lower().startswith("mtp-")
            and "mmproj" not in os.path.basename(p).lower()
            and "imatrix" not in os.path.basename(p).lower()
        )
        has_incomp = any(
            fn.lower().endswith(".incomplete")
            for _r, _d, fns in os.walk(gguf_dir)
            for fn in fns
        )
        shards_ok = bool(gguf_candidates) and not has_incomp
        if shards_ok:
            m_sh = re.search(r"-(\d{5})-of-(\d{5})\.gguf$", os.path.basename(gguf_candidates[0]), re.I)
            if m_sh and len(gguf_candidates) < int(m_sh.group(2)):
                shards_ok = False
        if shards_ok:
            first_shard = next(
                (p for p in gguf_candidates if "00001-of-" in os.path.basename(p).lower()),
                gguf_candidates[0],
            )
            local_gguf_path = first_shard

    est_size_gb = MODEL_SIZE_GB.get(model_alias, 0.0)
    ram_gb = get_system_ram_gb()

    # 检查目标模型是否已在本机 LOCAL_CACHE 下载完毕（若已命中缓存，所需新下载空间为 0 GB，严禁误删 hf_cache 或 llama_cache！）
    target_local_gguf_dir = os.path.join(LOCAL_CACHE, "gguf", model_alias)
    already_cached_locally = False
    existing_target_bytes = 0
    if os.path.isdir(target_local_gguf_dir):
        t_ggufs = [
            p for p in glob.glob(os.path.join(target_local_gguf_dir, "**", "*.gguf"), recursive=True)
            if not os.path.basename(p).lower().startswith("mtp-")
            and "mmproj" not in os.path.basename(p).lower()
            and "imatrix" not in os.path.basename(p).lower()
        ]
        t_incomp = any(
            fn.lower().endswith(".incomplete")
            for _r, _d, fns in os.walk(target_local_gguf_dir)
            for fn in fns
        )
        existing_target_bytes = sum(os.path.getsize(p) for p in t_ggufs if os.path.exists(p))
        if t_ggufs and not t_incomp and existing_target_bytes > 100 * 1024 * 1024:
            already_cached_locally = True

    if not local_gguf_path and not already_cached_locally and LOCAL_CACHE == "/content/llama_cache":
        if est_size_gb > 190.0:
            raise RuntimeError(
                f"{model_alias} 约 {est_size_gb:.0f} GB，超过 Colab 临时盘可用容量，请勾选「💾 开机挂载 20T 网盘模型库」后再启动！"
            )
        free_gb = shutil.disk_usage("/").free / (1024.0 ** 3)
        needed_new_gb = max(0.0, est_size_gb - (existing_target_bytes / (1024.0 ** 3))) + 6.0
        if est_size_gb > 0 and free_gb < needed_new_gb:
            log(f"[磁盘清理] 首次下载需 {needed_new_gb:.1f} GB，当前剩余 {free_gb:.1f} GB，正在优先清理非当前模型临时缓存...")
            # 1) 先清理其他未使用的 GGUF 子目录与临时 HF 缓存，尽量保留 /content/hf_cache 主生图模型
            if os.path.exists("/content/local_ephemeral_hf_cache"):
                shutil.rmtree("/content/local_ephemeral_hf_cache", ignore_errors=True)
            gguf_parent = os.path.join(LOCAL_CACHE, "gguf")
            if os.path.isdir(gguf_parent):
                for sub in os.listdir(gguf_parent):
                    if sub != model_alias:
                        shutil.rmtree(os.path.join(gguf_parent, sub), ignore_errors=True)
            # 2) 若空间仍不足以装下新模型，最后才释放 /content/hf_cache
            free_gb = shutil.disk_usage("/").free / (1024.0 ** 3)
            if free_gb < needed_new_gb and os.path.exists("/content/hf_cache") and not os.path.islink("/content/hf_cache"):
                log(f"[磁盘清理] 空间仍差 {needed_new_gb - free_gb:.1f} GB，释放 /content/hf_cache 以保障写作模型下载...")
                shutil.rmtree("/content/hf_cache", ignore_errors=True)
            os.makedirs(LOCAL_CACHE, exist_ok=True)

    if local_gguf_path:
        model_args = ["-m", local_gguf_path]
        log(f"✅ 命中 20T Google Drive 预下载模型，直接极速载入（免下载）：{local_gguf_path}")
    else:
        try:
            fast_path = fast_download_hf_gguf(hf_model, model_alias, LOCAL_CACHE, est_size_gb)
            model_args = ["-m", fast_path]
        except Exception as dl_err:
            log(f"⚠️ 极速预下载未命中，回落 llama-server 自带下载：{dl_err}")
            if model_alias == "qwen38-27b-creative" and "-hff" in help_text:
                model_args = [
                    "-hf", "Qwen/Qwen3-32B-GGUF",
                    "-hff", "Qwen3-32B-Q8_0.gguf",
                ]
            elif model_alias == "muse-30b-creative" and "-hff" in help_text:
                model_args = [
                    "-hf", "Qwen/Qwen3-30B-A3B-GGUF",
                    "-hff", "Qwen3-30B-A3B-Q8_0.gguf",
                ]
            else:
                model_args = ["-hf", hf_model]

    use_tiered_offload = est_size_gb > 0 and vram_gb < est_size_gb + 6.0
    if use_tiered_offload:
        log(
            f"[显存+内存分层] 模型约 {est_size_gb:.1f} GB > 当前显存 {vram_gb:.1f} GB"
            f"（系统内存 {ram_gb:.0f} GB），自动启用 MoE 显存+内存分层推理！（目标上下文={final_ctx}）"
        )

    ctx_candidates = [final_ctx]
    for step_ctx in (524288, 262144, 131072, 65536, 32768):
        if step_ctx < final_ctx and step_ctx not in ctx_candidates:
            ctx_candidates.append(step_ctx)

    llama_log_path = "/content/llama_server.log"
    ready = False
    booted_ctx = final_ctx
    log(f"正在云端机房高速下载并载入模型 {hf_model} ...")

    is_grok2 = "grok-2" in model_alias.lower() or "grok-2" in hf_model.lower()
    is_glm5 = "glm53" in model_alias.lower() or "glm-5" in hf_model.lower()
    for cand_idx, attempt_ctx in enumerate(ctx_candidates):
        # GLM-5.3-Flash (glm5-next) uses hybrid DSA + KDA state/kpool caches that fail under q4_0/q8_0 KV quantization
        kv_type = "f16" if (is_grok2 or is_glm5) else ("q8_0" if is_muse_30b else ("q4_0" if attempt_ctx >= 262144 else "q8_0"))
        fa_mode = "auto" if is_grok2 else "on"
        use_fit = (use_tiered_offload or attempt_ctx >= 262144) and ("--fit" in help_text)
        srv_cmd = [
            SERVER_BIN,
            "--host", "127.0.0.1",
            "--port", "18080",
            *model_args,
            "--alias", model_alias,
            "--jinja",
            "--flash-attn", fa_mode,
            "--cache-type-k", kv_type,
            "--cache-type-v", kv_type,
            "--parallel", "1",
            "--ctx-size", str(attempt_ctx),
            "--api-key", API_KEY,
        ]
        if is_glm5:
            # Lower ubatch to 512 to prevent known Blackwell sm_120 CUDA illegal memory access during long prefill
            srv_cmd.extend(["-b", "2048", "-ub", "512"])
            # GLM-5.3-Flash defaults to Reasoning Effort: Max and can burn all max_tokens inside <think> with 0 prose!
            if "--reasoning-effort" in help_text:
                srv_cmd.extend(["--reasoning-effort", "low"])
            if "--reasoning-budget" in help_text:
                srv_cmd.extend(["--reasoning-budget", "1024"])
        elif is_muse_30b:
            # Author's mandatory anti-loop / anti-fragmentation sampling defaults for Muse-30B-Creative
            if "--temp" in help_text:
                srv_cmd.extend(["--temp", "1.0"])
            if "--top-p" in help_text:
                srv_cmd.extend(["--top-p", "0.95"])
            if "--top-k" in help_text:
                srv_cmd.extend(["--top-k", "64"])
            if "--min-p" in help_text:
                srv_cmd.extend(["--min-p", "0.0"])
            if "--repeat-penalty" in help_text:
                srv_cmd.extend(["--repeat-penalty", "1.05"])
            if "--repeat-last-n" in help_text:
                srv_cmd.extend(["--repeat-last-n", "512"])
            if "--reasoning-effort" in help_text:
                srv_cmd.extend(["--reasoning-effort", "high"])
            if "--reasoning-budget" in help_text:
                srv_cmd.extend(["--reasoning-budget", "4096"])
        elif not is_grok2 and "--reasoning-budget" in help_text:
            # Safety cap so no thinking model can ever exhaust the entire max_tokens budget inside <think>
            srv_cmd.extend(["--reasoning-budget", "2048"])
        if use_fit:
            # 启用 --fit on 时严禁同时传 -ngl 999，否则 llama.cpp 会直接 abort 自动显存+内存分层！
            srv_cmd.extend(["--fit", "on"])
        else:
            srv_cmd.extend(["-ngl", "999"])
            if use_tiered_offload and ("-ot" in help_text or "--override-tensor" in help_text):
                srv_cmd.extend(["-ot", ".ffn_.*_exps.=CPU"])
        # Avoid slow FUSE random page-fault stalls when streaming large GGUF files from Google Drive
        if local_gguf_path and local_gguf_path.startswith("/content/drive/") and "--no-mmap" in help_text:
            srv_cmd.append("--no-mmap")

        log(f"[尝试启动] 上下文={attempt_ctx} | KV缓存={kv_type}")
        llama_log = open(llama_log_path, "w", encoding="utf-8")
        server_proc = subprocess.Popen(
            srv_cmd,
            env=env,
            stdout=llama_log,
            stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL,
            start_new_session=True,
        )

        start_ts = time.time()
        last_print = 0.0
        oom_retry = False
        while time.time() - start_ts < 3600:
            if server_proc.poll() is not None:
                llama_log.close()
                with open(llama_log_path, "r", encoding="utf-8", errors="replace") as f:
                    tail_err = "".join(f.readlines()[-25:])
                low_err = tail_err.lower()
                is_oom = (server_proc.returncode in (-9, 137)) or any(
                    k in low_err for k in ("out of memory", "oom", "failed to allocate", "cudamalloc", "alloc", "ggml_backend_cuda_buffer", "exceeds")
                )
                if is_oom and cand_idx + 1 < len(ctx_candidates):
                    log(f"⚠️ 当前显存无法承载 {attempt_ctx} 上下文，自动顺延尝试下一档 {ctx_candidates[cand_idx + 1]}...")
                    oom_retry = True
                    break
                raise RuntimeError(f"llama-server 意外退出：\n{tail_err}")
            try:
                with urllib.request.urlopen("http://127.0.0.1:18080/health", timeout=2) as resp:
                    if resp.status == 200:
                        ready = True
                        booted_ctx = attempt_ctx
                        break
            except Exception:
                pass
            if time.time() - last_print >= 12:
                last_print = time.time()
                elapsed = int(time.time() - start_ts)
                with open(llama_log_path, "r", encoding="utf-8", errors="replace") as f:
                    tail = [ln.strip() for ln in f.readlines()[-2:] if ln.strip()]
                log(f"[{elapsed}s] 模型加载中... " + (" | ".join(tail)[-120:] if tail else ""))
            time.sleep(0.35)

        if ready:
            break
        if oom_retry:
            continue

    if not ready:
        raise TimeoutError("等待模型载入显存超时")

    log(f"✅ 模型已就绪（实开上下文={booted_ctx}），正在等待本地 Colab SSH 安全端口转发...")
    payload = {
        "baseUrl": "http://127.0.0.1:18080/v1",
        "apiKey": API_KEY,
        "model": model_alias,
        "gpu": gpu_name,
        "vramGb": round(vram_gb, 1),
        "hfModel": hf_model,
        "ctxSize": booted_ctx,
    }
    log("NOVEL_STUDIO_READY::" + json.dumps(payload, ensure_ascii=False))


if __name__ == "__main__":
    main()
