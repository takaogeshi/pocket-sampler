# Pocket Sampler

16パッドのサンプラー + 16ステップ・シーケンサー。ブラウザだけで動く。
インストールするとオフラインでも起動する PWA。

**→ https://takaogeshi.github.io/pocket-sampler/**

## できること

- **16パッド** — 内蔵キット（キック/スネア/ハット…）で即叩ける
- **サンプリング** — マイク録音、音声ファイルのドロップ、1ファイルを16分割して並べる
- **パッドごとの音作り** — 音量 / ピッチ / パン / ローパス / アタック / リリース / トリム / リバース / ループ / ミュート
- **ステップシーケンサー** — 16パッド × 16ステップ、BPM可変
- **サンプルが残る** — 録った音もトリムも次回起動時にそのまま復元（IndexedDB）
- **オフライン** — 一度開けば電波なしで起動する

## インストール

### Android / Chrome
開いてメニュー → 「アプリをインストール」。ホーム画面にアイコンが出る。

### iOS / Safari
開いて共有ボタン → 「ホーム画面に追加」。

## 技術的なこと

依存ライブラリゼロ。HTML 1ファイル + Service Worker + manifest だけ。

- 音は Web Audio API（`AudioBufferSourceNode` / `BiquadFilterNode` / `StereoPannerNode`）
- サンプルは**デコード前のバイト列**を IndexedDB に保存して、起動時に `decodeAudioData` で戻す。PCMで持つより桁違いに軽い
- Service Worker は stale-while-revalidate。キャッシュを即返すのでオフラインでも一瞬で起動、裏で取り直して次回起動時に新版へ
- 録ったサンプルは IndexedDB の管轄なので Service Worker は一切触らない

## ローカルで動かす

```sh
python3 -m http.server 8787
```

`http://localhost:8787` を開く。Service Worker は HTTPS か localhost でしか登録できないので、LAN の IP 直打ちでは PWA として動かない。

## ライセンス

MIT
