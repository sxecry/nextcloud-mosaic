#!/usr/bin/env python3
"""Resumable local Ollama (gemma3:12b) batch tagger & OCR indexer for Nextcloud Mosaic."""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import http.client
import json
import os
import re
import signal
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

PROMPT_HU = (
    "Elemezd a képet és válaszolj KIZÁRÓLAG érvényes JSON formátumban magyarul:\n"
    "- category: 'photo' (fénykép), 'screenshot' (képernyőkép) vagy 'document' (dokumentum/számla/jegyzet).\n"
    "- colors: 1-3 legdominánsabb alapszín magyarul (pl. kék, zöld, fehér, fekete, szürke, barna, sárga, narancs, piros, rózsaszín, lila, arany).\n"
    "- tags: 8-14 különálló, rövid, kisbetűs magyar címke: konkrét tárgyak, állatok, személyek, helyszín típusa, évszak/napszak/időjárás ÉS bővebb/absztrakt kategóriák, hangulat, stílus (pl. természet, nyaralás, ünnep, nyugodt, vidám, nosztalgikus, színes, sötét, fényes, téli, nyári, városi, otthonos, portré, tájkép, éjszakai). Ne fűzz össze több címkét vesszővel egy stringbe, ne ismételj!\n"
    "- description: 1-2 rövid, pontos magyar mondat arról, mi látható a képen és milyen a hangulata/fényei.\n"
    "- ocr: minden olvasható szöveg a képről szó szerint, legfeljebb 500 karakterig, ismétlés nélkül (ha nincs szöveg, üres string).\n"
    "Ne találj ki városnevet vagy nem létező szöveget."
)

PROMPT_EN = (
    "Analyze the image and reply ONLY with valid JSON in English:\n"
    "- category: 'photo', 'screenshot', or 'document'.\n"
    "- colors: 1-3 dominant base colors (e.g. blue, green, white, black, gray, brown, yellow, orange, red, pink, purple, gold).\n"
    "- tags: 8-14 distinct, short, lowercase English tags covering concrete objects, animals, people, place type, season/time/weather AND broader/abstract themes, mood, style (e.g. nature, vacation, holiday, calm, cheerful, nostalgic, colorful, dark, bright, winter, summer, urban, cozy, portrait, landscape, night). Never join multiple tags with commas in one string and never repeat.\n"
    "- description: 1-2 short, accurate English sentences describing what is visible and the mood/lighting.\n"
    "- ocr: all readable text verbatim from the image, max 500 chars, no repetition (empty string if none).\n"
    "Do not invent city names or nonexistent text."
)

SCHEMA = {
    "type": "object",
    "properties": {
        "category": {"type": "string", "enum": ["photo", "screenshot", "document"]},
        "colors": {
            "type": "array",
            "items": {"type": "string"},
            "minItems": 1,
            "maxItems": 3,
        },
        "tags": {
            "type": "array",
            "items": {"type": "string"},
            "minItems": 6,
            "maxItems": 15,
        },
        "description": {"type": "string"},
        "ocr": {"type": "string"},
    },
    "required": ["category", "colors", "tags", "description", "ocr"],
}

STOP_REQUESTED = False


def _on_signal(signum, _frame):
    global STOP_REQUESTED
    STOP_REQUESTED = True
    print(f"\n[signal {signum}] Flushing pending results and stopping cleanly...", flush=True)


RETRYABLE_HTTP_STATUSES = {429, 500, 502, 503, 504}
TRANSIENT_EXC = (urllib.error.URLError, TimeoutError, ConnectionError, OSError, http.client.HTTPException)


def _sleep_interruptible(seconds: float) -> None:
    deadline = time.monotonic() + max(0.0, seconds)
    while not STOP_REQUESTED:
        rem = deadline - time.monotonic()
        if rem <= 0:
            return
        time.sleep(min(0.5, rem))


def http_json(
    url: str,
    method: str = "GET",
    body: dict | None = None,
    headers: dict | None = None,
    timeout: int = 30,
    retries: int = 1,
) -> dict:
    hdrs = {"Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs["Content-Type"] = "application/json"
    max_attempts = max(1, retries)
    for attempt in range(1, max_attempts + 1):
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code not in RETRYABLE_HTTP_STATUSES or attempt >= max_attempts or STOP_REQUESTED:
                raise
            delay = min(30, 2 ** attempt)
            print(f"[RETRY {attempt}/{max_attempts}] {method} {url}: {exc} (waiting {delay}s)", flush=True)
            _sleep_interruptible(delay)
        except TRANSIENT_EXC as exc:
            if attempt >= max_attempts or STOP_REQUESTED:
                raise
            delay = min(30, 2 ** attempt)
            print(f"[RETRY {attempt}/{max_attempts}] {method} {url}: {exc} (waiting {delay}s)", flush=True)
            _sleep_interruptible(delay)
    raise RuntimeError(f"Unreachable retry loop for {method} {url}")


def download_bytes(url: str, timeout: int = 30, retries: int = 3) -> bytes:
    max_attempts = max(1, retries)
    for attempt in range(1, max_attempts + 1):
        req = urllib.request.Request(url, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as exc:
            if exc.code not in RETRYABLE_HTTP_STATUSES or attempt >= max_attempts or STOP_REQUESTED:
                raise
            delay = min(30, 2 ** attempt)
            print(f"[RETRY {attempt}/{max_attempts}] GET {url}: {exc} (waiting {delay}s)", flush=True)
            _sleep_interruptible(delay)
        except TRANSIENT_EXC as exc:
            if attempt >= max_attempts or STOP_REQUESTED:
                raise
            delay = min(30, 2 ** attempt)
            print(f"[RETRY {attempt}/{max_attempts}] GET {url}: {exc} (waiting {delay}s)", flush=True)
            _sleep_interruptible(delay)
    raise RuntimeError(f"Unreachable retry loop for GET {url}")


def unload_all_ollama(ollama_url: str) -> None:
    try:
        ps = http_json(f"{ollama_url}/api/ps", timeout=10)
        for m in ps.get("models") or []:
            name = m.get("name") or m.get("model")
            if not name:
                continue
            print(f"[VRAM] Unloading {name} ...", flush=True)
            try:
                http_json(
                    f"{ollama_url}/api/generate",
                    method="POST",
                    body={"model": name, "keep_alive": 0},
                    timeout=15,
                )
            except Exception:
                pass
        for _ in range(12):
            time.sleep(0.5)
            ps = http_json(f"{ollama_url}/api/ps", timeout=10)
            if not (ps.get("models") or []):
                break
    except Exception as exc:
        print(f"[VRAM] Warning during unload: {exc}", flush=True)


def get_gpu_pct(ollama_url: str, model: str) -> float:
    try:
        ps = http_json(f"{ollama_url}/api/ps", timeout=10)
        for m in ps.get("models") or []:
            if (m.get("name") or m.get("model")) == model:
                size = int(m.get("size") or 0)
                vram = int(m.get("size_vram") or 0)
                return round(100.0 * vram / size, 1) if size > 0 else 0.0
    except Exception:
        pass
    return 0.0


def fmt_eta(seconds: float) -> str:
    if seconds <= 0 or seconds > 999 * 3600:
        return "--"
    s = int(seconds)
    h, rem = divmod(s, 3600)
    m, sec = divmod(rem, 60)
    if h > 0:
        return f"{h}h{m:02d}m"
    if m > 0:
        return f"{m}m{sec:02d}s"
    return f"{sec}s"


def salvage_truncated_json(raw_text: str) -> dict | None:
    """Recover fields when model output is truncated mid-JSON (usually inside ocr)."""
    if not raw_text or not raw_text.lstrip().startswith("{"):
        return None
    cat_m = re.search(r'"category"\s*:\s*"(photo|screenshot|document)"', raw_text)
    desc_m = re.search(r'"description"\s*:\s*"((?:\\.|[^"\\])*)"', raw_text)
    colors_m = re.search(r'"colors"\s*:\s*(\[[^\]]*\])', raw_text, re.DOTALL)
    tags_m = re.search(r'"tags"\s*:\s*(\[[^\]]*\])', raw_text, re.DOTALL)
    if not (tags_m or desc_m):
        return None
    try:
        tags = json.loads(tags_m.group(1)) if tags_m else []
    except Exception:
        tags = re.findall(r'"([^"]+)"', tags_m.group(1)) if tags_m else []
    try:
        colors = json.loads(colors_m.group(1)) if colors_m else []
    except Exception:
        colors = re.findall(r'"([^"]+)"', colors_m.group(1)) if colors_m else []
    desc = ""
    if desc_m:
        try:
            desc = json.loads('"' + desc_m.group(1) + '"')
        except Exception:
            desc = desc_m.group(1)
    ocr = ""
    ocr_m = re.search(r'"ocr"\s*:\s*"((?:\\.|[^"\\])*)', raw_text, re.DOTALL)
    if ocr_m:
        frag = ocr_m.group(1)[:500]
        if "\\" in frag[-2:]:
            frag = frag.rsplit("\\", 1)[0]
        ocr = frag.replace("\\n", "\n").replace('\\"', '"').strip()
        if " " in ocr:
            ocr = ocr.rsplit(" ", 1)[0].strip()
    return {
        "category": cat_m.group(1) if cat_m else "photo",
        "colors": colors if isinstance(colors, list) else [],
        "tags": tags if isinstance(tags, list) else [],
        "description": desc,
        "ocr": ocr,
    }


def analyze_image(ollama_url: str, model: str, prompt: str, img_bytes: bytes) -> dict:
    b64 = base64.b64encode(img_bytes).decode("ascii")
    attempts = [
        {"temperature": 0.1, "num_ctx": 4096, "num_predict": 1024, "repeat_penalty": 1.15},
        {"temperature": 0.25, "num_ctx": 4096, "num_predict": 1024, "repeat_penalty": 1.2},
    ]
    last_content = ""
    last_err: Exception | None = None
    for opts in attempts:
        payload = {
            "model": model,
            "messages": [{"role": "user", "content": prompt, "images": [b64]}],
            "format": SCHEMA,
            "stream": False,
            "options": opts,
        }
        raw = http_json(f"{ollama_url}/api/chat", method="POST", body=payload, timeout=120)
        last_content = (raw.get("message") or {}).get("content", "")
        try:
            parsed = json.loads(last_content)
            if isinstance(parsed, dict):
                return parsed
            last_err = ValueError("Non-object JSON from model")
        except json.JSONDecodeError as exc:
            last_err = exc

    salvaged = salvage_truncated_json(last_content)
    if salvaged is not None:
        return salvaged
    raise last_err if last_err is not None else ValueError("Invalid JSON from model")


def flush_results(nc_url: str, token: str, model: str, pending_save: list[dict], sync_system_tags: bool) -> int:
    if not pending_save:
        return 0
    resp = http_json(
        f"{nc_url}/apps/mosaic/api/ai/save",
        method="POST",
        headers={"X-Mosaic-AI-Token": token},
        body={
            "model": model,
            "syncSystemTags": sync_system_tags,
            "items": pending_save,
        },
        timeout=30,
        retries=6,
    )
    saved = int(resp.get("saved") or 0)
    pending_save.clear()
    return saved


def main() -> int:
    parser = argparse.ArgumentParser(description="Local Ollama AI tagger & OCR indexer for Nextcloud Mosaic")
    parser.add_argument("--nc-url", default=os.environ.get("MOSAIC_NC_URL", ""), help="Nextcloud base URL")
    parser.add_argument("--token", default=os.environ.get("MOSAIC_AI_TOKEN", ""), help="mosaic.ai_token secret")
    parser.add_argument("--user", default=os.environ.get("MOSAIC_USER", ""), help="Nextcloud username")
    parser.add_argument("--ollama-url", default=os.environ.get("MOSAIC_OLLAMA_URL", "http://127.0.0.1:11434"))
    parser.add_argument("--model", default=os.environ.get("MOSAIC_MODEL", "gemma3:12b"))
    parser.add_argument("--lang", choices=["hu", "en"], default="hu")
    parser.add_argument("--batch-size", type=int, default=5)
    parser.add_argument("--prefetch", type=int, default=3)
    parser.add_argument("--limit", type=int, default=0, help="Max images to index (0 = all)")
    parser.add_argument("--no-system-tags", action="store_true")
    parser.add_argument("--keep-loaded", action="store_true")
    parser.add_argument("--allow-cpu", action="store_true")
    args = parser.parse_args()

    nc_url = args.nc_url.rstrip("/")
    ollama_url = args.ollama_url.rstrip("/")
    if not nc_url or not args.token or not args.user:
        print("Error: --nc-url, --token, and --user are required (or set MOSAIC_NC_URL, MOSAIC_AI_TOKEN, MOSAIC_USER).", file=sys.stderr)
        return 2

    signal.signal(signal.SIGINT, _on_signal)
    signal.signal(signal.SIGTERM, _on_signal)

    prompt = PROMPT_HU if args.lang == "hu" else PROMPT_EN
    sync_tags = not args.no_system_tags
    auth_hdr = {"X-Mosaic-AI-Token": args.token}

    unload_all_ollama(ollama_url)

    seen_ids: set[int] = set()
    pending_save: list[dict] = []
    processed = 0
    saved_total = 0
    failed = 0
    gpu_checked = False
    pending_failures = 0
    t_start = time.monotonic()
    warm_times: list[float] = []

    try:
        while not STOP_REQUESTED:
            if args.limit > 0 and processed >= args.limit:
                break

            fetch_n = 50 if args.limit == 0 else min(50, max(1, args.limit - processed))
            qs = urllib.parse.urlencode({"user": args.user, "limit": fetch_n})
            try:
                data = http_json(
                    f"{nc_url}/apps/mosaic/api/ai/pending?{qs}",
                    headers=auth_hdr,
                    timeout=30,
                    retries=6,
                )
                pending_failures = 0
            except Exception as exc:
                if STOP_REQUESTED:
                    break
                pending_failures += 1
                if pending_failures >= 5:
                    raise
                print(f"[WARN] /api/ai/pending failed ({pending_failures}/5): {exc}; sleeping 30s...", flush=True)
                _sleep_interruptible(30)
                continue
            stats = data.get("stats") or {}
            total_imgs = int(stats.get("total") or 0)
            already_idx = int(stats.get("indexed") or 0)
            batch = [it for it in (data.get("items") or []) if int(it["id"]) not in seen_ids]

            if not batch:
                if processed == 0:
                    print(f"All caught up! ({already_idx}/{total_imgs} indexed)")
                break

            with ThreadPoolExecutor(max_workers=max(1, args.prefetch)) as pool:
                futures = [
                    (it, pool.submit(download_bytes, f"{nc_url}{it['imageUrl']}"))
                    for it in batch
                ]

                for it, fut in futures:
                    if STOP_REQUESTED:
                        break
                    if args.limit > 0 and processed >= args.limit:
                        break
                    fid = int(it["id"])
                    seen_ids.add(fid)

                    try:
                        img_bytes = fut.result(timeout=45)
                    except Exception as exc:
                        failed += 1
                        print(f"  [SKIP] id={fid} {it['name']}: download error: {exc}", flush=True)
                        continue

                    t0 = time.monotonic()
                    try:
                        parsed = analyze_image(ollama_url, args.model, prompt, img_bytes)
                    except Exception as exc:
                        failed += 1
                        print(f"  [SKIP] id={fid} {it['name']}: inference error: {exc}", flush=True)
                        continue
                    dt = time.monotonic() - t0

                    if not gpu_checked:
                        gpu_pct = get_gpu_pct(ollama_url, args.model)
                        print(f"[VRAM] {args.model} loaded on {gpu_pct}% GPU", flush=True)
                        gpu_checked = True
                        if gpu_pct < 99.0 and not args.allow_cpu:
                            print(f"Aborting: {args.model} spilled to CPU ({gpu_pct}% GPU). Pass --allow-cpu to override.", file=sys.stderr)
                            return 3
                    else:
                        warm_times.append(dt)
                        if len(warm_times) > 50:
                            warm_times.pop(0)

                    raw_tags = parsed.get("tags") if isinstance(parsed.get("tags"), list) else []
                    raw_colors = parsed.get("colors") if isinstance(parsed.get("colors"), list) else []
                    merged_tags: list[str] = []
                    seen_t: set[str] = set()
                    for src in (raw_tags, raw_colors):
                        for item_t in src:
                            t = str(item_t).strip().lower()
                            if t and t not in seen_t:
                                seen_t.add(t)
                                merged_tags.append(t)
                    cat = str(parsed.get("category") or "photo")
                    desc = str(parsed.get("description") or "")
                    ocr = str(parsed.get("ocr") or "")

                    pending_save.append(
                        {
                            "id": fid,
                            "mtime": int(it["mtime"]),
                            "category": cat,
                            "tags": merged_tags,
                            "description": desc,
                            "ocr": ocr,
                        }
                    )
                    processed += 1

                    avg = (sum(warm_times) / len(warm_times)) if warm_times else dt
                    rem = max(0, total_imgs - (already_idx + len(pending_save)))
                    if args.limit > 0:
                        rem = min(rem, max(0, args.limit - processed))
                    eta = fmt_eta(rem * avg)
                    color_preview = ", ".join(str(c).strip().lower() for c in raw_colors[:3])
                    tag_preview = ", ".join(str(t).strip().lower() for t in raw_tags[:5])
                    print(
                        f"[{already_idx + len(pending_save)}/{total_imgs}] {dt:.2f}s | ETA {eta} | {cat} | {it['name']} | [{color_preview}] {tag_preview}",
                        flush=True,
                    )

                    if len(pending_save) >= max(1, args.batch_size):
                        saved = flush_results(nc_url, args.token, args.model, pending_save, sync_tags)
                        saved_total += saved
                        already_idx += saved

        if pending_save:
            saved_total += flush_results(nc_url, args.token, args.model, pending_save, sync_tags)
    finally:
        if not args.keep_loaded:
            unload_all_ollama(ollama_url)

    elapsed = time.monotonic() - t_start
    print(f"\nDone: saved={saved_total}, failed={failed}, elapsed={elapsed:.1f}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
