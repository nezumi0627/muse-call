// Muse Call — a phone-style voice conversation with Muse.
//
// Architecture (rebuilt after the browser-speech version failed on device:
// webkitSpeechRecognition only ever delivered one turn, and the Kyoko TTS
// voice sounded unnatural):
//  - Ears: getUserMedia stays open for the whole call. AudioWorklet (or
//    ScriptProcessorNode fallback) captures PCM, a front-end energy VAD
//    with an adaptive noise floor cuts utterances, and each utterance is
//    POSTed as 16kHz mono s16le to the voice server's /stt.
//  - Brain: the sendMessage server action (ctx.inference) with stored
//    history — unchanged.
//  - Voice: the reply is split into short chunks (sentence ends and 、
//    clause boundaries), each POSTed to /tts (Supertonic 3 F1, WAV 48kHz,
//    steps=4) with one-chunk prefetch, and played back through a WebAudio
//    queue with minimal gaps. Chunking keeps first audio fast even when
//    the reply's first sentence is long.
//  - The voice server runs on Muse's VM behind a dev tunnel; its base URL
//    and bearer token arrive via the getVoiceConfig action. Until that is
//    set, the UI shows 音声サーバー未接続 and text input still works.
//  - Half-duplex: microphone frames are dropped while recognising,
//    thinking, or speaking (no self-echo); the interrupt button stops
//    playback and returns to listening immediately.
//  - Every transition is logged with a timestamp (診断 sheet) so one
//    screenshot from the real device shows where it stopped.

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { OneScreen, SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Phase =
  | "idle"
  | "connecting"
  | "listening"
  | "recognizing"
  | "thinking"
  | "speaking";
type Sheet = "none" | "history" | "info" | "diagnostics";
type ServerState = "checking" | "unconfigured" | "ok" | "down";
type MicState = "unknown" | "ok" | "denied";
type CaptureMode = "unknown" | "worklet" | "script" | "none";

const PHASE_LABEL: Record<Phase, string> = {
  idle: "待機中",
  connecting: "接続中",
  listening: "聞き取り中",
  recognizing: "認識中",
  thinking: "考え中",
  speaking: "話し中",
};

// VAD tuning (20ms frames, RMS in int16 scale).
const FRAME_MS = 20;
const PREROLL_FRAMES = 15; // 300ms
// 400ms: trailing-silence truncation test showed identical STT text at
// 200/400/600ms; 400ms is the safe middle and saves 200ms per turn.
const SILENCE_END_MS = 400;
const MIN_VOICED_MS = 300;
// TTS diffusion steps (server default 5). Measured ~100-600ms faster at 4
// with no audible quality loss; 3 was faster still but not kept.
const TTS_STEPS = 4;
const MAX_UTTERANCE_MS = 30000;
const MIN_THRESHOLD = 350;

interface VoiceConfig {
  baseUrl: string;
  token: string;
}

// Call persona (assistant display name + persona note). Unset means the
// model speaks as itself (Muse); the owner can set a named persona via the
// setPersonaConfig action.
interface PersonaConfig {
  assistantName: string | null;
  personaNote: string | null;
}

interface WakeLockSentinelLike {
  release: () => Promise<void>;
}

interface CaptureNodeLike {
  connect: (destination: AudioNode) => void;
  disconnect: () => void;
}

const WORKLET_SOURCE = `
class MuseCallCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunks = [];
    this.length = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) {
      this.chunks.push(new Float32Array(channel));
      this.length += channel.length;
      if (this.length >= 1024) {
        const out = new Float32Array(this.length);
        let offset = 0;
        for (const chunk of this.chunks) {
          out.set(chunk, offset);
          offset += chunk.length;
        }
        this.chunks = [];
        this.length = 0;
        this.port.postMessage(out, [out.buffer]);
      }
    }
    return true;
  }
}
registerProcessor("muse-call-capture", MuseCallCapture);
`;

function formatDuration(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const s = totalSeconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function logTimestamp(): string {
  const now = new Date();
  const base = now.toLocaleTimeString("ja-JP", { hour12: false });
  return `${base}.${String(now.getMilliseconds()).padStart(3, "0")}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

// Box-average decimation to 16kHz mono s16le (what /stt expects).
function downsampleTo16kPcm(input: Float32Array, inputRate: number): ArrayBuffer {
  const ratio = inputRate / 16000;
  const outLength = Math.floor(input.length / ratio);
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.max(start + 1, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end && j < input.length; j++) {
      sum += input[j] ?? 0;
    }
    const avg = sum / (end - start);
    const clamped = Math.max(-1, Math.min(1, avg));
    out[i] = clamped < 0 ? clamped * 32768 : clamped * 32767;
  }
  return out.buffer as ArrayBuffer;
}

// Split a reply into TTS chunks at sentence ends (。！？!?) and 、 clause
// boundaries only — never mid-word. A chunk is flushed once it reaches
// ~10 chars so the first audio starts after a short synthesis instead of
// a whole long sentence; chunks stay under ~45 chars unless a single
// clause with no boundary is longer than that (kept whole rather than
// cut mid-word). Order and content are preserved; no empty chunks.
const CHUNK_MIN_CHARS = 10;
const CHUNK_MAX_CHARS = 45;

function splitChunks(text: string): string[] {
  const segments =
    text.match(/[^。！？!?、]+(?:[。！？!?、][」』）)]*)?|[。！？!?、]+[」』）)]*/g) ??
    [];
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const chunk = current.trim();
    if (chunk.length > 0) chunks.push(chunk);
    current = "";
  };
  for (const raw of segments) {
    const segment = raw.trim();
    if (segment.length === 0) continue;
    // Punctuation-only leftovers (e.g. the second ！ of ！!) attach to the
    // previous chunk instead of becoming a chunk of their own.
    if (/^[。！？!?、」』）)]+$/.test(segment) && current.length === 0 && chunks.length > 0) {
      chunks[chunks.length - 1] += segment;
      continue;
    }
    if (current.length > 0 && current.length + segment.length > CHUNK_MAX_CHARS) {
      flush();
    }
    // Don't let a long next clause bloat a nearly-ready chunk: flush what
    // we have so the first chunk (and first audio) stays short.
    if (current.length >= 6 && current.length + segment.length > 18) {
      flush();
    }
    current += segment;
    if (current.length >= CHUNK_MIN_CHARS) flush();
  }
  flush();
  return chunks;
}

interface LogEntry {
  id: number;
  time: string;
  message: string;
}

export function App() {
  const queryClient = useQueryClient();
  const history = useQuery({
    queryKey: ["history"],
    queryFn: () => api.getHistory({}),
  });
  const voiceConfigQuery = useQuery({
    queryKey: ["voiceConfig"],
    queryFn: () => api.getVoiceConfig({}),
  });
  const personaQuery = useQuery({
    queryKey: ["personaConfig"],
    queryFn: () => api.getPersonaConfig({}),
  });
  // Display name of the call partner: the configured persona name, or
  // "Muse" when no persona is set.
  const assistantName = personaQuery.data?.assistantName?.trim() || "Muse";

  const [serverState, setServerState] = useState<ServerState>("checking");
  const [serverReady, setServerReady] = useState<boolean | null>(null);
  const [healthRttMs, setHealthRttMs] = useState<number | null>(null);
  const [micState, setMicState] = useState<MicState>("unknown");
  const [micErrorName, setMicErrorName] = useState<string | null>(null);
  const [captureMode, setCaptureMode] = useState<CaptureMode>("unknown");
  const [audioSampleRate, setAudioSampleRate] = useState<number | null>(null);

  const [inCall, setInCall] = useState(false);
  const [phase, setPhaseState] = useState<Phase>("idle");
  const [statusDetail, setStatusDetail] = useState("");
  const [muted, setMuted] = useState(false);
  const [subtitlesOn, setSubtitlesOn] = useState(true);
  const [sheet, setSheet] = useState<Sheet>("none");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [userSubtitle, setUserSubtitle] = useState("");
  const [assistantSubtitle, setAssistantSubtitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [callSeconds, setCallSeconds] = useState(0);
  const [level, setLevel] = useState(0);
  const [sttMs, setSttMs] = useState<number | null>(null);
  const [inferenceMs, setInferenceMs] = useState<number | null>(null);
  const [ttsFirstAudioMs, setTtsFirstAudioMs] = useState<number | null>(null);
  const [ttsSynthMs, setTtsSynthMs] = useState<number | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [confirmClear, setConfirmClear] = useState(false);

  const configRef = useRef<VoiceConfig | null>(null);
  const inCallRef = useRef(false);
  const mutedRef = useRef(false);
  const phaseRef = useRef<Phase>("idle");
  const callTokenRef = useRef(0);
  const speakTokenRef = useRef(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const sourceNodeRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const captureNodeRef = useRef<CaptureNodeLike | null>(null);
  const silentGainRef = useRef<GainNode | null>(null);
  const playbackSourcesRef = useRef<AudioBufferSourceNode[]>([]);
  const abortControllersRef = useRef<Set<AbortController>>(new Set());
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const historyScrollRef = useRef<HTMLDivElement | null>(null);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const logIdRef = useRef(0);
  const levelUpdatedAtRef = useRef(0);

  // VAD state.
  const pendingSamplesRef = useRef<Float32Array>(new Float32Array(0));
  const prerollRef = useRef<Float32Array[]>([]);
  const utteranceRef = useRef<Float32Array[] | null>(null);
  const voicedMsRef = useRef(0);
  const silenceMsRef = useRef(0);
  const utteranceMsRef = useRef(0);
  const consecutiveLoudRef = useRef(0);
  const noiseFloorRef = useRef(100);

  const addLog = (message: string) => {
    logIdRef.current += 1;
    const entry: LogEntry = { id: logIdRef.current, time: logTimestamp(), message };
    setLogs((prev) => [...prev.slice(-79), entry]);
  };
  const addLogRef = useRef(addLog);
  addLogRef.current = addLog;
  const log = (message: string) => addLogRef.current(message);

  const setPhase = (next: Phase, detail = "") => {
    if (phaseRef.current !== next) {
      log(`状態: ${PHASE_LABEL[phaseRef.current]} → ${PHASE_LABEL[next]}${detail ? `（${detail}）` : ""}`);
    } else if (detail) {
      log(`状態詳細: ${PHASE_LABEL[next]}（${detail}）`);
    }
    phaseRef.current = next;
    setPhaseState(next);
    setStatusDetail(detail);
  };

  const configData = voiceConfigQuery.data;
  const configured = Boolean(configData?.configured && configData.baseUrl && configData.token);
  const configHost = (() => {
    if (!configData?.baseUrl) return null;
    try {
      return new URL(configData.baseUrl).host;
    } catch {
      return configData.baseUrl;
    }
  })();

  // Call duration timer.
  useEffect(() => {
    if (!inCall) return;
    setCallSeconds(0);
    const id = window.setInterval(() => setCallSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [inCall]);

  const messageCount = history.data?.messages.length ?? 0;
  useEffect(() => {
    if (sheet !== "history") return;
    const el = historyScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messageCount, sheet]);

  useEffect(() => {
    if (keyboardOpen) textInputRef.current?.focus();
  }, [keyboardOpen]);

  // Keep the config ref in sync and probe the voice server once it is known
  // (the authenticated healthz also kicks off model warmup server-side).
  useEffect(() => {
    if (!configData) return;
    if (configData.configured && configData.baseUrl && configData.token) {
      configRef.current = { baseUrl: configData.baseUrl, token: configData.token };
      log(`音声サーバー設定を受信（${configHost ?? "?"}）`);
      void checkHealth("起動時確認");
    } else {
      configRef.current = null;
      setServerState("unconfigured");
      setServerReady(null);
      log("音声サーバー未接続（設定なし）");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configData?.configured, configData?.baseUrl, configData?.updatedAt]);

  useEffect(() => {
    const onVisibility = () => {
      log(`表示状態: ${document.visibilityState}`);
      if (document.visibilityState === "visible" && inCallRef.current) {
        void audioCtxRef.current?.resume().catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Stop everything if the page goes away mid-call.
  useEffect(() => {
    return () => {
      for (const controller of abortControllersRef.current) controller.abort();
      for (const track of streamRef.current?.getTracks() ?? []) track.stop();
      void wakeLockRef.current?.release().catch(() => {});
    };
  }, []);

  // --- Voice server HTTP ----------------------------------------------------

  const voiceFetch = async (
    path: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> => {
    const config = configRef.current;
    if (!config) throw new Error("音声サーバー未接続");
    const controller = new AbortController();
    abortControllersRef.current.add(controller);
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(`${config.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          ...(init.headers ?? {}),
          Authorization: `Bearer ${config.token}`,
        },
      });
    } finally {
      window.clearTimeout(timer);
      abortControllersRef.current.delete(controller);
    }
  };

  const checkHealth = async (
    reason: string,
  ): Promise<{ ready: boolean; rttMs: number } | null> => {
    if (!configRef.current) return null;
    const started = performance.now();
    try {
      const response = await voiceFetch("/healthz", { method: "GET" }, 10000);
      const rttMs = Math.round(performance.now() - started);
      if (!response.ok) {
        log(`healthz 失敗（${reason}）: HTTP ${response.status}、${rttMs}ms`);
        setServerState("down");
        setHealthRttMs(rttMs);
        return null;
      }
      const data = (await response.json()) as {
        ok?: boolean;
        ready?: boolean;
        worker?: string;
      };
      const ready = Boolean(data.ready);
      setServerState("ok");
      setServerReady(ready);
      setHealthRttMs(rttMs);
      log(
        `healthz OK（${reason}）: ready=${ready} worker=${data.worker ?? "?"} RTT=${rttMs}ms`,
      );
      return { ready, rttMs };
    } catch (e) {
      const rttMs = Math.round(performance.now() - started);
      log(
        `healthz 到達不可（${reason}）: ${e instanceof Error ? e.message : String(e)}、${rttMs}ms`,
      );
      setServerState("down");
      setHealthRttMs(rttMs);
      return null;
    }
  };

  // --- Audio graph ------------------------------------------------------------

  const ensureAudioContext = (): AudioContext | null => {
    if (audioCtxRef.current) return audioCtxRef.current;
    const w = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = w.AudioContext ?? w.webkitAudioContext;
    if (!Ctor) {
      log("AudioContext が使えない");
      return null;
    }
    const ctx = new Ctor();
    audioCtxRef.current = ctx;
    setAudioSampleRate(ctx.sampleRate);
    log(`AudioContext 作成（sampleRate=${ctx.sampleRate}、state=${ctx.state}）`);
    return ctx;
  };

  const resetVad = () => {
    pendingSamplesRef.current = new Float32Array(0);
    prerollRef.current = [];
    utteranceRef.current = null;
    voicedMsRef.current = 0;
    silenceMsRef.current = 0;
    utteranceMsRef.current = 0;
    consecutiveLoudRef.current = 0;
  };

  const enterListening = (reason: string) => {
    resetVad();
    setLevel(0);
    setPhase("listening");
    log(`聞き取り開始（${reason}）`);
  };

  const onSamples = (chunk: Float32Array) => {
    if (
      !inCallRef.current ||
      mutedRef.current ||
      phaseRef.current !== "listening"
    ) {
      // Half-duplex: drop microphone audio outside the listening phase.
      if (pendingSamplesRef.current.length > 0) {
        pendingSamplesRef.current = new Float32Array(0);
      }
      return;
    }
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const frameSize = Math.round((ctx.sampleRate * FRAME_MS) / 1000);
    const merged = new Float32Array(pendingSamplesRef.current.length + chunk.length);
    merged.set(pendingSamplesRef.current, 0);
    merged.set(chunk, pendingSamplesRef.current.length);
    let offset = 0;
    while (merged.length - offset >= frameSize) {
      const frame = merged.slice(offset, offset + frameSize);
      offset += frameSize;
      processFrame(frame);
      if (phaseRef.current !== "listening") {
        pendingSamplesRef.current = new Float32Array(0);
        return;
      }
    }
    pendingSamplesRef.current = merged.slice(offset);
  };
  const onSamplesRef = useRef(onSamples);
  onSamplesRef.current = onSamples;

  const processFrame = (frame: Float32Array) => {
    let sumSquares = 0;
    for (let i = 0; i < frame.length; i++) {
      const sample = frame[i] ?? 0;
      sumSquares += sample * sample;
    }
    const rms = Math.sqrt(sumSquares / frame.length) * 32768;

    const now = performance.now();
    if (now - levelUpdatedAtRef.current > 100) {
      levelUpdatedAtRef.current = now;
      setLevel(Math.min(1, rms / 4000));
    }

    const threshold = Math.max(MIN_THRESHOLD, noiseFloorRef.current * 3);
    const loud = rms > threshold;

    if (utteranceRef.current === null) {
      prerollRef.current.push(frame);
      if (prerollRef.current.length > PREROLL_FRAMES) prerollRef.current.shift();
      if (loud) {
        consecutiveLoudRef.current += 1;
        if (consecutiveLoudRef.current >= 2) {
          utteranceRef.current = [...prerollRef.current];
          utteranceMsRef.current = prerollRef.current.length * FRAME_MS;
          voicedMsRef.current = 2 * FRAME_MS;
          silenceMsRef.current = 0;
          prerollRef.current = [];
          log(`発話開始（RMS=${Math.round(rms)}、しきい値=${Math.round(threshold)}）`);
        }
      } else {
        consecutiveLoudRef.current = 0;
        noiseFloorRef.current = Math.max(
          30,
          Math.min(1000, noiseFloorRef.current * 0.97 + rms * 0.03),
        );
      }
      return;
    }

    utteranceRef.current.push(frame);
    utteranceMsRef.current += FRAME_MS;
    if (loud) {
      voicedMsRef.current += FRAME_MS;
      silenceMsRef.current = 0;
    } else {
      silenceMsRef.current += FRAME_MS;
    }
    if (silenceMsRef.current >= SILENCE_END_MS || utteranceMsRef.current >= MAX_UTTERANCE_MS) {
      finalizeUtterance();
    }
  };

  const finalizeUtterance = () => {
    const frames = utteranceRef.current ?? [];
    const voicedMs = voicedMsRef.current;
    const totalMs = utteranceMsRef.current;
    resetVad();
    setLevel(0);
    if (voicedMs < MIN_VOICED_MS) {
      log(`発話を破棄（有声 ${voicedMs}ms < ${MIN_VOICED_MS}ms）`);
      return;
    }
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const totalSamples = frames.reduce((acc, frame) => acc + frame.length, 0);
    const merged = new Float32Array(totalSamples);
    let offset = 0;
    for (const frame of frames) {
      merged.set(frame, offset);
      offset += frame.length;
    }
    const pcm = downsampleTo16kPcm(merged, ctx.sampleRate);
    log(`発話確定（全体 ${totalMs}ms、有声 ${voicedMs}ms）→ STT送信 ${pcm.byteLength} bytes`);
    setPhase("recognizing");
    void transcribeAndSend(pcm);
  };

  const transcribeAndSend = async (pcm: ArrayBuffer) => {
    const callToken = callTokenRef.current;
    const started = performance.now();
    try {
      const response = await voiceFetch(
        "/stt",
        {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: pcm,
        },
        60000,
      );
      const roundtripMs = Math.round(performance.now() - started);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const data = (await response.json()) as {
        ok?: boolean;
        text?: string;
        ms?: number;
        error?: string;
      };
      if (typeof data.ms === "number") setSttMs(data.ms);
      const text = (data.text ?? "").trim();
      log(
        `STT結果（生成 ${data.ms ?? "?"}ms、往復 ${roundtripMs}ms）: 「${text}」`,
      );
      if (callToken !== callTokenRef.current || !inCallRef.current) return;
      if (!text) {
        setPhase("listening", "聞き取れなかった。もう一度どうぞ");
        resetVad();
        return;
      }
      setUserSubtitle(text);
      await sendTurn(text);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log(`STT失敗: ${message}`);
      if (callToken !== callTokenRef.current || !inCallRef.current) return;
      setError(`音声認識に失敗した（${message}）。もう一度話しかけてみて。`);
      enterListening("STT失敗後");
    }
  };

  const setupCapture = async (
    ctx: AudioContext,
    stream: MediaStream,
  ): Promise<boolean> => {
    const source = ctx.createMediaStreamSource(stream);
    sourceNodeRef.current = source;
    const silentGain = ctx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(ctx.destination);
    silentGainRef.current = silentGain;

    // Preferred: AudioWorklet via blob URL.
    try {
      const worklet = (
        ctx as unknown as {
          audioWorklet?: { addModule: (url: string) => Promise<void> };
        }
      ).audioWorklet;
      const WorkletNodeCtor = (
        window as unknown as {
          AudioWorkletNode?: new (
            ctx: AudioContext,
            name: string,
          ) => CaptureNodeLike & {
            port: { onmessage: ((event: MessageEvent) => void) | null };
          };
        }
      ).AudioWorkletNode;
      if (!worklet || !WorkletNodeCtor) {
        throw new Error("AudioWorklet 非対応");
      }
      const blobUrl = URL.createObjectURL(
        new Blob([WORKLET_SOURCE], { type: "application/javascript" }),
      );
      try {
        await worklet.addModule(blobUrl);
      } finally {
        URL.revokeObjectURL(blobUrl);
      }
      const node = new WorkletNodeCtor(ctx, "muse-call-capture");
      node.port.onmessage = (event: MessageEvent) => {
        if (event.data instanceof Float32Array) onSamplesRef.current(event.data);
      };
      source.connect(node as unknown as AudioNode);
      node.connect(silentGain);
      captureNodeRef.current = node;
      setCaptureMode("worklet");
      log("キャプチャ方式: AudioWorklet");
      return true;
    } catch (e) {
      log(
        `AudioWorklet が使えない（${e instanceof Error ? e.message : String(e)}）。ScriptProcessorNode にフォールバック`,
      );
    }

    // Fallback: ScriptProcessorNode (deprecated but widely available).
    try {
      const processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        onSamplesRef.current(new Float32Array(channel));
      };
      source.connect(processor);
      processor.connect(silentGain);
      captureNodeRef.current = processor;
      setCaptureMode("script");
      log("キャプチャ方式: ScriptProcessorNode");
      return true;
    } catch (e) {
      log(
        `ScriptProcessorNode も使えない（${e instanceof Error ? e.message : String(e)}）`,
      );
      setCaptureMode("none");
      return false;
    }
  };

  const teardownCapture = () => {
    try {
      captureNodeRef.current?.disconnect();
    } catch {
      // Already disconnected.
    }
    captureNodeRef.current = null;
    try {
      sourceNodeRef.current?.disconnect();
    } catch {
      // Already disconnected.
    }
    sourceNodeRef.current = null;
    try {
      silentGainRef.current?.disconnect();
    } catch {
      // Already disconnected.
    }
    silentGainRef.current = null;
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    resetVad();
    setLevel(0);
  };

  // --- Speech synthesis playback ----------------------------------------------

  const stopPlayback = () => {
    for (const source of playbackSourcesRef.current) {
      try {
        source.onended = null;
        source.stop();
      } catch {
        // Already stopped.
      }
      try {
        source.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    playbackSourcesRef.current = [];
  };

  const fetchTtsBuffer = async (
    ctx: AudioContext,
    chunk: string,
  ): Promise<AudioBuffer> => {
    const response = await voiceFetch(
      "/tts",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: chunk, steps: TTS_STEPS }),
      },
      90000,
    );
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const synthMs = response.headers.get("X-Synth-Ms");
    if (synthMs) setTtsSynthMs(Math.round(Number(synthMs)));
    const bytes = await response.arrayBuffer();
    return ctx.decodeAudioData(bytes.slice(0));
  };

  // Speak a reply chunk by chunk with one-chunk prefetch.
  // Returns true when at least one chunk actually played.
  const speakText = async (reply: string, source: string): Promise<boolean> => {
    setAssistantSubtitle(reply);
    const ctx = ensureAudioContext();
    if (!ctx || !configRef.current) {
      log("読み上げ不可（AudioContext または音声サーバー設定なし）");
      return false;
    }
    await ctx.resume().catch(() => {});
    const token = ++speakTokenRef.current;
    setPhase("speaking");
    const chunks = splitChunks(reply);
    const startedAt = performance.now();
    log(`TTS開始（${source}、${chunks.length}チャンク、${reply.length}字）`);

    let nextStartTime = 0;
    let played = 0;
    let lastEnded: Promise<void> | null = null;
    let totalDuration = 0;

    const fetchChunk = async (
      index: number,
    ): Promise<AudioBuffer | null> => {
      const chunk = chunks[index];
      if (!chunk) return null;
      try {
        return await fetchTtsBuffer(ctx, chunk);
      } catch (e) {
        if (speakTokenRef.current === token) {
          log(
            `TTSチャンク ${index + 1}/${chunks.length} 失敗: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        return null;
      }
    };

    let pending: Promise<AudioBuffer | null> | null = fetchChunk(0);
    for (let i = 0; i < chunks.length; i++) {
      const buffer = pending ? await pending : null;
      if (speakTokenRef.current !== token) return played > 0;
      pending = i + 1 < chunks.length ? fetchChunk(i + 1) : null;
      if (!buffer) continue;
      const sourceNode = ctx.createBufferSource();
      sourceNode.buffer = buffer;
      sourceNode.connect(ctx.destination);
      const startAt = Math.max(ctx.currentTime + 0.06, nextStartTime);
      sourceNode.start(startAt);
      playbackSourcesRef.current.push(sourceNode);
      if (played === 0) {
        const firstAudioMs = Math.round(
          performance.now() - startedAt + (startAt - ctx.currentTime) * 1000,
        );
        setTtsFirstAudioMs(firstAudioMs);
        log(`TTS初音まで ${firstAudioMs}ms`);
      }
      played += 1;
      totalDuration += buffer.duration;
      nextStartTime = startAt + buffer.duration;
      lastEnded = new Promise<void>((resolve) => {
        sourceNode.onended = () => resolve();
      });
      log(
        `TTSチャンク ${i + 1}/${chunks.length} 再生予約（${Math.round(buffer.duration * 1000)}ms）`,
      );
    }

    if (played === 0) {
      log("TTS が1チャンクも再生できなかった");
      return false;
    }

    // Wait for the last chunk, with a watchdog in case onended is lost.
    const watchdogMs = totalDuration * 1000 + 5000;
    await Promise.race([lastEnded ?? Promise.resolve(), sleep(watchdogMs)]);
    if (speakTokenRef.current !== token) return true;
    playbackSourcesRef.current = [];
    log("読み上げ完了");
    return true;
  };

  const finishSpeakingToListening = (reason: string) => {
    if (inCallRef.current && !mutedRef.current) {
      enterListening(reason);
    } else if (inCallRef.current && mutedRef.current) {
      setPhase("idle", "ミュート中");
    } else {
      setPhase("idle");
    }
  };

  const interrupt = () => {
    if (phaseRef.current !== "speaking") return;
    speakTokenRef.current += 1;
    for (const controller of abortControllersRef.current) controller.abort();
    stopPlayback();
    log("割り込み（読み上げ停止）");
    finishSpeakingToListening("割り込み後");
  };

  // --- Conversation turn ----------------------------------------------------

  const sendTurn = async (utteranceText: string) => {
    setPhase("thinking");
    setUserSubtitle(utteranceText);
    setError(null);
    log(`送信: 「${utteranceText}」`);
    const started = performance.now();
    try {
      const result = await api.sendMessage({ text: utteranceText });
      const roundtripMs = Math.round(performance.now() - started);
      setInferenceMs(result.inferenceMs);
      log(`返答受信（生成 ${result.inferenceMs}ms、往復 ${roundtripMs}ms）`);
      void queryClient.invalidateQueries({ queryKey: ["history"] });
      if (result.ok && result.reply) {
        if (configRef.current) {
          const played = await speakText(result.reply, "返答");
          if (!played) {
            setError("返答は届いたけど、音声合成に失敗した。字幕を見てね。");
          }
          finishSpeakingToListening("読み上げ終了後");
        } else {
          setAssistantSubtitle(result.reply);
          finishSpeakingToListening("読み上げなし");
        }
      } else {
        setError(result.error ?? "返答が返ってこなかった。");
        log(`返答エラー: ${result.error ?? "不明"}`);
        finishSpeakingToListening("返答エラー後");
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(`送信に失敗した: ${message}`);
      log(`送信失敗: ${message}`);
      finishSpeakingToListening("送信失敗後");
    }
  };

  // --- Call controls --------------------------------------------------------

  const requestWakeLock = async () => {
    try {
      const nav = navigator as unknown as {
        wakeLock?: { request: (type: "screen") => Promise<WakeLockSentinelLike> };
      };
      wakeLockRef.current = (await nav.wakeLock?.request("screen")) ?? null;
    } catch {
      // Wake lock is best-effort only.
    }
  };

  const startCall = () => {
    setError(null);
    if (!configRef.current) {
      log("発信タップ（音声サーバー未接続のため開始できない）");
      setError(
        "音声サーバー未接続だよ。接続が用意できるまでは、キーボードからテキストで話しかけてね。",
      );
      setKeyboardOpen(true);
      return;
    }
    // Create/resume the AudioContext inside the tap so playback is unlocked.
    const ctx = ensureAudioContext();
    if (!ctx) {
      setError("この環境では音声再生（AudioContext）が使えない。テキストで話しかけてね。");
      setKeyboardOpen(true);
      return;
    }
    void ctx.resume().catch(() => {});
    mutedRef.current = false;
    setMuted(false);
    inCallRef.current = true;
    setInCall(true);
    void requestWakeLock();
    const callToken = ++callTokenRef.current;
    log("発信タップ");
    void connectCall(ctx, callToken);
  };

  const connectCall = async (ctx: AudioContext, callToken: number) => {
    setPhase("connecting", "マイクを取得中");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (e) {
      const name = e instanceof Error ? e.name : "不明";
      setMicState("denied");
      setMicErrorName(name);
      log(`getUserMedia 失敗: ${name}（${e instanceof Error ? e.message : String(e)}）`);
      if (callToken !== callTokenRef.current) return;
      inCallRef.current = false;
      setInCall(false);
      setPhase("idle");
      setError(
        `マイクを使えない（${name}）。マイク許可を確認して、もう一度発信してね。テキスト入力は使えるよ。`,
      );
      setKeyboardOpen(true);
      return;
    }
    setMicState("ok");
    setMicErrorName(null);
    streamRef.current = stream;
    const track = stream.getAudioTracks()[0];
    log(
      `getUserMedia 成功（track=${track?.label || "?"}、sampleRate=${ctx.sampleRate}）`,
    );
    if (track) {
      track.onended = () => {
        log("マイク track が終了した");
        if (inCallRef.current && phaseRef.current === "listening") {
          setPhase("idle", "マイクが切れた");
          setError("マイクが切れた。切断して、もう一度発信してね。");
        }
      };
    }
    if (callToken !== callTokenRef.current) {
      teardownCapture();
      return;
    }

    const captureOk = await setupCapture(ctx, stream);
    if (callToken !== callTokenRef.current) {
      teardownCapture();
      return;
    }
    if (!captureOk) {
      inCallRef.current = false;
      setInCall(false);
      teardownCapture();
      setPhase("idle");
      setError(
        "マイク音声の取得方式（AudioWorklet / ScriptProcessorNode）がどちらも使えない。診断ログを見てね。テキスト入力は使えるよ。",
      );
      setKeyboardOpen(true);
      return;
    }

    setPhase("connecting", "音声サーバーに接続中");
    let health = await checkHealth("発信時");
    if (callToken !== callTokenRef.current) return;
    if (!health) {
      inCallRef.current = false;
      setInCall(false);
      teardownCapture();
      setPhase("idle");
      setError(
        "音声サーバーに繋がらなかった。少し待ってからもう一度発信するか、テキストで話しかけてね。",
      );
      return;
    }
    // First call after server start: models may still be loading.
    const waitStarted = Date.now();
    while (!health.ready && Date.now() - waitStarted < 45000) {
      setPhase("connecting", "音声サーバーのモデル準備中");
      await sleep(1500);
      if (callToken !== callTokenRef.current) return;
      const next = await checkHealth("準備待ち");
      if (callToken !== callTokenRef.current) return;
      if (!next) break;
      health = next;
    }
    if (!health.ready) {
      log("モデル準備が終わらないまま挨拶へ進む（合成側で待つ）");
    }

    const played = await speakText("もしもし、聞こえてるよ。", "発信の挨拶");
    if (callToken !== callTokenRef.current) return;
    if (!played) {
      setError("挨拶の音声合成に失敗したけど、聞き取りは始めるね。話しかけてみて。");
    }
    finishSpeakingToListening("挨拶の後");
  };

  const hangUp = () => {
    callTokenRef.current += 1;
    speakTokenRef.current += 1;
    inCallRef.current = false;
    setInCall(false);
    for (const controller of abortControllersRef.current) controller.abort();
    stopPlayback();
    teardownCapture();
    void audioCtxRef.current?.suspend().catch(() => {});
    void wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
    mutedRef.current = false;
    setMuted(false);
    setKeyboardOpen(false);
    log("切断");
    setPhase("idle");
  };

  const toggleMute = () => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    log(next ? "ミュートON" : "ミュートOFF");
    if (next) {
      resetVad();
      setLevel(0);
      if (phaseRef.current === "listening") setPhase("idle", "ミュート中");
    } else if (inCallRef.current && phaseRef.current === "idle") {
      enterListening("ミュート解除");
    }
  };

  const testVoice = () => {
    if (phaseRef.current === "thinking" || phaseRef.current === "recognizing") return;
    setError(null);
    if (!configRef.current) {
      setError("音声サーバー未接続だよ。接続が用意できてから試してね。");
      log("音声テスト不可（未接続）");
      return;
    }
    const ctx = ensureAudioContext();
    if (ctx) void ctx.resume().catch(() => {});
    log("音声テスト（タップ）");
    void (async () => {
      const played = await speakText("音声テストです。聞こえていますか。", "音声テスト");
      if (!played) setError("音声テストの合成・再生に失敗した。診断ログを見てね。");
      finishSpeakingToListening("音声テスト後");
    })();
  };

  const submitText = (event: FormEvent) => {
    event.preventDefault();
    const value = text.trim();
    if (!value) {
      setError("テキストが空だよ。何か書いてから送信してね。");
      return;
    }
    if (phaseRef.current === "thinking" || phaseRef.current === "recognizing") return;
    setText("");
    setKeyboardOpen(false);
    const ctx = ensureAudioContext();
    if (ctx) void ctx.resume().catch(() => {});
    if (phaseRef.current === "speaking") interrupt();
    void sendTurn(value);
  };

  const clearHistory = async () => {
    try {
      await api.clearHistory({});
      setUserSubtitle("");
      setAssistantSubtitle("");
      setConfirmClear(false);
      log("履歴を削除");
      void queryClient.invalidateQueries({ queryKey: ["history"] });
    } catch (e) {
      setError(`履歴を消せなかった: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const messages = history.data?.messages ?? [];
  const statusText = statusDetail
    ? `${PHASE_LABEL[phase]}（${statusDetail}）`
    : PHASE_LABEL[phase];
  const serverLabel =
    serverState === "unconfigured"
      ? "未接続"
      : serverState === "checking"
        ? "確認中"
        : serverState === "down"
          ? "応答なし"
          : serverReady
            ? "接続可"
            : "準備中";

  // --- Derived call-screen state (display only) ------------------------------
  const userSpeaking =
    inCall && phase === "listening" && !muted && level > 0.12;
  const headlineStatus = !inCall
    ? serverState === "unconfigured"
      ? "音声サーバー未接続"
      : serverState === "down"
        ? "音声サーバー応答なし"
        : "発信できます"
    : phase === "connecting"
      ? "呼び出し中…"
      : phase === "speaking"
        ? `${assistantName}が話しています"`
        : phase === "thinking"
          ? "考え中…"
          : phase === "recognizing"
            ? "聞き取った声を文字にしています…"
            : muted
              ? "ミュート中"
              : userSpeaking
                ? "あなたが話しています"
                : "通話中";
  const showPulseRing = phase === "connecting" || phase === "speaking";
  const showDots =
    phase === "connecting" || phase === "thinking" || phase === "recognizing";
  const filledSegments = Math.round(Math.min(1, level) * 20);

  return (
    <div className="relative bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <OneScreen className="px-4">
        <header className="flex items-center justify-between pt-1">
          <button
            type="button"
            aria-label="情報（どこに送られているか）"
            onClick={() => setSheet("info")}
            className="-ml-2 flex min-h-11 items-center gap-1 px-2 text-[15px] font-medium text-[var(--accent)] transition-opacity active:opacity-50"
          >
            <InfoIcon />
            情報
          </button>
          <button
            type="button"
            aria-label="診断ログ"
            onClick={() => setSheet("diagnostics")}
            className="-mr-2 flex min-h-11 items-center gap-1 px-2 text-[15px] font-medium text-[var(--accent)] transition-opacity active:opacity-50"
          >
            <ListIcon />
            診断
          </button>
        </header>

        <section aria-label="通話相手" className="text-center">
          <div className="relative mx-auto h-[100px] w-[100px]">
            {showPulseRing && (
              <span
                aria-hidden="true"
                className="call-ring absolute inset-0 rounded-full border-2 border-[var(--accent)]"
              />
            )}
            <button
              type="button"
              aria-label={phase === "speaking" ? "アバター（タップで割り込む）" : "アバター"}
              onClick={interrupt}
              className="flex h-full w-full items-center justify-center overflow-hidden rounded-full border border-[var(--border)] bg-[var(--surface)] transition-transform duration-300"
              style={{
                transform: phase === "speaking" ? "scale(1.03)" : "scale(1)",
              }}
            >
              <BurgerAvatar speaking={phase === "speaking"} />
            </button>
          </div>
          <p className="mt-2 text-[28px] leading-tight font-semibold tracking-tight">
            {assistantName}
          </p>
          <p className="mt-0.5 text-[15px] text-[var(--dim)]" role="status">
            {headlineStatus}
            {inCall && (
              <span className="tabular-nums"> ・ {formatDuration(callSeconds)}</span>
            )}
            {inCall && statusDetail && phase === "connecting" && (
              <span className="block text-[13px]">{statusDetail}</span>
            )}
          </p>

          {/* Voice activity indicator: fixed height so nothing shifts. */}
          <div aria-hidden="true" className="flex h-6 items-center justify-center">
            {phase === "speaking" ? (
              <div className="flex items-center gap-1">
                {[0.5, 0.8, 1, 0.8, 0.5].map((factor, i) => (
                  <span
                    key={i}
                    className="call-bar"
                    style={{
                      width: 4,
                      height: 16 * factor + 4,
                      borderRadius: 2,
                      backgroundColor: "var(--accent)",
                      animationDelay: `${i * 120}ms`,
                    }}
                  />
                ))}
              </div>
            ) : showDots ? (
              <div className="flex items-center gap-1.5">
                {[0, 1, 2].map((i) => (
                  <span
                    key={i}
                    className="call-dot h-2 w-2 rounded-full bg-[var(--dim)]"
                    style={{ animationDelay: `${i * 180}ms` }}
                  />
                ))}
              </div>
            ) : inCall && !muted ? (
              <div className="flex w-full max-w-[200px] items-center gap-[3px]">
                {Array.from({ length: 20 }, (_, i) => (
                  <span
                    key={i}
                    className="h-1.5 flex-1 rounded-full transition-colors duration-100"
                    style={{
                      backgroundColor:
                        i < filledSegments ? "var(--accent)" : "var(--border)",
                    }}
                  />
                ))}
              </div>
            ) : (
              <div className="flex w-full max-w-[200px] items-center gap-[3px] opacity-0">
                <span className="h-1.5 flex-1 rounded-full bg-[var(--border)]" />
              </div>
            )}
          </div>
        </section>

        <OneScreen.Fill>
          <section
            aria-label="字幕"
            className="flex h-full min-h-0 flex-col overflow-y-auto px-1 py-1 text-center"
          >
            <div className="m-auto w-full">
            {!subtitlesOn ? (
              <p className="text-[15px] text-[var(--dim)]">字幕はオフだよ。</p>
            ) : (
              <>
                {userSubtitle && (
                  <p className="line-clamp-2 text-sm leading-relaxed text-[var(--dim)]">
                    <span className="font-medium">あなた</span>
                    <span className="mx-1.5" aria-hidden="true">
                      ·
                    </span>
                    {userSubtitle}
                  </p>
                )}
                {assistantSubtitle && (
                  <p className="mt-2 text-[18px] leading-[1.55] font-medium text-balance">
                    {assistantSubtitle}
                  </p>
                )}
                {!assistantSubtitle && !userSubtitle && (
                  <p className="text-[15px] text-[var(--dim)]">
                    {inCall
                      ? phase === "connecting"
                        ? "接続しているよ…"
                        : "話しかけてみて。"
                      : configured
                        ? "発信ボタンを押すと通話が始まるよ。"
                        : "音声サーバー未接続。テキストでは話せるよ。"}
                  </p>
                )}
              </>
            )}
            </div>
          </section>
        </OneScreen.Fill>

        {serverState === "unconfigured" && (
          <div className="mt-2 flex items-center gap-3 rounded-2xl bg-[var(--surface)] px-4 py-2.5 text-sm leading-relaxed">
            <p className="flex-1">
              音声サーバー未接続。音声通話はまだ使えないけど、テキストでは話せるよ。
            </p>
            <button
              type="button"
              onClick={() => setKeyboardOpen(true)}
              className="min-h-11 shrink-0 rounded-full bg-[var(--accent)] px-4 font-semibold text-[var(--on-accent)] transition-transform active:scale-95"
            >
              テキスト入力
            </button>
          </div>
        )}
        {serverState === "down" && configured && (
          <div className="mt-2 flex items-center gap-3 rounded-2xl bg-[var(--surface)] px-4 py-2.5 text-sm leading-relaxed">
            <p className="flex-1">音声サーバーに応答がない。テキストでは話せるよ。</p>
            <button
              type="button"
              onClick={() => void checkHealth("手動再確認")}
              className="min-h-11 shrink-0 rounded-full bg-[var(--control)] px-4 font-medium transition-transform active:scale-95"
            >
              再確認
            </button>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-2 flex items-center gap-1 rounded-2xl bg-[var(--danger-bg)] py-1 pr-1 pl-4 text-sm leading-relaxed text-[var(--danger-text)]"
          >
            <p className="flex-1 py-2">{error}</p>
            <button
              type="button"
              aria-label="エラーを閉じる"
              className="flex min-h-11 min-w-11 shrink-0 items-center justify-center text-lg font-semibold transition-opacity active:opacity-50"
              onClick={() => setError(null)}
            >
              ×
            </button>
          </div>
        )}

        {keyboardOpen && (
          <form onSubmit={submitText} className="mt-3 flex items-center gap-2">
            <input
              {...FIELDS.sendMessage.text}
              ref={textInputRef}
              aria-label="テキストで話しかける"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="テキストで話しかける"
              className="min-h-11 flex-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-4 text-base outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
            />
            <button
              type="submit"
              aria-label="送信"
              disabled={phase === "thinking" || phase === "recognizing"}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)] transition-transform active:scale-95 disabled:opacity-40"
            >
              <ArrowUpIcon />
            </button>
          </form>
        )}

        <div className="flex min-h-11 items-center justify-center pt-1">
          {phase === "speaking" && (
            <button
              type="button"
              onClick={interrupt}
              className="min-h-11 rounded-full bg-[var(--control)] px-4 text-[15px] font-medium transition-transform active:scale-95"
            >
              割り込む（読み上げ停止）
            </button>
          )}
          {inCall && phase === "idle" && !muted && (
            <button
              type="button"
              onClick={() => enterListening("手動再開")}
              className="min-h-11 rounded-full bg-[var(--control)] px-4 text-[15px] font-medium transition-transform active:scale-95"
            >
              聞き取り開始
            </button>
          )}
        </div>

        <div
          className="mx-auto grid w-full max-w-[320px] grid-cols-4 gap-2 pt-1"
          aria-label="通話コントロール"
        >
          <ControlButton
            label={muted ? "ミュート中" : "ミュート"}
            ariaLabel={muted ? "ミュート解除" : "ミュート"}
            active={muted}
            activeColor="var(--danger)"
            onClick={toggleMute}
          >
            {muted ? <MicOffIcon /> : <MicIcon />}
          </ControlButton>
          <ControlButton
            label="字幕"
            ariaLabel={subtitlesOn ? "字幕をオフにする" : "字幕をオンにする"}
            active={subtitlesOn}
            onClick={() => setSubtitlesOn((v) => !v)}
          >
            <CcIcon />
          </ControlButton>
          <ControlButton
            label="キーボード"
            ariaLabel={keyboardOpen ? "テキスト入力を閉じる" : "テキスト入力を開く"}
            active={keyboardOpen}
            onClick={() => setKeyboardOpen((v) => !v)}
          >
            <KeyboardIcon />
          </ControlButton>
          <ControlButton
            label="履歴"
            ariaLabel="会話履歴を開く"
            onClick={() => setSheet("history")}
          >
            <HistoryIcon />
          </ControlButton>
        </div>

        <div className="flex flex-col items-center pt-3">
          {inCall ? (
            <button
              type="button"
              aria-label="切断する"
              onClick={hangUp}
              className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--danger)] text-white transition-transform active:scale-95"
            >
              <PhoneIcon hangUp />
            </button>
          ) : (
            <button
              type="button"
              aria-label="発信する"
              onClick={startCall}
              className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--on-accent)] transition-transform active:scale-95"
            >
              <PhoneIcon />
            </button>
          )}
          <p className="mt-1 text-xs text-[var(--dim)]">{inCall ? "切断" : "発信"}</p>
        </div>

        <footer className="truncate pt-1.5 pb-2 text-center text-[11px] text-[var(--dim)]">
          音声サーバー: {serverLabel}
          {healthRttMs !== null && <> ・ RTT {healthRttMs}ms</>}
          {ttsFirstAudioMs !== null && <> ・ TTS初音 {ttsFirstAudioMs}ms</>}
        </footer>
      </OneScreen>

      {sheet !== "none" && (
        <div
          className="absolute inset-0 z-10 flex flex-col bg-[var(--bg)] px-5"
          role="dialog"
          aria-label={sheet === "history" ? "会話履歴" : sheet === "info" ? "情報" : "診断ログ"}
        >
          <SafeAreaTopScrim backgroundColor="var(--bg)" />
          <div className="flex items-center justify-between pt-3 pb-2">
            <p className="text-[22px] font-semibold tracking-tight">
              {sheet === "history" ? "会話履歴" : sheet === "info" ? "情報" : "診断ログ"}
            </p>
            <button
              type="button"
              aria-label="閉じる"
              onClick={() => setSheet("none")}
              className="flex min-h-11 min-w-11 items-center justify-center rounded-full bg-[var(--control)] transition-transform active:scale-95"
            >
              <CloseIcon />
            </button>
          </div>

          {sheet === "history" && (
            <>
              <div
                ref={historyScrollRef}
                className="min-h-0 flex-1 overflow-y-auto py-2"
                aria-label="会話履歴一覧"
              >
                {history.isPending && (
                  <p className="text-sm text-[var(--dim)]">履歴を読み込み中…</p>
                )}
                {history.error && (
                  <p className="text-sm text-[var(--danger-text)]">
                    履歴を読み込めなかった: {String(history.error)}
                  </p>
                )}
                {!history.isPending && messages.length === 0 && (
                  <p className="text-sm text-[var(--dim)]">まだ会話はないよ。</p>
                )}
                <ul className="space-y-3">
                  {messages.map((message) => (
                    <li
                      key={message.id}
                      className={
                        message.role === "user" ? "flex justify-end" : "flex justify-start"
                      }
                    >
                      <div
                        className={
                          message.role === "user"
                            ? "max-w-[85%] rounded-[20px] bg-[var(--accent)] px-3.5 py-2 text-[var(--on-accent)]"
                            : "max-w-[85%] rounded-[20px] bg-[var(--control)] px-3.5 py-2"
                        }
                      >
                        <p className="text-xs opacity-70">
                          {message.role === "user" ? "あなた" : assistantName}
                        </p>
                        <p className="text-base leading-relaxed">{message.text}</p>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="pb-safe flex justify-center py-3">
                {confirmClear ? (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void clearHistory()}
                      className="min-h-11 rounded-full bg-[var(--danger)] px-5 font-semibold text-white transition-transform active:scale-95"
                    >
                      本当に消す
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClear(false)}
                      className="min-h-11 rounded-full bg-[var(--control)] px-4 text-[15px] font-medium transition-transform active:scale-95"
                    >
                      やめる
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClear(true)}
                    className="min-h-11 px-4 text-sm text-[var(--dim)] underline"
                  >
                    履歴を消す
                  </button>
                )}
              </div>
            </>
          )}

          {sheet === "info" && (
            <div className="min-h-0 flex-1 overflow-y-auto pb-6 text-base leading-relaxed">
              <p className="font-semibold">どこに送られているか</p>
              <ol className="mt-2 list-decimal space-y-2 pl-6">
                <li>
                  あなたの声は、発話ごとに音声データ（PCM）として、MuseのVMで動く音声サーバーへ送られて文字になる。経路は認証トークン付きの暗号化接続（dev
                  tunnel経由）で、音声は保存されない。
                </li>
                <li>
                  文字だけが、Muse環境内のこのSpaceのactionを通ってClaudeモデルに送られる。
                </li>
                <li>会話履歴は、このSpaceの中に文字で保存される（履歴シートから消せる）。</li>
                <li>
                  返答文は音声サーバーで音声合成され、この画面で再生される。
                </li>
              </ol>

              <p className="mt-6 font-semibold">ぼくと繋がっているの？</p>
              <p className="mt-2">
                この画面はClaudeモデルに直接問い合わせているよ。ただし、チャット本体の記憶やツールとは別の経路で、渡しているのは通話用の人格設定と直近の通話履歴（最大20件）だけ。だから話題は通話の中では引き継がれるけど、「昨日のあれ」のようなチャット側の記憶はここには入っていない。
              </p>

              <p className="mt-6 font-semibold">音声サーバー未接続のとき</p>
              <p className="mt-2">
                現在の状態: {serverLabel}。未接続の間は音声通話は使えないけど、キーボードからテキストで話しかけると返答は返ってくるよ（音声サーバー接続後は、その返答も声で読まれる）。
              </p>

              <p className="mt-6 font-semibold">音声が出ないとき</p>
              <p className="mt-2">
                下のボタンで読み上げだけを試せる。鳴らない場合は、診断シートのログ（TTS初音まで進んでいるか）を見てね。
              </p>
              <button
                type="button"
                onClick={testVoice}
                className="mt-3 min-h-11 rounded-full bg-[var(--accent)] px-6 font-semibold text-[var(--on-accent)] transition-transform active:scale-95"
              >
                音声テスト
              </button>
            </div>
          )}

          {sheet === "diagnostics" && (
            <>
              <div className="text-sm leading-relaxed text-[var(--dim)]">
                状態: {statusText}
                {inCall ? ` ・ 通話 ${formatDuration(callSeconds)}` : " ・ 通話していない"}
                <br />
                音声サーバー: {serverLabel}
                {configHost && <>（{configHost}）</>}
                {healthRttMs !== null && <> ・ healthz RTT {healthRttMs}ms</>}
                <br />
                マイク:{" "}
                {micState === "ok"
                  ? "取得済み"
                  : micState === "denied"
                    ? `使えない（${micErrorName ?? "?"}）`
                    : "未取得"}
                {" ・ "}キャプチャ:{" "}
                {captureMode === "worklet"
                  ? "AudioWorklet"
                  : captureMode === "script"
                    ? "ScriptProcessorNode"
                    : captureMode === "none"
                      ? "使えない"
                      : "未判定"}
                {audioSampleRate !== null && <> ・ AudioContext {audioSampleRate}Hz</>}
                <br />
                STT: {sttMs !== null ? `${sttMs}ms` : "—"} ・ 返答生成:{" "}
                {inferenceMs !== null ? `${inferenceMs}ms` : "—"} ・ TTS初音:{" "}
                {ttsFirstAudioMs !== null ? `${ttsFirstAudioMs}ms` : "—"} ・ TTS合成:{" "}
                {ttsSynthMs !== null ? `${ttsSynthMs}ms` : "—"}
              </div>
              <div className="flex flex-wrap gap-2 py-3">
                <button
                  type="button"
                  onClick={testVoice}
                  className="min-h-11 shrink-0 rounded-full bg-[var(--accent)] px-4 font-semibold whitespace-nowrap text-[var(--on-accent)] transition-transform active:scale-95"
                >
                  音声テスト
                </button>
                <button
                  type="button"
                  onClick={() => void checkHealth("診断シート")}
                  className="min-h-11 shrink-0 rounded-full bg-[var(--control)] px-4 font-medium whitespace-nowrap transition-transform active:scale-95"
                >
                  healthz確認
                </button>
                <button
                  type="button"
                  onClick={() => setLogs([])}
                  className="min-h-11 shrink-0 rounded-full bg-[var(--control)] px-4 font-medium whitespace-nowrap transition-transform active:scale-95"
                >
                  ログを消す
                </button>
              </div>
              <div
                className="pb-safe mb-3 min-h-0 flex-1 overflow-y-auto rounded-2xl bg-[var(--surface)] px-3.5 py-3"
                aria-label="診断イベントログ"
              >
                {logs.length === 0 ? (
                  <p className="text-sm text-[var(--dim)]">
                    まだログはないよ。発信すると、接続・認識・読み上げのイベントがここに残る。
                  </p>
                ) : (
                  <ul className="space-y-1 font-mono text-xs leading-relaxed">
                    {logs.map((entry) => (
                      <li key={entry.id}>
                        <span className="text-[var(--dim)]">{entry.time}</span> {entry.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ControlButton({
  label,
  ariaLabel,
  active = false,
  activeColor,
  onClick,
  children,
}: {
  label: string;
  ariaLabel: string;
  active?: boolean;
  activeColor?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center">
      <button
        type="button"
        aria-label={ariaLabel}
        aria-pressed={active}
        onClick={onClick}
        className="flex h-14 w-14 items-center justify-center rounded-full transition-transform active:scale-95"
        style={
          active
            ? {
                backgroundColor: activeColor ?? "var(--accent)",
                color: "#ffffff",
              }
            : {
                backgroundColor: "var(--control)",
                color: "var(--text)",
              }
        }
      >
        {children}
      </button>
      <span className="mt-1 text-xs text-[var(--dim)]">{label}</span>
    </div>
  );
}

// Flat hamburger character: bun, patty, stick arms/legs. The mouth opens
// while he is speaking so the state reads from the avatar itself.
function BurgerAvatar({ speaking }: { speaking: boolean }) {
  return (
    <svg
      width="80"
      height="80"
      viewBox="0 0 120 120"
      aria-hidden="true"
      role="presentation"
    >
      {/* stick legs */}
      <line x1="48" y1="92" x2="44" y2="106" stroke="#8a5a33" strokeWidth="4" strokeLinecap="round" />
      <line x1="72" y1="92" x2="76" y2="106" stroke="#8a5a33" strokeWidth="4" strokeLinecap="round" />
      {/* stick arms */}
      <line x1="26" y1="72" x2="12" y2="82" stroke="#8a5a33" strokeWidth="4" strokeLinecap="round" />
      <line x1="94" y1="72" x2="108" y2="82" stroke="#8a5a33" strokeWidth="4" strokeLinecap="round" />
      {/* top bun */}
      <path d="M24 58 a36 30 0 0 1 72 0 Z" fill="#dfa04e" />
      {/* sesame */}
      <ellipse cx="44" cy="42" rx="3.4" ry="2" fill="#f6ddae" transform="rotate(-18 44 42)" />
      <ellipse cx="62" cy="35" rx="3.4" ry="2" fill="#f6ddae" transform="rotate(8 62 35)" />
      <ellipse cx="78" cy="44" rx="3.4" ry="2" fill="#f6ddae" transform="rotate(20 78 44)" />
      {/* lettuce */}
      <path
        d="M22 60 q6 6 12 0 q6 6 12 0 q6 6 12 0 q6 6 12 0 q6 6 12 0 q6 6 12 0 l0 4 l-72 0 Z"
        fill="#7cb35c"
      />
      {/* patty */}
      <rect x="24" y="64" width="72" height="15" rx="7.5" fill="#7a4a2b" />
      {/* bottom bun */}
      <path d="M26 81 h68 a4 4 0 0 1 -4 10 h-60 a4 4 0 0 1 -4 -10 Z" fill="#dfa04e" />
      {/* face on the patty */}
      <circle cx="48" cy="70" r="3" fill="#fff7ea" />
      <circle cx="72" cy="70" r="3" fill="#fff7ea" />
      {speaking ? (
        <ellipse cx="60" cy="76" rx="4.5" ry="3.4" fill="#fff7ea" />
      ) : (
        <path
          d="M54 74.5 q6 5 12 0"
          fill="none"
          stroke="#fff7ea"
          strokeWidth="2.6"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

function ArrowUpIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </svg>
  );
}

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

function PhoneIcon({ hangUp = false }: { hangUp?: boolean }) {
  return (
    <svg
      width="28"
      height="28"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={hangUp ? { transform: "rotate(135deg)" } : undefined}
    >
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function MicIcon() {
  return (
    <Icon>
      <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
      <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </Icon>
  );
}

function MicOffIcon() {
  return (
    <Icon>
      <line x1="2" x2="22" y1="2" y2="22" />
      <path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
      <path d="M5 10v2a7 7 0 0 0 12 5" />
      <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
      <path d="M9 9v3a3 3 0 0 0 5.12 2.12" />
      <line x1="12" x2="12" y1="19" y2="22" />
    </Icon>
  );
}

function CcIcon() {
  return (
    <Icon>
      <rect width="20" height="14" x="2" y="5" rx="2" />
      <path d="M10 10.5a2.5 2.5 0 0 0-2.5-2.5A2.5 2.5 0 0 0 5 10.5v3A2.5 2.5 0 0 0 7.5 16a2.5 2.5 0 0 0 2.5-2.5" />
      <path d="M19 10.5a2.5 2.5 0 0 0-2.5-2.5A2.5 2.5 0 0 0 14 10.5v3a2.5 2.5 0 0 0 2.5 2.5 2.5 2.5 0 0 0 2.5-2.5" />
    </Icon>
  );
}

function KeyboardIcon() {
  return (
    <Icon>
      <rect width="20" height="16" x="2" y="4" rx="2" />
      <path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M6 12h.01M18 12h.01M7 16h10" />
    </Icon>
  );
}

function HistoryIcon() {
  return (
    <Icon>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M12 7v5l4 2" />
    </Icon>
  );
}

function InfoIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </svg>
  );
}

function ListIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 6 6 18M6 6l12 12" />
    </svg>
  );
}
