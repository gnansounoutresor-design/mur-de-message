const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const { createClient } = require('@libsql/client');

const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === '1' ? 1 : false);
const port = Number(process.env.PORT) || 3001;
const dataDirectory = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const databasePath = path.resolve(process.env.DB_PATH || path.join(dataDirectory, 'messages.db'));
const wallTimeZone = process.env.WALL_TIME_ZONE || 'Europe/Paris';
const messageLimit = 220;
const pageSize = 30;
const windowMs = 60_000;
const retentionCleanupIntervalMs = 24 * 60 * 60 * 1000;
let lastRetentionCleanupAt = 0;
const limits = new Map();
const adminLoginLimits = new Map();
const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: wallTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function wallDateAt(timestamp) {
  const parts = Object.fromEntries(dateFormatter.formatToParts(new Date(timestamp)).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function isCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

const remoteDatabaseUrl = process.env.TURSO_DATABASE_URL;
if (process.env.VERCEL && (!remoteDatabaseUrl || !process.env.TURSO_AUTH_TOKEN)) {
  throw new Error('Configure TURSO_DATABASE_URL et TURSO_AUTH_TOKEN dans les variables du projet Vercel.');
}
if (!remoteDatabaseUrl) fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = createClient({
  url: remoteDatabaseUrl || pathToFileURL(databasePath).href,
  ...(process.env.TURSO_AUTH_TOKEN ? { authToken: process.env.TURSO_AUTH_TOKEN } : {}),
  intMode: 'number',
});

async function initializeDatabase() {
  await db.batch([
    'CREATE TABLE IF NOT EXISTS visitors (token_hash TEXT PRIMARY KEY, pseudonym TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL)',
    `CREATE UNIQUE INDEX IF NOT EXISTS visitors_pseudonym_idx ON visitors(pseudonym COLLATE NOCASE)`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      likes INTEGER NOT NULL DEFAULT 0 CHECK (likes >= 0),
      ts INTEGER NOT NULL,
      owner_hash TEXT,
      visitor_hash TEXT REFERENCES visitors(token_hash),
      wall_date TEXT NOT NULL DEFAULT '${wallDateAt(Date.now())}',
      deleted_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS likes (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      visitor_hash TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (message_id, visitor_hash)
    )`,
  ], 'write');

  const columns = await db.execute('PRAGMA table_info(messages)');
  const names = columns.rows.map((column) => column.name);
  if (!names.includes('visitor_hash')) {
    await db.execute('ALTER TABLE messages ADD COLUMN visitor_hash TEXT REFERENCES visitors(token_hash)');
  }
  if (!names.includes('wall_date')) {
    await db.execute('ALTER TABLE messages ADD COLUMN wall_date TEXT');
    const legacyMessages = await db.execute('SELECT id, ts FROM messages WHERE wall_date IS NULL');
    if (legacyMessages.rows.length) {
      await db.batch(legacyMessages.rows.map((row) => ({
        sql: 'UPDATE messages SET wall_date = ? WHERE id = ?',
        args: [wallDateAt(Number(row.ts)), row.id],
      })), 'write');
    }
  }
  if (!names.includes('deleted_at')) {
    await db.execute('ALTER TABLE messages ADD COLUMN deleted_at INTEGER');
  }
  const visitorColumns = await db.execute('PRAGMA table_info(visitors)');
  if (!visitorColumns.rows.some((column) => column.name === 'last_seen_at')) {
    await db.execute('ALTER TABLE visitors ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
    await db.execute('UPDATE visitors SET last_seen_at = created_at WHERE last_seen_at = 0');
  }
  await db.batch([
    'CREATE INDEX IF NOT EXISTS messages_wall_date_idx ON messages(wall_date, ts DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS likes_visitor_idx ON likes(visitor_hash, message_id)',
  ], 'write');
}

const databaseReady = initializeDatabase();

async function purgeExpiredData(now = Date.now()) {
  const cutoffDate = new Date(now);
  cutoffDate.setUTCMonth(cutoffDate.getUTCMonth() - 12);
  const cutoff = cutoffDate.getTime();
  await db.batch([
    { sql: 'DELETE FROM likes WHERE ts < ?', args: [cutoff] },
    { sql: 'DELETE FROM likes WHERE message_id IN (SELECT id FROM messages WHERE ts < ?)', args: [cutoff] },
    { sql: 'DELETE FROM messages WHERE ts < ?', args: [cutoff] },
    { sql: `DELETE FROM visitors
      WHERE last_seen_at < ?
        AND NOT EXISTS (SELECT 1 FROM messages WHERE messages.visitor_hash = visitors.token_hash)
        AND NOT EXISTS (SELECT 1 FROM likes WHERE likes.visitor_hash = visitors.token_hash)`, args: [cutoff] },
  ], 'write');
}

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'X-Frame-Options': 'DENY',
  });
  next();
});
app.use(express.json({ limit: '8kb', strict: true }));
app.use('/api', async (req, res, next) => {
  try {
    await databaseReady;
    const now = Date.now();
    if (now - lastRetentionCleanupAt >= retentionCleanupIntervalMs) {
      await purgeExpiredData(now);
      lastRetentionCleanupAt = now;
    }
    if (req.method === 'GET') return next();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let entry = limits.get(key);
    if (!entry || entry.expiresAt <= now) entry = { count: 0, expiresAt: now + windowMs };
    entry.count += 1;
    limits.set(key, entry);
    if (limits.size > 10_000) {
      for (const [ip, value] of limits) if (value.expiresAt <= now) limits.delete(ip);
    }
    if (entry.count > 90) return res.status(429).json({ error: 'Trop de requêtes. Réessaie dans une minute.' });
    next();
  } catch (error) {
    next(error);
  }
});

const publicDirectory = path.join(__dirname, 'public');
app.use(express.static(publicDirectory, { etag: true, maxAge: '1h' }));

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const makeId = () => crypto.randomUUID();
const isToken = (value) => typeof value === 'string' && /^[\w-]{20,100}$/.test(value);
const publicMessage = ({ id, author, text, likes, ts, likedByYou }) => ({
  id, author, text, likes, ts, likedByYou: Boolean(likedByYou),
});
const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

const adminPanelPath = /^[a-z0-9-]{24,100}$/i.test(process.env.ADMIN_PANEL_PATH || '')
  ? `/${process.env.ADMIN_PANEL_PATH}`
  : null;
const adminPassword = process.env.ADMIN_PASSWORD || '';
const adminSessionSecret = process.env.ADMIN_SESSION_SECRET || '';
const adminEnabled = Boolean(adminPanelPath && adminPassword.length >= 24 && adminSessionSecret.length >= 32);
const adminCookieName = 'mur_admin_session';
const adminSessionDurationMs = 12 * 60 * 60 * 1000;

function safeEqualText(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function signAdminExpiry(expiry) {
  return crypto.createHmac('sha256', adminSessionSecret).update(String(expiry)).digest('base64url');
}

function readAdminCookie(req) {
  const raw = req.headers.cookie || '';
  const cookie = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${adminCookieName}=`));
  return cookie ? cookie.slice(adminCookieName.length + 1) : '';
}

function hasAdminSession(req) {
  if (!adminEnabled) return false;
  const [expiryText, signature, ...extra] = readAdminCookie(req).split('.');
  const expiry = Number(expiryText);
  if (extra.length || !Number.isSafeInteger(expiry) || expiry <= Date.now() || typeof signature !== 'string') return false;
  return safeEqualText(signature, signAdminExpiry(expiry));
}

function sameOriginRequest(req) {
  const origin = req.get('Origin');
  if (!origin) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host === req.get('host') && (parsed.protocol === 'https:' || parsed.protocol === 'http:');
  } catch {
    return false;
  }
}

function adminCookie(expiry) {
  const secure = process.env.VERCEL ? '; Secure' : '';
  return `${adminCookieName}=${expiry}.${signAdminExpiry(expiry)}; HttpOnly; SameSite=Strict; Path=${adminPanelPath}; Max-Age=${Math.floor(adminSessionDurationMs / 1000)}${secure}`;
}

function adminDocument(apiBase) {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>Accès privé</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#221a13;color:#fbf6ea;font:16px system-ui,sans-serif;padding:24px}.wrap{max-width:900px;margin:0 auto}.card{background:#fbf6ea;color:#2b2118;border-radius:12px;padding:22px;margin:18px 0;box-shadow:0 8px 28px #0004}h1,h2{margin-top:0}input,textarea,button{font:inherit}input[type=password],input[type=date]{padding:10px;border:1px solid #b8a88c;border-radius:8px}textarea{display:block;width:100%;min-height:86px;padding:10px;border:1px solid #c8b99e;border-radius:8px;color:#2b2118;background:#fffdf7;resize:vertical}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row button,button{border:0;border-radius:8px;padding:9px 14px;background:#6b4a31;color:#fff;cursor:pointer}.row button.danger{background:#a62f3a}.row button:disabled{opacity:.5;cursor:wait}.meta{color:#655849;font-size:13px}.deleted{opacity:.68;border-left:4px solid #a62f3a}.status{min-height:1.5em;color:#a62f3a}.empty{color:#655849}
</style></head><body><main class="wrap"><h1>Accès privé</h1><p class="status" id="status" role="status"></p><form id="login"><label>Code d’accès <input name="password" type="password" autocomplete="current-password" required></label> <button>Entrer</button></form><section id="panel" hidden><div class="row"><label>Date du mur <input type="date" id="date"></label><button type="button" id="refresh">Actualiser</button><button type="button" id="logout">Fermer la session</button></div><div id="messages" aria-live="polite"></div></section></main>
<script>
const API=${JSON.stringify(apiBase)}, status=document.getElementById('status'), login=document.getElementById('login'), panel=document.getElementById('panel'), list=document.getElementById('messages'), dateInput=document.getElementById('date');
const escapeText=value=>String(value).replace(/[&<>"']/g, char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
async function request(path,options={}){const response=await fetch(API+path,{credentials:'same-origin',...options,headers:{...(options.headers||{}),...(options.body?{'Content-Type':'application/json'}:{})}});if(!response.ok){let message='Erreur '+response.status;try{message=(await response.json()).error||message}catch{}throw new Error(message)}return response.status===204?null:response.json()}
function showCard(message){const card=document.createElement('article');card.className='card'+(message.deleted_at?' deleted':'');card.innerHTML='<p class="meta">'+escapeText(message.author)+' · '+escapeText(new Date(message.ts).toLocaleString('fr-FR'))+' · '+escapeText(message.wall_date)+(message.deleted_at?' · retiré':'')+'</p><textarea maxlength="220" aria-label="Texte du message">'+escapeText(message.text)+'</textarea><div class="row"><button type="button" data-action="save">Enregistrer</button><button type="button" class="danger" data-action="delete">'+(message.deleted_at?'Restaurer':'Retirer du mur')+'</button></div>';
card.querySelector('[data-action="save"]').addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;try{await request('/messages/'+encodeURIComponent(message.id),{method:'PATCH',body:JSON.stringify({text:card.querySelector('textarea').value})});status.textContent='Message modifié.'}catch(error){status.textContent=error.message}finally{button.disabled=false}});
card.querySelector('[data-action="delete"]').addEventListener('click',async event=>{const restore=Boolean(message.deleted_at),action=restore?'restaurer':'retirer du mur';if(!restore&&!window.confirm('Retirer ce message du mur ?'))return;const button=event.currentTarget;button.disabled=true;try{await request('/messages/'+encodeURIComponent(message.id),{method:restore?'POST':'DELETE'});status.textContent=restore?'Message restauré.':'Message retiré du mur.';await loadMessages()}catch(error){status.textContent=error.message;button.disabled=false}});return card}
async function loadMessages(){status.textContent='Chargement…';list.replaceChildren();try{const data=await request('/messages?date='+encodeURIComponent(dateInput.value));if(!data.messages.length){list.innerHTML='<p class="card empty">Aucun message pour ce jour.</p>'}else data.messages.forEach(message=>list.appendChild(showCard(message)));status.textContent=''}catch(error){status.textContent=error.message}}
async function checkSession(){try{const data=await request('/session');if(data.authenticated){login.hidden=true;panel.hidden=false;dateInput.value=data.today;dateInput.max=data.today;await loadMessages()}}catch{}}
login.addEventListener('submit',async event=>{event.preventDefault();status.textContent='';try{await request('/login',{method:'POST',body:JSON.stringify({password:new FormData(login).get('password')})});login.reset();await checkSession()}catch(error){status.textContent=error.message;login.reset()}});
document.getElementById('refresh').addEventListener('click',loadMessages);document.getElementById('logout').addEventListener('click',async()=>{try{await request('/logout',{method:'POST'})}finally{panel.hidden=true;login.hidden=false;status.textContent='Session fermée.'}});dateInput.addEventListener('change',loadMessages);checkSession();
</script></body></html>`;
}

async function findVisitor(tokenHash, client = db) {
  const result = await client.execute({ sql: 'SELECT token_hash, pseudonym FROM visitors WHERE token_hash = ?', args: [tokenHash] });
  return result.rows[0] || null;
}

async function getVisitor(req, res) {
  const token = req.get('X-Visitor-Token');
  if (!isToken(token)) {
    res.status(401).json({ error: 'Identifiant de visiteur manquant. Recharge la page pour en créer un.' });
    return null;
  }
  const visitor = await findVisitor(digest(token));
  if (!visitor) {
    res.status(401).json({ error: 'Visiteur inconnu. Recharge la page pour créer un nouveau pseudo.' });
    return null;
  }
  return visitor;
}

function pseudonymCandidate() {
  const names = ['Renard', 'Colibri', 'Panda', 'Lynx', 'Héron', 'Koala', 'Loutre', 'Écureuil'];
  const name = names[crypto.randomInt(names.length)];
  return `${name}-${crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase()}`;
}

app.get('/api/health', route(async (req, res) => {
  await databaseReady;
  await db.execute('SELECT 1');
  res.json({ status: 'ok' });
}));

app.post('/api/session', route(async (req, res) => {
  const token = req.get('X-Visitor-Token');
  if (!isToken(token)) return res.status(400).json({ error: 'Identifiant de visiteur invalide.' });
  const tokenHash = digest(token);
  let visitor = await findVisitor(tokenHash);
  if (!visitor) {
    const transaction = await db.transaction('write');
    try {
      visitor = await findVisitor(tokenHash, transaction);
      if (!visitor) {
        for (let attempt = 0; attempt < 8; attempt += 1) {
          const pseudonym = pseudonymCandidate();
          try {
            await transaction.execute({
              sql: 'INSERT INTO visitors (token_hash, pseudonym, created_at, last_seen_at) VALUES (?, ?, ?, ?)',
              args: [tokenHash, pseudonym, Date.now(), Date.now()],
            });
            visitor = { token_hash: tokenHash, pseudonym };
            break;
          } catch (error) {
            if (!String(error.code || error.message).toUpperCase().includes('UNIQUE')) throw error;
          }
        }
      }
      if (!visitor) throw new Error('Impossible de générer un pseudo disponible. Réessaie.');
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }
  await db.execute({ sql: 'UPDATE visitors SET last_seen_at = ? WHERE token_hash = ?', args: [Date.now(), tokenHash] });
  res.set('Cache-Control', 'no-store').json({ pseudonym: visitor.pseudonym });
}));

app.get('/api/walls', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ today: wallDateAt(Date.now()), timeZone: wallTimeZone });
});

app.get('/api/messages', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const today = wallDateAt(Date.now());
  const wallDate = req.query.date || today;
  if (!isCalendarDate(wallDate) || wallDate > today) {
    return res.status(400).json({ error: 'Choisis une date de mur valide, aujourd’hui ou avant.' });
  }
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 50)) : pageSize;
  let before = { ts: null, id: null };
  if (req.query.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
      if (!Array.isArray(decoded) || !Number.isSafeInteger(decoded[0]) || typeof decoded[1] !== 'string') throw new Error();
      before = { ts: decoded[0], id: decoded[1] };
    } catch {
      return res.status(400).json({ error: 'Curseur de pagination invalide.' });
    }
  }

  let after = { ts: null, id: null };
  if (req.query.after) {
    try {
      const decoded = JSON.parse(Buffer.from(String(req.query.after), 'base64url').toString('utf8'));
      if (!Array.isArray(decoded) || !Number.isSafeInteger(decoded[0]) || typeof decoded[1] !== 'string') throw new Error();
      after = { ts: decoded[0], id: decoded[1] };
    } catch {
      return res.status(400).json({ error: 'Curseur de mise à jour invalide.' });
    }
  }

  if (after.ts !== null) {
    const result = await db.execute({
      sql: `SELECT m.id, m.author, m.text, m.likes, m.ts,
          (m.visitor_hash = ?1) AS isOwner,
          EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou
        FROM messages m
        WHERE m.wall_date = ?2 AND m.deleted_at IS NULL
          AND (m.ts > ?3 OR (m.ts = ?3 AND m.id > ?4))
        ORDER BY m.ts ASC, m.id ASC
        LIMIT ?5`,
      args: [visitor.token_hash, wallDate, after.ts, after.id, 50],
    });
    const messages = result.rows.map(publicMessage);
    res.set('Cache-Control', 'no-store').json({ date: wallDate, timeZone: wallTimeZone, messages, hasMore: messages.length === 50 });
    return;
  }

  const result = await db.execute({
    sql: `SELECT m.id, m.author, m.text, m.likes, m.ts,
        (m.visitor_hash = ?1) AS isOwner,
        EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou
      FROM messages m
      WHERE m.wall_date = ?2 AND m.deleted_at IS NULL
        AND (?3 IS NULL OR m.ts < ?3 OR (m.ts = ?3 AND m.id < ?4))
      ORDER BY m.ts DESC, m.id DESC
      LIMIT ?5`,
    args: [visitor.token_hash, wallDate, before.ts, before.id, limit],
  });
  const messages = result.rows.map(publicMessage);
  const last = messages.at(-1);
  const nextCursor = messages.length === limit
    ? Buffer.from(JSON.stringify([last.ts, last.id])).toString('base64url')
    : null;
  res.set('Cache-Control', 'no-store').json({ date: wallDate, timeZone: wallTimeZone, messages, nextCursor });
}));

app.post('/api/messages', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'Écris un message avant de l’épingler.' });
  if (text.length > messageLimit) return res.status(400).json({ error: `Le message est limité à ${messageLimit} caractères.` });
  const timestamp = Date.now();
  const message = {
    id: makeId(), author: visitor.pseudonym, text, ts: timestamp,
    visitorHash: visitor.token_hash, wallDate: wallDateAt(timestamp),
  };
  await db.execute({
    sql: 'INSERT INTO messages (id, author, text, likes, ts, visitor_hash, wall_date) VALUES (?, ?, ?, 0, ?, ?, ?)',
    args: [message.id, message.author, message.text, message.ts, message.visitorHash, message.wallDate],
  });
  res.status(201).json(publicMessage({ ...message, likes: 0, isOwner: true, likedByYou: false }));
}));

app.post('/api/messages/:id/like', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const transaction = await db.transaction('write');
  try {
    const found = await transaction.execute({
      sql: 'SELECT id, author, text, likes, ts, visitor_hash FROM messages WHERE id = ?',
      args: [req.params.id],
    });
    const row = found.rows[0];
    if (!row) {
      await transaction.rollback();
      return res.status(404).json({ error: 'Message introuvable.' });
    }
    const added = await transaction.execute({
      sql: 'INSERT OR IGNORE INTO likes (message_id, visitor_hash, ts) VALUES (?, ?, ?)',
      args: [row.id, visitor.token_hash, Date.now()],
    });
    if (added.rowsAffected > 0) {
      await transaction.execute({ sql: 'UPDATE messages SET likes = likes + 1 WHERE id = ?', args: [row.id] });
      row.likes = Number(row.likes) + 1;
    }
    await transaction.commit();
    res.json(publicMessage({ ...row, isOwner: row.visitor_hash === visitor.token_hash, likedByYou: true }));
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}));

function rejectAdminRequest(req, res) {
  if (!adminEnabled || !hasAdminSession(req)) {
    res.status(404).json({ error: 'Route introuvable.' });
    return true;
  }
  return false;
}

function adminLoginRateLimited(req) {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let entry = adminLoginLimits.get(key);
  if (!entry || entry.expiresAt <= now) entry = { count: 0, expiresAt: now + windowMs };
  entry.count += 1;
  adminLoginLimits.set(key, entry);
  if (adminLoginLimits.size > 10_000) {
    for (const [ip, value] of adminLoginLimits) if (value.expiresAt <= now) adminLoginLimits.delete(ip);
  }
  return entry.count > 5;
}

if (adminEnabled) {
  const adminApiPath = `${adminPanelPath}/api`;
  app.get(adminPanelPath, (req, res) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' })
      .type('html').send(adminDocument(adminApiPath));
  });

  app.post(`${adminApiPath}/login`, route(async (req, res) => {
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    if (adminLoginRateLimited(req)) return res.status(429).json({ error: 'Trop de tentatives. Réessaie dans une minute.' });
    if (typeof req.body?.password !== 'string' || !safeEqualText(req.body.password, adminPassword)) {
      return res.status(401).json({ error: 'Code incorrect.' });
    }
    const expiry = Date.now() + adminSessionDurationMs;
    res.set({ 'Cache-Control': 'no-store', 'Set-Cookie': adminCookie(expiry) }).json({ authenticated: true });
  }));

  app.get(`${adminApiPath}/session`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    res.set('Cache-Control', 'no-store').json({ authenticated: true, today: wallDateAt(Date.now()) });
  }));

  app.post(`${adminApiPath}/logout`, (req, res) => {
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const secure = process.env.VERCEL ? '; Secure' : '';
    res.set({
      'Cache-Control': 'no-store',
      'Set-Cookie': `${adminCookieName}=; HttpOnly; SameSite=Strict; Path=${adminPanelPath}; Max-Age=0${secure}`,
    }).status(204).end();
  });

  app.get(`${adminApiPath}/messages`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    await databaseReady;
    const today = wallDateAt(Date.now());
    const wallDate = req.query.date || today;
    if (!isCalendarDate(wallDate) || wallDate > today) return res.status(400).json({ error: 'Date de mur invalide.' });
    const result = await db.execute({
      sql: 'SELECT id, author, text, likes, ts, wall_date, deleted_at FROM messages WHERE wall_date = ? ORDER BY ts DESC, id DESC LIMIT 250',
      args: [wallDate],
    });
    res.set('Cache-Control', 'no-store').json({ messages: result.rows });
  }));

  app.patch(`${adminApiPath}/messages/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > messageLimit) return res.status(400).json({ error: `Le message doit contenir de 1 à ${messageLimit} caractères.` });
    await databaseReady;
    const result = await db.execute({ sql: 'UPDATE messages SET text = ? WHERE id = ?', args: [text, req.params.id] });
    if (!result.rowsAffected) return res.status(404).json({ error: 'Message introuvable.' });
    res.set('Cache-Control', 'no-store').json({ updated: true });
  }));

  app.delete(`${adminApiPath}/messages/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    await databaseReady;
    const result = await db.execute({ sql: 'UPDATE messages SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL', args: [Date.now(), req.params.id] });
    if (!result.rowsAffected) {
      const existing = await db.execute({ sql: 'SELECT id FROM messages WHERE id = ?', args: [req.params.id] });
      if (!existing.rows[0]) return res.status(404).json({ error: 'Message introuvable.' });
    }
    res.status(204).end();
  }));

  app.post(`${adminApiPath}/messages/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    await databaseReady;
    const result = await db.execute({ sql: 'UPDATE messages SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL', args: [req.params.id] });
    if (!result.rowsAffected) {
      const existing = await db.execute({ sql: 'SELECT id FROM messages WHERE id = ?', args: [req.params.id] });
      if (!existing.rows[0]) return res.status(404).json({ error: 'Message introuvable.' });
    }
    res.status(204).end();
  }));
}

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Route API introuvable.' });
  res.sendFile(path.join(publicDirectory, 'index.html'), (error) => error && next(error));
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === 'entity.parse.failed') return res.status(400).json({ error: 'Le corps de la requête doit être un JSON valide.' });
  if (error.type === 'entity.too.large') return res.status(413).json({ error: 'La requête est trop volumineuse.' });
  console.error(error);
  res.status(500).json({ error: 'Une erreur serveur est survenue.' });
});

module.exports = app;

if (!process.env.VERCEL) {
  const server = app.listen(port, () => console.log(`Mur de messages prêt sur http://localhost:${port}`));
  function shutdown() {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
