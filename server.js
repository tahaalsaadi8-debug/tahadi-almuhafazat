// تحدي المحافظات — سيرفر Node بدون أي مكتبات خارجية
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { GOVERNORATES, CATEGORIES, QUESTIONS } = require("./data");

const PORT = process.env.PORT || 3000;
const Q_TIME = Number(process.env.TM_Q_TIME_MS) || 10000;   // 10 ثوانٍ للسؤال
const REVEAL = Number(process.env.TM_REVEAL_MS) || 2500;    // عرض الإجابة
const CYCLE = Q_TIME + REVEAL;
const COUNTDOWN = Number(process.env.TM_COUNTDOWN_MS) || 3000; // عد تنازلي قبل البداية
const DAILY_LIMIT = 3;
const WIN_BONUS = 50;

// ---------- الحالة بالذاكرة ----------
const govStats = new Map(); // name -> {name, region, points, matches, wins}
const GOV_COLORS = ["#0d7a45","#c9a227","#2e86ab","#c0392b","#7d5ba6","#e07a3f","#1a9e8f","#d65d8f","#5b8c5a","#b5651d"];
GOVERNORATES.forEach(([name, region], i) => {
  govStats.set(name, { name, region, points: 0, matches: 0, wins: 0, correct: 0, answered: 0, answerMs: 0, color: GOV_COLORS[i % GOV_COLORS.length] });
});
const challenges = new Map(); // code -> {code, host, createdAt, lastSeen, matchId}
const REACTIONS = ["👏","😂","🔥","😮","😤","🤝"];
const players = new Map();   // id -> {id,name,gov,day,count,streak,lastDay}
const queue = [];            // {playerId,name,gov,cats,joinedAt,lastSeen}
const matches = new Map();   // id -> match
const vsRecords = new Map(); // "أ|ب" -> {a,b,aWins,bWins,draws,matches}

// ---------- إحصائيات الموقع (بالذاكرة، تتصفر عند إعادة التشغيل) ----------
const siteStats = {
  startedAt: Date.now(),
  visits: 0,               // زيارات الصفحة الرئيسية (كل تحميل)
  uniquePlayers: new Set(),// معرفات لاعبين ظهرت
  liveMatches: 0,          // مباريات مباشرة ضد لاعبين حقيقيين
  computerMatches: 0,      // مباريات ضد الكمبيوتر
  lastMatchAt: null        // وقت آخر مباراة بدأت
};

// ---------- الحضور: المتصلين حالياً ----------
const presence = new Map(); // playerId -> آخر ظهور
function touchPresence(id){ if(id) presence.set(id, Date.now()); }
function onlineNow(){ const cut=Date.now()-30000; for(const [id,t] of presence) if(t<cut) presence.delete(id); return presence.size; }

const today = () => new Date().toISOString().slice(0, 10);
const shuffle = a => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

function getPlayer(id, name, gov) {
  if (id) siteStats.uniquePlayers.add(id);
  let p = players.get(id);
  if (!p) { p = { id, name: name || "", gov, day: today(), count: 0, streak: 0, lastDay: "" }; players.set(id, p); }
  if (p.day !== today()) { p.day = today(); p.count = 0; }
  if (name) p.name = name;
  if (gov) p.gov = gov;
  return p;
}
function touchStreak(p) {
  const t = today();
  if (p.lastDay === t) return;
  const y = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
  p.streak = p.lastDay === y ? p.streak + 1 : 1;
  p.lastDay = t;
}

function pickQuestions(catsA, catsB) {
  const cats = [...new Set([...(catsA || []), ...(catsB || [])])].filter(c => CATEGORIES.includes(c));
  let pool = QUESTIONS.filter(q => cats.length ? cats.includes(q[0]) : true);
  if (pool.length < 5) pool = QUESTIONS;
  return shuffle(pool).slice(0, 5).map(q => {
    const options = shuffle([q[2], q[3], q[4], q[5]]);
    return { cat: q[0], text: q[1], options, correct: options.indexOf(q[2]) };
  });
}

function createMatch(a, b, vsComputer) {
  const m = {
    id: crypto.randomUUID(),
    vsComputer: !!vsComputer,
    startAt: Date.now() + COUNTDOWN,
    questions: pickQuestions(a.cats, b.cats),
    players: [
      { id: a.playerId, name: a.name || "لاعب", gov: a.gov, answers: {}, lastSeen: Date.now(), bot: false },
      { id: b.playerId, name: b.name || "لاعب", gov: b.gov, answers: {}, lastSeen: Date.now(), bot: !!vsComputer }
    ],
    finished: false, cancelled: false, result: null, counted: false, reactions: [], reactSeq: 0
  };
  if (vsComputer) {
    // إجابات الكمبيوتر مسبقة: يصيب غالباً بعد ثوانٍ
    m.questions.forEach((q, i) => {
      const correct = Math.random() < 0.62;
      m.players[1].answers[i] = {
        choice: correct ? q.correct : (q.correct + 1 + Math.floor(Math.random() * 3)) % 4,
        at: m.startAt + i * CYCLE + 2000 + Math.random() * Math.max(1000, Q_TIME - 3000)
      };
    });
  }
  matches.set(m.id, m);
  if (vsComputer) siteStats.computerMatches++; else siteStats.liveMatches++;
  siteStats.lastMatchAt = Date.now();
  [a, b].forEach((x, i) => {
    if (i === 1 && vsComputer) return;
    const p = getPlayer(x.playerId, x.name, x.gov);
    p.count++; touchStreak(p);
  });
  return m;
}

function scoreOf(m, pi, upToQ) {
  let s = 0;
  for (let i = 0; i < upToQ && i < 5; i++) {
    const ans = m.players[pi].answers[i];
    if (!ans) continue;
    const qStart = m.startAt + i * CYCLE;
    if (ans.at > qStart + Q_TIME) continue;
    if (ans.choice === m.questions[i].correct) {
      const remain = Math.max(0, Q_TIME - (ans.at - qStart));
      s += 50 + Math.round(50 * remain / Q_TIME); // 50-100
    }
  }
  return s;
}

function finishMatch(m, reason, winnerIdx) {
  if (m.finished) return;
  m.finished = true;
  const scores = [scoreOf(m, 0, 5), scoreOf(m, 1, 5)];
  let winner = winnerIdx;
  if (winner === undefined) winner = scores[0] === scores[1] ? -1 : (scores[0] > scores[1] ? 0 : 1);
  if (winner >= 0) scores[winner] += WIN_BONUS;
  m.result = { scores, winner, reason: reason || "انتهت المباراة" };
  if (m.counted) return;
  m.counted = true; // الترتيب يتحدث مرة واحدة فقط
  m.players.forEach((pl, i) => {
    const g = govStats.get(pl.gov); if (!g) return;
    g.points += scores[i]; g.matches++;
    if (winner === i) g.wins++;
    for (let qi = 0; qi < 5; qi++) {
      const ans = pl.answers[qi]; if (!ans) continue;
      const dt = ans.at - (m.startAt + qi * CYCLE);
      if (dt < 0 || dt > Q_TIME) continue;
      g.answered++; g.answerMs += dt;
      if (ans.choice === m.questions[qi].correct) g.correct++;
    }
  });
  const [A, B] = [m.players[0].gov, m.players[1].gov].sort();
  const key = A + "|" + B;
  let r = vsRecords.get(key) || { a: A, b: B, aWins: 0, bWins: 0, draws: 0, matches: 0 };
  r.matches++;
  if (winner === -1) r.draws++;
  else if (m.players[winner].gov === A) r.aWins++; else r.bWins++;
  vsRecords.set(key, r);
}

function matchState(m, playerId) {
  const me = m.players.findIndex(p => p.id === playerId);
  if (me < 0) return null;
  const now = Date.now();
  m.players[me].lastSeen = now;
  const elapsed = now - m.startAt;
  const qIndex = elapsed < 0 ? -1 : Math.min(4, Math.floor(elapsed / CYCLE));
  const inReveal = elapsed >= 0 && (elapsed % CYCLE) >= Q_TIME;
  const done = elapsed >= 5 * CYCLE;

  // انسحاب الخصم
  if (!m.finished && !m.vsComputer && elapsed > 0) {
    const opp = m.players[1 - me];
    if (now - opp.lastSeen > 12000) {
      if (qIndex === 0 && !inReveal) { m.cancelled = true; m.finished = true; m.result = { scores: [0, 0], winner: -1, reason: "طلع خصمك من أول سؤال، انلغت المباراة بلا نقاط" }; }
      else finishMatch(m, "انسحب خصمك، فزت بالمباراة", me);
    }
  }
  if (!m.finished && done) finishMatch(m);

  const revealedUpTo = m.finished ? 5 : (inReveal ? qIndex + 1 : Math.max(0, qIndex));
  const view = pi => ({
    name: m.players[pi].name, gov: m.players[pi].gov, bot: m.players[pi].bot,
    score: scoreOf(m, pi, revealedUpTo),
    progress: [0, 1, 2, 3, 4].map(i => {
      const ans = m.players[pi].answers[i];
      const answered = ans && ans.at <= now;
      if (i < revealedUpTo) return answered ? (ans.choice === m.questions[i].correct ? "صح" : "خطأ") : "فاضي";
      return answered ? "جاوب" : "ينتظر";
    })
  });
  const cur = qIndex >= 0 ? m.questions[qIndex] : null;
  return {
    id: m.id, vsComputer: m.vsComputer, cancelled: m.cancelled, finished: m.finished,
    startInMs: Math.max(0, m.startAt - now),
    qIndex, inReveal,
    qEndsInMs: qIndex >= 0 ? Math.max(0, m.startAt + qIndex * CYCLE + Q_TIME - now) : 0,
    nextInMs: qIndex >= 0 ? Math.max(0, m.startAt + (qIndex + 1) * CYCLE - now) : 0,
    question: cur ? { cat: cur.cat, text: cur.text, options: cur.options, correct: (inReveal || m.finished) ? cur.correct : null } : null,
    myChoice: qIndex >= 0 && m.players[me].answers[qIndex] ? m.players[me].answers[qIndex].choice : null,
    me: view(me), opp: view(1 - me),
    reactions: m.reactions.slice(-8).map(r => ({ seq: r.seq, emoji: r.emoji, mine: r.from === playerId })),
    result: m.finished ? { ...m.result, myScore: m.result.scores[me], oppScore: m.result.scores[1 - me], iWon: m.result.winner === me, draw: m.result.winner === -1,
      myStats: (() => { let c=0,a=0,ms=0; for(let qi=0;qi<5;qi++){const ans=m.players[me].answers[qi]; if(!ans)continue; const dt=ans.at-(m.startAt+qi*CYCLE); if(dt<0||dt>Q_TIME)continue; a++; ms+=dt; if(ans.choice===m.questions[qi].correct)c++;} return {correct:c, answered:a, avgSec: a?Math.round(ms/a/100)/10:null}; })(),
      govCard: (() => { const lb=leaderboard().govs; const idx=lb.findIndex(g=>g.name===m.players[me].gov); const g=lb[idx];
        const above=idx>0?lb[idx-1]:null, below=idx<lb.length-1?lb[idx+1]:null;
        return { name:g.name, points:g.points, rank:idx+1, total:lb.length, color:g.color,
          above: above?{name:above.name,points:above.points,color:above.color}:null,
          below: below?{name:below.name,points:below.points,color:below.color}:null,
          pointsToNext: above?Math.max(0,above.points-g.points+ (above.points===g.points?0:1)):0 }; })(),
      review: m.questions.map((q, i) => ({ text: q.text, options: q.options, correct: q.correct,
        myChoice: m.players[me].answers[i] ? m.players[me].answers[i].choice : null })) } : null
  };
}

function leaderboard() {
  const enrich = g => ({ ...g, correctPct: g.answered ? Math.round(g.correct / g.answered * 100) : null,
    avgSec: g.answered ? Math.round(g.answerMs / g.answered / 100) / 10 : null });
  const govs = [...govStats.values()].sort((a, b) => b.points - a.points || b.wins - a.wins).map(enrich);
  const regions = {};
  govs.forEach((g, i) => { const r = regions[g.region] = regions[g.region] || { name: g.region, points: 0, matches: 0, wins: 0, correct: 0, answered: 0, answerMs: 0, color: GOV_COLORS[Object.keys(regions).length % GOV_COLORS.length] };
    r.points += g.points; r.matches += g.matches; r.wins += g.wins; r.correct += g.correct; r.answered += g.answered; r.answerMs += g.answerMs; });
  return { govs, regions: Object.values(regions).sort((a, b) => b.points - a.points).map(enrich) };
}

function tryPair() {
  const now = Date.now();
  for (let i = queue.length - 1; i >= 0; i--) if (now - queue[i].lastSeen > 15000) queue.splice(i, 1);
  let changed = true;
  while (changed && queue.length >= 2) {
    changed = false;
    outer:
    for (let i = 0; i < queue.length; i++) {
      for (let j = i + 1; j < queue.length; j++) {
        const waitedLong = now - queue[i].joinedAt > 20000;
        if (queue[i].gov !== queue[j].gov || waitedLong) {
          const a = queue.splice(j, 1)[0], b = queue.splice(i, 1)[0];
          const m = createMatch(b, a, false);
          b.matchId = a.matchId = m.id;
          waitingMatches.set(b.playerId, m.id); waitingMatches.set(a.playerId, m.id);
          changed = true; break outer;
        }
      }
    }
  }
}
const waitingMatches = new Map(); // playerId -> matchId (بعد التزاوج)

// ---------- إحصائيات الأدمن ----------
function adminOk(url) {
  const expected = process.env.ADMIN_KEY || "";
  const given = url.searchParams.get("key") || "";
  if (!expected || !given) return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function adminStats() {
  tryPair(); // ينظف الطابور من المنقطعين
  const now = Date.now();
  let running = 0;
  matches.forEach(m => { if (!m.finished && now < m.startAt + 5 * CYCLE + 60000) running++; });
  const lb = leaderboard();
  return {
    visits: siteStats.visits,
    uniquePlayers: siteStats.uniquePlayers.size,
    totalMatches: siteStats.liveMatches + siteStats.computerMatches,
    liveMatches: siteStats.liveMatches,
    computerMatches: siteStats.computerMatches,
    runningMatches: running,
    waitingInQueue: queue.length,
    onlineNow: onlineNow(),
    lastMatchAt: siteStats.lastMatchAt ? new Date(siteStats.lastMatchAt).toISOString() : null,
    serverStartedAt: new Date(siteStats.startedAt).toISOString(),
    topGovernorates: lb.govs.slice(0, 5).map(g => ({ name: g.name, points: g.points, matches: g.matches, wins: g.wins })),
    note: "العدّادات بالذاكرة وتبدأ من صفر عند إعادة تشغيل السيرفر"
  };
}
function adminPage(s) {
  const fmtDate = iso => iso ? new Date(iso).toLocaleString("ar-SA", { timeZone: "Asia/Muscat" }) : "لسا ما فيه";
  const card = (label, value, sub) => `<div class="card"><div class="num">${value}</div><div class="label">${label}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
  const top = s.topGovernorates.map((g, i) => `<tr><td>${i + 1}</td><td>${g.name}</td><td>${g.points}</td><td>${g.matches}</td><td>${g.wins}</td></tr>`).join("");
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="15">
<title>إحصائيات تحدي المحافظات</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@dawod/thmanyah-font-web/index.css">
<style>
body{font-family:"Thmanyah Sans",system-ui,sans-serif;background:#0b3d2e;color:#fff;margin:0;padding:20px}
h1{font-family:"Thmanyah Serif Display","Thmanyah Sans",sans-serif;text-align:center;margin:8px 0 4px}
.note{text-align:center;opacity:.85;margin:0 0 20px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;max-width:900px;margin:0 auto}
.card{background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.15);border-radius:16px;padding:18px;text-align:center}
.num{font-family:"Thmanyah Serif Display","Thmanyah Sans",sans-serif;font-size:40px;font-weight:900;line-height:1.1}
.label{font-size:16px;opacity:.95}.sub{font-size:13px;opacity:.75;margin-top:4px}
table{width:100%;max-width:900px;margin:24px auto 0;border-collapse:collapse;background:rgba(255,255,255,.08);border-radius:16px;overflow:hidden}
th,td{padding:10px;text-align:center}th{background:rgba(255,255,255,.12)}
.foot{text-align:center;opacity:.7;margin-top:18px;font-size:14px}
</style></head><body>
<h1>📊 إحصائيات تحدي المحافظات</h1>
<p class="note">العدّادات تبدأ من صفر عند إعادة تشغيل السيرفر (محفوظة بالذاكرة) · الصفحة تتحدث كل 15 ثانية</p>
<div class="grid">
${card("زيارات الموقع", s.visits)}
${card("لاعبين فريدين", s.uniquePlayers)}
${card("كل المباريات", s.totalMatches, `مباشرة ${s.liveMatches} · ضد الكمبيوتر ${s.computerMatches}`)}
${card("مباريات جارية الآن", s.runningMatches)}
${card("منتظرين بالطابور الآن", s.waitingInQueue)}
${card("المتصلين حالياً", s.onlineNow)}
${card("آخر مباراة", fmtDate(s.lastMatchAt))}
</div>
<table><tr><th>#</th><th>المحافظة</th><th>النقاط</th><th>مباريات</th><th>فوز</th></tr>${top}</table>
<p class="foot">السيرفر شغال من: ${fmtDate(s.serverStartedAt)} (توقيت مسقط)</p>
</body></html>`;
}

// ---------- HTTP ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function readBody(req) {
  return new Promise(resolve => {
    let d = ""; req.on("data", c => { d += c; if (d.length > 1e5) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(d || "{}")); } catch { resolve({}); } });
  });
}

const indexHtml = fs.readFileSync(path.join(__dirname, "public", "index.html"), "utf8");
const ogImage = fs.readFileSync(path.join(__dirname, "public", "og.jpg"));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const p = url.pathname;
  try {
    if (p === "/" || p === "/index.html") {
      siteStats.visits++;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(indexHtml);
    }
    if (p === "/og.jpg") {
      res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
      return res.end(ogImage);
    }
    if (p === "/admin") {
      if (!adminOk(url)) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("مو موجود"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(adminPage(adminStats()));
    }
    if (p === "/api/admin/stats") {
      if (!adminOk(url)) return send(res, 404, { error: "مو موجود" });
      return send(res, 200, adminStats());
    }
    if (p === "/api/presence" && req.method === "POST") {
      const b = await readBody(req);
      touchPresence(b.playerId);
      if (b.playerId) siteStats.uniquePlayers.add(b.playerId);
      return send(res, 200, { online: onlineNow() });
    }
    if (p === "/api/state") {
      const pid = url.searchParams.get("playerId") || "";
      const pl = pid ? getPlayer(pid) : null;
      return send(res, 200, {
        governorates: GOVERNORATES.map(([name, region]) => ({ name, region })),
        categories: CATEGORIES,
        leaderboard: leaderboard(),
        vs: [...vsRecords.values()].sort((a, b) => b.matches - a.matches).slice(0, 10),
        waiting: queue.length,
        online: onlineNow(),
        daily: pl ? { used: pl.count, limit: DAILY_LIMIT, streak: pl.streak } : null
      });
    }
    if (p === "/api/join" && req.method === "POST") {
      const b = await readBody(req);
      if (!b.playerId || !govStats.has(b.gov)) return send(res, 400, { error: "اختر محافظتك أول" });
      const pl = getPlayer(b.playerId, b.name, b.gov);
      if (pl.count >= DAILY_LIMIT) return send(res, 403, { error: "خلصت مبارياتك اليوم (3)، تعال بكرة" });
      if (!queue.find(q => q.playerId === b.playerId)) {
        queue.push({ playerId: b.playerId, name: (b.name || "").slice(0, 20), gov: b.gov, cats: b.cats || [], joinedAt: Date.now(), lastSeen: Date.now() });
      }
      tryPair();
      return send(res, 200, { ok: true, matchId: waitingMatches.get(b.playerId) || null, waiting: queue.length });
    }
    if (p === "/api/queue") {
      const pid = url.searchParams.get("playerId") || "";
      const entry = queue.find(q => q.playerId === pid);
      if (entry) entry.lastSeen = Date.now();
      tryPair();
      const matchId = waitingMatches.get(pid) || null;
      return send(res, 200, {
        matchId, waiting: queue.length,
        waitedSec: entry ? Math.floor((Date.now() - entry.joinedAt) / 1000) : 0,
        canComputer: entry ? Date.now() - entry.joinedAt >= 20000 : false
      });
    }
    if (p === "/api/cancel" && req.method === "POST") {
      const b = await readBody(req);
      const i = queue.findIndex(q => q.playerId === b.playerId);
      if (i >= 0) queue.splice(i, 1);
      return send(res, 200, { ok: true });
    }
    if (p === "/api/computer" && req.method === "POST") {
      const b = await readBody(req);
      if (!b.playerId || !govStats.has(b.gov)) return send(res, 400, { error: "اختر محافظتك أول" });
      const pl = getPlayer(b.playerId, b.name, b.gov);
      if (pl.count >= DAILY_LIMIT) return send(res, 403, { error: "خلصت مبارياتك اليوم (3)، تعال بكرة" });
      const i = queue.findIndex(q => q.playerId === b.playerId);
      if (i >= 0) queue.splice(i, 1);
      const others = GOVERNORATES.map(g => g[0]).filter(g => g !== b.gov);
      const botGov = others[Math.floor(Math.random() * others.length)];
      const m = createMatch(
        { playerId: b.playerId, name: (b.name || "").slice(0, 20), gov: b.gov, cats: b.cats || [] },
        { playerId: "bot-" + crypto.randomUUID(), name: "الكمبيوتر", gov: botGov, cats: [] }, true);
      waitingMatches.set(b.playerId, m.id);
      return send(res, 200, { ok: true, matchId: m.id });
    }
    if (p === "/api/challenge" && req.method === "POST") {
      const b = await readBody(req);
      if (!b.playerId || !govStats.has(b.gov)) return send(res, 400, { error: "اختر محافظتك أول" });
      const pl = getPlayer(b.playerId, b.name, b.gov);
      if (pl.count >= DAILY_LIMIT) return send(res, 403, { error: "خلصت مبارياتك اليوم (3)، تعال بكرة" });
      let code; do { code = crypto.randomBytes(3).toString("hex").toUpperCase(); } while (challenges.has(code));
      challenges.set(code, { code, host: { playerId: b.playerId, name: (b.name || "").slice(0, 20), gov: b.gov, cats: b.cats || [] },
        createdAt: Date.now(), lastSeen: Date.now(), matchId: null });
      return send(res, 200, { ok: true, code, path: "/?challenge=" + code });
    }
    if (p === "/api/challenge" && req.method === "GET") {
      const code = (url.searchParams.get("code") || "").toUpperCase();
      const pid = url.searchParams.get("playerId") || "";
      const ch = challenges.get(code);
      if (!ch || Date.now() - ch.createdAt > 30 * 60000) return send(res, 404, { error: "رابط التحدي انتهى أو مو موجود" });
      if (pid === ch.host.playerId) ch.lastSeen = Date.now();
      return send(res, 200, { code, hostGov: ch.host.gov, hostName: ch.host.name, matchId: ch.matchId,
        hostOnline: Date.now() - ch.lastSeen < 20000, mine: pid === ch.host.playerId });
    }
    if (p === "/api/challenge/join" && req.method === "POST") {
      const b = await readBody(req);
      const ch = challenges.get((b.code || "").toUpperCase());
      if (!ch || Date.now() - ch.createdAt > 30 * 60000) return send(res, 404, { error: "رابط التحدي انتهى أو مو موجود" });
      if (ch.matchId) return send(res, 409, { error: "التحدي بدأ خلاص" });
      if (!b.playerId || !govStats.has(b.gov)) return send(res, 400, { error: "اختر محافظتك أول" });
      if (b.playerId === ch.host.playerId) return send(res, 400, { error: "هذا تحديك أنت، ارسله لصديقك" });
      if (b.gov === ch.host.gov) return send(res, 400, { error: "اختر محافظة غير " + ch.host.gov + " عشان تتحداه" });
      if (Date.now() - ch.lastSeen > 60000) return send(res, 410, { error: "صاحب التحدي طلع، اطلب منه رابط جديد" });
      const pl = getPlayer(b.playerId, b.name, b.gov);
      if (pl.count >= DAILY_LIMIT) return send(res, 403, { error: "خلصت مبارياتك اليوم (3)، تعال بكرة" });
      const m = createMatch(ch.host, { playerId: b.playerId, name: (b.name || "").slice(0, 20), gov: b.gov, cats: b.cats || [] }, false);
      ch.matchId = m.id;
      waitingMatches.set(ch.host.playerId, m.id); waitingMatches.set(b.playerId, m.id);
      return send(res, 200, { ok: true, matchId: m.id });
    }
    if (p === "/api/challenge/cancel" && req.method === "POST") {
      const b = await readBody(req);
      const ch = challenges.get((b.code || "").toUpperCase());
      if (ch && ch.host.playerId === b.playerId && !ch.matchId) challenges.delete(ch.code);
      return send(res, 200, { ok: true });
    }
    if (p === "/api/react" && req.method === "POST") {
      const b = await readBody(req);
      const m = matches.get(b.matchId);
      if (!m) return send(res, 404, { error: "ما لقينا المباراة" });
      if (!m.players.find(x => x.id === b.playerId)) return send(res, 403, { error: "مو لاعب بهالمباراة" });
      if (!REACTIONS.includes(b.emoji)) return send(res, 400, { error: "تفاعل غير معروف" });
      m.reactions.push({ seq: ++m.reactSeq, from: b.playerId, emoji: b.emoji, at: Date.now() });
      if (m.reactions.length > 30) m.reactions.splice(0, m.reactions.length - 30);
      return send(res, 200, { ok: true, seq: m.reactSeq });
    }
    if (p === "/api/answer" && req.method === "POST") {
      const b = await readBody(req);
      const m = matches.get(b.matchId);
      if (!m || m.finished) return send(res, 400, { error: "المباراة خلصت" });
      const me = m.players.find(x => x.id === b.playerId);
      if (!me) return send(res, 403, { error: "مو لاعب بهالمباراة" });
      const now = Date.now();
      const qIndex = Math.floor((now - m.startAt) / CYCLE);
      if (qIndex < 0 || qIndex > 4 || (now - m.startAt) % CYCLE >= Q_TIME) return send(res, 400, { error: "انتهى وقت السؤال" });
      if (me.answers[qIndex]) return send(res, 200, { ok: true, already: true });
      me.answers[qIndex] = { choice: Number(b.choice), at: now };
      me.lastSeen = now;
      return send(res, 200, { ok: true });
    }
    if (p.startsWith("/api/match/")) {
      const m = matches.get(p.slice("/api/match/".length));
      if (!m) return send(res, 404, { error: "ما لقينا المباراة" });
      const st = matchState(m, url.searchParams.get("playerId") || "");
      if (!st) return send(res, 403, { error: "مو لاعب بهالمباراة" });
      return send(res, 200, st);
    }
    res.writeHead(404); res.end("مو موجود");
  } catch (e) {
    console.error(e);
    send(res, 500, { error: "صار خطأ بالسيرفر" });
  }
});

server.listen(PORT, () => console.log("تحدي المحافظات شغال على المنفذ " + PORT));
