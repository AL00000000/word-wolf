"use strict";
/* ワードウルフ（通話しながら遊ぶ版）
 * 部屋を作った人（ホスト）のブラウザが state を持つ。参加者は操作(action)をホストへ送り、
 * ホストが反映して、各参加者に「その人に見えてよい形」に削った state を配る（他人のお題は結果まで送らない）。
 * 通算の戦績は各自の端末の localStorage に持ち、入室時と更新時にホストへ送って全員に見せる。
 */
(() => {
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const LS = { name: "ww_name", pid: "ww_pid", stats: "ww_stats", settings: "ww_settings", guesses: "ww_guesses", rounds: "ww_rounds" };
  const PEER_PREFIX = "wordwolf-yt-";
  const DEFAULT_OFF = ["ポケモン", "抽象語", "専門用語"];   // 最初はオフのジャンル
  const GENRES = [...new Set(window.ODAI.map((o) => o.g))];
  const SIDE_JA = { maj: "多数派", min: "少数派", blank: "白紙役" };

  // タブごとに別人（同じブラウザの2タブでも混ざらない）。再読み込みでは同じ人のまま。
  let myPid = sessionStorage.getItem(LS.pid);
  if (!myPid) { myPid = Math.random().toString(36).slice(2, 10); sessionStorage.setItem(LS.pid, myPid); }
  let mode = null;            // "host" | "client"
  let state = null;           // ホストは完全な state、参加者は自分向けに削られた state
  let view = null;            // 画面に出す state（ホストは自分向けに削ったもの）
  let clockOffset = 0;        // ホストの時計 - 自分の時計
  let peer = null, hostConn = null, conns = [];
  let roomCode = "";
  let hideWord = false;

  // ---------- 戦績（自分の端末） ----------
  function loadStats() {
    try { return Object.assign(blankStats(), JSON.parse(localStorage.getItem(LS.stats)) || {}); } catch { return blankStats(); }
  }
  function blankStats() { return { games: 0, wins: 0, minG: 0, minW: 0, majG: 0, majW: 0, revT: 0, revW: 0, seen: [] }; }
  // 勝率は「通算（この端末＝アカウント）」と「部屋を作った日ごと」で数える（2026-12-10 本人の依頼）。日は部屋を作った日で決め、日をまたいでも変えない
  const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  function blankDay() { return { games: 0, wins: 0, minG: 0, minW: 0, majG: 0, majW: 0, revT: 0, revW: 0 }; }
  /** 部屋に送る戦績。日ごとの分は直近7日だけ送る */
  function publicStats(s) {
    const { seen, days, ...rest } = s, keys = Object.keys(days || {}).sort().slice(-7), d = {};
    keys.forEach((k) => (d[k] = days[k]));
    return { ...rest, days: d };
  }
  /** 結果が出たラウンドを、自分の戦績に1回だけ数える */
  function recordResult(v) {
    const r = v.round;
    if (!r || v.phase !== "result" || !r.roles || !r.roles[myPid]) return;
    const key = roomCode + "-" + r.no + "-" + r.startedAt;
    const s = loadStats();
    if (s.seen.includes(key)) return;
    const side = r.roles[myPid] === "maj" ? "maj" : "min";
    const win = r.winner === side;
    s.days = s.days || {};
    const day = dayKey(v.createdAt || r.startedAt);
    s.days[day] = Object.assign(blankDay(), s.days[day]);
    [s, s.days[day]].forEach((t) => {
      t.games++; if (win) t.wins++;
      if (side === "maj") { t.majG++; if (win) t.majW++; } else { t.minG++; if (win) t.minW++; }
      if (r.accused === myPid && r.guess != null) { t.revT++; if (win) t.revW++; }
    });
    // 人数・少数派（人狼）の人数・白紙役の有無ごとの自分の勝率（2026-12-31 本人「人狼の人数込みで内部で記録しといて」）。出たお題の記録（最新3000件）より長く残すため戦績にも持つ
    const ck = `${Object.keys(r.roles).length}-${r.nMin || 1}-${r.nBlank || 0}`;
    s.comp = s.comp || {}; const c = (s.comp[ck] = Object.assign({ minG: 0, minW: 0, majG: 0, majW: 0 }, s.comp[ck]));
    c[side + "G"]++; if (win) c[side + "W"]++;
    const dk = Object.keys(s.days).sort(); dk.slice(0, -400).forEach((k) => delete s.days[k]);
    s.seen = [...s.seen, key].slice(-200);
    localStorage.setItem(LS.stats, JSON.stringify(s));
    sendStats();
  }
  /** 逆転の答えを、この端末に1回だけ記録する（2026-12-09 本人の依頼。全員の端末がそれぞれ残す） */
  function recordGuess(v) {
    const r = v.round;
    if (!r || v.phase !== "result" || r.guess == null) return;
    const key = roomCode + "-" + r.no + "-" + r.startedAt;
    let log; try { log = JSON.parse(localStorage.getItem(LS.guesses)) || []; } catch { log = []; }
    if (log.some((x) => x.key === key)) return;
    log.push({ key, at: Date.now(), id: r.odaiId, g: r.genre, lv: r.level, maj: r.maj, min: r.min, guess: r.guess,
      ok: r.winner === "min", by: r.judgedBy || "", who: v.players[r.accused]?.name || "", me: r.accused === myPid });
    localStorage.setItem(LS.guesses, JSON.stringify(log.slice(-2000)));
  }
  /** どう決着したか（2027-01-01 本人「少数派は逆転で勝ったのか吊られず勝ったのかも記録して」）
   *  少数派の勝ち：reverse＝吊られたが逆転、maj＝多数派が吊られた、tie＝決選投票でも同票で誰も吊られず
   *  多数派の勝ち：ng＝逆転の答えがはずれ、timeout＝答えず時間切れで終わり */
  function winHow(r) {
    if (r.winner === "min") return r.guess != null ? "reverse" : r.accused ? "maj" : "tie";
    return r.judgedBy === "timeout" ? "timeout" : "ng";
  }
  const HOW = { reverse: "逆転", maj: "吊られず・多数派を追放", tie: "吊られず・同票", nohang: "吊られず", ng: "逆転はずれ", timeout: "答えず終了" };
  /** 記録の決着の仕方。2027-01-01 より前の記録は、逆転の記録（ww_guesses）と突き合わせて逆転か吊られずかだけ割り出す */
  function howOf(x, guessKeys) {
    if (x.how) return x.how;
    if (x.f && x.f.accused) return x.winner === "min" ? (x.f.guess === "ok" ? "reverse" : x.f.accused === "maj" ? "maj" : "tie") : x.f.guess === "timeout" ? "timeout" : "ng";
    if (x.winner === "min") return guessKeys.has(x.key) ? "reverse" : "nohang";
    return guessKeys.has(x.key) ? "ng" : "";
  }
  /** 「判定せずに次のラウンドへ」で飛ばした回の逆転の答えを、判定なし（ok: null）で1回だけ残す（2027-01-01） */
  function recordSkipped(v) {
    const k = v.skipped;
    if (!k || k.guess == null) return;
    let log; try { log = JSON.parse(localStorage.getItem(LS.guesses)) || []; } catch { log = []; }
    if (log.some((x) => x.key === k.key)) return;
    log.push({ key: k.key, at: k.at, id: k.id, g: k.g, lv: k.lv, maj: k.maj, min: k.min, guess: k.guess, ok: null, by: "skip", who: k.who, me: k.accused === myPid });
    localStorage.setItem(LS.guesses, JSON.stringify(log.slice(-2000)));
  }
  /** 出たお題を、結果が出るたびにこの端末に1回だけ残す（2026-12-10 本人「今日出た問題わかる？」。それまでは残していなかった） */
  function recordRound(v) {
    const r = v.round;
    if (!r || v.phase !== "result") return;
    const key = roomCode + "-" + r.no + "-" + r.startedAt;
    let log; try { log = JSON.parse(localStorage.getItem(LS.rounds)) || []; } catch { log = []; }
    if (log.some((x) => x.key === key)) return;
    const side = r.roles && r.roles[myPid];
    log.push({ key, at: r.startedAt, day: dayKey(v.createdAt || r.startedAt), id: r.odaiId, g: r.genre, lv: r.level, maj: r.maj, min: r.min,
      winner: r.winner, how: winHow(r), side: side || "", win: side ? r.winner === (side === "maj" ? "maj" : "min") : null,
      // 話す順番と勝ち負け（2026-12-31 本人「順番と勝率内部でカウントして」）。話す順に、全員の役・勝ったか・自分か。画面には出さず、記録の画面でだけ集計する
      // 人数と少数派（人狼）の人数（2026-12-31 本人「勝率について、人狼の人数込みで内部で記録しといて」）
      n: Object.keys(r.roles).length, nMin: r.nMin || 1, nBlank: r.nBlank || 0,
      // その他の要素（2026-12-31 本人「その他要素ごとに記録されているといい」）
      f: { mode: r.mode || "time", minutes: r.cfg ? r.cfg.minutes : null, laps: r.cfg ? r.cfg.laps : null, tell: r.cfg ? r.cfg.tell : null, lvSet: r.cfg ? r.cfg.rev || r.cfg.level : null, rev: !!(r.cfg && r.cfg.rev),
        ext: r.extendedBy || 0, runoff: !!r.runoff, accused: r.accused ? r.roles[r.accused] : "none", guess: r.guess != null ? (r.winner === "min" ? "ok" : "ng") : r.judgedBy === "timeout" ? "timeout" : "none",
        judged: r.judgedBy || "", orderChanged: r.orderChanged || 0, talkMin: r.talkEnd ? Math.round((r.talkEnd - r.startedAt) / 6000) / 10 : null, players: Object.keys(r.roles).length },
      mode: r.mode || "time", sp: (r.speakOrder || []).filter((p) => r.roles[p]).map((p) => ({ s: r.roles[p], w: r.winner === (r.roles[p] === "maj" ? "maj" : "min"), me: p === myPid })) });
    localStorage.setItem(LS.rounds, JSON.stringify(log.slice(-3000)));
  }
  /** 話す順番（何番目に話したか）ごとの勝率。遊んだ全員の分を数える。2026-12-31 より前の記録には順番が無い */
  function orderTable(rounds) {
    const t = {};
    rounds.forEach((x) => (x.sp || []).forEach((e, i) => {
      const side = e.s === "maj" ? "maj" : "min";
      for (const k of ["all", x.mode === "laps" ? "laps" : "time"]) {
        const c = ((t[i + 1] = t[i + 1] || {})[k + side] = t[i + 1][k + side] || { g: 0, w: 0 });
        c.g++; if (e.w) c.w++;
      }
    }));
    const ks = Object.keys(t).map(Number).sort((a, b) => a - b);
    if (!ks.length) return `<p>まだ記録はありません。2026-12-31 から、結果が出たラウンドの話す順番を残します。</p>`;
    const cell = (c) => (c ? `${pct(c.w, c.g)}<small> ${c.w}/${c.g}</small>` : "—");
    return `<table class="reveal"><thead><tr><th>話す順番</th><th>少数派<br><small>周回式</small></th><th>多数派<br><small>周回式</small></th><th>少数派<br><small>時間制限式</small></th><th>多数派<br><small>時間制限式</small></th><th>少数派<br><small>合計</small></th><th>多数派<br><small>合計</small></th></tr></thead><tbody>
      ${ks.map((k) => `<tr><td>${k}番目</td>${["laps", "time", "all"].map((m) => `<td>${cell(t[k][m + "min"])}</td><td>${cell(t[k][m + "maj"])}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  }
  /** 人数・少数派（人狼）の人数ごとの勝率。ラウンド単位で少数派側が勝った割合と、自分の勝率 */
  function compTable(rounds) {
    const t = {};
    rounds.filter((x) => x.n).forEach((x) => {
      const k = `${x.n}-${x.nMin}-${x.nBlank}`, c = (t[k] = t[k] || { n: x.n, nMin: x.nMin, nBlank: x.nBlank, g: 0, minWin: 0, me: { minG: 0, minW: 0, majG: 0, majW: 0 } });
      c.g++; if (x.winner === "min") c.minWin++;
      if (x.side) { const sd = x.side === "maj" ? "maj" : "min"; c.me[sd + "G"]++; if (x.win) c.me[sd + "W"]++; }
    });
    const rows = Object.values(t).sort((a, b) => a.n - b.n || a.nMin - b.nMin || a.nBlank - b.nBlank);
    if (!rows.length) return `<p>まだ記録はありません。2026-12-31 から、結果が出たラウンドの人数を残します。</p>`;
    const cell = (w, g) => (g ? `${pct(w, g)}<small> ${w}/${g}</small>` : "—");
    return `<table class="reveal"><thead><tr><th>人数</th><th>少数派の人数</th><th>少数派側の勝ち<br><small>全ラウンド</small></th><th>自分<br><small>少数派のとき</small></th><th>自分<br><small>多数派のとき</small></th></tr></thead><tbody>
      ${rows.map((c) => `<tr><td>${c.n}人</td><td>${c.nMin}人${c.nBlank ? "＋白紙役" : ""}</td><td>${cell(c.minWin, c.g)}</td><td>${cell(c.me.minW, c.me.minG)}</td><td>${cell(c.me.majW, c.me.majG)}</td></tr>`).join("")}</tbody></table>`;
  }
  /** 要素ごとの勝率。要素の値ごとに、少数派側が勝った割合と自分の勝率 */
  function factorTable(rounds) {
    const F = [
      ["ジャンル", (x) => x.g],
      ["逆転の難しさ", (x) => (x.f && x.f.rev ? ({ 易: "易しい", 難: "ふつう" })[x.lv] : null)],
      ["お題の難しさ（2027-01-01 より前の分け方）", (x) => (x.f && x.f.rev ? null : ({ 易: "易しい", 難: "難しい" })[x.lv] || x.lv)],
      ["話し合いの形式", (x) => (x.f.mode === "laps" ? "周回式" : "時間制限式")],
      ["制限時間（時間制限式）", (x) => (x.f.mode !== "laps" && x.f.minutes ? `${x.f.minutes}分` : null)],
      ["周回数（周回式）", (x) => (x.f.mode === "laps" && x.f.laps ? `${x.f.laps}周` : null)],
      ["延長した回数", (x) => (x.f.mode !== "laps" ? `${x.f.ext}回` : null)],
      ["話し合いの長さ", (x) => (x.f.talkMin == null ? null : x.f.talkMin < 2 ? "2分未満" : x.f.talkMin < 4 ? "2〜4分" : x.f.talkMin < 6 ? "4〜6分" : "6分以上")],
      ["役を本人に知らせる", (x) => (x.f.tell == null ? null : x.f.tell ? "オン" : "オフ")],
      ["決選投票", (x) => (x.f.runoff ? "あり" : "なし")],
      ["追放された人", (x) => ({ maj: "多数派", min: "少数派", blank: "白紙役", none: "誰も追放されず" })[x.f.accused]],
      ["決着の仕方", (x) => HOW[howOf(x, new Set())] || null],
      ["逆転の答え", (x) => ({ ok: "当たり", ng: "はずれ", timeout: "答えず終了", none: "答える場面なし" })[x.f.guess]],
      ["話す順番の変更", (x) => (x.f.mode === "laps" ? (x.f.orderChanged ? "あり" : "なし") : null)],
    ];
    const rs = rounds.filter((x) => x.f);
    if (!rs.length) return `<p>まだ記録はありません。2026-12-31 から、結果が出たラウンドの要素を残します。</p>`;
    const cell = (w, g) => (g ? `${pct(w, g)}<small> ${w}/${g}</small>` : "—");
    const body = F.map(([name, fn]) => {
      const t = {};
      rs.forEach((x) => {
        const v = fn(x); if (v == null || v === "") return;
        const c = (t[v] = t[v] || { g: 0, minWin: 0, minG: 0, minW: 0, majG: 0, majW: 0 });
        c.g++; if (x.winner === "min") c.minWin++;
        if (x.side) { const sd = x.side === "maj" ? "maj" : "min"; c[sd + "G"]++; if (x.win) c[sd + "W"]++; }
      });
      const vs = Object.keys(t).sort((a, b) => t[b].g - t[a].g);
      return vs.map((v, i) => `<tr>${i ? "" : `<td rowspan="${vs.length}">${name}</td>`}<td>${esc(v)}</td><td>${cell(t[v].minWin, t[v].g)}</td><td>${cell(t[v].minW, t[v].minG)}</td><td>${cell(t[v].majW, t[v].majG)}</td></tr>`).join("");
    }).join("");
    return `<table class="reveal"><thead><tr><th>要素</th><th>値</th><th>少数派側の勝ち</th><th>自分<br><small>少数派のとき</small></th><th>自分<br><small>多数派のとき</small></th></tr></thead><tbody>${body}</tbody></table>`;
  }
  function loadRounds() { try { return JSON.parse(localStorage.getItem(LS.rounds)) || []; } catch { return []; } }
  function loadGuesses() { try { return JSON.parse(localStorage.getItem(LS.guesses)) || []; } catch { return []; } }
  function showLog() {
    const log = loadGuesses().slice().reverse();
    const d = (t) => { const x = new Date(t); return `${x.getMonth() + 1}/${x.getDate()} ${x.getHours()}:${String(x.getMinutes()).padStart(2, "0")}`; };
    const BY = { auto: "自動", host: "部屋を作った人", team: "多数派の判定", skip: "判定せず次へ" };
    const rounds = loadRounds().slice().reverse(), SJ = { maj: "多数派", min: "少数派", blank: "白紙役" };
    const gk = new Set(loadGuesses().map((g) => g.key)), howTxt = (x) => { const h = HOW[howOf(x, gk)]; return h ? `<small>（${h}）</small>` : ""; };
    $("#roundBody").innerHTML = rounds.length
      ? `<table class="reveal"><thead><tr><th>日時</th><th>ジャンル</th><th>多数派</th><th>少数派</th><th>勝ち</th><th>自分</th></tr></thead><tbody>
          ${rounds.map((x) => `<tr><td>${d(x.at)}</td><td>${esc(x.g)}</td><td>${esc(x.maj)}</td><td>${esc(x.min)}</td><td>${x.winner === "min" ? "少数派" : "多数派"}${howTxt(x)}</td><td>${x.side ? `${SJ[x.side] || ""}・<span class="${x.win ? "ok" : "ng"}">${x.win ? "勝ち" : "負け"}</span>` : "観戦"}</td></tr>`).join("")}
        </tbody></table>`
      : `<p>まだ記録はありません。2026-12-10 から、結果が出たお題をここに残します。</p>`;
    $("#orderBody").innerHTML = orderTable(loadRounds());
    $("#compBody").innerHTML = compTable(loadRounds());
    $("#factorBody").innerHTML = factorTable(loadRounds());
    $("#logBody").innerHTML = log.length
      ? `<table class="reveal"><thead><tr><th>日時</th><th>ジャンル</th><th>答えた人</th><th>答え</th><th>正解（多数派）</th><th>判定</th></tr></thead><tbody>
          ${log.map((x) => `<tr><td>${d(x.at)}</td><td>${esc(x.g)}</td><td>${esc(x.who)}</td><td>${esc(x.guess)}</td><td>${esc(x.maj)}</td><td class="${x.ok == null ? "" : x.ok ? "ok" : "ng"}">${x.ok == null ? "判定なし" : x.ok ? "当たり" : "はずれ"}<small> ${BY[x.by] || ""}</small></td></tr>`).join("")}
        </tbody></table>`
      : `<p>まだ記録はありません。追放された少数派が答えると、ここに残ります。</p>`;
    $("#logModal").classList.remove("hidden");
  }
  function downloadLogCsv() {
    const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["日時", "お題番号", "ジャンル", "難しさ", "多数派", "少数派", "答え", "当たり", "判定", "答えた人"]]
      .concat(loadGuesses().map((x) => [new Date(x.at).toLocaleString("ja-JP"), x.id, x.g, x.lv, x.maj, x.min, x.guess, x.ok == null ? "" : x.ok ? 1 : 0, x.by, x.who]));
    const blob = new Blob(["\ufeff" + rows.map((r) => r.map(q).join(",")).join("\r\n")], { type: "text/csv" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = "wordwolf_guesses.csv"; a.click();
  }
  function sendStats() {
    const st = publicStats(loadStats());
    if (mode === "host") { if (state.players[myPid]) { state.players[myPid].stats = st; commit(); } }
    else if (hostConn && hostConn.open) hostConn.send({ type: "stats", stats: st });
  }
  const pct = (w, g) => (g ? Math.round((w / g) * 100) + "%" : "—");

  // ---------- 設定 ----------
  function defaultSettings() {
    const genres = {}; GENRES.forEach((g) => (genres[g] = !DEFAULT_OFF.includes(g)));
    return { talkMode: "time", minutes: 3, laps: 2, minority: 1, blank: false, tell: false, rev: "normal", genres };
  }
  // ポケモン版のURL（?pokemon）で部屋を作ると、ジャンルはポケモンだけで始まる（保存はしない。設定を変えれば保存される）
  const POKEMON_URL = new URLSearchParams(location.search).has("pokemon");
  function pokemonSettings() {
    const s = loadSettings(), genres = {};
    GENRES.forEach((g) => (genres[g] = g === "ポケモン"));
    return { ...s, genres };
  }
  function loadSettings() {
    const d = defaultSettings();
    try {
      const s = JSON.parse(localStorage.getItem(LS.settings)) || {};
      return { ...d, ...s, genres: { ...d.genres, ...(s.genres || {}) } };
    } catch { return d; }
  }

  // ---------- ゲームの進行（ホストだけが実行） ----------
  function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  /** 共有メモの「順番」の列の数。周回式は周の数、時間制限式は3 */
  function memoCols(r) { return r.mode === "laps" ? Math.max(1, r.laps || 1) : 3; }
  /** この端末で前に出たお題の番号（出たお題の記録と逆転の記録から）。部屋を作り直しても同じ組を出しにくくする（2027-01-02 本人「出ないようにして」） */
  function seenIds() {
    const ids = new Set();
    [LS.rounds, "ww_guesses"].forEach((k) => { try { (JSON.parse(localStorage.getItem(k)) || []).forEach((x) => Number.isInteger(x.id) && ids.add(x.id)); } catch {} });
    return [...ids].slice(-4000);
  }
  function newState(hostName) {
    return {
      seq: 0, createdAt: Date.now(), phase: "wait", roundNo: 0, used: [], seen: seenIds(), settings: POKEMON_URL ? pokemonSettings() : loadSettings(),
      players: { [myPid]: { name: hostName, online: true, order: 0, room: { games: 0, wins: 0, minG: 0, minW: 0, majG: 0, majW: 0 }, stats: publicStats(loadStats()) } },
      round: null,
    };
  }
  function pool(s) {
    return window.ODAI.filter((o) => s.settings.genres[o.g] && (s.settings.rev === "both" || o.lv === (s.settings.rev === "easy" ? "易" : "難")));
  }
  // 難しさは「逆転の難しさ」だけ（2027-01-01 本人「逆転の難易度に限って設定してほしい」）。易＝相手のお題を予想しやすい組（それまで「削除」にしていた組を戻したもの）、難＝ふつう
  const REV = [["normal", "ふつう"], ["easy", "易しい（相手を予想しやすい組）"], ["both", "両方"]];
  function onlinePids(s) { return Object.keys(s.players).filter((p) => s.players[p].online).sort((a, b) => s.players[a].order - s.players[b].order); }

  function startRound(s) {
    const pids = onlinePids(s);
    if (pids.length < 3) return { ok: false, error: "3人以上いないと始められません" };
    let cand = pool(s);
    if (!cand.length) return { ok: false, error: "お題がありません。設定でジャンルか逆転の難しさを変えてください" };
    let fresh = cand.filter((o) => !s.used.includes(o.id));
    if (!fresh.length) { s.used = s.used.filter((id) => !cand.some((o) => o.id === id)); fresh = cand; }  // 使い切ったら出し直す
    // 部屋にいる誰かの端末で前に出た組は後回しにする（まだ出ていない組が残っている間は出さない）
    const seen = new Set(s.seen || []), notSeen = fresh.filter((o) => !seen.has(o.id));
    if (notSeen.length) fresh = notSeen;
    const o = fresh[Math.floor(Math.random() * fresh.length)];
    s.used.push(o.id);
    const flip = Math.random() < 0.5;
    const maj = flip ? o.a : o.b, min = flip ? o.b : o.a;
    const majAlt = flip ? o.aa : o.ba;
    // 少数派側（少数派＋白紙役）は必ず半分未満にする
    const cap = Math.floor((pids.length - 1) / 2);
    let nMin = Math.min(s.settings.minority, cap);
    const nBlank = s.settings.blank && nMin + 1 <= cap ? 1 : 0;
    nMin = Math.max(1, nMin);
    const order = shuffle([...pids]);
    const roles = {}, words = {};
    order.forEach((p, i) => {
      roles[p] = i < nMin ? "min" : i < nMin + nBlank ? "blank" : "maj";
      words[p] = roles[p] === "min" ? min : roles[p] === "maj" ? maj : "";
    });
    s.roundNo++;
    s.round = {
      no: s.roundNo, startedAt: Date.now(), odaiId: o.id, genre: o.g, level: o.lv,
      maj, min, majAlt, roles, words, nMin, nBlank,
      // そのラウンドの設定（要素ごとの勝率を記録するため。2026-12-31 本人「その他要素ごとに記録されているといい」）
      cfg: { minutes: s.settings.minutes, laps: s.settings.laps, tell: !!s.settings.tell, rev: s.settings.rev },
      // 話し合いの形式：時間制限式（time）か、順番に話して何周かしたら投票する周回式（laps）
      mode: s.settings.talkMode === "laps" ? "laps" : "time",
      endsAt: s.settings.talkMode === "laps" ? null : Date.now() + s.settings.minutes * 60000,
      speakOrder: shuffle([...pids]), turn: 0, laps: s.settings.laps,
      memo: { all: "", c: {} },  // みんなで書く共有メモ（全体と、人×順番）
      votes: {}, cand: null, runoff: false, tally: null, accused: null, guess: null, winner: null, reason: "",
    };
    s.phase = "talk";
    return { ok: true };
  }
  // 話し合いを終えたい人が、接続中の参加者の過半数に達したか
  function doneMajority(s) {
    const vs = voters(s), k = vs.filter((p) => s.round.done && s.round.done[p]).length;
    return vs.length > 0 && k * 2 > vs.length;
  }
  function voters(s) { return Object.keys(s.round.roles).filter((p) => s.players[p] && s.players[p].online); }
  function tryResolve(s, force) {
    const r = s.round, vs = voters(s);
    if (!force && !vs.every((p) => r.votes[p])) return;
    const tally = {};
    Object.values(r.votes).forEach((t) => (tally[t] = (tally[t] || 0) + 1));
    r.tally = { ...(r.tally || {}), [r.runoff ? "runoff" : "first"]: tally };
    const max = Math.max(0, ...Object.values(tally));
    if (!max) return;
    const top = Object.keys(tally).filter((p) => tally[p] === max);
    if (top.length > 1) {
      if (!r.runoff) { r.runoff = true; r.cand = top; r.votes1 = { ...r.votes }; r.votes = {}; s.phase = "vote"; return; }
      return finish(s, "min", "決選投票でも同票だったため、少数派の勝ち");
    }
    r.accused = top[0];
    if (r.roles[r.accused] === "maj") return finish(s, "min", `追放された${s.players[r.accused].name}さんは多数派だったため、少数派の勝ち`);
    s.phase = "guess"; r.guessEndsAt = Date.now() + 60000; r.gEnd = {};  // 逆転のチャンスは1分。過ぎても打ち切らない（2026-12-10 本人「時間制限　逆転チャンス1分　じかんすぎても矯正終了ではない」）
  }
  /** 多数派のうち接続中の全員が判定したら決める。当たりが半数以上なら当たり（同数は少数派有利。同票なら少数派の勝ちに合わせた Claude の判断） */
  const judgeNeed = (n) => Math.min(2, n);
  function tryJudge(s) {
    const r = s.round;
    if (s.phase !== "judge") return;
    // 2人が判定したら決める（2026-12-31 本人「判定を2人以上ができたら進むように」）。接続中の多数派が2人未満なら、その全員で決める
    const js = r.judges.filter((p) => s.players[p] && s.players[p].online), done = js.filter((p) => p in r.jvotes);
    if (done.length < judgeNeed(js.length)) return;
    const vals = done.map((p) => r.jvotes[p]), y = vals.filter(Boolean).length, n = vals.length - y;
    r.jtally = { y, n };
    if (vals.length && y * 2 >= vals.length) finish(s, "min", `多数派の判定（当たり${y}・はずれ${n}）で「${r.guess}」は当たり。少数派の逆転勝ち`);
    else finish(s, "maj", `多数派の判定（当たり${y}・はずれ${n}）で「${r.guess}」ははずれ（正解は「${r.maj}」）。多数派の勝ち`);
  }
  function norm(t) {
    return String(t).normalize("NFKC").toLowerCase()
      .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60))
      .replace(/[\s・、。,.!?！？「」『』"'（）()]/g, "");
  }
  function finish(s, winner, reason) {
    const r = s.round;
    r.winner = winner; r.reason = reason; s.phase = "result";
    for (const [p, role] of Object.entries(r.roles)) {
      const pl = s.players[p]; if (!pl) continue;
      // 少数派と多数派で分けて数える（2026-12-31 本人「少数派と多数派の勝率を別々にして数えて」）。白紙役は少数派側に数える（Claude の判断）
      const side = role === "maj" ? "maj" : "min", win = side === winner;
      pl.room.games++; if (win) pl.room.wins++;
      pl.room[side + "G"] = (pl.room[side + "G"] || 0) + 1; if (win) pl.room[side + "W"] = (pl.room[side + "W"] || 0) + 1;
    }
  }

  /** 操作を反映する（ホスト側）。pid は操作した人 */
  function applyAction(s, a, pid) {
    const isHost = pid === myPid;
    const r = s.round;
    switch (a.type) {
      case "start":
        if (!isHost) return { ok: false, error: "始めるのは部屋を作った人です" };
        if (!["wait", "result"].includes(s.phase)) return { ok: false };
        return startRound(s);
      case "skipJudge":
        // 判定（当たり／はずれ）を待たずに、部屋を作った人が次のラウンドへ進める。このラウンドの勝ち負けは数えない（2026-12-31 本人「あたり外れ入れずに親が次に行けるように」）
        if (!isHost || s.phase !== "judge") return { ok: false };
        { // 飛ばした回の答えも逆転の記録に残す（判定なし）。それまでは結果画面を通らないので誰の端末にも残っていなかった
          const r = s.round;
          s.skipped = { key: roomCode + "-" + r.no + "-" + r.startedAt, at: Date.now(), id: r.odaiId, g: r.genre, lv: r.level, maj: r.maj, min: r.min, guess: r.guess,
            who: s.players[r.accused]?.name || "", accused: r.accused };
        }
        return startRound(s);
      case "toWait":
        if (!isHost) return { ok: false };
        s.phase = "wait"; s.round = null; return { ok: true };
      case "settings": {
        if (!isHost) return { ok: false, error: "設定を変えられるのは部屋を作った人です" };
        const n = { ...s.settings, ...a.settings, genres: { ...s.settings.genres, ...(a.settings.genres || {}) } };
        n.minutes = Math.min(15, Math.max(1, Number(n.minutes) || 3));
        n.talkMode = n.talkMode === "laps" ? "laps" : "time";
        n.laps = Math.min(5, Math.max(1, Number(n.laps) || 2));
        n.minority = [1, 2].includes(Number(n.minority)) ? Number(n.minority) : 1;
        n.rev = ["normal", "easy", "both"].includes(n.rev) ? n.rev : "normal";
        s.settings = n; localStorage.setItem(LS.settings, JSON.stringify(n));
        // 周回式の話し合い中に「何周するか」を変えたら、今のラウンドにもその場で効かせる（2027-01-01 本人「なんしゅうかどうかとかも変えたい」）。
        // 今話している周より少なくはしない（Claude の判断）。ほかの設定は次のラウンドから
        if (r && s.phase === "talk" && r.mode === "laps" && a.settings.laps != null) {
          const curLap = Math.floor(r.turn / r.speakOrder.length) + 1;
          r.laps = Math.max(n.laps, curLap); r.cfg = { ...(r.cfg || {}), laps: r.laps };
          return { ok: true, note: `このラウンドは${r.laps}周にしました` };
        }
        return { ok: true };
      }
      case "orderPropose": {
        // 周回式の話し合い中、部屋を作った人だけが話す順番の変更を出せる。ほかの人が2人許可したら変わる（2026-12-31 本人「親だけ、ゲーム中に順番を変更できるようにして2人以上の許可を得れたらそれができるようにして」）
        if (!isHost || s.phase !== "talk" || r.mode !== "laps") return { ok: false };
        const o = Array.isArray(a.order) ? a.order : [];
        if (o.length !== r.speakOrder.length || !r.speakOrder.every((p) => o.includes(p))) return { ok: false };
        r.orderProp = { order: o.slice(), ok: {}, by: myPid };
        return { ok: true, note: "順番の変更を出しました。2人が許可すると変わります" };
      }
      case "orderCancel":
        if (!isHost || !r || !r.orderProp) return { ok: false };
        r.orderProp = null; return { ok: true };
      case "orderApprove": {
        if (s.phase !== "talk" || !r.orderProp || isHost || !r.roles[pid]) return { ok: false };
        if (r.orderProp.ok[pid]) delete r.orderProp.ok[pid]; else r.orderProp.ok[pid] = true;
        const others = Object.keys(r.roles).filter((p) => p !== myPid && s.players[p] && s.players[p].online);
        const k = others.filter((p) => r.orderProp.ok[p]).length;
        if (k < judgeNeed(others.length)) return { ok: true };
        // 今話している人はそのまま。新しい順番でその人より前の人は、この周は話し終えたことにする（Claude の判断）
        const n = r.speakOrder.length, cur = r.speakOrder[r.turn % n], lap = Math.floor(r.turn / n);
        r.speakOrder = r.orderProp.order; r.orderProp = null; r.orderChanged = (r.orderChanged || 0) + 1;
        r.turn = lap * n + Math.max(0, r.speakOrder.indexOf(cur));
        return { ok: true, note: `${k}人が許可したので、話す順番を変えました` };
      }
      case "memo": {
        // 共有メモ（2026-12-31 本人「ぜんたいの共有メモをみんなで編集できるように、人と順番ごとにメモできるようにしてほしい」。人×順番の表も共有＝本人が選択）。部屋にいる人は誰でも書ける。同じ欄を同時に書いたら後の方が残る
        if (!r || !s.players[pid] || s.phase === "wait") return { ok: false };
        r.memo = r.memo || { all: "", c: {} };  // 共有メモができる前に始まったラウンドでも書けるように
        const text = String(a.text ?? "");
        if (a.key === "all") { r.memo.all = text.slice(0, 3000); return { ok: true }; }
        const m = /^c:([^:]+):(\d+)$/.exec(String(a.key || ""));
        if (!m || !r.roles[m[1]] || +m[2] < 1 || +m[2] > memoCols(r)) return { ok: false };
        r.memo.c[m[1] + "|" + m[2]] = text.slice(0, 300); return { ok: true };
      }
      case "next": {
        // 周回式：今の人が話し終えたら次の人へ（誰でも押せる）。接続の切れた人は飛ばす。最後の人が終わったら投票へ
        if (s.phase !== "talk" || r.mode !== "laps") return { ok: false };
        if (r.lastNextAt && Date.now() - r.lastNextAt < 800) return { ok: false };
        r.lastNextAt = Date.now();
        const total = r.speakOrder.length * r.laps;
        do r.turn++; while (r.turn < total && !s.players[r.speakOrder[r.turn % r.speakOrder.length]]?.online);
        if (r.turn >= total) { s.phase = "vote"; return { ok: true, note: `${r.laps}周しました。投票へ` }; }
        return { ok: true, note: `次は${s.players[r.speakOrder[r.turn % r.speakOrder.length]].name}さん` };
      }
      case "extend":
        if (s.phase !== "talk" || r.mode === "laps") return { ok: false };
        r.endsAt = Math.max(r.endsAt, Date.now()) + 60000;
        r.extendedBy = (r.extendedBy || 0) + 1;
        return { ok: true, note: `${s.players[pid]?.name || "?"}さんが1分延長しました` };
      case "pick": {
        // 何か言う人をランダムに指名（誰でも押せる）。まだ当たっていない人を優先し、直前の人は避ける
        if (s.phase !== "talk") return { ok: false };
        if (r.pick && Date.now() - r.pick.at < 1500) return { ok: false };
        r.picked = r.picked || {};
        let c = voters(s);
        if (!c.length) return { ok: false };
        const least = Math.min(...c.map((p) => r.picked[p] || 0));
        c = c.filter((p) => (r.picked[p] || 0) === least);
        if (c.length > 1 && r.pick) c = c.filter((p) => p !== r.pick.pid);
        const t = c[Math.floor(Math.random() * c.length)];
        r.picked[t] = (r.picked[t] || 0) + 1;
        r.pick = { pid: t, at: Date.now(), n: (r.pick ? r.pick.n : 0) + 1 };
        return { ok: true, note: `${s.players[t].name}さん、何か言って！` };
      }
      case "done": {
        // 話し合いを終える：押した人を数え（もう一度押すと取り消し）、遊んでいる人の過半数が押したら投票へ
        if (s.phase !== "talk" || !r.roles[pid]) return { ok: false };
        r.done = r.done || {};
        if (r.done[pid]) delete r.done[pid]; else r.done[pid] = true;
        const vs = voters(s);
        if (doneMajority(s)) { s.phase = "vote"; return { ok: true, note: "過半数が話し合いを終えたいので投票へ" }; }
        return { ok: true, note: r.done[pid] ? `${s.players[pid].name}さんが話し合いを終えたいそうです（${vs.filter((p) => r.done[p]).length}/${Math.floor(vs.length / 2) + 1}人で投票へ）` : "" };
      }
      case "toVote":
        if (!isHost || s.phase !== "talk") return { ok: false };
        s.phase = "vote"; return { ok: true };
      case "vote": {
        if (s.phase !== "vote" || !r.roles[pid]) return { ok: false };
        const t = String(a.target);
        if (t === pid) return { ok: false, error: "自分には投票できません" };
        if (!r.roles[t] || (r.cand && !r.cand.includes(t))) return { ok: false, error: "その人には投票できません" };
        if (!r.talkEnd) r.talkEnd = Date.now();
        r.votes[pid] = t; tryResolve(s, false); return { ok: true };
      }
      case "forceTally":
        if (!isHost || s.phase !== "vote") return { ok: false };
        tryResolve(s, true); return { ok: true };
      case "guess": {
        if (s.phase !== "guess" || pid !== r.accused) return { ok: false };
        const g = String(a.text || "").trim().slice(0, 30);
        if (!g) return { ok: false, error: "答えを入れてください" };
        r.guess = g;
        const ok = [r.maj, ...(r.majAlt || [])].some((w) => norm(w) === norm(g));
        r.judgedBy = "auto";
        if (ok) finish(s, "min", `${s.players[pid].name}さんが多数派のお題「${r.maj}」を当てたため、少数派の逆転勝ち`);
        // 文字が一致しなければ、敵陣営（多数派）の全員が当たり／はずれを決める（2026-12-10 本人「答えの判定は敵陣営みんなでするように」。ポケモンも同じ）
        else { s.phase = "judge"; r.judgedBy = "team"; r.judges = Object.keys(r.roles).filter((p) => r.roles[p] === "maj"); r.jvotes = {}; tryJudge(s); }
        return { ok: true };
      }
      case "guessEnd": {
        // 時間切れのあと、多数派のうち2人が「終わりにする」を押したら、答えなしで多数派の勝ち（2026-12-31 本人「逆転チャンスで時間来たら、2人が終わり宣言したら終わるようにして」）。
        // 押せるのは多数派だけ・接続中の多数派が1人ならその1人で決まる・もう一度押すと取り消し（Claude の判断。判定の「2人」に合わせた）
        if (s.phase !== "guess" || r.roles[pid] !== "maj") return { ok: false };
        if (Date.now() + 1500 < r.guessEndsAt) return { ok: false, error: "時間切れになってから押せます" };
        r.gEnd = r.gEnd || {};
        if (r.gEnd[pid]) delete r.gEnd[pid]; else r.gEnd[pid] = true;
        const ms = Object.keys(r.roles).filter((p) => r.roles[p] === "maj" && s.players[p] && s.players[p].online);
        const k = ms.filter((p) => r.gEnd[p]).length;
        if (k >= judgeNeed(ms.length)) { r.judgedBy = "timeout"; finish(s, "maj", `時間切れのあと多数派の${k}人が終わりにしたため、${s.players[r.accused]?.name || "?"}さんは答えられず多数派の勝ち（正解は「${r.maj}」）`); }
        return { ok: true };
      }
      case "judge":
        if (s.phase !== "judge" || !(r.judges || []).includes(pid)) return { ok: false };
        r.jvotes[pid] = !!a.correct; tryJudge(s); return { ok: true };
      case "join": {
        // 観戦の人を、今のラウンドに参加させる（2027-01-01 本人「観戦の人を戻せるようにして」）。部屋を作った人だけ。話し合い中と投票中だけ。
        // 多数派として入れる（少数派側が半分未満という決まりを崩さないため。Claude の判断）。話す順番は各周の最後
        if (!isHost || !r || !["talk", "vote"].includes(s.phase) || r.roles[a.pid] || !s.players[a.pid] || !s.players[a.pid].online) return { ok: false };
        const n0 = r.speakOrder.length, lap = Math.floor(r.turn / n0), idx = r.turn % n0;
        r.roles[a.pid] = "maj"; r.words[a.pid] = r.maj;
        r.speakOrder.push(a.pid); r.turn = lap * (n0 + 1) + idx;
        return { ok: true, note: `${s.players[a.pid].name}さんが参加しました` };
      }
      case "merge": {
        // 入り直して別人になった人（from）を、接続の切れたもとの人（to）に統合する（2027-01-01 本人「サイトを閉じて入ってきた人が観戦になっちゃったから、その人を、もともと入っていた人と統合する」）
        const f = String(a.from || ""), to = String(a.to || "");
        if (!isHost || f === myPid || to === myPid || f === to || !s.players[f] || !s.players[to]) return { ok: false };
        if (r && r.roles[f]) return { ok: false, error: "その人は今のラウンドで遊んでいるので統合できません" };
        const nameF = s.players[f].name, nameT = s.players[to].name;
        replaceConns(to); adoptConns(f, to);
        return { ok: true, note: `${nameF}さんを、もとの${nameT}さんとして入り直させます` };
      }
      case "kick": {
        // 部屋を作った人は、接続中の人も含めて誰でも追い出せる（2026-12-31 本人「親がだれかを追い出せるように」）。
        // 追い出した人はこの部屋に入り直せない。遊んでいる途中の人を追い出したら、そのラウンドは中止して待合室へ（勝ち負けは数えない。Claude の判断）
        if (!isHost || a.pid === myPid || !s.players[a.pid]) return { ok: false };
        const name = s.players[a.pid].name;
        let note = `${name}さんを部屋から追い出しました`;
        if (s.round && s.round.roles[a.pid] && s.phase !== "result") { s.phase = "wait"; s.round = null; note += "（このラウンドは中止）"; }
        delete s.players[a.pid];
        s.banned = [...(s.banned || []), a.pid];
        return { ok: true, note, kicked: a.pid };
      }
    }
    return { ok: false };
  }

  /** その人に見せてよい形に削る（他人のお題と役は結果まで見せない） */
  function viewFor(s, pid) {
    const v = JSON.parse(JSON.stringify(s));
    const r = v.round;
    if (r && v.phase !== "result") {
      const mine = r.roles[pid];
      r.myRole = mine || null; r.myWord = mine ? r.words[pid] : null;
      r.players = Object.keys(r.roles);
      const keepOdai = v.phase === "judge";  // 逆転の答えが出たら、判定のために両方のお題を全員に見せる
      delete r.words; delete r.majAlt;
      if (!keepOdai) { delete r.maj; delete r.min; }
      r.roles = mine ? { [pid]: mine } : {};
      if (!(r.cfg ? r.cfg.tell : v.settings.tell)) delete r.myRole, r.myRoleHidden = !!mine;  // ラウンドの途中で設定を変えても、そのラウンドは始めたときの設定のまま
      if (mine === "blank") r.myRole = "blank";  // 白紙役は自分が白紙なのは分かる
      if (v.phase === "judge") r.jBy = Object.keys(r.jvotes || {}), r.jCount = r.jBy.length, r.myJudge = r.jvotes && pid in r.jvotes ? r.jvotes[pid] : null, r.jvotes = {};
      if (v.phase === "guess") {
        const ms = Object.keys(s.round.roles).filter((p) => s.round.roles[p] === "maj" && s.players[p] && s.players[p].online);
        r.canEnd = mine === "maj"; r.myEnd = !!(r.gEnd || {})[pid]; r.endCount = ms.filter((p) => (r.gEnd || {})[p]).length; r.endNeed = judgeNeed(ms.length); delete r.gEnd;
      }
      if (v.phase === "vote") r.votedBy = Object.keys(r.votes), r.votedCount = r.votedBy.length, r.myVote = r.votes[pid] || null, r.votes = {};
    } else if (r) r.players = Object.keys(r.roles);
    v.used = []; v.seen = [];
    return v;
  }

  function act(a) {
    if (!state) return;
    if (mode === "client") { hostConn && hostConn.open && hostConn.send({ type: "action", action: a }); return; }
    const r = applyAction(state, a, myPid);
    if (r.ok && r.kicked) kickConns(r.kicked);
    if (r.ok) { if (r.note) ["pick", "done", "next", "orderPropose", "orderApprove"].includes(a.type) ? toastAll(r.note) : toast(r.note); commit(); } else if (r.error) toast(r.error);
  }
  function commit() { state.seq++; broadcast(); saveHost(); view = viewFor(state, myPid); render(); }
  // 再読み込み（スーパーリロード）しても部屋を続ける（2026-12-31 本人「スーパーリロードしたら、自分が部屋が出るようになってるから、部屋を継続したままアップデートだけ反映するようにして」）
  //  部屋を作った人：部屋の state をこのタブの sessionStorage に置き、読み込み直したら同じ部屋コードで部屋を作り直して続ける。
  //  参加者：部屋との接続が切れたら自動で読み込み直して入り直す（新しい版もそのとき読み込まれる）。
  const SS_HOST = "ww_host", SS_JOIN = "ww_join", SS_RETRY = "ww_retry";
  function saveHost() { if (mode === "host") try { sessionStorage.setItem(SS_HOST, JSON.stringify({ code: roomCode, state })); } catch {} }
  function loadHost(code) { try { const h = JSON.parse(sessionStorage.getItem(SS_HOST)); return h && h.code === code && h.state ? h : null; } catch { return null; } }
  let rejoinTimer = null, kicked = false;
  function rejoinSoon(ms) {
    if (rejoinTimer || kicked) return;
    toast("部屋につなぎ直しています…");
    rejoinTimer = setTimeout(() => location.reload(), ms);
  }
  function broadcast() {
    if (mode !== "host") return;
    conns.forEach((c) => c.open && c._pid && c.send({ type: "state", state: viewFor(state, c._pid), now: Date.now() }));
  }

  // ---------- 通信 ----------
  function genCode() { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; return Array.from({ length: 6 }, () => A[Math.floor(Math.random() * A.length)]).join(""); }
  function myName() { return ($("#nameInput").value.trim() || "名無し").slice(0, 12); }

  // 直接つながらない回線（VPN・スマホ回線など）向けの中継（コードネームと同じ方式）。PeerJS 既定の TURN は応答しないため、2つの中継を同時に使う。
  //  1) 公開 MQTT ブローカー（wss・8084番。回線によってはこのポートが塞がれている）
  //  2) PeerJS の仲介サーバー（0.peerjs.com・443番）。接続用の CANDIDATE メッセージにゲームのデータを載せて転送してもらう（1通約17KBまでなので4000字ずつ）。
  const RELAY_URL = "wss://broker.emqx.io:8084/mqtt";
  const RELAY_NS = "wordwolf-yt-v1/";
  const P2P_WAIT_MS = 5000, RELAY_WAIT_MS = 12000;
  const relayTopic = (code) => RELAY_NS + code;
  let relay = null;
  function relayConnect(will) {
    if (!window.mqtt) return null;
    return mqtt.connect(RELAY_URL, { connectTimeout: 8000, reconnectPeriod: 3000, clean: true, will });
  }
  const PJS_CHUNK = 4000, PJS_CID = "ww-relay";
  function pjsReady(p) { return !!(p && p.open && p.socket && p.socket._socket && p.socket._socket.readyState === 1); }
  function pjsSend(p, dst, obj) {
    if (!pjsReady(p)) return false;
    const s = JSON.stringify(obj), n = Math.ceil(s.length / PJS_CHUNK) || 1, id = Math.random().toString(36).slice(2, 9);
    for (let k = 0; k < n; k++) {
      p.socket.send({ type: "CANDIDATE", dst, payload: { type: "data", candidate: { candidate: "" }, connectionId: PJS_CID, relay: { id, k, n, d: s.slice(k * PJS_CHUNK, (k + 1) * PJS_CHUNK) } } });
    }
    return true;
  }
  function pjsListen(p, onMsg) {
    const parts = new Map();
    p.socket.on("message", (m) => {
      const r = m && m.type === "CANDIDATE" && m.payload && m.payload.connectionId === PJS_CID && m.payload.relay;
      if (!r) return;
      if (p._lostMessages) p._lostMessages.delete(PJS_CID);
      let s = r.d;
      if (r.n > 1) {
        const key = m.src + "/" + r.id, a = parts.get(key) || [];
        a[r.k] = r.d; parts.set(key, a);
        if (a.filter((x) => x != null).length < r.n) return;
        parts.delete(key); s = a.join("");
      }
      let obj; try { obj = JSON.parse(s); } catch { return; }
      onMsg(obj, m.src);
    });
  }

  function startHost(resume) {
    if (!window.Peer && !window.mqtt) return lobbyMsg("通信ライブラリが読み込めませんでした。再読み込みしてください。");
    roomCode = resume ? resume.code : genCode();
    lobbyMsg(resume ? "部屋を続けています…" : "部屋を作っています…");
    const T = relayTopic(roomCode);
    const ready = () => {
      if (mode === "host") return;
      mode = "host";
      if (resume) {
        state = resume.state;
        Object.keys(state.players).forEach((p) => (state.players[p].online = p === myPid));  // ほかの人は入り直してきたら接続中に戻る
        state.players[myPid].stats = publicStats(loadStats());
      } else state = newState(myName());
      saveHost();
      setInterval(tick, 500);
      enterRoom();
    };
    // 中継から来た人は pid ごとに1つの「接続」として扱い、最後に声が届いた経路で返す
    const relayConn = (pid, send) => {
      let c = conns.find((x) => x._relay && x._pid === pid);
      if (!c) { c = { _relay: true, _pid: pid, open: true }; conns.push(c); }
      c.send = send;
      return c;
    };
    const relayMsg = (m, send) => {
      if (!m || !m.pid) return;
      const pid = String(m.pid).slice(0, 20);
      if (m.type === "bye") { const c = conns.find((x) => x._relay && x._pid === pid); if (c) dropConn(c); return; }
      if (mode === "host") onHostData(relayConn(pid, send), m);
    };
    let peerTries = 0;
    const makePeer = () => {
      peer = new Peer(PEER_PREFIX + roomCode);
      peer.on("open", () => {
        ready();
        pjsListen(peer, (m, src) => relayMsg(m, (x) => pjsSend(peer, src, x)));
      });
      peer.on("connection", (c) => {
        conns.push(c);
        c.on("data", (m) => onHostData(c, m));
        c.on("close", () => dropConn(c));
      });
      peer.on("disconnected", () => { try { peer.reconnect(); } catch {} });
      peer.on("error", (e) => {
        // 読み込み直した直後は、前のページの接続が仲介サーバーに残っていて同じIDが使えないことがある。少し待って取り直す
        if (e.type === "unavailable-id" && resume && peerTries++ < 15) { try { peer.destroy(); } catch {} setTimeout(makePeer, 2000); return; }
        if (e.type === "unavailable-id" && mode !== "host") { lobbyMsg("部屋コードが重なりました。もう一度押してください"); return; }
        if (mode !== "host") lobbyMsg("接続エラー: " + e.type); else console.warn("peer error", e.type);
      });
    };
    if (window.Peer) makePeer();
    relay = relayConnect({ topic: T + "/host", payload: JSON.stringify({ type: "bye" }), qos: 0, retain: false });
    if (relay) {
      relay.on("connect", () => { relay.subscribe(T + "/up"); ready(); });
      relay.on("message", (topic, buf) => {
        let m; try { m = JSON.parse(buf.toString()); } catch { return; }
        relayMsg(m, (x) => relay.publish(T + "/down/" + String(m.pid).slice(0, 20), JSON.stringify(x)));
      });
    }
  }
  function kickConns(pid) {
    conns.filter((c) => c._pid === pid).forEach((c) => {
      try { c.open && c.send({ type: "kicked" }); } catch {}
      conns = conns.filter((x) => x !== c);
      if (!c._relay) setTimeout(() => { try { c.close(); } catch {} }, 500);
    });
  }
  /** 接続 from の人に「あなたは to の人です」と伝えて入り直してもらう（統合）。from の人は部屋の一覧から消す */
  function adoptConns(from, to) {
    conns.filter((c) => c._pid === from).forEach((c) => {
      try { c.open && c.send({ type: "adopt", pid: to }); } catch {}
      conns = conns.filter((x) => x !== c);
      if (!c._relay) setTimeout(() => { try { c.close(); } catch {} }, 500);
    });
    if (state.players[from]) { delete state.players[from]; commit(); }
  }
  /** pid の人の古い接続を切る（新しいタブに入れ替えるとき）。古いタブが開いたままなら、そちらには切れたと出す */
  function replaceConns(pid) {
    conns.filter((c) => c._pid === pid).forEach((c) => {
      try { c.open && c.send({ type: "replaced" }); } catch {}
      conns = conns.filter((x) => x !== c);
      if (!c._relay) setTimeout(() => { try { c.close(); } catch {} }, 500);
    });
    if (state.players[pid]) state.players[pid].online = false;
  }
  function dropConn(c) {
    conns = conns.filter((x) => x !== c);
    if (c._pid && state && state.players[c._pid] && !conns.some((x) => x._pid === c._pid)) {
      state.players[c._pid].online = false;
      if (state.phase === "vote") tryResolve(state, false);
      if (state.phase === "judge") tryJudge(state);
      if (state.phase === "talk" && doneMajority(state)) state.phase = "vote";
      commit();
    }
  }
  function tick() {
    if (state && state.phase === "talk" && state.round.mode !== "laps" && Date.now() >= state.round.endsAt) { state.phase = "vote"; commit(); return; }
    if (view && view.phase === "talk") renderTimer();
  }
  function onHostData(c, m) {
    if (!m || typeof m !== "object") return;
    if (m.type === "hello") {
      c._pid = String(m.pid).slice(0, 20);
      if ((state.banned || []).includes(c._pid)) { c.send({ type: "kicked" }); conns = conns.filter((x) => x !== c); return; }
      const name = String(m.name || "名無し").slice(0, 12);
      const p = state.players[c._pid];
      // タブを閉じて入り直すと別人（新しい番号）になるので、同じ名前で接続の切れている人が1人だけいれば、その人として入り直してもらう（2027-01-01）
      if (!p) {
        // 閉じたタブの接続は、切れたと分かるまでしばらく「接続中」のまま残るので、接続中の人も対象にする（その古い接続は切る）
        const same = Object.keys(state.players).filter((q) => q !== myPid && state.players[q].name === name);
        if (same.length === 1) { replaceConns(same[0]); adoptConns(c._pid, same[0]); return; }
      }
      if (p) { p.online = true; p.name = name; }
      else state.players[c._pid] = { name, online: true, order: Date.now(), room: { games: 0, wins: 0, minG: 0, minW: 0, majG: 0, majW: 0 }, stats: null };
      if (m.stats) state.players[c._pid].stats = m.stats;
      if (Array.isArray(m.seen)) { const a = new Set(state.seen || []); m.seen.slice(-4000).forEach((x) => Number.isInteger(x) && a.add(x)); state.seen = [...a]; }
      commit();
    } else if (m.type === "stats") {
      if (c._pid && state.players[c._pid]) { state.players[c._pid].stats = m.stats; commit(); }
    } else if (m.type === "action" && c._pid) {
      const r = applyAction(state, m.action || {}, c._pid);
      if (r.ok) { if (r.note) toastAll(r.note); commit(); } else if (r.error) c.send({ type: "error", error: r.error });
    }
  }
  function toastAll(t) { toast(t); conns.forEach((c) => c.open && c.send({ type: "toast", text: t })); }
  function startClient(code) {
    if (!window.Peer && !window.mqtt) return lobbyMsg("通信ライブラリが読み込めませんでした。再読み込みしてください。");
    roomCode = code;
    lobbyMsg("つないでいます…");
    const hostId = PEER_PREFIX + code, T = relayTopic(code);
    let via = null; // "p2p" | "relay"
    const reached = { mqtt: false, pjs: false };
    const hello = () => ({ type: "hello", pid: myPid, name: myName(), stats: publicStats(loadStats()), seen: seenIds() });
    const onData = (m, path) => {
      if (!m) return;
      if (m.type === "state") {
        // 中継では最初に返事が来た経路で送る
        if (via === "relay" && !hostConn) hostConn = path === "pjs"
          ? { open: true, send: (x) => pjsSend(peer, hostId, { ...x, pid: myPid }) }
          : { open: true, send: (x) => relay.publish(T + "/up", JSON.stringify({ ...x, pid: myPid })) };
        const first = !state;
        state = m.state; view = m.state; clockOffset = m.now - Date.now();
        if (first) { enterRoom(); setInterval(() => view && view.phase === "talk" && renderTimer(), 500); }
        else render();
      } else if (m.type === "error" || m.type === "toast") toast(m.error || m.text);
      else if (m.type === "kicked") {
        kicked = true; clearTimeout(rejoinTimer); sessionStorage.removeItem(SS_JOIN);
        $("#roomInfo").classList.add("lost");
        if (state) { toast("部屋を作った人に追い出されました"); $("#stage").innerHTML = `<p class="hint">部屋を作った人に追い出されました。</p>`; }
        else lobbyMsg("この部屋には入れません（部屋を作った人に追い出されました）");
      }
      else if (m.type === "adopt" && m.pid) {
        // もともと部屋にいた人として入り直す（統合）。番号を差し替えて読み込み直す
        kicked = true; clearTimeout(rejoinTimer);
        sessionStorage.setItem(LS.pid, String(m.pid).slice(0, 20)); sessionStorage.setItem(SS_JOIN, code); sessionStorage.removeItem(SS_RETRY);
        toast("もとの参加者として入り直します…"); setTimeout(() => location.reload(), 600);
      }
      else if (m.type === "replaced") {
        kicked = true; clearTimeout(rejoinTimer); sessionStorage.removeItem(SS_JOIN);
        $("#roomInfo").classList.add("lost");
        toast("別のタブ・端末で入り直したので、この画面は切れました");
        if (state) $("#stage").innerHTML = `<p class="hint">別のタブ・端末で入り直したので、この画面は切れました。</p>`;
      }
      else if (m.type === "bye") { $("#roomInfo").classList.add("lost"); rejoinSoon(2500); }
    };
    const useRelay = () => {
      if (via) return;
      via = "relay"; hostConn = null; mode = "client";
      lobbyMsg("中継サーバー経由でつないでいます…");
      const sayHelloPjs = () => { if (pjsSend(peer, hostId, { ...hello() })) reached.pjs = true; };
      if (peer) { if (peer.open) sayHelloPjs(); else peer.on("open", sayHelloPjs); }
      relay = relayConnect({ topic: T + "/up", payload: JSON.stringify({ type: "bye", pid: myPid }), qos: 0, retain: false });
      if (relay) {
        relay.on("connect", () => {
          reached.mqtt = true;
          relay.subscribe([T + "/down/" + myPid, T + "/host"], () => relay.publish(T + "/up", JSON.stringify(hello())));
        });
        relay.on("message", (topic, buf) => { let m; try { m = JSON.parse(buf.toString()); } catch { return; } onData(m, "mqtt"); });
      }
      setTimeout(() => {
        if (state || kicked) return;
        if (!reached.mqtt && !reached.pjs) lobbyMsg("中継サーバーにもつながりませんでした。回線（会社・学校のWi‑Fiなど）が通信を止めている可能性があります。別の回線で開き直してください。");
        else if (sessionStorage.getItem(SS_JOIN) === code && Number(sessionStorage.getItem(SS_RETRY) || 0) < 10) {
          // 入っていた部屋につなぎ直している途中（部屋を作った人が読み込み直している）なら、しばらく繰り返す
          sessionStorage.setItem(SS_RETRY, Number(sessionStorage.getItem(SS_RETRY) || 0) + 1);
          lobbyMsg("部屋を作った人の再読み込みを待っています…"); rejoinSoon(3000);
        }
        else lobbyMsg("その部屋は見つかりません（部屋を作った人がページを閉じると部屋は消えます）。部屋を作った人に作り直してもらい、新しい招待URLで入ってください。");
      }, RELAY_WAIT_MS);
    };
    if (!window.Peer) return useRelay();
    peer = new Peer();
    const timer = setTimeout(useRelay, P2P_WAIT_MS);
    peer.on("open", () => {
      pjsListen(peer, (m) => onData(m, "pjs"));
      if (via) return;
      const c = peer.connect(hostId, { reliable: true });
      c.on("open", () => {
        if (via) return c.close();
        via = "p2p"; clearTimeout(timer);
        hostConn = c; mode = "client";
        c.send(hello());
      });
      c.on("data", (m) => onData(m, "p2p"));
      c.on("close", () => { if (via === "p2p") { $("#roomInfo").classList.add("lost"); rejoinSoon(2500); } });
    });
    peer.on("disconnected", () => { try { peer.reconnect(); } catch {} });
    peer.on("error", (e) => { if (e.type === "peer-unavailable" || e.type === "network" || e.type === "server-error") useRelay(); else if (!state) lobbyMsg("接続エラー: " + e.type); });
  }

  // ---------- 画面 ----------
  function lobbyMsg(t) { $("#lobbyMsg").textContent = t; }
  let toastTimer;
  function toast(t) { const el = $("#toast"); el.textContent = t; el.classList.remove("hidden"); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add("hidden"), 2800); }
  function inviteUrl() { return location.origin + location.pathname + "?r=" + roomCode; }

  function enterRoom() {
    localStorage.setItem(LS.name, myName());
    $("#lobby").classList.add("hidden");
    $("#room").classList.remove("hidden");
    $("#roomInfo").innerHTML = `部屋 <code>${roomCode}</code> <button id="btnCopyUrl" class="primary small">招待URLをコピー</button>`;
    $("#btnCopyUrl").onclick = copyUrl;
    history.replaceState(null, "", "?r=" + roomCode);
    if (mode === "host") view = viewFor(state, myPid);
    else { sessionStorage.setItem(SS_JOIN, roomCode); sessionStorage.removeItem(SS_RETRY); }
    render();
  }
  function copyUrl() {
    const url = inviteUrl();
    (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(() => toast("招待URLをコピーしました"), () => prompt("このURLを送ってください", url));
  }
  const nm = (pid) => esc(view.players[pid]?.name || "?");
  /** 結果画面の「何が起きたか」を順に並べる（2026-12-09 本人「終わった時に、状況の把握がちょっと難しい」） */
  // 投票が当たったか（少数派側＝少数派か白紙役に入れたら当たり）。決選投票があれば1回目と決選の両方（2026-12-10 本人「自分の投票が間違っていたか正しかったかをわかりやすくして」）
  const voteRounds = (r) => (r.votes1 ? [["1回目", r.votes1], ["決選", r.votes || {}]] : [["", r.votes || {}]]);
  const voteHit = (r, t) => r.roles[t] && r.roles[t] !== "maj";
  function voteCells(r, p) {
    return voteRounds(r).map(([lab, vs]) => vs[p] ? `${lab ? `<small>${lab}</small> ` : ""}${nm(vs[p])}<span class="${voteHit(r, vs[p]) ? "ok" : "ng"}">${voteHit(r, vs[p]) ? "○" : "×"}</span>` : "").filter(Boolean).join("<br>") || "—";
  }
  function myVoteHtml(r) {
    if (!r.roles[myPid]) return "";
    const rows = voteRounds(r).map(([lab, vs]) => {
      const t = vs[myPid];
      if (!t) return `<div class="mv none">${lab ? lab + "：" : ""}投票していません</div>`;
      const hit = voteHit(r, t);
      return `<div class="mv ${hit ? "hit" : "miss"}"><span class="mark">${hit ? "○" : "×"}</span><span>${lab ? lab + "：" : ""}あなたは<b>${nm(t)}さん</b>に投票 → ${nm(t)}さんは<b>${SIDE_JA[r.roles[t]]}</b>だったので<b>${hit ? "正しい投票" : "間違った投票"}</b></span></div>`;
    });
    return `<div class="myvote">${rows.join("")}</div>`;
  }
  function storyHtml(r, mySide) {
    const L = [];
    const role = (p) => SIDE_JA[r.roles[p]] || "?";
    if (mySide) L.push(`あなたは<b class="side-${r.roles[myPid]}">${role(myPid)}</b>でした${r.roles[myPid] === "blank" ? "" : `（お題「${esc(r.words[myPid])}」）`}。`);
    if (r.accused) {
      const who = r.accused === myPid ? `あなた（${nm(r.accused)}さん）` : `${nm(r.accused)}さん`;
      L.push(`投票で<b>${who}</b>が追放されました。`);
      L.push(`追放された${who}は<b class="side-${r.roles[r.accused]}">${role(r.accused)}</b>でした。`);
      if (r.guess == null && r.judgedBy === "timeout") L.push(`${who}が答える前に、時間切れのあと多数派が終わりにしました。`);
      if (r.guess != null) L.push(`${who}は多数派のお題を「${esc(r.guess)}」と答えて、<b>${r.winner === "min" ? "当たり" : "はずれ"}</b>でした${r.jtally ? `（多数派の判定 当たり${r.jtally.y}・はずれ${r.jtally.n}）` : ""}。`);
    } else L.push("投票が同票のまま決まらず、誰も追放されませんでした。");
    const mins = r.players.filter((p) => r.roles[p] === "min"), blanks = r.players.filter((p) => r.roles[p] === "blank");
    L.push(`少数派は${mins.map((p) => nm(p) + "さん").join("、")}${blanks.length ? `、白紙役は${blanks.map((p) => nm(p) + "さん").join("、")}` : ""}でした。`);
    L.push(`<b>${r.winner === "maj" ? "多数派" : "少数派"}の勝ち</b>${mySide ? (mySide === r.winner ? "なので、あなたの勝ちです。" : "なので、あなたの負けです。") : "です。"}`);
    return `<ol class="story">${L.map((x) => `<li>${x}</li>`).join("")}</ol>`;
  }
  const isHost = () => mode === "host";

  function render() {
    if (!view) return;
    recordSkipped(view);
    renderPlayers(); renderSettings(); renderStage(); renderMemo();
  }
  // ---------- 共有メモ ----------
  // 状態が届くたびに作り直すと書いている途中の文字が消えるので、欄は1ラウンドに1回だけ作り、中身は書いていない欄だけ差し替える
  const memoTimers = {};
  function memoSend(key, text) { clearTimeout(memoTimers[key]); memoTimers[key] = null; act({ type: "memo", key, text }); }
  let memoLast = null;  // 最後に書いていた欄
  // 「〇〇さんに質問：」を、最後に書いていた欄（なければ自分の行の空いている欄）のカーソル位置に入れ、クリップボードにも写す
  function memoAsk(box, text) {
    try { navigator.clipboard?.writeText(text).catch(() => {}); } catch (e) {}
    let el = memoLast && box.querySelector(`[data-mk="${memoLast}"]`), s, e2;
    if (el) { s = el.selectionStart; e2 = el.selectionEnd; }  // 欄から離れてもカーソル位置は残っている
    else {
      const mine = [...box.querySelectorAll(`[data-mk^="c:${myPid}:"]`)];
      el = mine.find((t) => !t.value) || mine[mine.length - 1];
      if (!el) return;
      s = e2 = el.value.length;
    }
    const pre = el.value.slice(0, s), sep = pre && !/\s$/.test(pre) ? "\n" : "";
    el.value = (pre + sep + text + el.value.slice(e2)).slice(0, 300);
    el.focus();
    const pos = Math.min(300, (pre + sep + text).length);
    el.setSelectionRange(pos, pos);
    el.oninput();
  }
  function renderMemo() {
    const box = $("#memoCard"), r = view.round;
    if (!r || view.phase === "wait") { box.classList.add("hidden"); box.dataset.key = ""; return; }
    const memo = r.memo || { all: "", c: {} };
    box.classList.remove("hidden");
    const ps = (r.speakOrder || r.players).filter((p) => r.players.includes(p)), cols = memoCols(r);
    const key = `${r.no}-${r.startedAt}-${ps.join(",")}-${cols}`;
    if (box.dataset.key !== key) {
      const colName = (i) => (r.mode === "laps" ? `${i}周目` : `${i}回目`);
      const others = ps.filter((p) => p !== myPid);
      box.innerHTML = `<h3>共有メモ <small>（みんなで書けます。このラウンドだけ）</small></h3>
        ${others.length ? `<div class="memo-ask"><span>押すと入力＋コピー：</span>${others.map((p) => `<button type="button" class="small" data-ask="${esc(p)}">${esc(view.players[p]?.name || "?")}さんに質問</button>`).join("")}</div>` : ""}
        <table class="memo-grid"><thead><tr><th>人</th>${Array.from({ length: cols }, (_, i) => `<th>${colName(i + 1)}</th>`).join("")}</tr></thead><tbody>
          ${ps.map((p) => `<tr class="${p === myPid ? "me" : ""}"><th>${esc(view.players[p]?.name || "?")}${p === myPid ? "<small>（自分）</small>" : ""}</th>${Array.from({ length: cols }, (_, i) => `<td><textarea data-mk="c:${p}:${i + 1}" rows="2" maxlength="300" placeholder="言ったこと"></textarea></td>`).join("")}</tr>`).join("")}
        </tbody></table>
        <p class="hint">${r.mode === "laps" ? "話す順に並べています。" : ""}同じ欄を同時に書くと、あとから書いた方が残ります。</p>`;
      box.dataset.key = key;
      box.querySelectorAll("[data-mk]").forEach((el) => {
        el.oninput = () => { clearTimeout(memoTimers[el.dataset.mk]); memoTimers[el.dataset.mk] = setTimeout(() => memoSend(el.dataset.mk, el.value), 500); };
        el.onblur = () => { if (memoTimers[el.dataset.mk]) memoSend(el.dataset.mk, el.value); };
        el.onfocus = () => { memoLast = el.dataset.mk; };
      });
      memoLast = null;
      box.querySelectorAll("[data-ask]").forEach((b) => {
        b.onmousedown = (e) => e.preventDefault();  // 書いている欄からカーソルを外さない
        b.onclick = () => memoAsk(box, `${view.players[b.dataset.ask]?.name || "?"}さんに質問：`);
      });
    }
    box.querySelectorAll("[data-mk]").forEach((el) => {
      const mk = el.dataset.mk;
      if (document.activeElement === el || memoTimers[mk]) return;
      const m = /^c:([^:]+):(\d+)$/.exec(mk), v = mk === "all" ? memo.all : memo.c[m[1] + "|" + m[2]] || "";
      if (el.value !== v) el.value = v;
    });
  }
  function dayCell(st) {
    const d = st && st.days && st.days[dayKey(view.createdAt || Date.now())];
    return d && d.games ? `${pct(d.wins, d.games)}<small> ${d.wins}/${d.games}</small>` : "—";
  }
  const roomCell = (w, g) => (g ? `${pct(w || 0, g)}<small> ${w || 0}/${g}</small>` : "—");
  function renderPlayers() {
    const pids = Object.keys(view.players).sort((a, b) => view.players[a].order - view.players[b].order);
    $("#playerCount").textContent = `${pids.filter((p) => view.players[p].online).length}人`;
    const r = view.round;
    $("#playerList").innerHTML = pids.map((p) => {
      const pl = view.players[p], st = pl.stats;
      let mark = "";
      if (view.phase === "result" && r && r.roles[p]) mark = `<span class="tag ${r.roles[p]}">${SIDE_JA[r.roles[p]]}</span>`;
      else if (r && r.players && !r.players.includes(p) && view.phase !== "wait") mark = `<span class="tag off">観戦</span>`;
      const kick = isHost() && p !== myPid ? ` <button class="mini" data-kick="${p}" title="この人を部屋から追い出す">追い出す</button>` : "";
      const merge = isHost() && pl.online && p !== myPid && Object.keys(view.players).length > 2 && !(r && r.players && r.players.includes(p)) ? ` <button class="mini" data-merge="${p}" title="閉じて入り直したせいで別人になった人を、もとの人にまとめる">もとの人と統合</button>` : "";
      const join = isHost() && pl.online && r && r.players && !r.players.includes(p) && ["talk", "vote"].includes(view.phase) ? ` <button class="mini" data-join="${p}" title="今のラウンドに多数派として参加させる">参加させる</button>` : "";
      return `<tr class="${pl.online ? "" : "offline"} ${p === myPid ? "me" : ""}">
        <td>${pl.online ? "" : "💤"}${esc(pl.name)}${p === myPid ? "（自分）" : ""} ${mark}${join}${merge}${kick}</td>
        <td>${roomCell(pl.room.minW, pl.room.minG)}</td><td>${roomCell(pl.room.majW, pl.room.majG)}</td></tr>`;  /* 勝率はこの部屋の分だけ出す（2026-12-31 本人「勝率はその部屋だけで表示してほしい」）。通算・日ごとの記録は端末に残し続ける */
    }).join("");
    document.querySelectorAll("[data-merge]").forEach((b) => (b.onclick = () => {
      // 接続の切れている人を先に並べる（閉じたタブは、切れたと分かるまで接続中のまま残ることがあるので、接続中の人も選べる）
      const f = b.dataset.merge, offl = Object.keys(view.players).filter((q) => q !== myPid && q !== f).sort((x, y) => view.players[x].online - view.players[y].online);
      let to = null;
      if (offl.length === 1) { if (confirm(`${view.players[f].name}さんを、もとの${view.players[offl[0]].name}さんと統合しますか？（${view.players[f].name}さんは${view.players[offl[0]].name}さんとして入り直します）`)) to = offl[0]; }
      else {
        const k = prompt(`${view.players[f].name}さんを誰と統合しますか？番号を入れてください\n` + offl.map((q, i) => `${i + 1}. ${view.players[q].name}${view.players[q].online ? "" : "（接続が切れている）"}`).join("\n"));
        if (k && offl[Number(k) - 1]) to = offl[Number(k) - 1];
      }
      if (to) act({ type: "merge", from: f, to });
    }));
    document.querySelectorAll("[data-join]").forEach((b) => (b.onclick = () => act({ type: "join", pid: b.dataset.join })));
    document.querySelectorAll("[data-kick]").forEach((b) => (b.onclick = () => {
      const pl = view.players[b.dataset.kick]; if (!pl) return;
      const mid = view.round && view.phase !== "result" && (view.round.players || []).includes(b.dataset.kick);
      if (confirm(`${pl.name}さんを部屋から追い出しますか？（この部屋には入り直せなくなります${mid ? "。遊んでいる途中ならこのラウンドは中止します" : ""}）`)) act({ type: "kick", pid: b.dataset.kick });
    }));
  }

  function renderSettings() {
    // ラウンドの途中でも変えられる（2027-01-01 本人「ルールを途中で変えられるようにして」）。変えた設定は次のラウンドから効く
    const s = view.settings, can = isHost();
    $("#settingsNote").textContent = isHost() ? (["wait", "result"].includes(view.phase) ? "" : (view.round && view.round.mode === "laps" && view.phase === "talk" ? "（ラウンド中に変えると次のラウンドから効きます。何周するかは今のラウンドにも効きます）" : "（ラウンド中に変えると、次のラウンドから効きます）")) : "（部屋を作った人が変えられます）";
    const counts = {}; window.ODAI.forEach((o) => (counts[o.g] = (counts[o.g] || 0) + 1));
    const dis = can ? "" : "disabled";
    const n = pool(view).length;
    // ラウンド中はジャンル（乗り物・食べ物など）と難しさを出さない（2026-12-31 本人「乗り物とか　食べ物とかも表示しないように」）
    const inPlay = !["wait", "result"].includes(view.phase);
    const html = `
      <label class="row">話し合いの形式 <select id="setMode" ${dis}><option value="time" ${s.talkMode !== "laps" ? "selected" : ""}>時間制限式</option><option value="laps" ${s.talkMode === "laps" ? "selected" : ""}>順番に何周か話す式</option></select></label>
      ${s.talkMode === "laps"
        ? `<label class="row">何周するか <select id="setLaps" ${dis}>${[1, 2, 3, 4, 5].map((m) => `<option value="${m}" ${m === s.laps ? "selected" : ""}>${m}周</option>`).join("")}</select></label>`
        : `<label class="row">話し合いの時間 <select id="setMin" ${dis}>${[1, 2, 3, 4, 5, 6, 7, 8, 10, 15].map((m) => `<option value="${m}" ${m === s.minutes ? "selected" : ""}>${m}分</option>`).join("")}</select></label>`}
      <label class="row">少数派の人数 <select id="setMinority" ${dis}><option value="1" ${s.minority === 1 ? "selected" : ""}>1人</option><option value="2" ${s.minority === 2 ? "selected" : ""}>2人（5人以上のとき）</option></select></label>
      <label class="row">逆転の難しさ <select id="setLevel" ${dis}>${REV.map(([v, t]) => `<option value="${v}" ${s.rev === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
      ${inPlay ? `<p class="hint">ジャンルはラウンド中は表示しません。逆転の難しさは次のラウンドから効きます。</p>` : ""}
      <label class="row"><input type="checkbox" id="setBlank" ${s.blank ? "checked" : ""} ${dis}> 白紙役を1人入れる（少数派1人なら5人以上、2人なら7人以上のとき）</label>
      <label class="row"><input type="checkbox" id="setTell" ${s.tell ? "checked" : ""} ${dis}> 自分が多数派か少数派かを本人に知らせる</label>
      ${inPlay ? "" : `<div class="genres"><div class="label">ジャンル <small>（出せるお題 ${n}組）</small></div>
        ${GENRES.map((g) => `<label class="chip ${s.genres[g] ? "on" : ""}"><input type="checkbox" data-genre="${esc(g)}" ${s.genres[g] ? "checked" : ""} ${dis}>${esc(g)} <small>${counts[g]}</small></label>`).join("")}
      </div>`}`;
    // 中身が同じなら作り直さない（ラウンド中はメモなどで状態が頻繁に届き、開いている選択肢が閉じてしまうため）
    const box = $("#settingsBox");
    if (box.dataset.html === html) return;
    box.innerHTML = html; box.dataset.html = html;
    if (!can) return;
    const send = (patch) => act({ type: "settings", settings: patch });
    $("#setMode").onchange = (e) => send({ talkMode: e.target.value });
    if ($("#setMin")) $("#setMin").onchange = (e) => send({ minutes: Number(e.target.value) });
    if ($("#setLaps")) $("#setLaps").onchange = (e) => send({ laps: Number(e.target.value) });
    $("#setMinority").onchange = (e) => send({ minority: Number(e.target.value) });
    if ($("#setLevel")) $("#setLevel").onchange = (e) => send({ rev: e.target.value });
    $("#setBlank").onchange = (e) => send({ blank: e.target.checked });
    $("#setTell").onchange = (e) => send({ tell: e.target.checked });
    document.querySelectorAll("[data-genre]").forEach((c) => (c.onchange = () => send({ genres: { [c.dataset.genre]: c.checked } })));
  }

  // まだ投票（判定）していない人の名前。自分が含まれていれば目立たせる（2026-12-31 本人「未投票の人　見えるように」）
  function waitingHtml(ps, label) {
    if (!ps.length) return "";
    return `<div class="waiting"><b>${label}：</b>${ps.map((p) => `<span class="${p === myPid ? "me" : ""}">${nm(p)}${p === myPid ? "（あなた）" : ""}</span>`).join("")}</div>`;
  }
  function renderTimer() {
    const el = $("#timer"); if (!el || !view.round) return;
    const left = Math.max(0, view.round.endsAt - (Date.now() + clockOffset));
    const sec = Math.ceil(left / 1000);
    el.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    el.classList.toggle("warn", sec <= 30);
  }

  /** 逆転のチャンスの残り時間。画面を作り直さず、この欄だけ書き換える（入力中の答えを壊さないため） */
  function renderGuessTimer() {
    const el = $("#guessTimer"); if (!el || !view || view.phase !== "guess" || !view.round.guessEndsAt) return;
    const ms = view.round.guessEndsAt - (Date.now() + clockOffset), sec = Math.ceil(Math.abs(ms) / 1000);
    const t = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
    el.innerHTML = ms > 0 ? `残り <b>${t}</b>` : `<b>時間切れ</b>（+${t}）　答えはまだ受け付けます`;
    el.classList.toggle("warn", ms <= 10000);
    const box = $("#guessEndBox"); if (box) box.classList.toggle("hidden", ms > 0);
  }
  setInterval(renderGuessTimer, 500);
  let lastPickN = 0, lastTurn = -1, orderDraft = null;
  function renderStage() {
    const v = view, r = v.round, st = $("#stage");
    const prevHtml = st._html; st._html = "";
    const inRound = r && r.players && r.players.includes(myPid);
    if (v.phase === "wait") {
      const online = Object.values(v.players).filter((p) => p.online).length;
      st.innerHTML = `<h2>待合室</h2>
        <p>招待URLを通話中のみんなに送ってください。3人から遊べます。</p>
        <div class="invite"><input readonly value="${esc(inviteUrl())}" id="inviteBox"><button id="btnCopy2" class="primary">コピー</button></div>
        ${isHost() ? `<button id="btnStart" class="big primary" ${online < 3 ? "disabled" : ""}>ゲームを始める（${online}人）</button>${online < 3 ? `<p class="hint">あと${3 - online}人集まると始められます</p>` : ""}`
          : `<p class="hint">部屋を作った人が始めるのを待っています…</p>`}`;
      $("#btnCopy2").onclick = copyUrl;
      $("#inviteBox").onclick = (e) => e.target.select();
      if ($("#btnStart")) $("#btnStart").onclick = () => act({ type: "start" });
      return;
    }
    const head = `<div class="round-head">第${r.no}ラウンド ${r.nMin > 1 ? `<span class="tag">少数派${r.nMin}人</span>` : ""}${r.nBlank ? `<span class="tag">白紙役あり</span>` : ""}${isHost() && v.phase !== "result" ? `<button class="mini abort" id="btnAbort">このラウンドを中止</button>` : ""}</div>`;
    const myWordBox = () => {
      if (!inRound) return `<p class="hint">このラウンドは観戦です。次のラウンドから参加できます（話し合い中・投票中なら、部屋を作った人が「参加させる」で今のラウンドに入れられます）。</p>`;
      const w = r.myRole === "blank" ? "（白紙）" : r.myWord;
      const side = r.myRole ? `<div class="side-note ${r.myRole}">あなたは<b>${SIDE_JA[r.myRole]}</b>${r.myRole === "blank" ? "（少数派の味方。お題が無いことを隠して話を合わせよう）" : ""}</div>` : "";
      return `<div class="word-box"><div class="label">あなたのお題</div>
        <div class="word ${hideWord ? "hidden-word" : ""}" id="myWord">${hideWord ? "タップで表示" : esc(w)}</div>
        <button class="mini" id="btnHide">${hideWord ? "表示する" : "隠す"}</button>${side}</div>`;
    };
    setTimeout(() => { const b = $("#btnAbort"); if (b) b.onclick = () => confirm("このラウンドを中止して待合室に戻りますか？（勝ち負けは数えません）") && act({ type: "toWait" }); });
    const bindHide = () => { const b = $("#btnHide"); if (b) b.onclick = () => { hideWord = !hideWord; renderStage(); }; const w = $("#myWord"); if (w) w.onclick = () => { if (hideWord) { hideWord = false; renderStage(); } }; };

    const doneBtn = () => {
      if (!inRound) return "";
      const vs = r.players.filter((p) => v.players[p]?.online), k = vs.filter((p) => r.done && r.done[p]).length, mine = !!(r.done && r.done[myPid]);
      return `<button id="btnDone" class="${mine ? "chosen" : "ghost"}">${mine ? "話し合いを終える（取り消す）" : "話し合いを終える"} ${k}/${Math.floor(vs.length / 2) + 1}人</button>`;
    };
    // 話す順番の変更（部屋を作った人が出し、ほかの人が2人許可したら変わる）
    const orderHtml = () => {
      const op = r.orderProp, others = r.players.filter((p) => p !== (op ? op.by : myPid) && v.players[p]?.online);
      const need = Math.min(2, others.length), k = op ? others.filter((p) => op.ok[p]).length : 0;
      if (isHost() && orderDraft) return `<div class="order-edit"><b>新しい話す順番</b><ol>${orderDraft.map((p, i) => `<li>${nm(p)} <button class="mini" data-up="${i}" ${i ? "" : "disabled"}>↑</button><button class="mini" data-down="${i}" ${i < orderDraft.length - 1 ? "" : "disabled"}>↓</button></li>`).join("")}</ol>
        <button id="btnOrderSend" class="primary">この順番で許可をもらう</button> <button id="btnOrderClose" class="ghost">やめる</button>
        <p class="hint">ほかの人が${need}人許可すると変わります。今話している人はそのままで、新しい順番でその人より前の人はこの周は話し終えたことになります。</p></div>`;
      if (op) return `<div class="order-prop"><b>部屋を作った人が、話す順番の変更を出しています</b><ol>${op.order.map((p) => `<li>${nm(p)}</li>`).join("")}</ol>
        ${isHost() ? `<button id="btnOrderCancel" class="ghost">取り消す</button>` : r.players.includes(myPid) ? `<button id="btnOrderOk" class="${op.ok[myPid] ? "primary chosen" : "ghost"}">${op.ok[myPid] ? "許可した（取り消す）" : "許可する"}</button>` : ""}
        <span class="hint">許可 ${k}/${need}人</span></div>`;
      return isHost() ? `<button id="btnOrderEdit" class="mini">話す順番を変える</button>` : "";
    };
    const bindOrder = () => {
      const re = () => renderStage();
      if ($("#btnOrderEdit")) $("#btnOrderEdit").onclick = () => { orderDraft = r.speakOrder.slice(); re(); };
      if ($("#btnOrderClose")) $("#btnOrderClose").onclick = () => { orderDraft = null; re(); };
      if ($("#btnOrderSend")) $("#btnOrderSend").onclick = () => { const o = orderDraft; orderDraft = null; act({ type: "orderPropose", order: o }); re(); };
      document.querySelectorAll("[data-up],[data-down]").forEach((b) => (b.onclick = () => {
        const i = +(b.dataset.up ?? b.dataset.down), j = b.dataset.up != null ? i - 1 : i + 1;
        [orderDraft[i], orderDraft[j]] = [orderDraft[j], orderDraft[i]]; re();
      }));
      if ($("#btnOrderCancel")) $("#btnOrderCancel").onclick = () => act({ type: "orderCancel" });
      if ($("#btnOrderOk")) $("#btnOrderOk").onclick = () => act({ type: "orderApprove" });
    };
    if (v.phase !== "talk" || r.mode !== "laps") orderDraft = null;
    if (v.phase === "talk" && r.mode === "laps") {
      const n = r.speakOrder.length, cur = r.speakOrder[r.turn % n], lap = Math.floor(r.turn / n) + 1;
      st.innerHTML = head + myWordBox() + `
        <div class="pick-box ${cur === myPid ? "me" : ""} ${r.turn !== lastTurn ? "flash" : ""}">🎤 <b>${nm(cur)}</b>さんの番${cur === myPid ? "（あなたです）" : ""}<div class="lap">${lap}周目 / ${r.laps}周　${(r.turn % n) + 1}人目 / ${n}人</div></div>
        <ol class="speak-order">${r.speakOrder.map((p, i) => `<li class="${p === cur ? "now" : i < r.turn % n ? "done" : ""} ${v.players[p]?.online ? "" : "offline"}">${nm(p)}</li>`).join("")}</ol>
        ${orderHtml()}
        <div class="timer-box"><button id="btnNext" class="big primary">話し終えた → 次の人へ</button>
          ${doneBtn()}
          ${isHost() ? `<button id="btnToVote" class="ghost">今すぐ投票へ</button>` : ""}</div>
        <p class="hint">お題そのものを言うのは禁止。一人ずつ順番に話し、${r.laps}周するか、過半数が「話し合いを終える」を押すと投票に進みます。「次の人へ」は誰でも押せます（接続の切れた人は飛ばします）。</p>`;
      bindHide();
      $("#btnNext").onclick = () => act({ type: "next" });
      bindOrder();
      if ($("#btnToVote")) $("#btnToVote").onclick = () => confirm("投票に進みますか？") && act({ type: "toVote" });
      if ($("#btnDone")) $("#btnDone").onclick = () => act({ type: "done" });
      lastTurn = r.turn;
      return;
    }
    if (v.phase === "talk") {
      st.innerHTML = head + myWordBox() + `
        <div class="timer-box"><div id="timer" class="timer"></div>
          <button id="btnExtend" class="primary">＋1分 延長</button>
          <button id="btnPick" class="ghost">🎲 話す人を指名</button>
          ${doneBtn()}
          ${isHost() ? `<button id="btnToVote" class="ghost">今すぐ投票へ</button>` : ""}</div>
        ${r.pick ? `<div class="pick-box ${r.pick.pid === myPid ? "me" : ""} ${r.pick.n !== lastPickN ? "flash" : ""}">🎤 <b>${nm(r.pick.pid)}</b>さん、何か言って！${r.pick.pid === myPid ? "（あなたです）" : ""}</div>` : ""}
        <p class="hint">お題そのものを言うのは禁止。時間になるか、過半数が「話し合いを終える」を押すと投票に進みます。「話す人を指名」は誰でも押せます（まだ当たっていない人から選びます）。</p>`;
      bindHide();
      $("#btnPick").onclick = () => act({ type: "pick" });
      if (r.pick) lastPickN = r.pick.n;
      $("#btnExtend").onclick = () => act({ type: "extend" });
      if ($("#btnToVote")) $("#btnToVote").onclick = () => confirm("投票に進みますか？") && act({ type: "toVote" });
      if ($("#btnDone")) $("#btnDone").onclick = () => act({ type: "done" });
      renderTimer();
      return;
    }
    if (v.phase === "vote") {
      const cands = (r.cand || r.players).filter((p) => p !== myPid);
      const total = r.players.filter((p) => v.players[p]?.online).length;
      st.innerHTML = head + myWordBox() + `
        <h2>${r.runoff ? "決選投票" : "投票"}</h2>
        ${r.runoff ? `<p>同票だった人だけが対象です。それでも同票なら少数派の勝ち。</p>` : `<p>少数派だと思う人を選んでください。全員が入れたら開票します（入れ直しは開票まで可）。</p>`}
        ${inRound ? `<div class="vote-list">${cands.map((p) => `<button class="vote ${r.myVote === p ? "chosen" : ""}" data-vote="${p}">${nm(p)}</button>`).join("")}</div>` : ""}
        <p class="hint">投票済み ${r.votedCount}/${total}人</p>
        ${waitingHtml(r.players.filter((p) => v.players[p]?.online && !(r.votedBy || []).includes(p)), "未投票")}
        ${isHost() ? `<button id="btnForce" class="ghost">未投票の人を待たずに開票</button>` : ""}`;
      bindHide();
      document.querySelectorAll("[data-vote]").forEach((b) => (b.onclick = () => act({ type: "vote", target: b.dataset.vote })));
      if ($("#btnForce")) $("#btnForce").onclick = () => confirm("今の票で開票しますか？") && act({ type: "forceTally" });
      return;
    }
    const tallyHtml = () => {
      if (!r.tally) return "";
      return Object.entries(r.tally).map(([k, t]) => `<div class="tally"><b>${k === "runoff" ? "決選投票" : "投票"}</b> ${Object.entries(t).sort((a, b) => b[1] - a[1]).map(([p, c]) => `${nm(p)} ${c}票`).join("、")}</div>`).join("");
    };
    if (v.phase === "guess" || v.phase === "judge") {
      const me = r.accused === myPid;
      const html = head + myWordBox() + tallyHtml() + `
        <h2>逆転のチャンス</h2>
        ${v.phase === "guess" ? `<div id="guessTimer" class="guess-timer"></div>` : ""}
        <p>${nm(r.accused)}さんが追放されました。${nm(r.accused)}さんは少数派側でした！</p>
        ${v.phase === "guess"
          ? me ? `<p>多数派のお題を当てれば逆転勝ちです。名前が一致すれば自動で当たり、一致しなければ多数派のみんなが判定します。</p><div class="invite"><input id="guessInput" maxlength="30" placeholder="多数派のお題は？"><button id="btnGuess" class="primary">答える</button></div>`
            : `<p class="hint">${nm(r.accused)}さんが多数派のお題を考えています…</p>`
          : ""}
        ${v.phase === "guess" && r.canEnd ? `<div id="guessEndBox" class="hidden"><button id="btnGuessEnd" class="${r.myEnd ? "primary chosen" : "ghost"}">${r.myEnd ? "答えを待たずに終わりにする（取り消す）" : "答えを待たずに終わりにする"} ${r.endCount}/${r.endNeed}人</button>
             <p class="hint">時間切れです。多数派のうち${r.endNeed}人が押すと、答えなしで多数派の勝ちになります。</p></div>` : ""}
        ${v.phase === "guess" ? ""
          : `<p>${nm(r.accused)}さんの答え：<b class="big-text">「${esc(r.guess)}」</b></p>
             <div class="odai-reveal"><div><span class="tag maj">多数派（正解）</span> <b>${esc(r.maj)}</b></div><div><span class="tag min">少数派</span> <b>${esc(r.min)}</b></div></div>
             <p class="hint">自動では一致しませんでした。多数派のうち2人が判定したら決まります（当たりが半数以上なら当たり）。言い方の違いなら当たりにしてください。</p>
             ${(r.judges || []).includes(myPid)
               ? `<button id="btnOk" class="${r.myJudge === true ? "primary chosen" : "ghost"}">当たり</button> <button id="btnNg" class="${r.myJudge === false ? "primary chosen" : "ghost"}">はずれ</button>`
               : `<p class="hint">多数派の人が判定しています…</p>`}
             <p class="hint">判定済み ${r.jCount || 0}/${judgeNeed((r.judges || []).filter((p) => v.players[p]?.online).length)}人（多数派：${(r.judges || []).map((p) => nm(p) + "さん").join("、")}）</p>
             ${waitingHtml((r.judges || []).filter((p) => v.players[p]?.online && !(r.jBy || []).includes(p)), "未判定")}
             ${isHost() ? `<button id="btnSkipJudge" class="ghost">判定せずに次のラウンドへ（このラウンドは勝ち負けを数えません）</button>` : ""}`}`;
      // 状態が届くたびに作り直すと、入力中の答え（日本語の変換中の文字）が壊れて消せなくなるので、見た目が同じなら触らない（2026-12-10 本人「逆転時のにゅうりょくした文字を消せないみたい」）
      st._html = html;
      if (html === prevHtml) return;
      const old = $("#guessInput"), keep = old ? { v: old.value, f: document.activeElement === old } : null;
      st.innerHTML = html; renderGuessTimer();
      if (keep && $("#guessInput")) { $("#guessInput").value = keep.v; }
      bindHide();
      if ($("#btnGuess")) { const go = () => act({ type: "guess", text: $("#guessInput").value }); $("#btnGuess").onclick = go; $("#guessInput").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) go(); }; /* 式のまま返すと Enter 以外で false が返り、Backspace などが効かなくなる */ if (!keep || keep.f) $("#guessInput").focus(); }
      if ($("#btnGuessEnd")) $("#btnGuessEnd").onclick = () => act({ type: "guessEnd" });
      if ($("#btnSkipJudge")) $("#btnSkipJudge").onclick = () => act({ type: "skipJudge" });
      if ($("#btnOk")) { $("#btnOk").onclick = () => act({ type: "judge", correct: true }); $("#btnNg").onclick = () => act({ type: "judge", correct: false }); }
      return;
    }
    if (v.phase === "result") {
      recordResult(v); recordGuess(v); recordRound(v);
      const mySide = r.roles[myPid] ? (r.roles[myPid] === "maj" ? "maj" : "min") : null;
      const banner = r.winner === "maj" ? "多数派の勝ち" : "少数派の勝ち";
      st.innerHTML = head + `
        <div class="result ${r.winner}"><div class="banner">${banner}</div>
          ${mySide ? `<div class="you">${mySide === r.winner ? "あなたの勝ち！" : "あなたの負け…"}</div>` : ""}
          <p>${esc(r.reason)}</p></div>
        ${myVoteHtml(r)}
        ${storyHtml(r, mySide)}
        <div class="odai-reveal"><div><span class="tag maj">多数派</span> <b>${esc(r.maj)}</b></div><div><span class="tag min">少数派</span> <b>${esc(r.min)}</b></div></div>
        <table class="reveal"><thead><tr><th>名前</th><th>お題</th><th>役</th><th>投票先</th></tr></thead><tbody>
          ${r.players.map((p) => `<tr><td>${nm(p)}</td><td>${r.roles[p] === "blank" ? "（白紙）" : esc(r.words[p])}</td><td><span class="tag ${r.roles[p]}">${SIDE_JA[r.roles[p]]}</span></td><td>${voteCells(r, p)}</td></tr>`).join("")}
        </tbody></table>
        ${tallyHtml()}
        ${isHost() ? `<div class="btns"><button id="btnNext" class="big primary">次のラウンド</button> <button id="btnWait" class="ghost">待合室へ戻る</button></div>` : `<p class="hint">部屋を作った人が次のラウンドを始めます。</p>`}`;
      if ($("#btnNext")) { $("#btnNext").onclick = () => act({ type: "start" }); $("#btnWait").onclick = () => act({ type: "toWait" }); }
    }
  }

  // ---------- 起動 ----------
  $("#btnLog").onclick = showLog;
  $("#btnLogCsv").onclick = downloadLogCsv;
  $("#btnRules").onclick = () => $("#rulesModal").classList.remove("hidden");
  document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => b.closest(".modal").classList.add("hidden")));
  $("#nameInput").value = localStorage.getItem(LS.name) || "";
  if (POKEMON_URL) { document.title = "ワードウルフ（ポケモン版）"; const h = document.querySelector("h1"); if (h) h.textContent = "ワードウルフ（ポケモン版）"; }
  const qr = (new URLSearchParams(location.search).get("r") || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (qr) {
    $("#createBox").classList.add("hidden"); $("#joinBox").classList.remove("hidden");
    $("#joinCodeShow").textContent = qr;
  }
  const needName = () => { if (!$("#nameInput").value.trim()) { lobbyMsg("名前を入れてください"); $("#nameInput").focus(); return false; } return true; };
  $("#btnCreate").onclick = () => needName() && startHost();
  $("#btnJoin").onclick = () => needName() && startClient(qr);
  // 読み込み直したときは、自動で部屋を続ける／入り直す
  if (qr && loadHost(qr)) startHost(loadHost(qr));
  else if (qr && sessionStorage.getItem(SS_JOIN) === qr && $("#nameInput").value.trim()) startClient(qr);
  $("#nameInput").onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) (qr ? $("#btnJoin") : $("#btnCreate")).click(); };

  // 動作確認用（ブラウザのコンソールから状態を見る）
  window.wordWolf = { state: () => state, view: () => view, act, stats: loadStats, mode: () => mode, pid: () => myPid };
})();
