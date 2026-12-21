// AI Çizim Arenası - sunucu (Node 18+). Bağımlılık gerektirmez;
// sadece TikTok'a bağlanmak için "tiktok-live-connector" paketi (isteğe bağlı) kullanılır.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const CFG = {
  tiktokUser: (process.env.TIKTOK_USERNAME || '').replace('@', ''),
  imageProvider: process.env.IMAGE_PROVIDER || 'pollinations', // pollinations | cloudflare | mock
  geminiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
  pollToken: process.env.POLLINATIONS_TOKEN || '',
  cfAccount: process.env.CF_ACCOUNT_ID || '',
  cfToken: process.env.CF_API_TOKEN || '',
  collectSec: +(process.env.COLLECT_SEC || 40),
  voteSec: +(process.env.VOTE_SEC || 35),
  resultSec: +(process.env.RESULT_SEC || 12),
  minWords: +(process.env.MIN_WORDS || 6),
  maxChars: +(process.env.MAX_CHARS || 300),
  dailyImageLimit: +(process.env.DAILY_IMAGE_LIMIT || 400), // harcama sınırı
};

const PUB = path.join(__dirname, 'public');
const IMG_DIR = path.join(PUB, 'images');
const DATA_FILE = path.join(__dirname, 'data.json');
fs.mkdirSync(IMG_DIR, { recursive: true });

// ---------- Kalıcı veri (puan tablosu) ----------
let data = { weekly: {}, daily: {}, imagesToday: { day: '', n: 0 } };
try { data = Object.assign(data, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
const KV = { url: (process.env.KV_URL || '').replace(/\/$/, ''), token: process.env.KV_TOKEN || '' };
function prune() {
  const keep = (o, n) => { const ks = Object.keys(o).sort(); ks.slice(0, Math.max(0, ks.length - n)).forEach(k => delete o[k]); };
  keep(data.weekly, 6); keep(data.daily, 10);
}
let kvTimer = null;
function kvSave() { // ücretsiz sunucu yeniden başlayınca puanlar kaybolmasın diye (Upstash Redis REST)
  if (!KV.url || kvTimer) return;
  kvTimer = setTimeout(async () => {
    kvTimer = null;
    try { await fetch(`${KV.url}/set/arena`, { method: 'POST', headers: { Authorization: 'Bearer ' + KV.token }, body: JSON.stringify(data) }); }
    catch (e) { console.log('KV kaydedilemedi:', e.message); }
  }, 3000);
}
async function kvLoad() {
  if (!KV.url) return;
  try {
    const r = await fetch(`${KV.url}/get/arena`, { headers: { Authorization: 'Bearer ' + KV.token } });
    const j = await r.json();
    if (j.result) { Object.assign(data, JSON.parse(j.result)); console.log('Puan tablosu yüklendi'); }
  } catch (e) { console.log('KV yüklenemedi:', e.message); }
}
const saveData = () => { prune(); try { fs.writeFileSync(DATA_FILE, JSON.stringify(data)); } catch (e) {} kvSave(); };
const dayKey = () => new Date().toISOString().slice(0, 10);
function weekKey() {
  const d = new Date(); const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dn = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - dn);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return t.getUTCFullYear() + '-W' + Math.ceil(((t - y0) / 864e5 + 1) / 7);
}
function addScore(user, pts) {
  const w = weekKey(), d = dayKey();
  data.weekly[w] = data.weekly[w] || {}; data.daily[d] = data.daily[d] || {};
  data.weekly[w][user] = (data.weekly[w][user] || 0) + pts;
  data.daily[d][user] = (data.daily[d][user] || 0) + pts;
  saveData();
}
function top(obj, n = 5) {
  return Object.entries(obj || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([user, pts]) => ({ user, pts }));
}

// ---------- Filtre (basit; kendi listenle genişlet) ----------
// Uzun kelimeler kelime başı eşleşir (öldürmek -> "öldür"), kısa kelimeler tam eşleşir ("klasik" yanlışlıkla engellenmesin).
const BLOCK_PREFIX = ['seks', 'porno', 'nude', 'çıplak', 'ciplak', 'nsfw', 'tecavüz', 'tecavuz', 'öldür', 'oldur',
  'intihar', 'hitler', 'terör', 'teror', 'uyuşturucu', 'uyusturucu', 'orospu', 'yarrak', 'götveren', 'erotik', 'cinsel'];
const BLOCK_EXACT = new Set(['sex', 'porn', 'nazi', 'isis', 'amk', 'piç', 'sik', 'sikik']);
function filterText(t) {
  const low = t.toLowerCase();
  if (/https?:\/\/|www\.|\.com|\.net|@\w/.test(low)) return false;
  const tokens = low.split(/[^\p{L}]+/u).filter(Boolean);
  return !tokens.some(w => BLOCK_EXACT.has(w) || BLOCK_PREFIX.some(p => w.startsWith(p)));
}

// ---------- Oyun durumu ----------
const TOPICS = [
  'Karlı bir dağda yaşayan yalnız bir dev', 'Su altında kalmış eski bir şehir', 'Uzayda kaybolmuş küçük bir robot',
  'Bulutların üstünde uçan bir kale', 'Büyülü bir ormanda gizli bir köy', 'Gece yarısı çalışan garip bir pazar',
  'Dev bir ağacın içindeki kütüphane', 'Çölün ortasında yükselen cam bir saray', 'Zamanda yolculuk yapan bir tren',
  'Ejderhalarla dolu bir vadi', 'Yağmurlu bir Tokyo sokağında tek başına yürüyen bir kedi', 'Işıldayan mantarlarla dolu bir mağara',
];
const STYLES = ['sulu boya', 'neon cyberpunk', 'sinematik film karesi', 'yağlıboya klasik tablo', 'Studio Ghibli tarzı anime', '3D animasyon filmi', 'kalem çizimi'];
const FALLBACKS = [
  'Gün batımında altın ışıkla yıkanan sakin bir manzara, ön planda küçük bir kahraman ve arkada uzanan dağlar',
  'Gizemli sisin içinden yavaşça beliren eski ve büyülü bir yapı, çevresinde uçuşan ışıklar',
];

const S = {
  phase: 'idle', endsAt: 0, round: 0, topic: '',
  cands: new Map(),          // user -> { text, gift, style }
  gifts: new Map(),          // user -> toplam elmas
  entries: [null, null],     // { user, text, prompt, img, style, votes }
  voters: new Map(),         // user -> 0|1
  likes: 0, lastEvents: [],
};
const clients = new Set();
function publicState() {
  return {
    phase: S.phase, endsAt: S.endsAt, round: S.round, topic: S.topic, likes: S.likes,
    winner: S.phase === 'result' ? S.winner : -1,
    entries: S.entries.map(e => e && { user: e.user, text: e.text, img: e.img, style: e.style, votes: e.votes, ready: !!e.img, gift: e.gift }),
    weekly: top(data.weekly[weekKey()]), daily: top(data.daily[dayKey()], 3),
    candCount: S.cands.size, events: S.lastEvents.slice(-4), minWords: CFG.minWords,
    giftBoard: top(Object.fromEntries(S.gifts), 3),
  };
}
function broadcast() {
  const msg = 'data: ' + JSON.stringify(publicState()) + '\n\n';
  for (const c of clients) c.write(msg);
}
function note(text) { S.lastEvents.push({ t: Date.now(), text }); if (S.lastEvents.length > 20) S.lastEvents.shift(); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const wordCount = t => t.trim().split(/\s+/).filter(Boolean).length;

// ---------- Olay girişleri (TikTok veya test paneli) ----------
function onChat(user, text) {
  text = String(text || '').trim().slice(0, CFG.maxChars); if (!text) return;
  if (S.phase === 'voting') {
    const m = text.match(/^\s*([12])\s*$/);
    if (m && S.entries[0] && S.entries[1]) {
      const side = +m[1] - 1;
      if (S.voters.has(user)) return;
      S.voters.set(user, side); S.entries[side].votes += 1; broadcast();
    }
    return;
  }
  if (S.phase === 'collecting') {
    if (wordCount(text) < CFG.minWords) return;
    if (!filterText(text)) return;
    S.cands.set(user, { text, gift: S.gifts.get(user) || 0 });
    note(user + ' cümlesini gönderdi'); broadcast();
  }
}
function onGift(user, diamonds) {
  diamonds = Math.max(1, diamonds | 0);
  S.gifts.set(user, (S.gifts.get(user) || 0) + diamonds);
  note(user + ' hediye gönderdi 🎁');
  if (S.phase === 'voting') {
    let side = S.voters.get(user);
    if (side === undefined) side = S.entries.findIndex(e => e && e.user === user);
    if (side >= 0 && S.entries[side]) { S.entries[side].votes += Math.min(diamonds, 50); S.entries[side].gift = true; }
  }
  broadcast();
}
function onLike(n) { S.likes += n | 0; }

// ---------- Prompt geliştirici ----------
async function enhance(text, style) {
  const base = `${text}${style ? ', ' + style + ' tarzında' : ''}`;
  if (!CFG.geminiKey) return `${base}. highly detailed, beautiful composition, dramatic lighting, rich colors, masterpiece, 8k`;
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${CFG.geminiModel}:generateContent?key=${CFG.geminiKey}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text:
        'You write prompts for a text-to-image model. Translate the Turkish idea below into English and expand it into ONE rich, ' +
        'detailed prompt (max 90 words): subject, setting, composition, lighting, colors, mood, art style. Keep every detail the user gave. ' +
        'Add: well-formed anatomy, clean details, no text, no watermark. Output only the prompt.\n\n' +
        `Idea: ${text}\nStyle: ${style || 'choose the best fitting style'}` }] }] }),
    });
    const j = await r.json();
    const out = j.candidates && j.candidates[0] && j.candidates[0].content.parts[0].text;
    if (out && out.length > 20) return out.trim();
  } catch (e) { console.log('Gemini hatası:', e.message); }
  return `${base}. highly detailed, beautiful composition, dramatic lighting, rich colors, masterpiece`;
}

// ---------- Görsel üretimi ----------
function mockSvg(prompt) {
  let h = 0; for (const c of prompt) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const a = h % 360, b = (a + 70) % 360;
  const esc = s => s.replace(/[<>&"]/g, '');
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="768" height="768"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${a},70%,45%)"/><stop offset="1" stop-color="hsl(${b},70%,25%)"/></linearGradient></defs><rect width="768" height="768" fill="url(#g)"/><circle cx="384" cy="330" r="150" fill="hsla(${b},90%,75%,.5)"/><text x="384" y="640" font-size="26" fill="#fff" text-anchor="middle" font-family="sans-serif">TEST GÖRSELİ</text><text x="384" y="680" font-size="18" fill="#ffffffaa" text-anchor="middle" font-family="sans-serif">${esc(prompt).slice(0, 48)}</text></svg>`);
}
async function genImage(prompt) {
  if (CFG.imageProvider === 'mock') { await sleep(1500); return { buf: mockSvg(prompt), ext: 'svg' }; }
  if (CFG.imageProvider === 'cloudflare') {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CFG.cfAccount}/ai/run/@cf/black-forest-labs/flux-1-schnell`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + CFG.cfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: prompt.slice(0, 2000), steps: 6 }),
    });
    const j = await r.json();
    if (!j.result || !j.result.image) throw new Error('Cloudflare: ' + JSON.stringify(j.errors || j).slice(0, 200));
    return { buf: Buffer.from(j.result.image, 'base64'), ext: 'jpg' };
  }
  // pollinations
  const seed = Math.floor(Math.random() * 1e6);
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 1500))}?width=1024&height=1024&model=flux&nologo=true&seed=${seed}`;
  const r = await fetch(url, { headers: CFG.pollToken ? { Authorization: 'Bearer ' + CFG.pollToken } : {} });
  const ct = r.headers.get('content-type') || '';
  if (!r.ok || !ct.startsWith('image/')) throw new Error('Pollinations HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 15000) throw new Error('Görsel çok küçük, bozuk olabilir');
  return { buf, ext: ct.includes('png') ? 'png' : 'jpg' };
}
async function makeImage(prompt) {
  const today = dayKey();
  if (data.imagesToday.day !== today) data.imagesToday = { day: today, n: 0 };
  if (data.imagesToday.n >= CFG.dailyImageLimit) throw new Error('Günlük görsel sınırı doldu');
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const { buf, ext } = await genImage(prompt);
      data.imagesToday.n++; saveData();
      const name = `r${S.round}_${Date.now()}_${Math.floor(Math.random() * 999)}.${ext}`;
      fs.writeFileSync(path.join(IMG_DIR, name), buf);
      return '/images/' + name;
    } catch (e) { lastErr = e; console.log('Görsel denemesi başarısız:', e.message); await sleep(2000); }
  }
  throw lastErr;
}
function cleanOldImages() {
  try {
    for (const f of fs.readdirSync(IMG_DIR)) {
      const p = path.join(IMG_DIR, f);
      if (Date.now() - fs.statSync(p).mtimeMs > 3 * 3600e3) fs.unlinkSync(p);
    }
  } catch (e) {}
}

// ---------- Tur döngüsü ----------
function pickTwo() {
  const list = [...S.cands.entries()].map(([user, v]) => ({ user, text: v.text, gift: S.gifts.get(user) || 0 }));
  const gifters = list.filter(x => x.gift > 0).sort((a, b) => b.gift - a.gift);
  const picks = [];
  if (gifters[0]) picks.push(gifters[0]);
  const rest = list.filter(x => !picks.includes(x)).sort(() => Math.random() - 0.5);
  while (picks.length < 2 && rest.length) picks.push(rest.shift());
  while (picks.length < 2) picks.push({ user: 'Yapay Zekâ', text: FALLBACKS[picks.length % FALLBACKS.length] + ' — ' + S.topic, gift: 0 });
  return picks.sort(() => Math.random() - 0.5);
}
async function runRound() {
  S.round++; S.topic = TOPICS[Math.floor(Math.random() * TOPICS.length)];
  S.cands.clear(); S.gifts.clear(); S.voters.clear(); S.entries = [null, null];
  cleanOldImages();

  S.phase = 'collecting'; S.endsAt = Date.now() + CFG.collectSec * 1000; broadcast();
  await sleep(CFG.collectSec * 1000);

  if (S.cands.size === 0) { // kimse yazmadıysa görsel üretme, kotayı koru
    note('Henüz cümle gelmedi, yeni konu geliyor'); S.phase = 'idle'; broadcast(); await sleep(3000); return;
  }
  const picks = pickTwo();
  S.entries = picks.map(p => ({ user: p.user, text: p.text, img: null, votes: 0, gift: p.gift > 0,
    style: p.gift > 0 ? STYLES[Math.floor(Math.random() * STYLES.length)] : '' }));
  S.phase = 'drawing'; S.endsAt = 0; broadcast();

  await Promise.all(S.entries.map(async (e) => {
    try {
      e.prompt = await enhance(e.text, e.style);
      e.img = await makeImage(e.prompt);
    } catch (err) { console.log('Çizim başarısız:', err.message); e.img = 'FAIL'; }
    broadcast();
  }));

  if (S.entries.every(e => e.img === 'FAIL')) { note('Çizim yapılamadı, tur atlanıyor'); S.phase = 'idle'; broadcast(); await sleep(8000); return; }
  S.entries.forEach(e => { if (e.img === 'FAIL') e.img = '/fail.svg'; });

  S.phase = 'voting'; S.endsAt = Date.now() + CFG.voteSec * 1000; broadcast();
  await sleep(CFG.voteSec * 1000);

  const [a, b] = S.entries;
  const win = a.votes === b.votes ? (Math.random() < 0.5 ? 0 : 1) : (a.votes > b.votes ? 0 : 1);
  S.winner = win;
  const w = S.entries[win];
  if (w.user !== 'Yapay Zekâ') addScore(w.user, 10 + w.votes);
  const l = S.entries[1 - win];
  if (l.user !== 'Yapay Zekâ') addScore(l.user, 2);
  S.phase = 'result'; S.endsAt = Date.now() + CFG.resultSec * 1000; broadcast();
  await sleep(CFG.resultSec * 1000);
}
async function loop() {
  for (;;) { try { await runRound(); } catch (e) { console.log('Tur hatası:', e); await sleep(5000); } }
}

// ---------- TikTok bağlantısı ----------
function connectTikTok() {
  if (!CFG.tiktokUser) { console.log('TIKTOK_USERNAME yok: sadece test modu (?test=1 paneli) çalışır.'); return; }
  let mod; try { mod = require('tiktok-live-connector'); } catch (e) { console.log('tiktok-live-connector kurulu değil: npm install çalıştır.'); return; }
  const Conn = mod.WebcastPushConnection || mod.TikTokLiveConnection;
  const start = () => {
    const conn = new Conn(CFG.tiktokUser);
    conn.on('chat', d => onChat(d.nickname || d.uniqueId, d.comment));
    conn.on('gift', d => {
      if (d.giftType === 1 && d.repeatEnd === false) return; // seri bitmeden sayma
      onGift(d.nickname || d.uniqueId, (d.diamondCount || 1) * (d.repeatCount || 1));
    });
    conn.on('like', d => onLike(d.likeCount));
    conn.on('disconnected', () => { console.log('TikTok bağlantısı koptu, 10 sn sonra yeniden denenecek'); setTimeout(start, 10000); });
    conn.connect().then(() => console.log('TikTok yayınına bağlandı: @' + CFG.tiktokUser))
      .catch(e => { console.log('TikTok bağlantı hatası (yayın açık mı?):', e.message || e); setTimeout(start, 15000); });
  };
  start();
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('data: ' + JSON.stringify(publicState()) + '\n\n'); clients.add(res);
    req.on('close', () => clients.delete(res)); return;
  }
  if (u.pathname === '/ping') { res.writeHead(200); return res.end('ok'); }
  if (u.pathname === '/sim' && req.method === 'POST') {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      try {
        const j = JSON.parse(body);
        if (j.type === 'chat') onChat(String(j.user || 'test').slice(0, 30), j.text);
        if (j.type === 'gift') onGift(String(j.user || 'test').slice(0, 30), j.diamonds || 5);
        if (j.type === 'like') onLike(j.n || 10);
      } catch (e) {}
      res.writeHead(200); res.end('ok');
    }); return;
  }
  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[\/\\])+/, ''));
  if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('yok'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, () => {
  console.log(`AI Çizim Arenası hazır: http://localhost:${PORT}  (test paneli için ?test=1)`);
  console.log(`Görsel sağlayıcı: ${CFG.imageProvider} | Gemini: ${CFG.geminiKey ? 'açık' : 'kapalı'}`);
  kvLoad().finally(() => { connectTikTok(); loop(); });
});
