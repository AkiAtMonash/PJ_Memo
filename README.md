# メモ

Mac と Pixel の両方から素早く書き足して、あとで見返して直せるメモ。本文は GitHub の非公開リポジトリに Markdown で保存する。

- 公開ページ: https://akiatmonash.github.io/PJ_Memo/
- メモの保存先: `AkiAtMonash/PJ_Memo-Notes` の `memos/`（非公開）
- このリポジトリにはアプリの画面だけを置く

## 使い方

### 最初の1回

1. 公開ページを開く。
2. 画面の案内に沿って、GitHub のトークンを作って貼る。
3. Pixel では Chrome のメニューから「ホーム画面に追加」を押す。

### 毎日

- Pixel: ホーム画面の「メモ」を開いて ＋。ほかのアプリから共有するときは、共有先に「メモ」を選ぶとそのまま保存される。
- Mac: ブラウザで同じページを開く。キーボードからは `~/dev/knowledge-base/scripts/memo "本文"` でも足せる。

## 中の作り

| ファイル | 役割 |
| --- | --- |
| `index.html` | 画面の骨組み |
| `app.js` | 一覧・編集・同期。オフラインのときは端末にためる |
| `style.css` | 見た目（明るい／暗い） |
| `sw.js` | 電波がないときも開けるようにする |
| `manifest.webmanifest` | ホーム画面への追加と共有メニューの設定 |

メモ1件は `memos/YYYY-MM-DD-HHMM-xxxx.md` の1ファイル。先頭に題名・作成日・更新日を書き、その下が本文。
