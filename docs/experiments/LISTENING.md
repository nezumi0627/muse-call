# steps 1/2/4 聞き比べサンプル

作成: 2026-12-12 19:00 JST（再測定）。Supertonic 3・F1の声・現行サーバー（`~/workspace/muse-call-server/` の `/tts` にPOSTしたのみ、サーバー本体は未変更）。

## 聞き方

- 同じ文を steps 1 / 2 / 4 で合成した3ファイルを聞き比べる。
- 判定ポイント: ざらつき・こもり・不自然な抑揚・語尾の崩れ。steps 1が許容できるか、steps 2で十分かが判断基準。
- 注意: Supertonicは実行ごとに乱数で出力が変わる（非決定性）ため、**同じstepsでも毎回少し違う声**になる。1回の聞き比べで「steps 1はダメ」と断定せず、気になる場合は再合成して確認すること。波形の数値比較は無効（既知）。

## ファイル一覧（すべて `listening/` 以下・48kHzステレオWAV）

| 文 | steps 1 | steps 2 | steps 4（現行） |
|---|---|---|---|
| 短「もしもし」（4字・音声0.70秒） | [s04-steps1.wav](sandbox://workspace/muse-call-next/listening/s04-steps1.wav) | [s04-steps2.wav](sandbox://workspace/muse-call-next/listening/s04-steps2.wav) | [s04-steps4.wav](sandbox://workspace/muse-call-next/listening/s04-steps4.wav) |
| 中「こんにちは、元気？」（9字・音声0.84秒） | [s09-steps1.wav](sandbox://workspace/muse-call-next/listening/s09-steps1.wav) | [s09-steps2.wav](sandbox://workspace/muse-call-next/listening/s09-steps2.wav) | [s09-steps4.wav](sandbox://workspace/muse-call-next/listening/s09-steps4.wav) |
| 長「ハンバーグくんはねずみのことが大好きで、いつも一緒に遊びたいと思っているよ。」（38字・音声3.24秒） | [s38-steps1.wav](sandbox://workspace/muse-call-next/listening/s38-steps1.wav) | [s38-steps2.wav](sandbox://workspace/muse-call-next/listening/s38-steps2.wav) | [s38-steps4.wav](sandbox://workspace/muse-call-next/listening/s38-steps4.wav) |

## 合成時間（今回の再測定・各3回・中央値、負荷 low〜中：load avg 1.33）

| 文 | steps 1 | steps 2 | steps 4 | steps 2の削減（vs 4） | steps 1の削減（vs 4） |
|---|---|---|---|---|---|
| 短（4字） | 549ms（255〜1,085） | 332ms（298〜388） | 587ms（474〜700） | −255ms | −38ms |
| 中（9字） | 302ms（288〜319） | 430ms（407〜472） | 593ms（496〜611） | −163ms | −291ms |
| 長（38字） | 740ms（584〜750） | 904ms（834〜920） | 1,251ms（1,237〜1,651） | −347ms | −511ms |

- 前回（steps-sweep、2026-12-12昼）との比較：同じ傾向。steps 2は長文で約300〜500ms速い。steps 1はさらに速いが、短文ではばらつきが大きい（255〜1,085ms）。
- steps 1でも約300msの固定コストが残る（前回と同じ結論）。
- 生データ: [listening-times.json](sandbox://workspace/muse-call-next/listening-times.json)。生成スクリプト: [listening-gen.py](sandbox://workspace/muse-call-next/listening-gen.py)。

## 確認済み

- 9ファイルすべて無音ではない（peak 0.93〜1.00、発話区間の割合 12〜40%）。
- 既存のMuse Call本体・サーバー・トンネル・hook/cronには一切変更なし。
- 音質の合否は未判定。**ユーザーの試聴待ち**。
