// ── YouTube 連携（第2段階：接続と、読むだけ）───────────────────────────────
// ・Google と接続して、配信している YouTube チャンネルの動画の情報（題名・概要欄など）を読む。
// ・この段階では、YouTube には何も書きこまない。
// ・連携の操作は合言葉（環境変数 ATHLEE_ADMIN_KEY）を知っている人だけができる。
// ・Google の鍵（リフレッシュトークン）はサーバーだけが持ち、画面には接続した直後に一度だけ見せる
//   （Render の環境変数 YT_REFRESH_TOKEN に登録してもらうため。登録すると、デプロイしても消えない）。
// ・将来、配信者ごとに自分のチャンネルを接続できるように、接続は「配信者の印（owner）」ごとに持つ。
//   今は配信者が1人なので、印は 'default' だけ。保存の係（store）を入れかえれば、データベースにも移せる。

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const OWNER = 'default';
const FILE = path.join(__dirname, 'data', 'youtube.json');

// ── 保存の係：今は「環境変数 → ファイル → 覚えているだけ」の順に読む ──
const store = {
  mem: {},
  load() {
    try { this.mem = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { this.mem = {}; }
  },
  save() {
    try { fs.mkdirSync(path.dirname(FILE), { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(this.mem)); } catch (e) {}
  },
  get(owner) {
    const m = this.mem[owner] || {};
    const envTok = owner === OWNER ? (process.env.YT_REFRESH_TOKEN || '').trim() : '';
    // 画面で接続し直したら、そちらを先に使う（環境変数を登録し直すまでのあいだも動くように）
    const refresh = m.refresh || envTok;
    return { refresh, from: m.refresh ? 'screen' : envTok ? 'env' : '', channelId: m.channelId || '', channelTitle: m.channelTitle || '', videoId: m.videoId || '' };
  },
  set(owner, patch) {
    this.mem[owner] = Object.assign({}, this.mem[owner] || {}, patch);
    this.save();
  },
  clear(owner) {
    delete this.mem[owner];
    this.save();
  }
};
store.load();

// 短い間だけ覚えておくもの
const pendingStates = new Map();   // state → {owner, exp}（Google から戻ってきたのが本物か確かめる）
const showOnce = new Map();        // 印 → {token, exp}（鍵を一度だけ見せる）
const accessCache = {};            // owner → {token, exp}
function sweep() {
  const now = Date.now();
  for (const [k, v] of pendingStates) if (v.exp < now) pendingStates.delete(k);
  for (const [k, v] of showOnce) if (v.exp < now) showOnce.delete(k);
}

function clientReady() { return !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET); }
function redirectUri(req) {
  if (process.env.YT_REDIRECT_URI) return process.env.YT_REDIRECT_URI;
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  return proto + '://' + req.get('host') + '/yt/callback';
}

// 合言葉の確かめ（合言葉が登録されていなければ、だれも使えない）
function adminOk(req) {
  const want = process.env.ATHLEE_ADMIN_KEY || '';
  const got = String(req.get('x-admin-key') || '');
  if (!want || !got) return false;
  const a = crypto.createHash('sha256').update(want).digest();
  const b = crypto.createHash('sha256').update(got).digest();
  return crypto.timingSafeEqual(a, b);
}
function needAdmin(req, res, next) {
  if (!process.env.ATHLEE_ADMIN_KEY) return res.status(503).json({ ok: false, error: 'サーバーに合言葉（ATHLEE_ADMIN_KEY）が登録されていません' });
  if (!adminOk(req)) return res.status(401).json({ ok: false, error: '合言葉がちがいます' });
  next();
}

// ── Google とのやりとり ──
async function tokenRequest(params) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(Object.assign({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET }, params))
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error_description || j.error || ('HTTP ' + r.status)); e.code = j.error; throw e; }
  return j;
}
async function accessToken(owner) {
  const c = accessCache[owner];
  if (c && c.exp > Date.now() + 60000) return c.token;
  const s = store.get(owner);
  if (!s.refresh) { const e = new Error('まだ Google と接続していません'); e.code = 'not_connected'; throw e; }
  try {
    const j = await tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh });
    accessCache[owner] = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
    return j.access_token;
  } catch (e) {
    if (e.code === 'invalid_grant') {
      e.message = 'Google との接続が切れています（期限切れか、取り消されました）。接続し直してください';
      e.code = 'expired';
    }
    throw e;
  }
}
async function yt(owner, pathAndQuery) {
  const tok = await accessToken(owner);
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + pathAndQuery, { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const er = j.error || {};
    const reason = er.errors && er.errors[0] && er.errors[0].reason;
    const e = new Error(reason === 'quotaExceeded' ? '今日の YouTube の利用回数の上限に達しました（日本時間の夕方に戻ります）' : (er.message || ('HTTP ' + r.status)));
    e.code = reason || 'youtube_error';
    throw e;
  }
  return j;
}

// 書きこみ（videos.update）。題名・カテゴリなどは読んだまま送り返す
async function ytPut(owner, pathAndQuery, body) {
  const tok = await accessToken(owner);
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + pathAndQuery, {
    method: 'PUT', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const er = j.error || {};
    const reason = er.errors && er.errors[0] && er.errors[0].reason;
    const e = new Error(reason === 'quotaExceeded' ? '今日の YouTube の利用回数の上限に達しました（日本時間の夕方に戻ります）'
      : reason === 'insufficientPermissions' || r.status === 403 ? '書きこむ許可がありません（接続したチャンネルの動画か、接続し直しが必要か確かめてください）'
      : (er.message || ('HTTP ' + r.status)));
    e.code = reason || 'youtube_error';
    throw e;
  }
  return j;
}

// URL や ID から動画の ID を取り出す（watch?v= / youtu.be/ / live/ / shorts/ / ID そのまま）
function parseVideoId(s) {
  s = String(s || '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|\/live\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

const MARK = {
  chapters: ['[ATHLEELIVE_CHAPTERS_START]', '[ATHLEELIVE_CHAPTERS_END]'],
  teams: ['[ATHLEELIVE_TEAMS_START]', '[ATHLEELIVE_TEAMS_END]']
};
function markerState(desc, pair) {
  const a = desc.indexOf(pair[0]), b = desc.indexOf(pair[1]);
  if (a < 0 && b < 0) return 'none';
  if (a >= 0 && b > a && desc.indexOf(pair[0], a + 1) < 0 && desc.indexOf(pair[1], b + 1) < 0) return 'ok';
  return 'broken';   // 片方だけ・順番ちがい・二重など（このままでは書きこまない）
}

function fail(res, e) {
  const status = e.code === 'not_connected' || e.code === 'expired' ? 409 : 502;
  res.status(status).json({ ok: false, error: e.message, code: e.code || '' });
}

// ── チャプター（かんたんスコアの「プレーの記録」から届く。いちばん新しい試合の分だけ持つ）──
let chapters = { gameId: '', start: 0, marks: [], at: 0 };
try { const c = store.mem._chapters; if (c && Array.isArray(c.marks)) chapters = c; } catch (e) {}
function cleanLabel(s) {
  // 概要欄に使えない < > は全角にする。改行はやめて、長すぎるものは切る
  return String(s || '').replace(/[\r\n\t]+/g, ' ').replace(/</g, '＜').replace(/>/g, '＞').trim().slice(0, 60);
}
function hms(sec, long) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  const p = (n) => (n < 10 ? '0' : '') + n;
  return long ? h + ':' + p(m) + ':' + p(s) : (h * 60 + m) + ':' + p(s);
}
// YouTube の決まり：0:00 から・3つ以上・時刻の順・それぞれ10秒以上
function chapterText(marks, startMs) {
  const list = marks.map((m) => ({ sec: (m.at - startMs) / 1000, label: cleanLabel(m.label) }))
    .filter((m) => m.label && m.sec >= 0).sort((a, b) => a.sec - b.sec);
  const out = [];
  if (!list.length || list[0].sec >= 10) out.push({ sec: 0, label: '配信開始' });
  list.forEach((m) => {
    if (!out.length) { out.push({ sec: 0, label: m.label }); return; }
    if (m.sec - out[out.length - 1].sec < 10) return;   // 10秒未満は、前のチャプターにまとめる
    out.push(m);
  });
  if (out.length) out[0].sec = 0;
  const long = out.some((m) => m.sec >= 3600);
  return { lines: out.length, ok: out.length >= 3, text: out.map((m) => hms(m.sec, long) + ' ' + m.label).join('\n') };
}
// 目印のあいだだけを入れかえた新しい概要欄（目印がなければ末尾に足す）
function replaceBlock(desc, pair, body) {
  const st = markerState(desc, pair);
  if (st === 'broken') return { ok: false, error: '概要欄の目印がこわれています（片方だけ・二重など）。YouTube の画面で目印を直すか消してください' };
  const block = pair[0] + '\n' + body + '\n' + pair[1];
  if (st === 'ok') {
    const a = desc.indexOf(pair[0]), b = desc.indexOf(pair[1]) + pair[1].length;
    return { ok: true, next: desc.slice(0, a) + block + desc.slice(b), before: desc.slice(0, a), after: desc.slice(b) };
  }
  const sep = desc.trim() ? (desc.endsWith('\n') ? '\n' : '\n\n') : '';
  return { ok: true, next: desc + sep + block, before: desc, after: '' };
}
// 目印ではさんだところを取りのぞく（足したときに入れた空行も取る）。目印がこわれていたら null
function removeBlock(desc, pair) {
  const st = markerState(desc, pair);
  if (st === 'none') return desc;
  if (st !== 'ok') return null;
  const a = desc.indexOf(pair[0]), b = desc.indexOf(pair[1]) + pair[1].length;
  let head = desc.slice(0, a), tail = desc.slice(b);
  if (!tail.trim()) { head = head.replace(/\s+$/, ''); tail = ''; }
  else { tail = tail.replace(/^\n/, ''); }
  return head + tail;
}
// 目印の外が1文字も変わっていないか
function outsideSame(oldDesc, newDesc, pair) {
  const strip = (d) => { const a = d.indexOf(pair[0]), b = d.indexOf(pair[1]); return a >= 0 && b > a ? [d.slice(0, a), d.slice(b + pair[1].length)] : [d, '']; };
  const o = strip(oldDesc), n = strip(newDesc);
  if (markerState(oldDesc, pair) === 'none') return newDesc.startsWith(oldDesc) && n[1] === '';
  return o[0] === n[0] && o[1] === n[1];
}

// 書きこみに使う snippet：読んだものから、書きこめる項目だけを読んだまま写す（概要欄だけ入れかえる）
function snippetFor(sn, description) {
  const out = { title: sn.title, categoryId: sn.categoryId, description };
  if (Array.isArray(sn.tags)) out.tags = sn.tags;
  if (sn.defaultLanguage) out.defaultLanguage = sn.defaultLanguage;
  return out;
}
const norm = (s) => String(s || '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
async function readVideo(id) {
  const j = await yt(OWNER, 'videos?part=snippet,liveStreamingDetails&id=' + encodeURIComponent(id));
  const v = j.items && j.items[0];
  if (!v) { const e = new Error('その動画が見つかりません'); e.code = 'not_found'; throw e; }
  return v;
}

async function writeChapters(id, sample) {
    const v = await readVideo(id);
    const s = store.get(OWNER);
    if (s.channelId && v.snippet.channelId !== s.channelId) return ({ ok: false, error: '接続したチャンネルの動画ではないので、書きこみません' });
    const sn = v.snippet, desc = sn.description || '';
    const ytStart = Date.parse((v.liveStreamingDetails || {}).actualStartTime || '') || 0;
    let marks = chapters.marks, startMs = ytStart || chapters.start;
    if (sample) { const t0 = startMs || Date.now(); marks = [[300, '1回表'], [900, '1回裏'], [1500, '2回表'], [2100, '2回裏'], [2700, '3回表']].map((x) => ({ at: t0 + x[0] * 1000, label: x[1] })); startMs = t0; }
    if (!startMs) return ({ ok: false, error: '0:00 にする時刻がありません' });
    const ch = chapterText(marks, startMs);
    if (!ch.ok) return ({ ok: false, error: 'チャプターが3つ以上ないので、まだ書きこみません' });
    const r = replaceBlock(desc, MARK.chapters, ch.text);
    if (!r.ok) return ({ ok: false, error: r.error });
    const bytes = Buffer.byteLength(r.next, 'utf8');
    if (!outsideSame(desc, r.next, MARK.chapters)) return ({ ok: false, error: '目印の外が変わってしまうので、書きこみません' });
    if (bytes > 5000) return ({ ok: false, error: '概要欄が長すぎる（' + bytes + ' バイト）ので、書きこみません' });
    if (/[<>]/.test(r.next)) return ({ ok: false, error: '概要欄に ＜＞ が入っているので、書きこみません' });
    if (norm(r.next) === norm(desc)) return ({ ok: true, unchanged: true, chapterText: ch.text });
    // 書く前の概要欄を控えておく（「書きこむ前に戻す」で使う）
    const backups = store.mem._backups || {};
    if (!backups[id]) backups[id] = { description: desc, at: Date.now() }; // いちばん最初の概要欄を残す
    store.mem._backups = backups; store.save();
    await ytPut(OWNER, 'videos?part=snippet', { id, snippet: snippetFor(sn, r.next) });
    // もう一度読んで、ちゃんと入ったか・題名やタグが消えていないかを確かめる
    let after;
    for (let i = 0; i < 3; i++) { // YouTube 側の反映が少しおくれることがあるので、合わなければ待って読み直す
      if (i) await new Promise((r) => setTimeout(r, 1500));
      after = (await readVideo(id)).snippet;
      if (norm(after.description) === norm(r.next)) break;
    }
    const checks = {
      description: norm(after.description) === norm(r.next),
      outsideSame: outsideSame(desc, after.description || '', MARK.chapters),
      title: after.title === sn.title,
      tags: JSON.stringify(after.tags || []) === JSON.stringify(sn.tags || []),
      category: after.categoryId === sn.categoryId
    };
    return ({ ok: true, chapterText: ch.text, checks, allOk: Object.values(checks).every(Boolean), description: after.description || '' });
}

// ---- 試合中に自動で書きこむ ----
// チャプターが届いたら少し待ってから書く（つづけて届いたらまとめる）。前に書いてから2分は空ける。
const AUTO_WAIT = Number(process.env.YT_AUTO_WAIT_MS) || 20 * 1000, AUTO_GAP = Number(process.env.YT_AUTO_GAP_MS) || 2 * 60 * 1000;
const auto = Object.assign({ on: false, gameId: '', lastAt: 0, lastOk: null, lastMsg: '', count: 0 }, store.mem._auto || {});
let autoTimer = null, autoNext = 0, autoRetry = 0, autoBusy = false;
function autoSave() { store.mem._auto = auto; store.save(); }
function autoNote(ok, msg) { auto.lastOk = ok; auto.lastMsg = msg; auto.lastTry = Date.now(); autoSave(); }
function autoKick(delay) {
  if (!auto.on) return;
  clearTimeout(autoTimer);
  const wait = Math.max(delay, auto.lastAt + AUTO_GAP - Date.now(), 0);
  autoNext = Date.now() + wait;
  autoTimer = setTimeout(autoRun, wait);
}
async function findLive() {
  const j = await yt(OWNER, 'liveBroadcasts?part=snippet&broadcastType=all&maxResults=1&broadcastStatus=active');
  return j.items && j.items[0] ? j.items[0].id : '';
}
async function autoRun() {
  autoTimer = null; autoNext = 0;
  if (!auto.on) return;
  if (autoBusy) return autoKick(5000);
  autoBusy = true;
  try {
    if (auto.gameId && chapters.gameId !== auto.gameId) { autoNote(false, 'ちがう試合の記録が届いたので、書きこみませんでした（自動を一度OFFにしてONにすると、新しい試合に切りかわります）'); return; }
    let id = store.get(OWNER).videoId;
    if (!id) { id = await findLive(); if (id) store.set(OWNER, { videoId: id }); }
    if (!id) { autoNote(false, '配信中の動画が見つかりません。対象の動画を決めてください'); if (autoRetry < 3) { autoRetry++; autoKick(60 * 1000 * autoRetry); } return; }
    const r = await writeChapters(id, false);
    if (!r.ok) { autoNote(false, r.error); return; } // 中身の問題は、次のチャプターが届いたときにまた試す
    autoRetry = 0; auto.lastAt = Date.now();
    if (!r.unchanged) auto.count++;
    autoNote(r.unchanged || r.allOk, r.unchanged ? 'チャプターに変わりがないので、書きこみませんでした' : r.allOk ? '書きこみました' : '書きこみましたが、確かめで合わないところがあります');
  } catch (e) {
    autoNote(false, e.message);
    if (e.code !== 'quotaExceeded' && autoRetry < 3) { autoRetry++; autoKick(60 * 1000 * autoRetry); }
  } finally { autoBusy = false; }
}
function autoStatus() {
  return { on: auto.on, gameId: auto.gameId, chaptersGame: chapters.gameId, marks: chapters.marks.length, video: store.get(OWNER).videoId || '',
    lastAt: auto.lastAt, lastTry: auto.lastTry || 0, lastOk: auto.lastOk, lastMsg: auto.lastMsg, count: auto.count, nextAt: autoNext };
}

module.exports = function mountYouTube(app) {
  app.get('/yt/api/auto', needAdmin, (req, res) => res.json({ ok: true, ...autoStatus() }));
  app.post('/yt/api/auto', needAdmin, (req, res) => {
    const on = !!(req.body && req.body.on);
    clearTimeout(autoTimer); autoTimer = null; autoNext = 0; autoRetry = 0;
    auto.on = on;
    if (on) {
      // いま記録している試合に決める（12時間より古い記録なら、次に届いた試合に決める）
      auto.gameId = chapters.gameId && Date.now() - chapters.at < 12 * 3600 * 1000 ? chapters.gameId : '';
      auto.count = 0; auto.lastAt = 0; auto.lastOk = null; auto.lastMsg = 'ONにしました。チャプターが届いたら書きこみます';
      autoKick(3000);
    } else auto.lastMsg = 'OFFにしました';
    autoSave();
    res.json({ ok: true, ...autoStatus() });
  });
  // 今すぐ書きこむ（試合のおわりの最後の書きこみなど）
  app.post('/yt/api/auto/now', needAdmin, async (req, res) => {
    let id = store.get(OWNER).videoId;
    if (!id) { try { id = await findLive(); } catch (e) {} if (id) store.set(OWNER, { videoId: id }); }
    if (!id) return res.json({ ok: false, error: '対象の動画が決まっていません（配信中の動画も見つかりません）' });
    if (autoBusy) return res.json({ ok: false, error: 'いま書きこみ中です。少し待ってください' });
    if (auto.on && auto.gameId && chapters.gameId !== auto.gameId) return res.json({ ok: false, error: 'いま届いている記録は、自動をONにした試合とちがうので、書きこみません', status: autoStatus() });
    autoBusy = true;
    try {
      const r = await writeChapters(id, false);
      if (r.ok) { auto.lastAt = Date.now(); if (!r.unchanged) auto.count++; }
      autoNote(r.ok && (r.unchanged || r.allOk), r.ok ? (r.unchanged ? 'チャプターに変わりがないので、書きこみませんでした' : '今すぐ書きこみました') : r.error);
      res.json({ ...r, ...{ status: autoStatus() } });
    } catch (e) { autoNote(false, e.message); fail(res, e); } finally { autoBusy = false; }
  });

  // テスト用の動画に書きこむ：見本と同じものを作り、確かめてから書き、もう一度読んで確かめる
  app.post('/yt/api/write', needAdmin, async (req, res) => {
    const id = parseVideoId(req.body && req.body.v) || store.get(OWNER).videoId;
    if (!id) return res.status(400).json({ ok: false, error: '対象の動画が決まっていません' });
    try { res.json(await writeChapters(id, !!(req.body && req.body.sample))); } catch (e) { fail(res, e); }
  });

  // 書きこむ前の概要欄に戻す（控えがあるときだけ）
  app.post('/yt/api/restore', needAdmin, async (req, res) => {
    const id = parseVideoId(req.body && req.body.v) || store.get(OWNER).videoId;
    if (!id) return res.status(400).json({ ok: false, error: '対象の動画が決まっていません' });
    const b = (store.mem._backups || {})[id];
    try {
      const v = await readVideo(id);
      const cur = v.snippet.description || '';
      if (markerState(cur, MARK.chapters) === 'none') return res.json({ ok: true, same: true, nothing: true, description: cur });
      // 今の概要欄から、目印ではさんだところだけを取りのぞく（ほかの文はそのまま）
      const target = removeBlock(cur, MARK.chapters);
      if (target === null) return res.json({ ok: false, error: '概要欄の目印がこわれているので、戻せません。YouTube の画面で直してください' });
      const put = await ytPut(OWNER, 'videos?part=snippet', { id, snippet: snippetFor(v.snippet, target) });
      // 読み直す（YouTube 側の反映が少しおくれることがあるので、合わなければ少し待って読み直す）
      let got = '';
      for (let i = 0; i < 3; i++) {
        if (i) await new Promise((r) => setTimeout(r, 1500));
        got = (await readVideo(id)).snippet.description || '';
        if (norm(got) === norm(target)) break;
      }
      const putDesc = put && put.snippet ? (put.snippet.description || '') : null;
      const same = norm(got) === norm(target);
      const left = markerState(got, MARK.chapters) !== 'none';
      if (same && b) { delete store.mem._backups[id]; store.save(); }
      res.json({ ok: true, same, left, emptyTarget: !target.trim(), sentLen: target.length, gotLen: got.length,
        putSame: putDesc === null ? null : norm(putDesc) === norm(target),
        backupLen: b ? b.description.length : null, description: got });
    } catch (e) { fail(res, e); }
  });

  // かんたんスコアから、この試合のチャプターが届く（大きさと中身を確かめてから預かる）
  app.post('/yt/api/chapters', (req, res) => {
    const b = req.body || {};
    const marks = Array.isArray(b.marks) ? b.marks.slice(0, 120).map((m) => ({ at: Number(m.at) || 0, label: cleanLabel(m.label) })).filter((m) => m.at > 0 && m.label) : [];
    const at = Number(b.at) || Date.now();
    if (at < chapters.at) return res.json({ ok: true, stale: true });
    chapters = { gameId: String(b.gameId || '').slice(0, 40), start: Number(b.start) || 0, marks, at };
    store.mem._chapters = chapters; store.save();
    if (auto.on) {
      if (!auto.gameId && chapters.gameId) { auto.gameId = chapters.gameId; autoSave(); }
      if (chapters.gameId === auto.gameId) autoKick(AUTO_WAIT);
    }
    res.json({ ok: true, count: marks.length, auto: auto.on });
  });

  // 書きこまずに見本：新しい概要欄を作って、目印の外が変わらないかを確かめる（YouTube は読むだけ）
  app.get('/yt/api/preview', needAdmin, async (req, res) => {
    const id = parseVideoId(req.query.v) || store.get(OWNER).videoId;
    if (!id) return res.status(400).json({ ok: false, error: '対象の動画が決まっていません' });
    try {
      const j = await yt(OWNER, 'videos?part=snippet,liveStreamingDetails&id=' + encodeURIComponent(id));
      const v = j.items && j.items[0];
      if (!v) return res.status(404).json({ ok: false, error: 'その動画が見つかりません' });
      const desc = (v.snippet && v.snippet.description) || '';
      const ytStart = Date.parse((v.liveStreamingDetails || {}).actualStartTime || '') || 0;
      let marks = chapters.marks, startMs = ytStart || chapters.start, basis = ytStart ? 'youtube' : chapters.start ? 'button' : '';
      const sample = req.query.sample === '1';
      if (sample) {
        // 見本のチャプター（試合の記録がないときに、書き方だけ確かめる用）
        const t0 = startMs || Date.now();
        marks = [[300, '1回表'], [900, '1回裏'], [1500, '2回表'], [2100, '2回裏'], [2700, '3回表']].map((x) => ({ at: t0 + x[0] * 1000, label: x[1] }));
        startMs = t0; basis = basis || 'sample';
      }
      if (!startMs) return res.json({ ok: false, error: '0:00 にする時刻がありません（ライブ配信の動画ではなく、配信開始も押されていません）' });
      const ch = chapterText(marks, startMs);
      const r = replaceBlock(desc, MARK.chapters, ch.text);
      if (!r.ok) return res.json({ ok: false, error: r.error });
      const bytes = Buffer.byteLength(r.next, 'utf8');
      res.json({ ok: true, id, title: (v.snippet || {}).title || '', basis, sample, gameMarks: chapters.marks.length,
        chapterText: ch.text, chapterLines: ch.lines, chaptersValid: ch.ok, current: desc, next: r.next,
        checks: { outsideSame: outsideSame(desc, r.next, MARK.chapters), bytes, bytesOk: bytes <= 5000, noAngle: !/[<>]/.test(r.next) } });
    } catch (e) { fail(res, e); }
  });

  // 今の様子
  app.get('/yt/api/status', needAdmin, async (req, res) => {
    const s = store.get(OWNER);
    const out = { ok: true, clientReady: clientReady(), connected: !!s.refresh, from: s.from,
      channelId: s.channelId, channelTitle: s.channelTitle, videoId: s.videoId, redirectUri: redirectUri(req) };
    // 環境変数から読んでいてチャンネル名がわからないときは、ひとまず聞いてみる（1回だけ・読むだけ）
    if (s.refresh && !s.channelTitle) {
      try {
        const j = await yt(OWNER, 'channels?part=snippet&mine=true');
        const ch = j.items && j.items[0];
        if (ch) { store.set(OWNER, { channelId: ch.id, channelTitle: ch.snippet.title }); out.channelId = ch.id; out.channelTitle = ch.snippet.title; }
      } catch (e) { out.error = e.message; out.code = e.code || ''; }
    }
    res.json(out);
  });

  // Google の接続画面へ行くための URL を作る
  app.post('/yt/api/auth-url', needAdmin, (req, res) => {
    if (!clientReady()) return res.status(503).json({ ok: false, error: 'サーバーに GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET が登録されていません' });
    sweep();
    const state = crypto.randomBytes(24).toString('hex');
    pendingStates.set(state, { owner: OWNER, exp: Date.now() + 10 * 60 * 1000 });
    const u = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(req), response_type: 'code',
      scope: SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state
    });
    res.json({ ok: true, url: u });
  });

  // Google から戻ってくるところ（合言葉はない。代わりに state で、こちらが送り出した人かを確かめる）
  app.get('/yt/callback', async (req, res) => {
    sweep();
    const back = (q) => res.redirect('/yt/?' + new URLSearchParams(q));
    const st = pendingStates.get(String(req.query.state || ''));
    if (!st) return back({ err: '接続の受付が古いか、ちがう画面から来ました。もう一度「Googleと接続」を押してください' });
    pendingStates.delete(String(req.query.state));
    if (req.query.error) return back({ err: req.query.error === 'access_denied' ? '接続がキャンセルされました' : 'Google から：' + req.query.error });
    try {
      const j = await tokenRequest({ grant_type: 'authorization_code', code: String(req.query.code || ''), redirect_uri: redirectUri(req) });
      if (!j.refresh_token) return back({ err: 'Google から鍵（リフレッシュトークン）が届きませんでした。Google アカウントの「サードパーティのアクセス」から AthleeLive を外して、もう一度接続してください' });
      accessCache[st.owner] = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
      store.set(st.owner, { refresh: j.refresh_token, channelId: '', channelTitle: '' });
      try {
        const c = await yt(st.owner, 'channels?part=snippet&mine=true');
        const ch = c.items && c.items[0];
        if (ch) store.set(st.owner, { channelId: ch.id, channelTitle: ch.snippet.title });
      } catch (e) {}
      const once = crypto.randomBytes(16).toString('hex');
      showOnce.set(once, { token: j.refresh_token, exp: Date.now() + 15 * 60 * 1000 });
      back({ connected: '1', once });
    } catch (e) {
      back({ err: '接続に失敗しました：' + e.message });
    }
  });

  // 接続した直後に一度だけ、鍵を見せる（Render の環境変数に登録してもらうため）
  app.post('/yt/api/reveal', needAdmin, (req, res) => {
    sweep();
    const k = String((req.body && req.body.once) || '');
    const v = showOnce.get(k);
    if (!v) return res.status(410).json({ ok: false, error: 'もう表示できません（一度見せたか、15分たちました）。必要なら接続し直してください' });
    showOnce.delete(k);
    res.json({ ok: true, token: v.token });
  });

  // 接続を外す（Google 側でも取り消す）
  app.post('/yt/api/disconnect', needAdmin, async (req, res) => {
    const s = store.get(OWNER);
    let revoked = false;
    if (s.refresh) {
      try {
        const r = await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: s.refresh }) });
        revoked = r.ok;
      } catch (e) {}
    }
    store.clear(OWNER);
    delete accessCache[OWNER];
    res.json({ ok: true, revoked, envStillSet: !!process.env.YT_REFRESH_TOKEN });
  });

  // いま配信中（なければ予定）の自分の配信を探す（読むだけ）
  app.get('/yt/api/live', needAdmin, async (req, res) => {
    try {
      const list = [];
      for (const status of ['active', 'upcoming']) {
        const j = await yt(OWNER, 'liveBroadcasts?part=snippet,status&broadcastType=all&maxResults=5&broadcastStatus=' + status);
        (j.items || []).forEach((b) => list.push({ id: b.id, title: b.snippet.title, status, start: b.snippet.actualStartTime || b.snippet.scheduledStartTime || '' }));
        if (status === 'active' && list.length) break;
      }
      res.json({ ok: true, list });
    } catch (e) { fail(res, e); }
  });

  // 対象の動画を決める（URL か ID）
  app.post('/yt/api/target', needAdmin, (req, res) => {
    const id = parseVideoId(req.body && req.body.video);
    if (req.body && req.body.video && !id) return res.status(400).json({ ok: false, error: '動画のURLかIDとして読み取れませんでした' });
    store.set(OWNER, { videoId: id });
    res.json({ ok: true, videoId: id });
  });

  // 動画の情報を読む（読むだけ。概要欄・題名・タグ・カテゴリ・配信開始の時刻・目印の様子）
  app.get('/yt/api/video', needAdmin, async (req, res) => {
    const id = parseVideoId(req.query.v) || store.get(OWNER).videoId;
    if (!id) return res.status(400).json({ ok: false, error: '対象の動画が決まっていません' });
    try {
      const j = await yt(OWNER, 'videos?part=snippet,liveStreamingDetails,status&id=' + encodeURIComponent(id));
      const v = j.items && j.items[0];
      if (!v) return res.status(404).json({ ok: false, error: 'その動画が見つかりません（ほかのチャンネルの動画か、削除されています）' });
      const s = store.get(OWNER);
      const sn = v.snippet || {}, live = v.liveStreamingDetails || {};
      const desc = sn.description || '';
      res.json({ ok: true, id, title: sn.title || '', description: desc, length: desc.length, bytes: Buffer.byteLength(desc, 'utf8'),
        tags: sn.tags || [], categoryId: sn.categoryId || '', defaultLanguage: sn.defaultLanguage || '',
        privacy: (v.status || {}).privacyStatus || '', mine: !s.channelId || sn.channelId === s.channelId, channelTitle: sn.channelTitle || '',
        actualStartTime: live.actualStartTime || '', actualEndTime: live.actualEndTime || '', scheduledStartTime: live.scheduledStartTime || '',
        markers: { chapters: markerState(desc, MARK.chapters), teams: markerState(desc, MARK.teams) } });
    } catch (e) { fail(res, e); }
  });
};

module.exports.parseVideoId = parseVideoId;
module.exports.markerState = markerState;
module.exports.chapterText = chapterText;
module.exports.replaceBlock = replaceBlock;
module.exports.outsideSame = outsideSame;
