#!/usr/bin/env python3
"""Muse Call latency/quality benchmark.

Measures end-to-first-audio breakdown across patterns:
  utterance length: short (1 word) / medium (1-2 sentences) / long (3+ sentences)
  reply length: short / long
  load: low / high (2 busy CPU loops)
  warm/cold, local vs tunnel
  VAD silence: 200/400/600ms trailing-silence STT accuracy (truncation check)
  TTS steps: 3/4/5 and chunk-split first-chunk latency

Usage:
  python3 bench.py [--host 127.0.0.1] [--public] [--load high] [--runs 3]
Prints JSON to stdout. Token is read from token.txt, never printed.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import json
import math
import os
import statistics
import subprocess
import sys
import time
import wave
from pathlib import Path

import urllib.request

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from test_client import WSClient, load_wav_pcm, stream_pcm, collect_until  # noqa: E402

WAVDIR = Path.home() / "workspace/voice-call-models" / \
    "sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01" / "test_wavs"
TOKEN = (HERE / "token.txt").read_text().strip()
PUBLIC = os.environ.get("MUSE_CALL_PUBLIC_URL", "https://<tunnel-host>-8787.<region>.devtunnels.ms")

EXPECTED = {
    "2.wav": "はやくおじいさんにあのおとこのはなしをきかせたかったのです",
    "3.wav": "ヤンバルクイナとの出会いは18歳の時だった",
    "5.wav": "持ち主とはぐれた傘が風で舞い看板もなぎ倒されてしまったようです",
}


def norm(s: str) -> str:
    import re
    s = re.sub(r"[、。！？\s]", "", s)
    s = s.translate(str.maketrans("１２３４５６７８９０", "1234567890"))
    return s


def http(path, host, method="GET", body=None, headers=None, timeout=120):
    url = host.rstrip("/") + path
    req = urllib.request.Request(url, method=method, data=body, headers=headers or {})
    t0 = time.perf_counter()
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = r.read()
            return r.status, dict(r.headers), data, (time.perf_counter() - t0) * 1000
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read(), (time.perf_counter() - t0) * 1000


def auth_headers():
    return {"Authorization": f"Bearer {TOKEN}"}


def stt_http(pcm: bytes, host: str):
    return http("/stt", host, "POST", pcm,
                {**auth_headers(), "Content-Type": "application/octet-stream"})


def tts_http(text: str, host: str, steps: int = 5):
    return http("/tts", host, "POST",
                json.dumps({"text": text, "steps": steps}).encode(),
                {**auth_headers(), "Content-Type": "application/json"})


def last_voiced_ms(pcm: bytes) -> int:
    """Last 20ms frame whose RMS exceeds 400 (same scale as VAD)."""
    import array
    last = 0
    for i in range(0, len(pcm) - 640 + 1, 640):
        samples = array.array("h")
        samples.frombytes(pcm[i:i + 640])
        rms = math.sqrt(sum(s * s for s in samples) / len(samples))
        if rms >= 400:
            last = (i + 640) * 1000 // 32000
    return last


def slice_pcm(pcm: bytes, start_ms: int, end_ms: int) -> bytes:
    return pcm[start_ms * 32:end_ms * 32]


async def ws_stt_realtime(client, pcm: bytes, silence_ms: int):
    """Stream at realtime (100ms chunks), then silence; return ms from
    last audio byte to transcript, plus worker ms and text."""
    step = 16000 * 2 * 100 // 1000
    for off in range(0, len(pcm), step):
        await client.send_frame(0x2, pcm[off:off + step])
        await asyncio.sleep(0.1)
    lv = last_voiced_ms(pcm)
    t0 = time.perf_counter()
    # NOTE: t0 is captured after the audio was already streamed; the
    # last-voiced instant is estimated from stream timing below.
    silence = b"\x00\x00" * (16000 * silence_ms // 1000)
    for off in range(0, len(silence), step):
        await client.send_frame(0x2, silence[off:off + step])
        await asyncio.sleep(0.1)
    # last voiced frame was lv ms into the utterance, streamed realtime
    # starting at (t_last_audio_start); approximate from audio duration.
    t_stream_start = time.perf_counter() - len(pcm) / 32000.0 - silence_ms / 1000.0
    t_last_voiced = t_stream_start + lv / 1000.0
    segments = []
    deadline = time.perf_counter() + 4
    while time.perf_counter() < deadline:
        try:
            msg, t = await client.next_json(timeout=1.0)
        except Exception:
            continue
        if isinstance(msg, tuple):
            continue
        if msg.get("type") == "transcript":
            segments.append({"text": msg["text"], "worker_ms": msg["ms"],
                             "audio_ms": msg["audio_ms"],
                             "arrival_ms_after_last_voiced":
                                 round((t - t_last_voiced) * 1000, 1)})
            deadline = time.perf_counter() + 1.5
    if not segments:
        return {"text": "", "worker_ms": None, "audio_ms": None,
                "segments": [], "last_audio_to_transcript_ms": None}
    last = segments[-1]
    return {"text": " / ".join(s["text"] for s in segments),
            "worker_ms": last["worker_ms"], "audio_ms": last["audio_ms"],
            "segments": segments,
            "last_audio_to_transcript_ms": last["arrival_ms_after_last_voiced"]}


async def run_ws_bench(host: str, port: int, runs: int, patterns: dict):
    import asyncio
    client = await WSClient.connect(host, port)
    await client.send_json({"type": "auth", "token": TOKEN})
    msg, _ = await client.next_json(10)
    assert msg["type"] == "auth_ok", msg
    msg, _ = await client.next_json(180)
    assert msg["type"] == "ready", msg
    out = {}
    for name, pcm in patterns.items():
        vals = []
        for i in range(runs):
            print(f"ws {name} run {i+1}/{runs} pcm={len(pcm)}B", file=sys.stderr, flush=True)
            vals.append(await ws_stt_realtime(client, pcm, 1000))
        out[name] = vals
    client.close()
    return out


def make_short_pcm(host: str) -> bytes:
    """Generate 'もしもし' via TTS, convert 48k stereo WAV -> 16k mono PCM."""
    status, headers, wav, _ = tts_http("もしもし。", host)
    assert status == 200, status
    with wave.open(__import__("io").BytesIO(wav)) as w:
        frames = w.readframes(w.getnframes())
        rate = w.getframerate()
        nch = w.getnchannels()
    import array
    a = array.array("h")
    a.frombytes(frames)
    mono = a[0::nch]  # first channel only
    # resample rate -> 16k by decimation
    down = mono[:: rate // 16000]
    return down.tobytes()


def main():
    import asyncio
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--public", action="store_true")
    ap.add_argument("--load", choices=["low", "high"], default="low")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--only", default="")
    args = ap.parse_args()

    host = PUBLIC if args.public else f"http://{args.host}:{args.port}"
    results: dict = {"host": host, "load": args.load,
                     "load_avg": os.getloadavg(), "runs": args.runs}

    hogs = []
    if args.load == "high":
        for _ in range(2):
            hogs.append(subprocess.Popen(
                [sys.executable, "-c", "while True: pass"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL))
        time.sleep(1)

    try:
        # healthz
        st, _, body, rtt = http("/healthz", host, timeout=30)
        results["healthz"] = {"status": st, "rtt_ms": round(rtt, 1),
                              "body": json.loads(body)}

        # --- short utterance PCM (via TTS) ---
        short_pcm = make_short_pcm(host)
        wav2 = load_wav_pcm(WAVDIR / "2.wav")
        wav3 = load_wav_pcm(WAVDIR / "3.wav")
        wav5 = load_wav_pcm(WAVDIR / "5.wav")
        # medium: wav3 trimmed to speech + trailing silence handled by VAD sim
        # long: wav5 (13.9s, 1 sentence but long) + wav2+wav3 concatenated
        long_pcm = wav2 + b"\x00\x00" * 16000 + wav3
        patterns = {"short_moshimoshi": short_pcm,
                    "medium_wav3": wav3, "long_wav2_wav3": long_pcm}

        if not args.only or "ws" in args.only:
            results["ws_stt_realtime"] = asyncio.run(
                run_ws_bench(args.host, args.port, args.runs, patterns))

        if not args.only or "stt" in args.only:
            # VAD silence truncation check: STT on utterance cut at
            # last-voiced + trailing silence of 200/400/600ms.
            trunc = {}
            for name, pcm, exp in [("medium_wav3", wav3, EXPECTED["3.wav"]),
                                   ("long_wav5", wav5, EXPECTED["5.wav"])]:
                lv = last_voiced_ms(pcm)
                trunc[name] = {"last_voiced_ms": lv, "expected": exp}
                for trail in (200, 400, 600):
                    vals = []
                    for _ in range(args.runs):
                        cut = slice_pcm(pcm, 0, lv + trail)
                        st, _, body, rt = stt_http(cut, host)
                        d = json.loads(body)
                        vals.append({"text": d.get("text", ""), "worker_ms": d.get("ms"),
                                     "roundtrip_ms": round(rt, 1),
                                     "match": norm(d.get("text", "")) == norm(exp)})
                    trunc[name][f"trail_{trail}ms"] = vals
            results["stt_truncation"] = trunc

        if not args.only or "tts" in args.only:
            texts = {
                "reply_short": "はい、聞こえてるよ。",
                "reply_medium": "こんにちは、ねずみ。今日はいい天気ですね。",
                "reply_long": "うん、わかったよ。Vylineの送信まわりは直ったはずだから、実機で送ってみて。もしまた遅れたら、診断ログのスクショを送ってね。",
            }
            tts = {}
            for name, text in texts.items():
                tts[name] = {"text": text, "chars": len(text)}
                for steps in (3, 4, 5):
                    vals = []
                    for _ in range(args.runs):
                        st, headers, body, rt = tts_http(text, host, steps)
                        vals.append({"status": st,
                                     "synth_ms": float(headers.get("X-Synth-Ms", -1)),
                                     "audio_ms": float(headers.get("X-Audio-Ms", -1)),
                                     "roundtrip_ms": round(rt, 1),
                                     "bytes": len(body)})
                    tts[name][f"steps_{steps}"] = vals
            results["tts"] = tts

            # chunk split: first-chunk latency for the long reply split at 、。
            from server import split_sentences  # reuse server splitter
            chunks = []
            for sent in split_sentences(texts["reply_long"]):
                # further split at 、 if a sentence is long
                parts = sent.split("、")
                buf = ""
                for i, p in enumerate(parts):
                    buf += p + ("、" if i < len(parts) - 1 else "")
                    if len(buf) >= 12:
                        chunks.append(buf)
                        buf = ""
                if buf:
                    chunks.append(buf)
            results["tts_chunks_long"] = {"chunks": chunks}
            vals = []
            for _ in range(args.runs):
                st, headers, body, rt = tts_http(chunks[0], host, 5)
                vals.append({"first_chunk": chunks[0], "chars": len(chunks[0]),
                             "synth_ms": float(headers.get("X-Synth-Ms", -1)),
                             "roundtrip_ms": round(rt, 1)})
            results["tts_chunks_long"]["first_chunk_steps5"] = vals
            vals = []
            for _ in range(args.runs):
                st, headers, body, rt = tts_http(chunks[0], host, 3)
                vals.append({"synth_ms": float(headers.get("X-Synth-Ms", -1)),
                             "roundtrip_ms": round(rt, 1)})
            results["tts_chunks_long"]["first_chunk_steps3"] = vals
    finally:
        for p in hogs:
            p.kill()

    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
