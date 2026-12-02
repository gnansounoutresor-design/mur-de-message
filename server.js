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
const limits = new Map();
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
    'CREATE TABLE IF NOT EXISTS visitors (token_hash TEXT PRIMARY KEY, pseudonym TEXT NOT NULL, created_at INTEGER NOT NULL)',
    `CREATE UNIQUE INDEX IF NOT EXISTS visitors_pseudonym_idx ON visitors(pseudonym COLLATE NOCASE)`,
    `CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      author TEXT NOT NULL,
      text TEXT NOT NULL,
      likes INTEGER NOT NULL DEFAULT 0 CHECK (likes >= 0),
      ts INTEGER NOT NULL,
      owner_hash TEXT,
      visitor_hash TEXT REFERENCES visitors(token_hash),
      wall_date TEXT NOT NULL DEFAULT '${wallDateAt(Date.now())}'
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
  await db.batch([
    'CREATE INDEX IF NOT EXISTS messages_wall_date_idx ON messages(wall_date, ts DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS likes_visitor_idx ON likes(visitor_hash, message_id)',
  ], 'write');
}

const databaseReady = initializeDatabase();

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  next();
});
app.use(express.json({ limit: '8kb', strict: true }));
app.use('/api', async (req, res, next) => {
  try {
    await databaseReady;
    if (req.method === 'GET') return next();
    const now = Date.now();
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
const publicMessage = ({ id, author, text, likes, ts, isOwner, likedByYou }) => ({
  id, author, text, likes, ts, isOwner: Boolean(isOwner), likedByYou: Boolean(likedByYou),
});
const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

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
              sql: 'INSERT INTO visitors (token_hash, pseudonym, created_at) VALUES (?, ?, ?)',
              args: [tokenHash, pseudonym, Date.now()],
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

  const result = await db.execute({
    sql: `SELECT m.id, m.author, m.text, m.likes, m.ts,
        (m.visitor_hash = ?1) AS isOwner,
        EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou
      FROM messages m
      WHERE m.wall_date = ?2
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

app.delete('/api/messages/:id', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const result = await db.execute({
    sql: 'DELETE FROM messages WHERE id = ? AND visitor_hash = ?',
    args: [req.params.id, visitor.token_hash],
  });
  if (result.rowsAffected > 0) return res.status(204).end();
  const existing = await db.execute({ sql: 'SELECT id FROM messages WHERE id = ?', args: [req.params.id] });
  if (!existing.rows[0]) return res.status(404).json({ error: 'Message introuvable.' });
  res.status(403).json({ error: 'Ce message ne t’appartient pas.' });
}));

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
