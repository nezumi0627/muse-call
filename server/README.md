# Muse Call 音声サーバー

Space版 Muse Call の音声だけをVM側で処理するサーバー。同一ポート8787で
HTTP API（本線。Spaceフロントからは外部fetchが意図された経路）と
WebSocket API（`Upgrade: websocket` のリクエスト）が共存する。
フロント（Space）がマイクPCMを送り、発話確定ごとに文字起こしを受け取り、
返答文を送ると Supertonic 3 (F1) の音声が返る。
頭脳（ctx.inference）はフロント側のまま。

## 構成

```
Spaceフロント ──HTTPS(fetch)──┐
              ──WSS───────────┤
                              ▼
                       server.py (127.0.0.1:8787, 標準ライブラリのみ)
                          │ JSON-lines (サブプロセス管理・再起動・ping)
                          ▼
                       voice_worker.py (super_try venv)
                         STT: ReazonSpeech Zipformer int8 (sherpa-onnx)
                         TTS: Supertonic 3 F1
```

WSとHTTPは同一workerをロックで直列化して使う（モデル処理が同時に走って
CPUを取り合うことはない）。その代わり、TTS合成中に来たSTTは合成完了まで待つ。

- `server.py` — HTTP+WSサーバー本体。`websockets` 等の依存なし（本番botと共用の
  super_try venv に何も足さないため）。system python3 で動く。RSS ~25MB。
- worker は同梱 `server/voice_worker.py`（元は本番botと共用のものをコピー）。モデル常駐で RSS ~700MB。
  本番bot側でも音声workerが起きると二重常駐になる点に注意。
- サーバー+worker とも nice 10（`MUSE_CALL_NICE` で変更可）で本番を邪魔しない。
- 音声はメモリ内処理のみ、保存しない。トークン・文字起こし本文・TTS本文は
  ログに出さない（長さとmsのみ）。

## 起動・停止

```bash
cd server
./run.sh                                  # フォアグラウンド
nohup ./run.sh >> server.log 2>&1 &       # バックグラウンド
kill <server.py のPID>                    # SIGTERMでworkerごと停止
tail -f server.log                        # ログ
```

systemd で回す場合は同梱 `muse-call-server.service` を
`/etc/systemd/system/` にコピーして `systemctl enable --now muse-call-server`。
ただしVM入れ替えで /etc のunitは消える（正本はこのディレクトリのファイル）。

環境変数: `MUSE_CALL_PORT`(8787) / `MUSE_CALL_HOST`(127.0.0.1) /
`MUSE_CALL_TOKEN` / `MUSE_CALL_TOKEN_FILE` / `MUSE_CALL_WORKER` /
`MUSE_CALL_WORKER_PYTHON` / `MUSE_CALL_NICE`(10) /
`MUSE_CALL_VAD_SILENCE_MS`(700) / `MUSE_CALL_VAD_MIN_SPEECH_MS`(300) /
`MUSE_CALL_VAD_MAX_MS`(30000) / `MUSE_CALL_VAD_MIN_RMS`(400) /
`MUSE_CALL_TTS_VOICE`(F1) / `MUSE_CALL_TTS_STEPS`(5)

## トークン

```bash
python3 gen_token.py            # token.txt (mode 600) を生成、値は表示しない
python3 gen_token.py --show     # フロント設定へ貼る時だけ表示
```

ローテーション = 再生成してサーバー再起動（接続中セッションは切断まで有効）。
トークンが無いとサーバーは起動しない（fail-closed）。`run.sh` は
token.txt が無ければ自動生成する。

## HTTP API（本線）

全レスポンスにCORSヘッダー（`Access-Control-Allow-Origin: *`、
Allow-Methods: GET, POST, OPTIONS、Allow-Headers: authorization, content-type、
Expose-Headers: X-Synth-Ms, X-Audio-Ms）。`OPTIONS *` は204でプリフライト応答
（Max-Age 86400）。接続は1リクエストごとに閉じる（Connection: close）。
エラーは `{"ok":false,"error":"..."}` + HTTPステータス。

| エンドポイント | 認証 | リクエスト | レスポンス |
|---|---|---|---|
| `GET /healthz` | 不要 | — | `{"ok":true,"ready":bool,"worker":"warm"\|"cold"\|"down"}`。情報は最小限。有効な `Authorization: Bearer` を付けるとモデルウォームアップをバックグラウンドで開始する（`ready` が true になるまでポーリング） |
| `POST /stt` | Bearer | body = PCM 16kHz mono s16le（最大30秒=960,000バイト。Content-Length / chunked 両対応） | `{"ok":true,"text":"...","ms":<worker処理ms>,"audio_ms":<音声長>}`。100ms未満は worker を呼ばず `text:""` |
| `POST /tts` | Bearer | JSON `{"text":"...","steps":5}`（text最大1000字、steps任意・1〜20にクランプ） | WAV（48kHz mono s16le、`Content-Type: audio/wav`）+ `X-Synth-Ms` / `X-Audio-Ms` ヘッダー。1リクエスト=1合成（文分割はクライアント側） |

ステータス: 認証失敗401（`WWW-Authenticate: Bearer` 付き）、不正入力400、
未知パス404、メソッド違い405、サイズ超過413、レート制限429、混雑503
（モデル処理の同時実行+待ちが4件を超えた時）、worker失敗500。

レート制限: `/stt`+`/tts` は同一IPで2 req/s・バースト10、`/healthz` は
10 req/s・バースト20。認証失敗はWSと共通で同一IP 5回/分を超えると429。
トークン比較は定数時間（`hmac.compare_digest`）。音声は保存せず、
トークン・本文はログに出さない（method/path/status/ms/サイズのみ）。

フロント側の目安: 起動時にトークン付きで `/healthz` をポーリングして
ウォームアップを走らせ、`ready:true` で通話可能表示。発話区切り（VAD）は
クライアント側で行い、確定した発話PCMを `/stt` へ。返答文は文単位に
分割して `/tts` を順次呼び、返ってきたWAVを順に再生する（割り込み時は
再生停止 + 以降の `/tts` を送らない。合成中の1件はサーバー側で完了まで
走る点に注意）。

## WebSocketプロトコル

接続後5秒以内に認証。ブラウザからは最初のメッセージで、
非ブラウザクライアントは `Authorization: Bearer <token>` ヘッダーでも可。
認証失敗は close 1008、同一IPで5回/分失敗すると upgrade 自体を 429 で拒否。
同時接続は1本（新規の認証済み接続が旧接続を close 4000 で置換）。

### クライアント → サーバー

| 種別 | 内容 |
|---|---|
| text | `{"type":"auth","token":"..."}`（最初のメッセージのみ） |
| binary | PCM 16kHz mono s16le チャンク（推奨20〜100ms毎。最大256KB/メッセージ、256KB/sまで） |
| text | `{"type":"tts","text":"返答文"}`（最大1000字、文単位に分割して順次合成） |
| text | `{"type":"interrupt"}`（TTSキュー破棄。合成中の文も結果を捨てる） |
| text | `{"type":"ping","t":<任意>}` |

### サーバー → クライアント

| 種別 | 内容 |
|---|---|
| text | `{"type":"auth_ok","audio_in":{...},"vad":{...}}` |
| text | `{"type":"ready","warmup":{"ping_ms":..,"stt_load_ms":..,"tts_load_ms":..}}`（モデルロード完了。auth_ok直後から音声送信可、STTはウォームアップ後に処理される） |
| text | `{"type":"speech_start"}` |
| text | `{"type":"transcript","text":"...","ms":<STT所要>,"audio_ms":<発話長>}` |
| text | `{"type":"utterance_discarded","reason":"too_short","voiced_ms":..}` |
| text | `{"type":"tts_audio","sentence_index":0,"sentences":2,"sample_rate":48000,"channels":1,"format":"s16le","audio_ms":..,"synth_ms":..,"text":"文"}` 直後に binary 音声（64KB以下に分割、複数フレームの場合あり。バイト数 = audio_ms×96） |
| text | `{"type":"tts_done","sentences":2,"total_audio_ms":..}` |
| text | `{"type":"tts_interrupted"}` / `{"type":"pong","t":..}` / `{"type":"error","where":"stt|tts|warmup","error":"..."}` |

VAD: 20msフレームのエネルギー判定（適応ノイズフロア付き、最小RMS 400）。
無音700msで発話確定、発話300ms未満は破棄、最大30秒で強制確定。
発話頭300msのプリロールを含む。

フロント側の目安: マイクは AudioWorklet 等で 16kHz mono s16le に変換して
binary送信。受信音声は 48kHz mono s16le なので AudioBuffer に詰めて
文単位で順次再生（`tts_audio` ヘッダーの audio_ms で次文の開始時刻を予約）。
割り込み（バージイン）はフロントで検知して `interrupt` を送り再生を止める。

## 外部公開（トンネル）

まだ公開していない。公開する時は Vyline と同じ devtunnels 構成を流用する:
手順と注意点は `~/workspace/tunnely/README.md` 参照（mitmのWSヘッダ修正が
要る点も同じ）。ポート8787用に `devtunnel port create <tunnel> -p 8787` を
追加し、フロントは `https://<host>-8787.<region>.devtunnels.ms/` へ fetch
する想定（WSなら同ホストへ `wss://`）。匿名アクセスONのトンネルでも、
認証トークンが無いと音声処理は一切できない（`/healthz` の最小情報のみ）。

## 検証

```bash
python3 test_client.py    # サーバー起動中に実行、JSONで実測値を出す
```

不良トークン拒否 / auth→ready / ping RTT / 実音声2発話のVAD区切り+
transcript / 150msの短音破棄 / TTS 2文ストリーミング（バイト数照合）/
interrupt の7項目。

2026-12-12 実測（VM load average 8〜18 の高負荷時、nice 10）:

- ウォームアップ（初回モデルロード）: STT 2.9s / TTS 3.7s（高負荷時は
  STT 18.4s まで伸びた。接続直後に ready を待つUIが要る）
- STT: 4.2秒音声で worker 318ms（低負荷時）〜3,078ms（高負荷時）。
  無音送信完了→transcript は 690ms〜3,577ms
- TTS: 1文（約2秒音声）合成 1,503〜2,491ms、first-audio 2,396〜2,512ms
- ping RTT 中央値 0.5〜2.5ms
- 文字起こし例: 「早くおじいさんにあのおとこの話をきかせたかったのです」
  「ヤンバルクイナとの出会いは十八歳の時だった」（正解とほぼ一致）

遅延はVMのCPU競合に強く支配される。体感が悪ければ `MUSE_CALL_NICE=5` 等で
優先度を上げるか、TTS steps を下げる（品質とトレードオフ）。

2026-12-12 HTTP API追加時の実測（VM load average 17〜30 の極端な高負荷時。
ウォームアップ以降は検証用に `MUSE_CALL_NICE=0` で起動、本番デフォルトは
nice 10 のまま）:

- `GET /healthz`（認証なし）: `{"ok":true,"ready":false,"worker":"down"}`、
  トークン付きでウォームアップ開始→ `cold` → `warm`（ready:true）。
  ウォームアップは ping 400ms / STTロード 14.9s / TTSロード 113.8s
  （nice 10 のままではTTSロードが180sタイムアウトで失敗した。
  高負荷時に初回接続する場合はこの点に注意）
- `POST /stt`（test_wavs/2.wav、6.6秒）: worker 818ms、curl総時間 863ms。
  文字起こしは正解とほぼ一致。空body・50msは `{"ok":true,"text":""}`、
  960,002バイトは413、chunked送信も可
- `POST /tts`（18字）: 合成 5,460ms → 3.48秒WAV（334,410バイト、
  48kHz mono s16le、ヘッダー照合済み）。別文（10字、steps明示）は合成
  1,860ms → 1.81秒音声
- 不正トークン・トークンなしは401、OPTIONSプリフライトは204+CORS一式、
  空text/不正JSON/1001字は400、未知パス404、GET /stt は405
- WS回帰（test_client.py）: 認証・STT 2発話・TTS 1文目まで正常
  （worker STT 1,948〜2,414ms）。TTS 2文目がテスト側60秒タイムアウトを
  超えて中断（1文目合成29.0s。高負荷起因で、WS経路自体は動作確認済み）

## 公開状態と復旧手順（2026-12-12 確立）

- トンネル: `<tunnel-name>.usw3`（匿名connect可、ポート8787/http、トンネル自体の期限は作成から30日）
- 公開URL: https://<tunnel-host>-8787.<region>.devtunnels.ms/
  （Space「Muse Call」の setVoiceConfig に baseUrl + トークン設定済み。
  トンネルを作り直すとサブドメインが変わるので、その場合は再設定が必要）
- 検証例: 公開URL /healthz 200、公開URL経由 POST /tts 200（合成793ms、1.81秒WAV）、worker warm。

### ホストトークンの期限（重要）

`tunnel-host.js` は起動時にCLIからhostスコープトークンを1回だけ取得する。
このトークンの有効期限は **発行から約24時間**（2026-12-12発行分は
2026-12-13 14:35 JST まで）。期限が切れるとホスト接続が落ちて公開URLが
死ぬ可能性がある。自動更新は未実装。

復旧（ログインが生きている場合）:

```bash
pkill -f tunnel-host.js   # 古いホストを止める（ensureは起動中だと再起動しない）
bash server/ensure-call-stack.sh
curl -s https://<tunnel-host>-8787.<region>.devtunnels.ms/healthz
```

### ログイン切れ時の再ログイン

`devtunnel user show` が Not logged in の場合:

```bash
~/workspace/tools-bin/devtunnel/devtunnel user login -g -d
# 表示されたコードを https://github.com/login/device で承認（期限約15分）
```

承認後、上記の復旧手順でホストを再起動する。VM入れ替え後は
音声サーバー・mitm・トンネルホストの全プロセスが消えるため、
ensure-call-stack.sh の再実行が必要（ログイン情報は
~/.local/share/DevTunnels に残るが、期限切れの場合は再ログインから）。

### 自動復旧（2026-12-12 設定）

VM入れ替え・再起動で全プロセスが消えても、以下が自動で復旧する
（ねずぼっと監視と同じ方式。systemd unitはVM入れ替えで消えるため
watchdogが永続化機構）:

- **hook `muse-call-stack-watch`**（60秒間隔、`~/hooks/scripts/muse-call-stack-watch.sh`）:
  ローカルhealthz（ready含む）・mitm・tunnel-host生存をチェックし、
  落ちていたらエージェントを起こして `ensure-call-stack.sh` を実行、
  公開URL healthz の ready:true まで確認する。worker未warm単独は
  3回連続（約3分）で初めて起こす（通常のwarmupで誤発火しない）。
  同じ障害は1回だけ通知し、復旧で状態リセット。
- **cron `muse-call-stack-watchdog`**（毎時、バックストップ）:
  hookが死んだ場合の保険。正常なら無言、落ちていたら ensure 実行。
- **cron `muse-call-tunnel-renew-daily`**（毎朝8:53ごろ）:
  ホストトークン（約24時間期限）の更新専用。上の2つとは別役割。
- `ensure-call-stack.sh` は起動後に認証付きhealthzでworker warm化を
  キックし、readyになるまで最大90秒待つ（初回通話のコールドスタート回避）。
- 通知方針: 復旧成功時は無言。復旧失敗時のみ「ミューズコールの開発」
  チャットへ報告。devtunnelログイン切れ時は自動復旧できず、
  デバイスコードのユーザー承認が必要（その場合はコードを発行して渡す）。

検証（2026-12-12 15:46 JST）: 音声サーバー・mitm・トンネルホストを
全てkill → 約70秒で公開URL healthz が ready:true に自動復旧。
