# メモ

Mac と Pixel の両方から素早く書き足して、あとで見返して直せるメモ。本文は knowledge-base の非公開リポジトリに Markdown で保存する。

- 公開ページ: https://akiatmonash.github.io/PJ_Memo/
- メモの保存先: `AkiAtMonash/knowledge-base` の `04_records/メモ/`（非公開）
- ゴミ箱: 同じリポジトリの `99_trash/メモ/`
- このリポジトリにはアプリの画面だけを置く

## 使い方

### 最初の1回

1. 公開ページを開く。
2. 画面の案内に沿って、GitHub のトークンを作って貼る。リポジトリは `knowledge-base` だけ、Contents を Read and write にする。
3. Pixel では Chrome のメニューから「ホーム画面に追加」を押す。

### 毎日

- Pixel: ホーム画面の「メモ」を開いて ＋。ほかのアプリから共有するときは、共有先に「メモ」を選ぶとそのまま保存される。
- PJ は、保存したあとに編集画面の「PJ」を押して選ぶ。選ばなければ「PJ なし」。
- 削除は編集画面の右上。`99_trash/メモ/` に移り、ゴミ箱の画面から戻せる。
- Mac: ブラウザで同じページを開く。キーボードからは `~/dev/knowledge-base/scripts/memo "本文"` でも足せる。

## 中の作り

| ファイル | 役割 |
| --- | --- |
| `index.html` | 画面の骨組み |
| `app.js` | 一覧・編集・PJ・ゴミ箱・同期。オフラインのときは端末にためる |
| `style.css` | 見た目（明るい／暗い） |
| `sw.js` | 電波がないときも開けるようにする |
| `manifest.webmanifest` | ホーム画面への追加と共有メニューの設定 |

メモ1件は `04_records/メモ/YYYY-MM-DD-HHMM-xxxx.md` の1ファイル。先頭に題名・作成日・更新日・PJ（任意）を書き、その下が本文。
