#!/usr/bin/env python3
"""Muse Call voice server: HTTP + WebSocket front-end for the STT/TTS worker.

Stdlib only (no websockets dependency): the shared super_try venv is
also used by the production bot's voice worker, so nothing is added
to it. This process stays tiny; all model work happens in the
voice_worker.py subprocess running under that venv.

HTTP API (main line; the Space front-end reaches us via fetch) and the
WebSocket API share one port: a request with `Upgrade: websocket`
becomes a WS connection, anything else is plain HTTP.

  GET  /healthz  -> {"ok":true,"ready":bool,"worker":"warm|cold|down"}
                    (no auth; with a valid Bearer token it also kicks
                    off model warmup in the background)
  POST /stt      -> body = PCM 16 kHz mono s16le (<=30 s), Bearer auth
                    -> {"ok":true,"text":...,"ms":...,"audio_ms":...}
  POST /tts      -> JSON {"text":...,"steps":?}, Bearer auth
                    -> WAV 48 kHz mono s16le, X-Synth-Ms header
  OPTIONS *      -> CORS preflight; every response carries CORS headers

WS pipeline: browser PCM (16 kHz mono s16le, binary frames) -> energy
VAD -> worker STT -> {"type":"transcript"}; {"type":"tts", text} ->
sentence split -> worker TTS (Supertonic F1) -> 48 kHz mono s16le
binary frames, each preceded by a JSON header.

WS and HTTP share the one worker through a lock, so model work is
fully serialized and never competes with itself for CPU.

Audio is processed in memory only and never written to disk. The
auth token and transcript/TTS text are never logged.
"""

from __future__ import annotations

import argparse
import array
import asyncio
import base64
import hashlib
import hmac
import json
import math
import os
import re
import struct
import sys
import time
import wave
from io import BytesIO
from collections import deque
from pathlib import Path

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

# --- tunables (env-overridable where noted) -------------------------------
SAMPLE_RATE_IN = 16000
FRAME_MS = 20
FRAME_BYTES = SAMPLE_RATE_IN * 2 * FRAME_MS // 1000  # 640
SILENCE_END_MS = int(os.getenv("MUSE_CALL_VAD_SILENCE_MS", "700"))
MIN_SPEECH_MS = int(os.getenv("MUSE_CALL_VAD_MIN_SPEECH_MS", "300"))
MAX_UTTERANCE_MS = int(os.getenv("MUSE_CALL_VAD_MAX_MS", "30000"))
PREROLL_MS = 300
VAD_MIN_RMS = float(os.getenv("MUSE_CALL_VAD_MIN_RMS", "400"))
MAX_BINARY_MSG = 256 * 1024
MAX_TEXT_MSG = 16 * 1024
MAX_TTS_CHARS = 1000
AUDIO_RATE_BPS = 256 * 1024      # 8x realtime headroom for catch-up bursts
AUDIO_BURST_BYTES = 1024 * 1024
CTRL_RATE = 20.0                 # control messages / sec
CTRL_BURST = 40.0
AUTH_TIMEOUT_S = 5.0
AUTH_FAIL_LIMIT = 5              # per IP per minute
TTS_VOICE = os.getenv("MUSE_CALL_TTS_VOICE", "F1")
TTS_STEPS = int(os.getenv("MUSE_CALL_TTS_STEPS", "5"))
# HTTP API limits
MAX_STT_BYTES = SAMPLE_RATE_IN * 2 * 30        # 30 s = 960,000 bytes
MIN_STT_MS = 100                               # shorter -> empty text
MAX_TTS_BODY = 16 * 1024                       # JSON envelope for 1000 chars
HTTP_RATE = 2.0                                # /stt+/tts requests / sec / IP
HTTP_BURST = 10.0
HEALTH_RATE = 10.0                             # /healthz polls / sec / IP
HEALTH_BURST = 20.0
MAX_HTTP_INFLIGHT = 4                          # running + queued model ops
HTTP_BODY_TIMEOUT_S = 30.0

CORS_HEADERS = (
    "Access-Control-Allow-Origin: *\r\n"
    "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
    "Access-Control-Allow-Headers: authorization, content-type\r\n"
    "Access-Control-Expose-Headers: X-Synth-Ms, X-Audio-Ms\r\n"
)


def log(msg: str) -> None:
    print(f"{time.strftime('%H:%M:%S')} {msg}", flush=True)


# --- token bucket ----------------------------------------------------------
class TokenBucket:
    def __init__(self, rate: float, burst: float):
        self.rate, self.burst = rate, burst
        self.tokens = burst
        self.updated = time.monotonic()

    def take(self, n: float) -> bool:
        now = time.monotonic()
        self.tokens = min(self.burst, self.tokens + (now - self.updated) * self.rate)
        self.updated = now
        if self.tokens >= n:
            self.tokens -= n
            return True
        return False


# --- voice worker subprocess ------------------------------------------------
class WorkerError(Exception):
    pass


class Worker:
    """Manages voice_worker.py (JSON lines). Requests are FIFO; the
    worker is sequential, so responses dispatch to futures in order.
    A cancelled caller (TTS interrupt) just abandons its future; the
    reader still consumes the response line, keeping the pipe in sync.
    """

    def __init__(self, python: str, script: str):
        self.python, self.script = python, script
        self.proc: asyncio.subprocess.Process | None = None
        self.pending: deque[asyncio.Future] = deque()
        self.reader_task: asyncio.Task | None = None
        self.generation = 0
        self.warmed_generation = -1
        # Serializes every model op (warmup, STT, TTS, health ping)
        # across WS and HTTP callers: one worker, no CPU self-competition.
        self.op_lock = asyncio.Lock()
        self.warmup_stats: dict = {}

    @property
    def ready(self) -> bool:
        return self.proc is not None and self.proc.returncode is None \
            and self.warmed_generation == self.generation

    @property
    def state(self) -> str:
        if self.proc is None or self.proc.returncode is not None:
            return "down"
        return "warm" if self.ready else "cold"

    async def _start(self) -> None:
        if self.proc is not None and self.proc.returncode is None:
            return
        self.proc = await asyncio.create_subprocess_exec(
            self.python, self.script,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=64 * 1024 * 1024,  # TTS base64 lines can be several MB
        )
        self.generation += 1
        self.pending.clear()
        self.reader_task = asyncio.create_task(self._reader(self.proc))
        asyncio.create_task(self._stderr_drain(self.proc))
        log(f"worker started pid={self.proc.pid} gen={self.generation}")

    async def _stderr_drain(self, proc) -> None:
        try:
            async for line in proc.stderr:
                log(f"worker: {line.decode(errors='replace').rstrip()}")
        except Exception:
            pass

    async def _reader(self, proc) -> None:
        try:
            while True:
                line = await proc.stdout.readline()
                if not line:
                    break
                if not self.pending:
                    log("worker: unsolicited response dropped")
                    continue
                fut = self.pending.popleft()
                if fut.done():
                    continue
                try:
                    fut.set_result(json.loads(line))
                except Exception as exc:
                    fut.set_exception(WorkerError(f"bad worker json: {exc}"))
        except Exception as exc:
            log(f"worker reader ended: {exc}")
        # EOF / death: fail everything outstanding
        while self.pending:
            fut = self.pending.popleft()
            if not fut.done():
                fut.set_exception(WorkerError("worker exited"))
        if self.proc is proc:
            log(f"worker exited rc={proc.returncode}")

    async def _kill(self) -> None:
        if self.proc is not None and self.proc.returncode is None:
            try:
                self.proc.kill()
            except ProcessLookupError:
                pass
        self.proc = None

    async def _request_raw(self, payload: dict, timeout: float) -> dict:
        await self._start()
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        self.pending.append(fut)
        try:
            self.proc.stdin.write((json.dumps(payload) + "\n").encode())
            await self.proc.stdin.drain()
        except Exception as exc:
            raise WorkerError(f"worker write failed: {exc}") from exc
        try:
            result = await asyncio.wait_for(asyncio.shield(fut), timeout)
        except asyncio.TimeoutError:
            # Pipe state is now unknowable; restart the worker. The
            # abandoned future will be failed by the reader on EOF;
            # consume that exception so it isn't logged as unretrieved.
            fut.add_done_callback(
                lambda f: None if f.cancelled() else f.exception())
            log(f"worker timeout op={payload.get('op')} after {timeout}s; restarting")
            await self._kill()
            raise WorkerError("worker timeout")
        if not result.get("ok"):
            raise WorkerError(result.get("error", "worker error"))
        return result

    async def warmup(self) -> dict:
        """Load both models (first use) and measure it. Idempotent per
        worker generation."""
        async with self.op_lock:
            return await self._warmup_inner()

    async def _warmup_inner(self) -> dict:
        # Caller must hold op_lock.
        await self._start()
        if self.warmed_generation == self.generation:
            return self.warmup_stats
        stats = {}
        t0 = time.perf_counter()
        await self._request_raw({"op": "ping"}, 10)
        stats["ping_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        silence = base64.b64encode(b"\x00\x00" * 8000).decode()  # 0.5 s
        t0 = time.perf_counter()
        await self._request_raw(
            {"op": "stt", "pcm_b64": silence, "sample_rate": SAMPLE_RATE_IN}, 120)
        stats["stt_load_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        t0 = time.perf_counter()
        await self._request_raw(
            {"op": "tts", "text": "はい。", "voice": TTS_VOICE,
             "steps": TTS_STEPS}, 180)
        stats["tts_load_ms"] = round((time.perf_counter() - t0) * 1000, 1)
        self.warmed_generation = self.generation
        self.warmup_stats = stats
        log(f"worker warm {stats}")
        return stats

    async def request(self, payload: dict, timeout: float) -> dict:
        async with self.op_lock:
            # After a crash/restart the models are cold again; re-warm
            # before serving so latency stays predictable.
            await self._start()
            if self.warmed_generation != self.generation:
                await self._warmup_inner()
            try:
                return await self._request_raw(payload, timeout)
            except WorkerError:
                # One retry on a fresh worker (covers death between ops).
                await self._kill()
                await self._warmup_inner()
                return await self._request_raw(payload, timeout)

    async def ping_if_idle(self) -> None:
        """Health ping that never queues behind (or jumps ahead of) a
        real model op."""
        if self.proc is None or self.proc.returncode is not None \
                or self.pending or self.op_lock.locked():
            return
        async with self.op_lock:
            if self.proc is not None and self.proc.returncode is None:
                await self._request_raw({"op": "ping"}, 5)


# --- VAD ---------------------------------------------------------------------
class Vad:
    """Energy VAD over 20 ms frames with an adaptive noise floor."""

    def __init__(self):
        self.buf = bytearray()
        self.preroll: deque[bytes] = deque(maxlen=PREROLL_MS // FRAME_MS)
        self.speaking = False
        self.utterance = bytearray()
        self.voiced_ms = 0
        self.silence_ms = 0
        self.noise_floor = 0.0

    def _is_voiced(self, frame: bytes) -> bool:
        samples = array.array("h")
        samples.frombytes(frame)
        rms = math.sqrt(sum(s * s for s in samples) / len(samples))
        threshold = max(VAD_MIN_RMS, self.noise_floor * 3.0)
        voiced = rms >= threshold
        if not voiced and not self.speaking:
            # Track the floor only while idle so speech doesn't raise it.
            self.noise_floor = rms if self.noise_floor == 0 else \
                0.95 * self.noise_floor + 0.05 * rms
        return voiced

    def feed(self, data: bytes):
        """Yield events: ('start', None) | ('utterance', pcm) |
        ('discarded', voiced_ms)."""
        self.buf += data
        while len(self.buf) >= FRAME_BYTES:
            frame = bytes(self.buf[:FRAME_BYTES])
            del self.buf[:FRAME_BYTES]
            voiced = self._is_voiced(frame)
            if not self.speaking:
                self.preroll.append(frame)
                if voiced:
                    self.speaking = True
                    self.utterance = bytearray(b"".join(self.preroll))
                    self.voiced_ms = FRAME_MS
                    self.silence_ms = 0
                    yield ("start", None)
                continue
            self.utterance += frame
            if voiced:
                self.voiced_ms += FRAME_MS
                self.silence_ms = 0
            else:
                self.silence_ms += FRAME_MS
            total_ms = len(self.utterance) * 1000 // (SAMPLE_RATE_IN * 2)
            if self.silence_ms >= SILENCE_END_MS or total_ms >= MAX_UTTERANCE_MS:
                # Trim trailing silence to ~200 ms to speed up STT.
                trim = max(0, self.silence_ms - 200) * SAMPLE_RATE_IN * 2 // 1000
                pcm = bytes(self.utterance[:len(self.utterance) - trim]) if trim \
                    else bytes(self.utterance)
                voiced_ms = self.voiced_ms
                self.speaking = False
                self.utterance = bytearray()
                self.preroll.clear()
                if voiced_ms < MIN_SPEECH_MS:
                    yield ("discarded", voiced_ms)
                else:
                    yield ("utterance", pcm)


# --- sentence splitting -------------------------------------------------------
_SENT_RE = re.compile(r"[^。！？!?\n]+[。！？!?]*")


def split_sentences(text: str) -> list[str]:
    parts = [p.strip() for p in _SENT_RE.findall(text) if p.strip()]
    merged: list[str] = []
    for p in parts:
        if merged and len(merged[-1]) < 8:
            merged[-1] += p
        else:
            merged.append(p)
    out: list[str] = []
    for p in merged:  # hard-cap very long sentences at 、 boundaries
        while len(p) > 200:
            cut = p.rfind("、", 0, 200)
            cut = cut + 1 if cut > 50 else 200
            out.append(p[:cut])
            p = p[cut:]
        if p:
            out.append(p)
    return out


def split_chunks(text: str, min_chars: int = 10, max_chars: int = 45) -> list[str]:
    """Split reply text into short speakable chunks for low first-audio
    latency. Splits only at sentence ends (。、！？) or clause commas (、)
    so a chunk never ends mid-word and intonation stays natural; a
    chunk is flushed once it reaches min_chars at a comma boundary.
    Long comma-less runs are hard-cut at max_chars (Japanese has no
    spaces, so this can split a phrase — last resort only)."""
    chunks: list[str] = []
    for sentence in split_sentences(text):
        # Split at 、 boundaries, accumulating to >= min_chars.
        parts = sentence.split("、")
        buf = ""
        for i, part in enumerate(parts):
            buf += part
            if i < len(parts) - 1:
                buf += "、"
            if len(buf) >= min_chars and i < len(parts) - 1:
                chunks.append(buf)
                buf = ""
        if buf:
            chunks.append(buf)
    out: list[str] = []
    for c in chunks:
        while len(c) > max_chars:
            cut = c.rfind("、", 0, max_chars)
            cut = cut + 1 if cut > 10 else max_chars
            out.append(c[:cut])
            c = c[cut:]
        if c:
            out.append(c)
    return out


def stereo48_to_mono(stereo: bytes) -> bytes:
    """Worker returns 48 kHz stereo with L==R; keep one channel."""
    mono = bytearray(len(stereo) // 2)
    mono[0::2] = stereo[0::4]
    mono[1::2] = stereo[1::4]
    return bytes(mono)


def make_wav(pcm: bytes, sample_rate: int = 48000) -> bytes:
    buf = BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm)
    return buf.getvalue()


# --- WebSocket connection -----------------------------------------------------
class Connection:
    def __init__(self, server: "Server", reader, writer, peer):
        self.server = server
        self.reader, self.writer = reader, writer
        self.peer = peer
        self.send_lock = asyncio.Lock()
        self.vad = Vad()
        self.audio_bucket = TokenBucket(AUDIO_RATE_BPS, AUDIO_BURST_BYTES)
        self.ctrl_bucket = TokenBucket(CTRL_RATE, CTRL_BURST)
        self.tts_queue: asyncio.Queue = asyncio.Queue()
        self.tts_generation = 0
        self.tts_task: asyncio.Task | None = None
        self.closed = False
        self.authed = False

    # -- framing --
    async def send_frame(self, opcode: int, payload: bytes) -> None:
        if self.closed:
            return
        n = len(payload)
        if n < 126:
            header = struct.pack("!BB", 0x80 | opcode, n)
        elif n < 65536:
            header = struct.pack("!BBH", 0x80 | opcode, 126, n)
        else:
            header = struct.pack("!BBQ", 0x80 | opcode, 127, n)
        async with self.send_lock:
            try:
                self.writer.write(header + payload)
                await self.writer.drain()
            except Exception:
                self.closed = True

    async def send_json(self, obj: dict) -> None:
        await self.send_frame(0x1, json.dumps(obj, ensure_ascii=False).encode())

    async def close(self, code: int = 1000, reason: str = "") -> None:
        if not self.closed:
            await self.send_frame(0x8, struct.pack("!H", code) + reason.encode()[:100])
        self.closed = True
        try:
            self.writer.close()
        except Exception:
            pass

    async def read_message(self):
        """Return (opcode, payload) for a complete data message, or
        None on close. Handles fragmentation and ping/pong."""
        frag_opcode, frag = None, bytearray()
        while True:
            head = await self.reader.readexactly(2)
            fin, opcode = head[0] & 0x80, head[0] & 0x0F
            masked, length = head[1] & 0x80, head[1] & 0x7F
            if length == 126:
                length = struct.unpack("!H", await self.reader.readexactly(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
            if not masked:
                await self.close(1002, "client frames must be masked")
                return None
            if length > MAX_BINARY_MSG:
                await self.close(1009, "message too large")
                return None
            mask = await self.reader.readexactly(4)
            payload = bytearray(await self.reader.readexactly(length)) if length \
                else bytearray()
            for i in range(length):
                payload[i] ^= mask[i % 4]
            if opcode == 0x8:  # close
                await self.close(1000)
                return None
            if opcode == 0x9:  # ping -> pong
                await self.send_frame(0xA, bytes(payload))
                continue
            if opcode == 0xA:  # pong
                continue
            if opcode in (0x1, 0x2):
                if frag_opcode is not None:
                    await self.close(1002, "interleaved data frame")
                    return None
                frag_opcode, frag = opcode, payload
            elif opcode == 0x0:
                if frag_opcode is None:
                    await self.close(1002, "unexpected continuation")
                    return None
                frag += payload
            else:
                await self.close(1002, "unknown opcode")
                return None
            limit = MAX_TEXT_MSG if frag_opcode == 0x1 else MAX_BINARY_MSG
            if len(frag) > limit:
                await self.close(1009, "message too large")
                return None
            if fin:
                return frag_opcode, bytes(frag)

    # -- handlers --
    async def handle_audio(self, data: bytes) -> None:
        if not self.audio_bucket.take(len(data)):
            log(f"{self.peer} audio rate limit exceeded; closing")
            await self.close(1008, "audio rate limit")
            return
        for event, payload in self.vad.feed(data):
            if event == "start":
                await self.send_json({"type": "speech_start"})
            elif event == "discarded":
                await self.send_json({"type": "utterance_discarded",
                                      "reason": "too_short", "voiced_ms": payload})
            elif event == "utterance":
                asyncio.create_task(self.run_stt(payload))

    async def run_stt(self, pcm: bytes) -> None:
        audio_ms = len(pcm) * 1000 // (SAMPLE_RATE_IN * 2)
        try:
            result = await self.server.worker.request(
                {"op": "stt", "pcm_b64": base64.b64encode(pcm).decode(),
                 "sample_rate": SAMPLE_RATE_IN}, timeout=60)
            await self.send_json({"type": "transcript", "text": result["text"],
                                  "ms": round(result["ms"], 1), "audio_ms": audio_ms})
            log(f"stt audio={audio_ms}ms worker={result['ms']:.0f}ms "
                f"chars={len(result['text'])}")
        except Exception as exc:
            log(f"stt failed: {exc}")
            await self.send_json({"type": "error", "where": "stt", "error": str(exc)})

    async def tts_loop(self) -> None:
        while True:
            generation, text = await self.tts_queue.get()
            if generation != self.tts_generation:
                continue
            sentences = split_chunks(text)
            total_audio_ms = 0.0
            for idx, sentence in enumerate(sentences):
                if generation != self.tts_generation or self.closed:
                    break
                try:
                    result = await self.server.worker.request(
                        {"op": "tts", "text": sentence, "voice": TTS_VOICE,
                         "steps": TTS_STEPS}, timeout=120)
                except Exception as exc:
                    log(f"tts failed: {exc}")
                    await self.send_json({"type": "error", "where": "tts",
                                          "error": str(exc)})
                    break
                if generation != self.tts_generation or self.closed:
                    break  # interrupted while synthesizing: discard
                # 48 kHz mono halves bandwidth, trivial for WebAudio.
                mono = stereo48_to_mono(base64.b64decode(result["pcm48_b64"]))
                total_audio_ms += result["audio_ms"]
                await self.send_json({
                    "type": "tts_audio", "sentence_index": idx,
                    "sentences": len(sentences), "sample_rate": 48000,
                    "channels": 1, "format": "s16le",
                    "audio_ms": round(result["audio_ms"], 1),
                    "synth_ms": round(result["ms"], 1), "text": sentence})
                for off in range(0, len(mono), 64 * 1024):
                    await self.send_frame(0x2, bytes(mono[off:off + 64 * 1024]))
                log(f"tts [{idx + 1}/{len(sentences)}] chars={len(sentence)} "
                    f"synth={result['ms']:.0f}ms audio={result['audio_ms']:.0f}ms")
            else:
                if generation == self.tts_generation and not self.closed:
                    await self.send_json({"type": "tts_done",
                                          "sentences": len(sentences),
                                          "total_audio_ms": round(total_audio_ms, 1)})

    async def handle_control(self, payload: bytes) -> None:
        if not self.ctrl_bucket.take(1):
            await self.close(1008, "control rate limit")
            return
        try:
            msg = json.loads(payload)
        except Exception:
            await self.send_json({"type": "error", "error": "invalid json"})
            return
        kind = msg.get("type")
        if kind == "ping":
            await self.send_json({"type": "pong", "t": msg.get("t")})
        elif kind == "tts":
            text = str(msg.get("text", ""))[:MAX_TTS_CHARS]
            if text.strip():
                self.tts_queue.put_nowait((self.tts_generation, text))
        elif kind == "interrupt":
            self.tts_generation += 1
            while not self.tts_queue.empty():
                self.tts_queue.get_nowait()
            await self.send_json({"type": "tts_interrupted"})
        else:
            await self.send_json({"type": "error", "error": f"unknown type: {kind}"})

    async def run(self, header_token: str | None) -> None:
        # Auth: Authorization: Bearer header, or first message
        # {"type":"auth","token":...} within AUTH_TIMEOUT_S.
        if header_token is not None:
            if not self.server.check_token(header_token):
                self.server.note_auth_failure(self.peer)
                await self.close(1008, "auth failed")
                return
            self.authed = True
        else:
            try:
                first = await asyncio.wait_for(self.read_message(), AUTH_TIMEOUT_S)
            except (asyncio.TimeoutError, asyncio.IncompleteReadError):
                await self.close(4001, "auth timeout")
                return
            ok = False
            if first and first[0] == 0x1:
                try:
                    msg = json.loads(first[1])
                    ok = msg.get("type") == "auth" and \
                        self.server.check_token(str(msg.get("token", "")))
                except Exception:
                    ok = False
            if not ok:
                self.server.note_auth_failure(self.peer)
                await self.close(1008, "auth failed")
                return
            self.authed = True
        # Single live connection: replace any previous one.
        old = self.server.active
        self.server.active = self
        if old is not None and old is not self:
            log(f"replacing previous connection {old.peer}")
            await old.close(4000, "replaced by new connection")
        log(f"authed {self.peer}")
        await self.send_json({"type": "auth_ok",
                              "audio_in": {"sample_rate": SAMPLE_RATE_IN,
                                           "channels": 1, "format": "s16le"},
                              "vad": {"silence_end_ms": SILENCE_END_MS,
                                      "min_speech_ms": MIN_SPEECH_MS,
                                      "max_utterance_ms": MAX_UTTERANCE_MS}})
        self.tts_task = asyncio.create_task(self.tts_loop())
        asyncio.create_task(self._warmup_and_ready())
        try:
            while not self.closed:
                message = await self.read_message()
                if message is None:
                    break
                opcode, payload = message
                if opcode == 0x2:
                    await self.handle_audio(payload)
                else:
                    await self.handle_control(payload)
        except (asyncio.IncompleteReadError, ConnectionResetError):
            pass
        finally:
            self.closed = True
            if self.tts_task:
                self.tts_task.cancel()
            if self.server.active is self:
                self.server.active = None
            log(f"disconnected {self.peer}")

    async def _warmup_and_ready(self) -> None:
        try:
            stats = await self.server.worker.warmup()
            await self.send_json({"type": "ready", "warmup": stats})
        except Exception as exc:
            log(f"warmup failed: {exc}")
            await self.send_json({"type": "error", "where": "warmup",
                                  "error": str(exc)})


# --- server -------------------------------------------------------------------
class HttpError(Exception):
    def __init__(self, status: int, error: str):
        super().__init__(error)
        self.status, self.error = status, error


class Server:
    def __init__(self, token: str, worker: Worker):
        self.token = token
        self.worker = worker
        self.active: Connection | None = None
        self.auth_failures: dict[str, list[float]] = {}
        self.http_buckets: dict[tuple[str, str], TokenBucket] = {}
        self.http_inflight = 0
        self.warm_task: asyncio.Task | None = None

    def check_token(self, candidate: str) -> bool:
        # Bytes comparison: constant-time and safe for non-ASCII input.
        return hmac.compare_digest(candidate.encode(), self.token.encode())

    def http_bucket(self, peer_ip: str, kind: str) -> TokenBucket:
        key = (peer_ip, kind)
        bucket = self.http_buckets.get(key)
        if bucket is None:
            rate, burst = (HEALTH_RATE, HEALTH_BURST) if kind == "health" \
                else (HTTP_RATE, HTTP_BURST)
            bucket = self.http_buckets[key] = TokenBucket(rate, burst)
        return bucket

    def note_auth_failure(self, peer: str) -> None:
        now = time.monotonic()
        fails = [t for t in self.auth_failures.get(peer, []) if now - t < 60]
        fails.append(now)
        self.auth_failures[peer] = fails
        log(f"auth failure from {peer} ({len(fails)}/min)")

    def auth_rate_limited(self, peer: str) -> bool:
        now = time.monotonic()
        fails = [t for t in self.auth_failures.get(peer, []) if now - t < 60]
        return len(fails) >= AUTH_FAIL_LIMIT

    async def handle(self, reader, writer) -> None:
        peer = writer.get_extra_info("peername")
        peer_ip = peer[0] if peer else "?"
        try:
            raw = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        except Exception:
            writer.close()
            return
        if len(raw) > 16 * 1024:
            writer.close()
            return
        lines = raw.decode(errors="replace").split("\r\n")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        parts = lines[0].split(" ")
        method = parts[0].upper() if parts else ""
        path = parts[1].split("?", 1)[0] if len(parts) > 1 else "/"
        key = headers.get("sec-websocket-key", "")
        if headers.get("upgrade", "").lower() != "websocket" or not key:
            await self.handle_http(method, path, headers, reader, writer, peer_ip)
            return
        if self.auth_rate_limited(peer_ip):
            writer.write(b"HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            writer.close()
            log(f"rejected {peer_ip}: auth failure rate limit")
            return
        accept = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode()).digest()).decode()
        writer.write((
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())
        await writer.drain()
        header_token = None
        auth = headers.get("authorization", "")
        if auth.lower().startswith("bearer "):
            header_token = auth[7:].strip()
        conn = Connection(self, reader, writer, peer_ip)
        await conn.run(header_token)

    # -- HTTP API ------------------------------------------------------------
    async def _http_send(self, writer, status: int, body: bytes,
                         content_type: str, extra: str = "") -> None:
        reason = {200: "OK", 204: "No Content", 400: "Bad Request",
                  401: "Unauthorized", 404: "Not Found",
                  405: "Method Not Allowed", 413: "Payload Too Large",
                  429: "Too Many Requests", 500: "Internal Server Error",
                  503: "Service Unavailable"}.get(status, "Error")
        head = (f"HTTP/1.1 {status} {reason}\r\n"
                f"Content-Type: {content_type}\r\n"
                f"Content-Length: {len(body)}\r\n"
                f"{CORS_HEADERS}{extra}"
                "Cache-Control: no-store\r\n"
                "Connection: close\r\n\r\n").encode()
        try:
            writer.write(head + body)
            await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def _http_json(self, writer, status: int, obj: dict,
                         extra: str = "") -> None:
        await self._http_send(writer, status,
                              json.dumps(obj, ensure_ascii=False).encode(),
                              "application/json; charset=utf-8", extra)

    async def _read_body(self, reader, writer, headers: dict,
                         limit: int) -> bytes:
        """Read a request body (Content-Length or chunked), enforcing
        the size limit before/while reading. Sends 100-continue only
        once we know the request is accepted, so rejected requests
        never make the client upload the body."""
        if "100-continue" in headers.get("expect", "").lower():
            writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
            await writer.drain()
        try:
            if "chunked" in headers.get("transfer-encoding", "").lower():
                body = bytearray()
                while True:
                    size_line = await asyncio.wait_for(
                        reader.readline(), HTTP_BODY_TIMEOUT_S)
                    size = int(size_line.split(b";")[0].strip() or b"0", 16)
                    if size == 0:
                        # Trailer headers end with a blank line.
                        while True:
                            line = await asyncio.wait_for(
                                reader.readline(), HTTP_BODY_TIMEOUT_S)
                            if line in (b"\r\n", b"\n", b""):
                                break
                        break
                    if len(body) + size > limit:
                        raise HttpError(413, "body too large")
                    body += await asyncio.wait_for(
                        reader.readexactly(size), HTTP_BODY_TIMEOUT_S)
                    await asyncio.wait_for(reader.readexactly(2),
                                           HTTP_BODY_TIMEOUT_S)  # CRLF
                return bytes(body)
            length = int(headers.get("content-length", "0"))
            if length < 0:
                raise HttpError(400, "bad content-length")
            if length > limit:
                raise HttpError(413, "body too large")
            if length == 0:
                return b""
            return await asyncio.wait_for(reader.readexactly(length),
                                          HTTP_BODY_TIMEOUT_S)
        except HttpError:
            raise
        except (ValueError, asyncio.TimeoutError,
                asyncio.IncompleteReadError, ConnectionResetError):
            raise HttpError(400, "bad request body")

    def _bearer_token(self, headers: dict) -> str | None:
        auth = headers.get("authorization", "")
        return auth[7:].strip() if auth.lower().startswith("bearer ") else None

    def _kick_warmup(self) -> None:
        if self.worker.ready:
            return
        if self.warm_task is not None and not self.warm_task.done():
            return

        async def run():
            try:
                await self.worker.warmup()
            except Exception as exc:
                log(f"warmup failed: {exc}")

        self.warm_task = asyncio.create_task(run())

    async def handle_http(self, method: str, path: str, headers: dict,
                          reader, writer, peer_ip: str) -> None:
        t0 = time.perf_counter()
        status = 500
        try:
            if method == "OPTIONS":
                status = 204
                await self._http_send(writer, status, b"", "text/plain",
                                      "Access-Control-Max-Age: 86400\r\n")
                return
            if path == "/healthz":
                if method != "GET":
                    raise HttpError(405, "method not allowed")
                if not self.http_bucket(peer_ip, "health").take(1):
                    raise HttpError(429, "rate limited")
                # Unauthenticated: report only. A valid token also
                # starts model warmup so `ready` can turn true before
                # the first /stt or /tts.
                token = self._bearer_token(headers)
                if token is not None and self.check_token(token) \
                        and not self.auth_rate_limited(peer_ip):
                    self._kick_warmup()
                status = 200
                await self._http_json(writer, status, {
                    "ok": True, "ready": self.worker.ready,
                    "worker": self.worker.state})
                return
            if path not in ("/stt", "/tts"):
                raise HttpError(404, "not found")
            if method != "POST":
                raise HttpError(405, "method not allowed")
            if self.auth_rate_limited(peer_ip):
                raise HttpError(429, "auth failure rate limit")
            token = self._bearer_token(headers)
            if token is None or not self.check_token(token):
                self.note_auth_failure(peer_ip)
                raise HttpError(401, "unauthorized")
            if not self.http_bucket(peer_ip, "model").take(1):
                raise HttpError(429, "rate limited")
            if self.http_inflight >= MAX_HTTP_INFLIGHT:
                raise HttpError(503, "busy")
            self.http_inflight += 1
            try:
                if path == "/stt":
                    status = await self._http_stt(headers, reader, writer)
                else:
                    status = await self._http_tts(headers, reader, writer)
            finally:
                self.http_inflight -= 1
        except HttpError as exc:
            status = exc.status
            extra = 'WWW-Authenticate: Bearer\r\n' if status == 401 else ""
            await self._http_json(writer, status,
                                  {"ok": False, "error": exc.error}, extra)
        except Exception as exc:
            log(f"http {method} {path} failed: {exc}")
            await self._http_json(writer, 500,
                                  {"ok": False, "error": "internal error"})
        finally:
            # Method/path/status/timing only: never token or body text.
            log(f"http {method} {path} {status} "
                f"{(time.perf_counter() - t0) * 1000:.0f}ms {peer_ip}")

    async def _http_stt(self, headers, reader, writer) -> int:
        pcm = await self._read_body(reader, writer, headers, MAX_STT_BYTES)
        if len(pcm) % 2:
            pcm = pcm[:-1]
        audio_ms = len(pcm) * 1000 // (SAMPLE_RATE_IN * 2)
        if audio_ms < MIN_STT_MS:
            await self._http_json(writer, 200, {
                "ok": True, "text": "", "ms": 0, "audio_ms": audio_ms})
            return 200
        try:
            result = await self.worker.request(
                {"op": "stt", "pcm_b64": base64.b64encode(pcm).decode(),
                 "sample_rate": SAMPLE_RATE_IN}, timeout=60)
        except Exception as exc:
            log(f"stt failed: {exc}")
            raise HttpError(500, "stt failed")
        await self._http_json(writer, 200, {
            "ok": True, "text": result["text"],
            "ms": round(result["ms"], 1), "audio_ms": audio_ms})
        return 200

    async def _http_tts(self, headers, reader, writer) -> int:
        raw = await self._read_body(reader, writer, headers, MAX_TTS_BODY)
        try:
            msg = json.loads(raw)
        except Exception:
            raise HttpError(400, "invalid json")
        if not isinstance(msg, dict):
            raise HttpError(400, "invalid json")
        text = msg.get("text")
        if not isinstance(text, str) or not text.strip():
            raise HttpError(400, "text required")
        if len(text) > MAX_TTS_CHARS:
            raise HttpError(400, f"text too long (max {MAX_TTS_CHARS} chars)")
        steps = msg.get("steps", TTS_STEPS)
        if isinstance(steps, bool) or not isinstance(steps, int):
            raise HttpError(400, "steps must be an integer")
        steps = max(1, min(20, steps))
        try:
            result = await self.worker.request(
                {"op": "tts", "text": text, "voice": TTS_VOICE,
                 "steps": steps}, timeout=120)
        except Exception as exc:
            log(f"tts failed: {exc}")
            raise HttpError(500, "tts failed")
        mono = stereo48_to_mono(base64.b64decode(result["pcm48_b64"]))
        extra = (f"X-Synth-Ms: {round(result['ms'], 1)}\r\n"
                 f"X-Audio-Ms: {round(result['audio_ms'], 1)}\r\n")
        await self._http_send(writer, 200, make_wav(mono), "audio/wav", extra)
        return 200

    async def health_loop(self) -> None:
        while True:
            await asyncio.sleep(60)
            if self.active is not None or self.worker.ready:
                try:
                    await self.worker.ping_if_idle()
                except Exception as exc:
                    log(f"health ping failed ({exc}); worker will restart on demand")
                    await self.worker._kill()


def load_token(args) -> str:
    token = os.getenv("MUSE_CALL_TOKEN", "")
    if token:
        return token
    path = Path(args.token_file)
    if path.exists():
        token = path.read_text().strip()
        if token:
            return token
    sys.exit(f"no token: set MUSE_CALL_TOKEN or run gen_token.py "
             f"(expected {path})")


def main() -> None:
    here = Path(__file__).resolve().parent
    home = Path.home()
    ap = argparse.ArgumentParser(description="Muse Call voice server")
    ap.add_argument("--host", default=os.getenv("MUSE_CALL_HOST", "127.0.0.1"))
    ap.add_argument("--port", type=int,
                    default=int(os.getenv("MUSE_CALL_PORT", "8787")))
    ap.add_argument("--token-file",
                    default=os.getenv("MUSE_CALL_TOKEN_FILE", str(here / "token.txt")))
    ap.add_argument("--worker-python", default=os.getenv(
        "MUSE_CALL_WORKER_PYTHON",
        str(home / "workspace/tts-fast-test/super_try/venv/bin/python")))
    # Repo-local worker first; fall back to the legacy shared-bot path.
    _local_worker = here / "voice_worker.py"
    _legacy_worker = home / "workspace/discord-sandbox-ai/sandbox_bot/voice_worker.py"
    ap.add_argument("--worker-script", default=os.getenv(
        "MUSE_CALL_WORKER",
        str(_local_worker if _local_worker.exists() else _legacy_worker)))
    args = ap.parse_args()

    try:
        # Never compete with the production bot. Lower this (e.g. 5)
        # if first-audio latency matters more than bot headroom.
        os.nice(int(os.getenv("MUSE_CALL_NICE", "10")))
    except OSError:
        pass

    token = load_token(args)
    worker = Worker(args.worker_python, args.worker_script)
    server = Server(token, worker)

    async def serve():
        import signal
        srv = await asyncio.start_server(server.handle, args.host, args.port)
        log(f"listening http://{args.host}:{args.port} "
            f"(+ws upgrade, worker={args.worker_script})")
        asyncio.create_task(server.health_loop())

        async def shutdown():
            log("shutting down; stopping worker")
            srv.close()
            await worker._kill()
            os._exit(0)

        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(
                sig, lambda: asyncio.create_task(shutdown()))
        await srv.serve_forever()

    try:
        asyncio.run(serve())
    except KeyboardInterrupt:
        log("stopped")


if __name__ == "__main__":
    main()
