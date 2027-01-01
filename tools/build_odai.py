"""data/odai.txt から odai.js を作る。あわせて検査もする。

使い方: python tools/build_odai.py
検査:
  - 欄の数・難易度（易/難。逆転の難しさ：易＝相手を予想しやすい組、難＝ふつう）・同じ組の重複
  - 片方の語がもう片方を文字として含む組（例: ミュウ／ミュウツー）は警告
  - ジャンル「ポケモン」で、2匹が同じ進化系（進化前後・分岐進化どうし）ならエラー
    （2026-12-09 本人「進化前後は無しにして ぜんぶ省いて」。進化系の表は tools/evo_chain.json。PokeAPI の CSV から作った）
  - ジャンル「ポケモン」の語が、ポケモンクイズ（../easy-hayaoshi-quiz）の答えにあるか（2026-12-09 から無くても可。件数だけ出す）
    （ポケモンのお題はクイズの答えから選ぶ方針。クイズのフォルダが無ければこの検査は飛ばす）
番号（id）は odai.txt の行順。消すときはジャンルを「削除」にする（番号がずれないように）。
"""
import glob, json, os, sys

here = os.path.dirname(os.path.abspath(__file__))
root = os.path.join(here, "..")
quiz = os.path.join(root, "..", "easy-hayaoshi-quiz", "data")

poke = None
if os.path.isdir(quiz):
    poke = set()
    for f in glob.glob(os.path.join(quiz, "*.txt")):
        name = os.path.basename(f)
        for line in open(f, encoding="utf-8"):
            c = line.rstrip("\n").split("|")
            if line.startswith("#") or len(c) < 3 or c[0] == "削除":
                continue
            if name.startswith("08_pokemon") or c[0].startswith("ポケモン"):
                poke.add(c[2].strip())

evo = json.load(open(os.path.join(here, "evo_chain.json"), encoding="utf-8"))  # 日本語名 -> 進化系の番号

items, errors, warns, seen = [], [], [], set()
outside = set()  # クイズの答えにない語（2026-12-09 本人「クイズの答えにない語もいいよ」で、エラーから件数の表示だけに変えた）
n = 0
for no, line in enumerate(open(os.path.join(root, "data", "odai.txt"), encoding="utf-8"), 1):
    line = line.rstrip("\n")
    if not line.strip() or line.startswith("#"):
        continue
    n += 1
    c = line.split("|")
    if len(c) != 6:
        errors.append(f"{no}行目: 欄が6つではない（{len(c)}）: {line}")
        continue
    genre, lv, a, b, alt_a, alt_b = [x.strip() for x in c]
    if genre == "削除":
        continue
    if lv not in ("易", "難"):
        errors.append(f"{no}行目: 難易度は 易/難: {line}")
    key = tuple(sorted((a, b)))
    if key in seen:
        errors.append(f"{no}行目: 同じ組がすでにある: {a}／{b}")
    seen.add(key)
    if a in b or b in a:
        warns.append(f"{no}行目: 片方がもう片方を含む: {a}／{b}")
    if genre == "ポケモン" and lv == "難" and a in evo and b in evo and evo[a] == evo[b]:  # 易（相手を予想しやすい組）には戻してよい（2027-01-01）
        errors.append(f"{no}行目: 同じ進化系どうし（進化前後は不可）: {a}／{b}")
    if genre == "ポケモン" and poke is not None:
        for w in (a, b):
            if w not in poke:
                outside.add(w)
    split = lambda s: [x.strip() for x in s.split(";") if x.strip()]
    items.append({"id": n, "g": genre, "lv": lv, "a": a, "b": b, "aa": split(alt_a), "ba": split(alt_b)})

for e in errors:
    print("エラー:", e)
for w in warns:
    print("注意:", w)
if errors:
    sys.exit(1)
with open(os.path.join(root, "odai.js"), "w", encoding="utf-8") as f:
    f.write("// 自動生成（tools/build_odai.py）。直接編集しない。元は data/odai.txt\n")
    f.write("window.ODAI = " + json.dumps(items, ensure_ascii=False, indent=0).replace("\n", "") + ";\n")
cnt = {}
for it in items:
    cnt.setdefault(it["g"], [0, 0])[0 if it["lv"] == "易" else 1] += 1
for g, (e, h) in cnt.items():
    print(f"{g}: {e + h}組（ふつう{h}・易しい{e}）")
if outside:
    print(f"（クイズの答えにない語: {len(outside)}語。2026-12-09 から可）")
print("合計", len(items), "組" + ("" if poke is not None else "（ポケモンクイズが無いので照合は飛ばした）"))
