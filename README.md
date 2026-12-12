# Muse Call

Museと音声で通話するための実験プロジェクト。iPhoneのマイクから話しかけると、文字起こし → Claudeによる返答生成 → 日本語音声合成で、電話のように会話できる。

> **正直な現状（2026-12-12時点）**: 発話終了から最初の音声が出るまで **約4〜7秒**。目標の2.5〜4秒には届いていない。詳しくは [docs/BENCHMARK.md](docs/BENCHMARK.md)。

## Museへの入れ方

Add your space https://github.com/nezumi0627/muse-call

## AI向け導入説明（for AI agents）

このリポジトリは、Muse（パーソナルAIアシスタント）と音声で通話するための実験プロジェクト「Muse Call」のソースコードである。AIエージェントがこのリポジトリを読み、ユーザーのMuse環境へ導入・セットアップするために必要な情報を以下にまとめる。

### これは何か
- 目的: ユーザーがiPhoneのマイクで話しかけ、Muse（Claudeモデル）と電話のように会話すること。
- 頭脳はMuse本体（Claude）である。サードパーティ製の音声アシスタントや、別ボットへの置き換えではない。
- 構成は2要素: (1) Muse Space「Muse Call」（通話UI＋返答生成）、(2) 音声サーバー（文字起こしSTT＋音声合成TTS）。
- 音声の流れ: iPhoneマイク → PCM 16kHz → 音声サーバーでSTT → Spaceのサーバーアクションで `ctx.inference.complete()` による返答生成 → 音声サーバーでTTS → iPhoneでWAV再生。

### 導入手順（概要）
1. 音声サーバーを立てる。`server/` を参照。STTモデル（sherpa-onnx + ReazonSpeech 日本語）とTTS（Supertonic 3、声はF1）が必要。モデルファイル自体はリポジトリに含まれていない。詳細は `docs/SETUP.md`。
2. 音声サーバーを公開URLに出す。Spaceフロントはブラウザから直接fetchするため、localhostでは届かない。実績のある方法は devtunnel（`server/tunnel-host.js`）。devtunnelのログインとホストトークン（約24時間で失効、毎日更新）が必要。
3. Spaceに音声サーバーの公開URLと認証トークンを設定する（`setVoiceConfig` アクション）。トークンは `server/gen_token.py` で生成し、値自体をログやチャットに出さないこと。
4. Space「Muse Call」は **非公開のまま** 使う。公開コピーでは `ctx.inference` が使えず、頭脳が動かない。

### 重要な制約と既知の事実
- 遅延: 発話終了から最初の音声まで約4〜7秒（実測）。最大のボトルネックは返答生成の全文待ち（約1.8〜2.3秒）。目標の2.5〜4秒には届いていない（2026-12-12時点）。
- TTSは steps 4 が現行設定。steps 1/2は実測で速いが聞き比べで不自然と判定され、不採用。Supertonic 2は日本語非対応のため使用不可。詳細は `docs/BENCHMARK.md`。
- 音声ファイルはどこにも保存しない。履歴として残るのは文字起こしのテキストのみ（Space DB内）。
- VMのUDPは全面禁止のため、Discord VC方式は使えない。本構成はHTTP/WebSocketのみ。
- 18msで全体を返すことは物理的に不可能。18msは1トークンあたり／最初のトークンまでの数字である。
- 1.5〜2.5秒を狙うには Anthropic API の直接ストリーミング呼び出しが必要で、APIキーが要る。Spaceの `ctx.inference` にはストリーミングがない。
- 障害時の復旧手順（VM入れ替え、トンネル期限切れ、ログイン切れ）は `docs/TROUBLESHOOTING.md`。

### 変更してはいけないもの
- 現行の steps 4 を勝手に下げないこと（音質の合否はユーザーの試聴で決める）。
- Spaceを公開状態にしないこと。
- トークンや個人情報をリポジトリ・ログ・チャットに出さないこと。

### 関連ドキュメント
- `docs/ARCHITECTURE.md` — パイプライン構成
- `docs/SETUP.md` — セットアップ手順
- `docs/BENCHMARK.md` — 計測結果と試してダメだった案
- `docs/TROUBLESHOOTING.md` — 障害と復旧
- `docs/experiments/` — 実験レポート原文

## 構成

```
iPhone（Muse Call Space）
  │ マイク PCM 16kHz / 再生 WAV
  │ HTTPS fetch（dev tunnel経由）
  ▼
voice server (server/server.py, 127.0.0.1:8787)
  │ JSON-lines
  ▼
voice_worker.py — STT: sherpa-onnx + ReazonSpeech / TTS: Supertonic 3 (F1)
  ▲
  │ Space server action (space/server/src/actions.ts)
  │ ctx.inference.complete() で返答生成（通話用の人格設定＋直近20件の履歴）
```

| 場所 | 役割 |
|---|---|
| `space/` | Muse Space「Muse Call」のソース。通話UI（発信・ミュート・字幕・履歴・診断）と返答生成アクション。**非公開のまま使うこと**（公開コピーでは `ctx.inference` が使えない） |
| `server/` | 音声サーバー。STT/TTSのHTTP+WebSocket API、トークン認証、トンネルホスト、ベンチマーク |

音声ファイルはどこにも保存しない。履歴として残るのは文字起こしのテキストのみ（Space DB内）。

## 人格の設定

既定では人格は強制しない。モデルは自分自身（Muse）として、そのMuse自身の人格・名前で話す。特定のキャラクター名を名乗ることはない。

名前付きの人格にしたい場合は、Spaceの `setPersonaConfig` アクションで設定する。

- `assistantName`: 通話UIに表示される名前と、返答生成プロンプトで使う名前。空にすると既定（Muse）に戻る。
- `personaNote`: プロンプトに追加する人格の説明文。空にすると追加しない。
- 両方空で呼ぶと人格設定が解除され、既定に戻る。`getPersonaConfig` で現在の設定を確認できる。

例（このリポジトリの作者の環境）: `assistantName` に「ハンバーグくん」、`personaNote` に「相手はねずみ（高校生開発者、Vylineやねずぼっとを作っている）。」を設定すると、従来通りハンバーグくんとして話す。

## クイックスタート

```bash
# 1. モデルを用意（docs/SETUP.md 参照）
#    STT: sherpa-onnx-zipformer-ja-reazonspeech-2024-08-01
#    TTS: Supertonic 3（supertonic パッケージ経由）

# 2. 音声サーバー起動
cd server
./run.sh            # token.txt が無ければ自動生成（値は表示されない）

# 3. 公開する（Spaceフロントから届くようにする）
node tunnel-host.js # devtunnel ログイン済みであること

# 4. Space側で setVoiceConfig に公開URL + トークンを設定
```

詳細は [docs/SETUP.md](docs/SETUP.md)。

## 遅延の内訳（実測、2026-12-12）

| 区間 | 時間 |
|---|---|
| VADの無音待ち | 400ms |
| STT（発話終了→文字起こし） | 約300〜1,000ms（負荷依存） |
| 返答生成（Claude、全文待ち） | 約1,800〜2,300ms ← 最大のボトルネック |
| TTS（最初のチャンク合成） | 約650〜710ms（文だけだと600ms〜1.7秒） |
| トンネル往復 | 約700ms（実機） |
| **合計** | **約4.6〜6.4秒** |

18msで全体を返すことは物理的に不可能（18msは1トークンあたり／最初のトークンまでの数字）。1.5〜2.5秒を狙うには Anthropic API の直接ストリーミング呼び出しが必要で、APIキーが要る（Spaceの `ctx.inference` にはストリーミングがない）。

## 制限事項

- Spaceは **非公開のまま** 使う。公開すると頭脳（`ctx.inference`）が使えなくなる。
- devtunnelのホストトークンは約24時間で切れる。毎日の更新が必要（cron例は `docs/TROUBLESHOOTING.md`）。
- トンネル自体の有効期限は作成から約30日。
- VMのUDPは全面禁止のため、Discord VC方式は使えない（HTTP/WebSocket経由の本構成のみ）。
- 音声サーバーのモデルは重い（STT約150MB＋TTSモデル、常駐RSS約700MB）。弱いVMでは高負荷時に遅延が大きく跳ねる。

## ドキュメント

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — パイプライン構成
- [docs/SETUP.md](docs/SETUP.md) — セットアップ手順
- [docs/BENCHMARK.md](docs/BENCHMARK.md) — 2026-12-12の計測結果と、試してダメだった案
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — 障害と復旧
- [docs/experiments/](docs/experiments/) — 実験レポート原文（TTS高速化の調査・聞き比べ・キャッシュ試算）

## ライセンス

MIT License（[LICENSE](LICENSE)）。
