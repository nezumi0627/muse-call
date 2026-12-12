"""STT/TTS worker for Muse Call, run as a subprocess (JSON lines).

Runs under the tts-fast-test super_try venv, which already carries
sherpa-onnx and supertonic, so neither dependency enters the bot
process. Protocol: one JSON object per stdin line, one per stdout
line. Ops: ping, stt (16 kHz mono s16le -> text), tts (text ->
48 kHz stereo s16le PCM for discord.PCMAudio).

Models are loaded lazily on first use of each op and kept resident.
Audio is processed in memory only; nothing is written to disk.
"""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from pathlib import Path

_recognizer = None
_tts = None
_styles: dict = {}


def _model_dir() -> Path:
    raw = os.getenv("NEZUBOT_VOICE_STT_MODEL", "")
    if raw:
        return Path(raw)
    return (
        Path.home()
        / "workspace/voice-call-models"
        / "sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01"
    )


def _get_recognizer():
    global _recognizer
    if _recognizer is None:
        import sherpa_onnx

        base = _model_dir()
        _recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
            encoder=str(base / "encoder-epoch-99-avg-1.int8.onnx"),
            decoder=str(base / "decoder-epoch-99-avg-1.int8.onnx"),
            joiner=str(base / "joiner-epoch-99-avg-1.int8.onnx"),
            tokens=str(base / "tokens.txt"),
            num_threads=2,
            modeling_unit="cjkchar",
        )
    return _recognizer


def _get_tts():
    global _tts
    if _tts is None:
        from supertonic import TTS

        # threads=2 measured ~2.2x faster than the ORT default on
        # this shared-CPU VM (see tts-fast-test/local_podcast.py).
        _tts = TTS(auto_download=False, intra_op_num_threads=2, inter_op_num_threads=1)
    return _tts


def handle_stt(request: dict) -> dict:
    import numpy as np

    started = time.perf_counter()
    pcm = base64.b64decode(request["pcm_b64"])
    samples = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    recognizer = _get_recognizer()
    stream = recognizer.create_stream()
    stream.accept_waveform(int(request.get("sample_rate", 16000)), samples)
    recognizer.decode_stream(stream)
    return {
        "ok": True,
        "text": stream.result.text.strip(),
        "ms": (time.perf_counter() - started) * 1000,
    }


def handle_tts(request: dict) -> dict:
    import numpy as np

    started = time.perf_counter()
    tts = _get_tts()
    voice = request.get("voice", "F1")
    if voice not in _styles:
        _styles[voice] = tts.get_voice_style(voice_name=voice)
    wav, _dur = tts.synthesize(
        request["text"],
        voice_style=_styles[voice],
        lang="ja",
        total_steps=int(request.get("steps", 5)),
    )
    mono = np.asarray(wav, dtype=np.float32).reshape(-1)
    # Supertonic renders 44.1 kHz mono; Discord wants 48 kHz stereo s16le.
    target_len = int(len(mono) * 48000 / 44100)
    resampled = np.interp(
        np.linspace(0, len(mono) - 1, target_len), np.arange(len(mono)), mono
    )
    stereo = np.repeat(resampled[:, None], 2, axis=1)
    pcm = (np.clip(stereo, -1.0, 1.0) * 32767).astype(np.int16).tobytes()
    return {
        "ok": True,
        "pcm48_b64": base64.b64encode(pcm).decode(),
        "audio_ms": target_len / 48.0,
        "ms": (time.perf_counter() - started) * 1000,
    }


def main() -> None:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
            op = request.get("op")
            if op == "ping":
                result = {"ok": True, "ms": 0.0}
            elif op == "stt":
                result = handle_stt(request)
            elif op == "tts":
                result = handle_tts(request)
            else:
                result = {"ok": False, "error": f"unknown op: {op}"}
        except Exception as exc:  # keep the worker alive per-request
            result = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
