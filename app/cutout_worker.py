import sys
import os
import json
from PIL import Image, ImageOps
from rembg import remove, new_session


def process_image(session, in_path, out_path):
    with Image.open(in_path) as im:
        im = ImageOps.exif_transpose(im).convert("RGBA")
        # Resize very tall images to max 1024px height for fast inference while staying sharp
        max_h = 1024
        if im.height > max_h:
            ratio = max_h / float(im.height)
            im = im.resize((max(1, int(im.width * ratio)), max_h), Image.Resampling.LANCZOS)
        out = remove(im, session=session, post_process_mask=True)

    # Tightly crop transparent margins with small breathing pad so standee fills stage cleanly
    bbox = out.getbbox()
    if bbox:
        pad = 8
        x0 = max(0, bbox[0] - pad)
        y0 = max(0, bbox[1] - pad)
        x1 = min(out.width, bbox[2] + pad)
        y1 = min(out.height, bbox[3] + pad)
        out = out.crop((x0, y0, x1, y1))

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp_out = f"{out_path}.tmp.{os.getpid()}.png"
    try:
        out.save(tmp_out, format="PNG", optimize=True)
        os.replace(tmp_out, out_path)
    finally:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except OSError:
                pass


def run_daemon(model_name):
    session = new_session(model_name)
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            if msg.get("cmd") == "ping":
                sys.stdout.write(json.dumps({"id": req_id, "ok": True}) + "\n")
                sys.stdout.flush()
                continue
            in_path = msg["in"]
            out_path = msg["out"]
            process_image(session, in_path, out_path)
            sys.stdout.write(json.dumps({"id": req_id, "ok": True}) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}) + "\n")
            sys.stdout.flush()


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--daemon":
        model_name = sys.argv[2] if len(sys.argv) >= 3 else "isnet-general-use"
        run_daemon(model_name)
        return

    if len(sys.argv) < 3:
        print("Usage: cutout_worker.py <input_path> <output_path> [model_name] | --daemon [model_name]", file=sys.stderr)
        sys.exit(2)
    in_path = sys.argv[1]
    out_path = sys.argv[2]
    model_name = sys.argv[3] if len(sys.argv) >= 4 else "isnet-general-use"

    session = new_session(model_name)
    process_image(session, in_path, out_path)
    print("OK")


if __name__ == "__main__":
    main()
