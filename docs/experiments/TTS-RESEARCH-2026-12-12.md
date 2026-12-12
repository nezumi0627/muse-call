# TTS合成のみの高速化 — 調査・実測レポート（2026-12-12）

対象: 文→音声の変換だけ。STT・LLMは対象外。既存Muse Callには一切変更なし。
実験場所: `~/workspace/muse-call-next/`（既存サーバーは読み取り専用で `/tts` にPOSTしたのみ）

## 現状の実測（Supertonic 3, steps 4, ローカル）

| 文 | 合成時間 |
|---|---|
| もしもし（4字） | 610〜861ms |
| こんにちは、元気？（9字） | 702〜777ms |
| 今日はいい天気だね。散歩に行こうか。（18字） | 960〜1,129ms |
| 38字 | 1,500〜1,689ms |

## 実測1: stepsスイープ（Supertonic, 各2回・中央値）

`steps-sweep.json` に生データあり。ローカル `/tts` に steps=1〜5 をPOST。

| 文 | steps 1 | steps 2 | steps 3 | steps 4 | steps 5 |
|---|---|---|---|---|---|
| 4字 | 520ms | 345ms | 445ms | 563ms | 583ms |
| 9字 | 344ms | 407ms | 463ms | 584ms | 662ms |
| 18字 | 395ms | 590ms | 777ms | 902ms | 875ms |
| 38字 | 728ms | 967ms | 1,169ms | 1,305ms | 1,487ms |

- steps 1は steps 4より短文で約0〜240ms、長文で約500〜580ms速い。
- **steps=1でも約300〜350msの固定コストが残る**（テキストエンコーダ＋ボコーダ＋ONNX呼び出しのオーバーヘッド）。
- steps 1の1回目（720ms）と2回目（320ms）のばらつきが大きく、VM負荷の影響を受けやすい。
- 音質の客観比較はできなかった。波形の相関を steps 5 と比べたが、steps 4同士でも相関≈0.06と出たため、Supertonicは実行ごとに乱数で出力が変わる（非決定性）ことが判明し、波形比較は品質の代理指標にならない。**steps 1〜2の音質は人間の試聴による確認が必要（未測定）**。

## 実測2: Piper（ja_JP-hi_fi_captain-medium, CPU, 各3回・中央値）

| 文 | Piper | Supertonic steps 4 | 音声の長さ（Piper / Supertonic） |
|---|---|---|---|
| 4字 | 181ms | 563ms | 1,057ms / 697ms |
| 9字 | 225ms | 584ms | 1,591ms / 836ms |
| 18字 | 667ms | 902ms | 3,332ms / 1,568ms |
| 38字 | 889ms | 1,305ms | 5,886ms / 3,239ms |

- 初音まではPiperが1.4〜3.1倍速い（RTF 0.14〜0.20）。
- ただし**同じ文の読み上げ時間が約1.8倍長い**（話速が遅い）。初音は速いが、言い終わるまでは遅い。
- 声は男性声（hi_fi_captain）。現在の女性声F1とは別人。日本語の女性声で同等のものは未調査。
- 品質の聴き比べは未測定。PiperはVITS系で、Supertonicより「アナウンサー調・平坦」とされる報告がある。

## 実測3: キャッシュ（事前合成WAVの読み出し）

- 300KBのWAVをディスクから読む時間: 中央値 **0.04ms**（最小0.03ms、最大0.15ms、10回）。
- 合成600msに対し、キャッシュヒット時は実質0ms。**4桁速い**。
- ただし完全一致の文にしか効かない。LLMの返答は毎回文面が変わるため、効くのは挨拶・相づち・定型文のみ。ヒット率は未測定（会話履歴の分析が必要）。

## 未測定: Kokoro-82M

- ローカル計測を試みたが、voicesファイルのダウンロードが9バイトのエラーを返し、実行リスクチェックでブロックされたため未測定。
- 公開ベンチマーク（Picovoice, Ryzen 7 5700X）では Kokoro の初音まで 3,658ms。別ベンチではCPU 1スレッドで初音1.45秒、Piper mediumは0.14秒。**このVMでSupertonicより速くなる根拠は薄い**。

## 各案の比較

| 案 | 仕組み | 期待できる時間 | 声質への影響 | 必要なもの | リスク |
|---|---|---|---|---|---|
| A. steps 4→2（推奨） | flow-matchingの反復回数を減らす | 短文−200ms、長文−300〜500ms | 要試聴（未測定）。2 stepsでも自然さを保つ報告あり | 既存サーバーのsteps指定変更のみ（新実験サーバーで） | 負荷が高いとばらつき大 |
| B. 完全一致キャッシュ | 定型文を事前合成して保存 | ヒット時 600ms→0.04ms | なし（同一音声） | キャッシュ層、定型文リスト | ヒット率が低いと効果なし。LLM返答は毎回変わる |
| C. Piperへ乗り換え | 軽量VITSモデル（15〜20M） | 初音1.4〜3.1倍速 | 声が別人（男性）、話速約1.8倍遅い、平坦 | モデル76MB＋pyopenjtalk＋辞書23MB | 声質・キャラの一貫性を失う |
| D. さらに細かいチャンク分割 | 文を2〜3モーラ単位に割って合成 | 逆効果の可能性大 | 区切りで不自然になる | なし | 1回の合成に約300msの固定コストがあるため、分割数を増やすと合計が増える |
| E. ストリーミング合成（音素単位） | 最初の音素から逐次出力 | 初音を100〜200ms級にできる可能性 | 対応モデルが必要（Supertonicは全文一括） | ストリーミング対応モデルへの乗り換え（例：Kyutai Pocket TTS等、未測定） | 実装量大、品質未検証 |
| F. 予測合成 | 返答の最初の句が来た瞬間に合成開始 | 待ち時間を隠蔽できる | なし（確定部分だけ合成） | チャンクTTSと組み合わせ（現行のチャンク化がこれに近い） | 予測が外れると無駄な合成 |
| G. クラウドTTS API | Google/Azure等のAPIに投げる | 合成自体は速いが往復700msが追加で相殺 | 声は選べる | APIキー・課金 | 0円枠では厳しい、遅延が増える |

## 結論・推奨

**推奨は A＋Bの組み合わせ**。声F1を維持したまま、追加費用0円で確実に速くできるのはこの2つだけ。

1. **steps 4→2**: 長文で300〜500ms削減。まず人間の試聴で音質を確認する（steps 1/2/4の聞き比べ）。
2. **定型文キャッシュ**: 「もしもし」「うん」「そうだね」等の挨拶・相づちを事前合成。ヒットすれば600ms→0ms。会話履歴から頻出フレーズを抽出してヒット率を見積もるのが次の実測。
3. Piper（C）は初音は速いが声が別人＋話速が遅いため、F1の声を維持する限り不採用。声を変えてもいい場合のみ再検討。
4. 真のブレークスルー（初音100ms級）にはストリーミング合成対応モデル（E）が必要だが、これは乗り換え＋実装量が大きく、品質も未検証。次の段階の検討課題。

## 次の一手（具体的な実証ステップ）

1. steps 1/2/4の同一文を新実験サーバーで合成し、実機で聞き比べる（音質の合否判定）。
2. Spaceの会話履歴（24件）から頻出する返答の出だし・定型文を抽出し、キャッシュのヒット率を試算する。
3. ヒット率が高ければ、定型文キャッシュ＋steps 2の新実験サーバーを `~/workspace/muse-call-next/` に立て、同じ4文で再計測する。

## 追記：調査子エージェントの報告を統合（2026-12-12）

TTS専門の調査担当からの報告を統合した。以下はウェブ調査の結果であり、このVMでの実測ではない。

### CPU横断ベンチマーク（Xeon Platinum 8272CL・4コア、12〜1712字、5回平均）

| モデル | 平均RTF | 短文（12字）の壁時間 |
|---|---|---|
| Supertonic-3（2 steps） | 0.121 | 0.26秒 |
| Supertonic-3（5 steps） | 0.240 | 0.36秒 |
| Kokoro-82M（ONNX） | 0.642 | 0.76秒 |
| Pocket-TTS（100M） | 0.714 | — |

出典: https://github.com/gauravvij/kokoro-tts-vs-supertonic-3-tts/blob/HEAD/results/benchmark_report.md
→ **Kokoro・Pocket TTSへの乗り換えはCPUではSupertonic 3より遅い**。自分のKokoro未測定と整合する。

### 新たな有望案（自分の実測にはないもの）

| 案 | 根拠 | 備考 |
|---|---|---|
| **Supertonic 2への切り替え** | 同条件で約3.2倍速の実測（i7-12700KF・CPUのみ、声F4）。同一ボイスF1〜F5/M1〜M5・同一APIで切替可 | **最も大きな改善が見込める**。音質の試聴確認が必要。出典: http://claudeers.com/local-voicemode-llm |
| **denoiserのみq8/int8化** | q8 denoiserはfp32と同じWERでメモリ約40%減・約2.6倍速との報告。ボコーダはfp32のまま。sherpa-onnx向けint8版（約120MB）も存在 | このVMでの実測が必要。出典: https://huggingface.co/Rubyra1n/Supertonic-3-ONNX |
| **ONNXスレッド数を1〜2に絞る＋常駐ウォーム維持** | スレッド過多は逆効果の報告が複数。共有VMは実効1.5コア | 現行はintra_op=2・inter_op=1で既に近い設定 |
| **Google Cloud TTS Standard** | 無料枠400万字/月（1返信40字で月10万返信分）。第三者計測の中央値578ms | 往復を足すと合計は現状と同程度。声も変わる。「速さ」の改善手段としては弱い |

### やらない方がよいもの（調査結果）

- Kokoro・Pocket TTSへの乗り換え（CPUでは遅い。Pocket TTSは日本語非対応）
- Fish Speech・Dia（GPU必須/日本語なし）
- OpenAI TTS（tts-1系は2027年1月6日に提供終了予定）
- Style-Bert-VITS2/VOICEVOX系（声が変わり、短文レイテンシの実測なし、導入コスト大）
- Supertonic 3は上流がアーカイブ済みとの記載があり、今後の公式アップデートは期待しにくい

### 修正後の推奨順序

1. **Supertonic 2を試す**（同一ボイスで約3.2倍速の実測。最大の改善見込み。音質は試聴で確認）
2. **steps 4→2**（自分の実測：長文で300〜500ms削減）
3. **denoiserのみq8/int8化**（報告ベースで約2.6倍速。実測が必要）
4. **定型文キャッシュ**（自分の実測：ヒット時0.04ms）
5. それでも不足ならGoogle Cloud TTS Standard（無料枠内）

## 実験ファイル

- `steps-sweep.py` / `steps-sweep.json` — stepsスイープ
- `steps-quality-cache.py` — 波形比較（無効と判明）＋キャッシュ読み出し計測
- `piper-bench.py` — Piper計測
- `kokoro-bench.py` — Kokoro計測（voicesファイル取得失敗のため未完了）
- `voices/ja/ja_JP-hi_fi_captain-medium.onnx(.json)` — Piper日本語音声
- `voices/kokoro/kokoro-v0_19.onnx` — Kokoroモデル（voicesファイルなしのため未使用）
- `.venv-piper/` — 実験用venv（piper-tts, pyopenjtalk, kokoro-onnx, onnxruntime）
- `supertonic2-bench.py` / `download-supertonic2.py` / `voices/supertonic2/` — Supertonic 2（日本語非対応のため計測不能）
- `supertonic3-int8-bench.py` / `supertonic3-int8-bench.json` / `voices/supertonic3-int8/` — sherpa-onnx int8 Supertonic 3 計測
- `supertonic3-fp32-sherpa-bench.py` / `supertonic3-fp32-sherpa-bench.json` / `voices/supertonic3-fp32-sherpa/` — 同条件のfp32対照実験（sherpa経由）
- `supertonic3-denoiserq-bench.json` — denoiserのみ量子化版（差し替え不可のため計測なし、経緯のみ記録）
- `supertonic3-int8-F1-s18-steps4.wav` / `supertonic3-fp32-sherpa-F1-s18-steps4.wav` / `supertonic3-fp32-package-F1-s18-steps4.wav` — 試聴サンプル（s18・F1・steps 4）

---

## 実測4: Supertonic 2 ＋ int8化（2026-12-12 18:46〜19:00 JST）

「革命」候補だった2案をこのVMで実測した。結論から言うと**どちらも不発**。Supertonic 2は日本語そのものが使えず、int8化はfp32より遅かった。

### 4-1. Supertonic 2 — 日本語非対応のため計測不能（採用不可）

- 入手: `supertonic` パッケージ 1.3.1 の公式ローダーで `Supertone/supertonic-2`（pinned revision `75e6727…`）を `voices/supertonic2/` にダウンロード成功（268MB、onnx＋voice_styles F1〜F5/M1〜M5）。ダウンロード自体は実行リスクチェックに止められなかった。
- モデルは正常にロードされた（`supertonic-2`、44.1kHz、ボイス10種を確認）。
- しかし日本語テキストの合成で即エラー：`ValueError: Found 2 unsupported character(s): ['し', 'も']`（`supertonic2-bench.py` のウォームアップで発生）。
- 原因は文字対応表そのもの：`unicode_indexer.json` のカバー率は**ひらがな 0/96、カタカナ 0/96、漢字 0/20992**。Supertonic 2の対応言語は en/ko/es/pt/fr の5言語のみで、**日本語はSupertonic 3で初めて対応した**。同一ボイス・同一APIというREPORT追記節の前提は正しいが、「日本語が使える」という暗黙の前提が誤りだった。
- claudeers.comの「約3.2倍速」（i7-12700KF・CPUのみ）は英語・韓国語での計測とみられ、日本語TTSには転用できない。**Supertonic 2への切り替え案は破棄**。試聴サンプルも作れない（日本語が1文字も通らないため）。
- 副次的な注意：同じ indexer でハングル `한` も未対応と出た（韓国語はジャモ分解など別経路の可能性あり）。本実験の結論（日本語不可）には影響しない。

### 4-2. int8化（sherpa-onnx Supertonic 3 全4グラフ int8）— fp32より約10〜20%遅い

- モデル：sherpa-onnx向けint8版（`sherpa-onnx-supertonic-3-tts-int8-2026-05-11`、全4グラフint8、計約145MB）を `voices/supertonic3-int8/` に配置。sherpa_onnx 2.0.2の `OfflineTts` でロード（`num_threads=2`、本番ワーカーと同一）。声は `voice.bin` の `sid=0` を使用（F1と仮定。sherpaは10スタイルを F1〜F5/M1〜M5 の順に0〜9で持つとみられるが、順序の確証はないため試聴ファイル名にも注記する）。
- 対照実験として、同じsherpa経路でfp32モデル（`~/.cache/supertonic3/onnx` をコピー、`voices/supertonic3-fp32-sherpa/`）も同条件で計測した。ランタイム差を除去した純粋な int8 vs fp32 比較である。
- 言語は `GenerationConfig.extra={"lang": "ja"}`、速度は本番と同じ `speed=1.05`。計測は synthesize＋本番ワーカーと同じ48kHzステレオ化までを含む。

| 文 | int8 steps 4（中央値・範囲） | fp32 steps 4（同sherpa経路） | int8/fp32 | fp32 steps 4（本番 /tts・参考） |
|---|---|---|---|---|
| もしもし（4字） | 612ms（588〜790） | 558ms（549〜772） | 1.10倍遅い | 563ms |
| こんにちは、元気？（9字） | 691ms（686〜723） | 613ms（489〜714） | 1.13倍遅い | 584ms |
| 今日はいい天気だね。散歩に行こうか。（18字） | 983ms（899〜1,027） | 802ms（771〜894） | 1.23倍遅い | 902ms |
| 38字 | 1,689ms（1,300〜1,697） | 1,412ms（1,390〜1,463） | 1.20倍遅い | 1,305ms |

| 文 | int8 steps 2（中央値） | fp32 steps 2（同sherpa経路） | int8/fp32 |
|---|---|---|---|
| 4字 | 343ms（316〜368） | 323ms（294〜393） | 1.06倍遅い |
| 9字 | 411ms（364〜413） | 397ms（307〜400） | 1.03倍遅い |
| 18字 | 497ms（495〜689） | 516ms（504〜563） | 0.96倍（誤差範囲） |
| 38字 | 906ms（788〜954） | 795ms（778〜882） | 1.14倍遅い |

- **int8化はこのVMでは速くならない**。steps 4で全4文がfp32より10〜23%遅く、steps 2でもほぼ同じ。報告の「約2.6倍速」は別環境・別条件の話で、この共有VM（実効1.5コア・メモリ逼迫）では再現しなかった。量子化カーネルのオーバーヘッドが、モデル縮小の恩恵を上回っているとみられる。生データは `supertonic3-int8-bench.json` / `supertonic3-fp32-sherpa-bench.json`。
- なお fp32-via-sherpa（558/613/802/1,412ms）と本番fp32-via-package（563/584/902/1,305ms）はほぼ同等で、sherpa経路そのものは本番と同等の速度である。int8の遅さはランタイム差ではなく量子化そのものの結果。
- **sherpa経路の音声は本番より約2倍長い**（s4: 1,376ms vs 本番697ms、s18: 3,175ms vs 1,568ms、s38: 6,444ms vs 3,239ms）。ただしint8とfp32で**完全に同一の長さ**なので、これはint8の欠陥ではなくsherpa側の速度（speed）扱いの違いである。発話自体はs4で約880ms付近で終わり、後半は低エネルギー区間。壁時間（レイテンシ）の比較には影響しないが、**sherpa経路の音声をそのまま本番に載せると話速が半分になる**ため、sherpa採用時はspeedの再調整が必須。参考：sherpaで `speed=2.0` を指定すると無音（peak 0.0）になった。speedは1.0〜1.05付近で使うこと。

### 4-3. denoiserのみ量子化版（Rubyra1n）— 差し替え不可のため未測定

- `Rubyra1n/Supertonic-3-ONNX` の `onnx/latent_denoiser_quantized.onnx`（65MB、fp32 denoiser 256MBの約1/4）をダウンロードし、`supertonic` パッケージの `vector_estimator.onnx` と差し替えて試した。
- しかし**入出力インターフェースが異なる**ためそのままでは動かない。パッケージ側が期待する入力は `noisy_latent / text_emb / style_ttl / text_mask / latent_mask / current_step / total_step` だが、Rubyra1n版は `noisy_latents / encoder_outputs / attention_mask / timestep / num_inference_steps / style` を要求する（transformers.js向けエクスポートの別系統）。ONNX Runtimeが入力不足でエラーを返し、合成に至らなかった。
- 使うにはこのインターフェースに合わせた専用ラッパーを書く必要がある。ただし4-2の結果（全グラフint8でも速くならない）が示す通り、denoiserだけ量子化してもこのVMで速くなる見込みは薄いため、**ラッパー実装は見送り**。この判断は実測に基づくもので、未検証のまま残すよりは合理的。

### 4-4. 試聴サンプル（s18「今日はいい天気だね。散歩に行こうか。」・F1・steps 4）

- `supertonic3-int8-F1-s18-steps4.wav` — int8（sherpa経由）、44.1kHzモノラルWAV、3.18秒、peak 0.666。無音ではないことを確認済み。
- `supertonic3-fp32-sherpa-F1-s18-steps4.wav` — fp32（同じsherpa経由）、44.1kHzモノラルWAV、3.18秒、peak 0.337。int8との聞き比べはこのペアで行うこと（同一ランタイム・同一速度扱い）。
- `supertonic3-fp32-package-F1-s18-steps4.wav` — 本番経路のfp32（既存 `s18-steps4.wav` の生PCMをWAV化したもの）、48kHzステレオ、1.57秒、peak 0.930。本番の声・話速の参照用。
- 注意：sherpa経由の2ファイルは本番より話速が遅い（4-2参照）。**声質の比較には使えるが、話速の比較には使えない**。またF1の同定は `sid=0` の仮定に基づく。
- Supertonic 2の試聴サンプルは作れなかった（日本語が通らないため）。
- 音質の客観比較は行っていない。Supertonicは実行ごとに乱数で出力が変わる非決定性のため波形比較は無効、という既知の結論に従い、**音質は人間の試聴に委ねる**。

### 修正後の結論・推奨（2026-12-12 19:00時点）

**「革命」2案は両方とも不発。確実な手は従来通り steps 4→2＋定型文キャッシュのみ。**

1. **Supertonic 2 → 破棄**。日本語非対応。3.2倍速の報告は日本語には適用されない。
2. **int8化 → 不採用**。このVMではfp32より10〜20%遅い。メモリ削減効果（約145MB vs 約390MB）はあるが、レイテンシ改善が目的なら逆効果。メモリ逼迫の緩和だけが目的なら別途検討の余地はあるが、TTS高速化の手段ではない。
3. **denoiserのみ量子化 → 見送り**。差し替え不可＋全int8でも速くならない実測があるため。
4. **残る確実な手は A＋B（steps 4→2、定型文キャッシュ）のみ**。次の一手は、steps 1/2/4の試聴による音質の合否判定と、会話履歴からの定型文ヒット率試算（REPORT「次の一手」節の1・2）に絞るのがよい。
5. 真のブレークスルー（初音100ms級）には引き続きストリーミング合成対応モデル（案E）が必要だが、未検証・実装量大のため次の段階の検討課題のまま。
