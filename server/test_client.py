#!/usr/bin/env python3
"""End-to-end test for the Muse Call voice server (stdlib WS client).

Scenarios:
  1. bad token is rejected
  2. auth + ready (warmup stats) + ping RTT
  3. VAD segmentation: wav2 + silence + wav3 + silence in one stream
     -> two transcripts; latency from last audio byte to transcript
  4. too-short blip (150 ms) -> utterance_discarded, no transcript
  5. TTS two sentences -> first-audio latency, total, byte-count check
  6. interrupt during multi-sentence TTS -> tts_interrupted, audio stops

Audio is streamed faster than realtime (VAD is sample-count based);
the server's audio rate cap allows 8x. Prints a JSON summary.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import json
import os
import struct
import time
import wave
from pathlib import Path

TEST_WAVS = Path.home() / "workspace/voice-call-models" / \
    "sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01" / "test_wavs"


class WSClient:
    def __init__(self, reader, writer):
        self.reader, self.writer = reader, writer
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.task = asyncio.create_task(self._pump())
        self.closed_code = None

    @classmethod
    async def connect(cls, host, port):
        reader, writer = await asyncio.open_connection(host, port)
        key = base64.b64encode(os.urandom(16)).decode()
        writer.write((
            f"GET / HTTP/1.1\r\nHost: {host}:{port}\r\n"
            "Upgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        ).encode())
        await writer.drain()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
        assert b"101" in head.split(b"\r\n")[0], head
        return cls(reader, writer)

    async def _pump(self):
        try:
            while True:
                head = await self.reader.readexactly(2)
                opcode, length = head[0] & 0x0F, head[1] & 0x7F
                if length == 126:
                    length = struct.unpack("!H", await self.reader.readexactly(2))[0]
                elif length == 127:
                    length = struct.unpack("!Q", await self.reader.readexactly(8))[0]
                payload = await self.reader.readexactly(length) if length else b""
                if opcode == 0x8:
                    self.closed_code = struct.unpack("!H", payload[:2])[0] \
                        if len(payload) >= 2 else 1005
                    await self.inbox.put(("close", self.closed_code))
                    return
                if opcode == 0x9:
                    await self.send_frame(0xA, payload)
                    continue
                await self.inbox.put((opcode, payload, time.perf_counter()))
        except (asyncio.IncompleteReadError, ConnectionResetError):
            await self.inbox.put(("close", self.closed_code))

    async def send_frame(self, opcode, payload: bytes):
        mask = os.urandom(4)
        n = len(payload)
        if n < 126:
            header = struct.pack("!BB", 0x80 | opcode, 0x80 | n)
        elif n < 65536:
            header = struct.pack("!BBH", 0x80 | opcode, 0x80 | 126, n)
        else:
            header = struct.pack("!BBQ", 0x80 | opcode, 0x80 | 127, n)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        self.writer.write(header + mask + masked)
        await self.writer.drain()

    async def send_json(self, obj):
        await self.send_frame(0x1, json.dumps(obj, ensure_ascii=False).encode())

    async def next_json(self, timeout=30):
        """Next JSON control message; binary frames are returned too as
        ('binary', payload, t) so callers can account for audio."""
        while True:
            item = await asyncio.wait_for(self.inbox.get(), timeout)
            if item[0] == "close":
                raise ConnectionError(f"closed code={item[1]}")
            opcode, payload, t = item
            if opcode == 0x1:
                return json.loads(payload), t
            return ("binary", payload), t

    def close(self):
        self.task.cancel()
        self.writer.close()


def load_wav_pcm(path: Path) -> bytes:
    with wave.open(str(path)) as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1 \
            and w.getsampwidth() == 2, path
        return w.readframes(w.getnframes())


async def stream_pcm(client: WSClient, pcm: bytes, chunk_ms=100):
    step = 16000 * 2 * chunk_ms // 1000
    for off in range(0, len(pcm), step):
        await client.send_frame(0x2, pcm[off:off + step])


async def collect_until(client, want_types, timeout=60):
    """Collect messages until one of want_types arrives; return
    (messages, binaries, arrival_time_of_final)."""
    msgs, binaries = [], []
    while True:
        msg, t = await client.next_json(timeout)
        if isinstance(msg, tuple):
            binaries.append((msg[1], t))
            continue
        msgs.append((msg, t))
        if msg.get("type") in want_types:
            return msgs, binaries, t


async def main_async(args) -> dict:
    results = {}
    token = Path(args.token_file).read_text().strip()

    # 1. bad token rejected
    bad = await WSClient.connect(args.host, args.port)
    await bad.send_json({"type": "auth", "token": "wrong-token"})
    try:
        await bad.next_json(5)
        results["bad_token_rejected"] = False
    except ConnectionError as exc:
        results["bad_token_rejected"] = True
        results["bad_token_close"] = str(exc)
    bad.close()

    client = await WSClient.connect(args.host, args.port)
    t0 = time.perf_counter()
    await client.send_json({"type": "auth", "token": token})
    msg, _ = await client.next_json(10)
    assert msg["type"] == "auth_ok", msg
    msg, t_ready = await client.next_json(180)
    assert msg["type"] == "ready", msg
    results["warmup"] = msg["warmup"]
    results["auth_to_ready_ms"] = round((t_ready - t0) * 1000, 1)

    # 2. ping RTT (x5, median)
    rtts = []
    for i in range(5):
        t0 = time.perf_counter()
        await client.send_json({"type": "ping", "t": i})
        msg, t = await client.next_json(5)
        assert msg["type"] == "pong"
        rtts.append((t - t0) * 1000)
    results["ping_rtt_ms_median"] = round(sorted(rtts)[2], 2)

    # 3. VAD segmentation: two utterances in one stream
    silence_1s = b"\x00\x00" * 16000
    wav2, wav3 = load_wav_pcm(TEST_WAVS / "2.wav"), load_wav_pcm(TEST_WAVS / "3.wav")
    await stream_pcm(client, wav2)
    t_last_audio = time.perf_counter()
    await stream_pcm(client, silence_1s)
    msgs, _, t_tr = await collect_until(client, {"transcript"})
    tr1 = [m for m, _ in msgs if m["type"] == "transcript"][0]
    results["stt1"] = {"text": tr1["text"], "worker_ms": tr1["ms"],
                       "audio_ms": tr1["audio_ms"],
                       "silence_sent_to_transcript_ms":
                           round((t_tr - t_last_audio) * 1000, 1),
                       "events": [m["type"] for m, _ in msgs]}
    await stream_pcm(client, wav3)
    t_last_audio = time.perf_counter()
    await stream_pcm(client, silence_1s)
    msgs, _, t_tr = await collect_until(client, {"transcript"})
    tr2 = [m for m, _ in msgs if m["type"] == "transcript"][0]
    results["stt2"] = {"text": tr2["text"], "worker_ms": tr2["ms"],
                       "audio_ms": tr2["audio_ms"],
                       "silence_sent_to_transcript_ms":
                           round((t_tr - t_last_audio) * 1000, 1)}

    # 4. too-short blip discarded (150 ms of voiced audio; wav2 speech
    # starts ~0.9 s in, so take 1.0-1.15 s) + silence
    start = 16000 * 2 * 1000 // 1000
    await stream_pcm(client, wav2[start:start + 16000 * 2 * 150 // 1000])
    await stream_pcm(client, silence_1s)
    msgs, _, _ = await collect_until(
        client, {"utterance_discarded", "transcript"}, timeout=15)
    results["short_blip"] = msgs[-1][0]

    # 5. TTS two sentences
    text = "こんにちは、ねずみ。今日はいい天気ですね。"
    t0 = time.perf_counter()
    await client.send_json({"type": "tts", "text": text})
    headers, audio_bytes, first_audio_t, done_t = [], 0, None, None
    while True:
        msg, t = await client.next_json(60)
        if isinstance(msg, tuple):
            if first_audio_t is None:
                first_audio_t = t
            audio_bytes += len(msg[1])
            continue
        if msg["type"] == "tts_audio":
            headers.append(msg)
        elif msg["type"] == "tts_done":
            done_t = t
            break
    expected = sum(h["audio_ms"] for h in headers) * 96  # 48k mono s16 = 96 B/ms
    results["tts"] = {
        "sentences": len(headers),
        "first_audio_ms": round((first_audio_t - t0) * 1000, 1),
        "total_ms": round((done_t - t0) * 1000, 1),
        "synth_ms": [h["synth_ms"] for h in headers],
        "audio_ms": [h["audio_ms"] for h in headers],
        "audio_bytes": audio_bytes,
        "bytes_match_header": abs(audio_bytes - expected) < 200,
    }

    # 6. interrupt
    long_text = "これは割り込みテストです。" * 6
    await client.send_json({"type": "tts", "text": long_text})
    # wait for first audio header, then interrupt
    while True:
        msg, _ = await client.next_json(60)
        if not isinstance(msg, tuple) and msg["type"] == "tts_audio":
            break
    await client.send_json({"type": "interrupt"})
    msgs, binaries, _ = await collect_until(client, {"tts_interrupted"})
    # give any straggler audio 1.5 s to (not) arrive
    await asyncio.sleep(1.5)
    stragglers = 0
    while not client.inbox.empty():
        item = client.inbox.get_nowait()
        if item[0] == 0x2:
            stragglers += len(item[1])
    results["interrupt"] = {"acked": True, "straggler_bytes_after_ack": stragglers}

    client.close()
    return results


def main():
    here = Path(__file__).resolve().parent
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int,
                    default=int(os.getenv("MUSE_CALL_PORT", "8787")))
    ap.add_argument("--token-file", default=str(here / "token.txt"))
    args = ap.parse_args()
    print(json.dumps(asyncio.run(main_async(args)), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
