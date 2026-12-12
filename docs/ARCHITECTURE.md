# アーキテクチャ

## 全体図

```
┌───────────────────────────── iPhone ─────────────────────────────┐
│ Muse Call Space (space/)                                          │
│  ┌──────────────┐   getUserMedia → AudioWorklet → PCM 16kHz       │
│  │ フロント      │   フロントVAD: 無音400msで発話確定                │
│  │ App.tsx      │   POST /stt → text                               │
│  └──────┬───────┘   sendMessage action → 返答文                    │
│         │           返答文をチャンク分割 → POST /tts → WAVを順次再生│
│         │           （1チャンク先読み、割り込みボタン付き）          │
│  ┌──────┴───────┐                                                  │
│  │ サーバーアクション│ sendMessage / gethistory / setVoiceConfig /  │
│  │ actions.ts   │ getVoiceConfig（Space DB: messages, voice_config）│
│  └──────────────┘                                                  │
│  頭脳: ctx.inference.complete()（Claude、同期・ストリーミングなし） │
│  人格: 既定はMuse自身（persona_configで名前・人格を上書き可）。1〜3文・240字以内・最初の文は短く。 │
│  履歴: 直近20件（user + assistant）を毎回プロンプトに含める。       │
└──────────────┬──────────────────────────────┬─────────────────────┘
               │ HTTPS fetch (dev tunnel)     │ actions API
               ▼                              │
┌────────────────────────────────────────────┴─────────────────────┐
│ VM: voice server (server/server.py, 127.0.0.1:8787)               │
│  HTTP API（本線）+ WebSocket API（同一ポート、同一workerを直列化） │
│  認証: Bearer トークン（定数時間比較、失敗はレート制限）            │
│  CORS: *（認証トークン無しでは音声処理は一切できない）              │
│  音声はメモリ内処理のみ。トークン・本文はログに出さない。           │
│        │ JSON-lines（サブプロセス管理・再起動・ping）               │
│        ▼                                                         │
│  voice_worker.py（別venvのPython）                                │
│   STT: sherpa-onnx + ReazonSpeech Zipformer int8（日本語）         │
│   TTS: Supertonic 3、声 F1、steps 4（現行。steps 1/2は不自然と判定）│
└──────────────────────────────────────────────────────────────────┘
```

## データフロー（1ターン）

1. ユーザーが話す → フロントVADが無音400msで発話を確定し、PCMを `POST /stt` へ。
2. 音声サーバーが文字起こしを返す（`{"text": ...}`）。
3. フロントが `sendMessage` アクションを呼ぶ。履歴20件＋人格プロンプトで Claude が返答文を生成（全文待ち、約1.8〜2.3秒）。
4. 返答文をフロントがチャンクに分割（。、！？境界と「、」区切り、約10文字ごと、最大約45文字、単語の途中では切らない）。
5. 各チャンクを `POST /tts`（steps 4）で合成し、WAVを1チャンク先読みで順次再生。
6. ユーザーが割り込みボタンを押すと再生停止＋以降の `/tts` を送らない（合成中の1件はサーバー側で完了まで走る）。

## WebSocket経路（予備）

HTTPと同じworkerを使う別経路。`auth` → `ready` → 音声binary送信 → `transcript` / `tts_audio` 受信。現在フロントはHTTP本線を使っており、WSは `test_client.py` で回帰確認するのみ。

## なぜこの構成か

- Muse本体には電話番号がなく、ライブ音声会話の公式な口もない。Spaceの `ctx.inference` が唯一、Museのモデルそのものに同期で問い合わせられる経路。
- VMのUDPは全面禁止（seccomp）なので Discord VC方式は不可能。HTTP/WebSocketのみ。
- Spaceのフロントから localhost には届かない（egressプロキシが強制注入される）ため、音声サーバーは dev tunnel で公開する必要がある。
- STT/TTSモデルはVM側に置く。iPhone側はマイク取得と再生だけ。

## 捨てた構成

- Discord VC（ねずぼっと）: UDP不可＋DAVE受信の復号が壊れている。そもそも通話相手がねずぼっとになってしまう。
- ブラウザ音声認識＋iOS標準TTS（Kyoko）: 動いたが声が不自然で、2ターン目以降の継続ができなかった。
- Spaceフック経由の往復: 20〜90秒/ターンで通話にならない。
