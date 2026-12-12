# Muse Call

Muse（ハンバーグくん）と音声で通話するための実験プロジェクト。iPhoneのマイクから話しかけると、文字起こし → Claudeによる返答生成 → 日本語音声合成で、電話のように会話できる。

> **正直な現状（2026-12-12時点）**: 発話終了から最初の音声が出るまで **約4〜7秒**。目標の2.5〜4秒には届いていない。詳しくは [docs/BENCHMARK.md](docs/BENCHMARK.md)。

## Museへの入れ方

Add your space https://github.com/nezumi0627/muse-call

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
  │ ctx.inference.complete() で返答生成（ハンバーグくん人格＋直近20件の履歴）
```

| 場所 | 役割 |
|---|---|
| `space/` | Muse Space「Muse Call」のソース。通話UI（発信・ミュート・字幕・履歴・診断）と返答生成アクション。**非公開のまま使うこと**（公開コピーでは `ctx.inference` が使えない） |
| `server/` | 音声サーバー。STT/TTSのHTTP+WebSocket API、トークン認証、トンネルホスト、ベンチマーク |

音声ファイルはどこにも保存しない。履歴として残るのは文字起こしのテキストのみ（Space DB内）。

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
