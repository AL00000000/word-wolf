# ワードウルフ

通話しながら遊ぶ、少数派さがしの会話ゲーム。 https://al00000000.github.io/word-wolf/

- 部屋を作る → 招待URLを通話中のみんなに送る → 3人そろったら開始。
- お題は `data/odai.txt`（1行1組）。変えたら `python tools/build_odai.py` で `odai.js` を作り直す。
- 方針は [CLAUDE.md](CLAUDE.md)。
- 動作確認はブラウザのコンソールから `wordWolf.state()` / `wordWolf.view()` / `wordWolf.act({...})`。
