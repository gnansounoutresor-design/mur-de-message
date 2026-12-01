const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');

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

fs.mkdirSync(path.dirname(databasePath), { recursive: true });
const db = new Database(databasePath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS visitors (
    token_hash TEXT PRIMARY KEY,
    pseudonym TEXT NOT NULL COLLATE NOCASE UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    likes INTEGER NOT NULL DEFAULT 0 CHECK (likes >= 0),
    ts INTEGER NOT NULL,
    owner_hash TEXT,
    visitor_hash TEXT REFERENCES visitors(token_hash),
    wall_date TEXT NOT NULL DEFAULT '${wallDateAt(Date.now())}'
  );
  CREATE TABLE IF NOT EXISTS likes (
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    visitor_hash TEXT NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (message_id, visitor_hash)
  );
`);

// Migrate the earlier SQLite schema without dropping messages or likes.
let messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name);
if (!messageColumns.includes('visitor_hash')) {
  db.exec('ALTER TABLE messages ADD COLUMN visitor_hash TEXT REFERENCES visitors(token_hash)');
}
if (!messageColumns.includes('wall_date')) {
  db.exec('ALTER TABLE messages ADD COLUMN wall_date TEXT');
  const updateWallDate = db.prepare('UPDATE messages SET wall_date = ? WHERE id = ?');
  const migrateDates = db.transaction(() => {
    for (const row of db.prepare('SELECT id, ts FROM messages WHERE wall_date IS NULL').iterate()) {
      updateWallDate.run(wallDateAt(row.ts), row.id);
    }
  });
  migrateDates();
}
db.exec(`
  CREATE INDEX IF NOT EXISTS messages_wall_date_idx ON messages(wall_date, ts DESC, id DESC);
  CREATE INDEX IF NOT EXISTS likes_visitor_idx ON likes(visitor_hash, message_id);
`);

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
app.use('/api', (req, res, next) => {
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
});

const publicDirectory = path.join(__dirname, 'public');
app.use(express.static(publicDirectory, { etag: true, maxAge: '1h' }));

const insertVisitor = db.prepare('INSERT INTO visitors (token_hash, pseudonym, created_at) VALUES (?, ?, ?)');
const findVisitor = db.prepare('SELECT token_hash, pseudonym FROM visitors WHERE token_hash = ?');
const insertMessage = db.prepare(`
  INSERT INTO messages (id, author, text, likes, ts, visitor_hash, wall_date)
  VALUES (@id, @author, @text, 0, @ts, @visitorHash, @wallDate)
`);
const findMessage = db.prepare('SELECT id, visitor_hash FROM messages WHERE id = ?');
const getLike = db.prepare('SELECT 1 FROM likes WHERE message_id = ? AND visitor_hash = ?');
const addLike = db.prepare('INSERT INTO likes (message_id, visitor_hash, ts) VALUES (?, ?, ?)');
const incrementLikes = db.prepare('UPDATE messages SET likes = likes + 1 WHERE id = ?');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const makeId = () => crypto.randomUUID();
const isToken = (value) => typeof value === 'string' && /^[\w-]{20,100}$/.test(value);
const publicMessage = ({ id, author, text, likes, ts, isOwner, likedByYou }) => ({
  id, author, text, likes, ts, isOwner: Boolean(isOwner), likedByYou: Boolean(likedByYou),
});

function pseudonymCandidate() {
  const names = ['Renard', 'Colibri', 'Panda', 'Lynx', 'Héron', 'Koala', 'Loutre', 'Écureuil'];
  const name = names[crypto.randomInt(names.length)];
  return `${name}-${crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase()}`;
}

function getVisitor(req, res) {
  const token = req.get('X-Visitor-Token');
  if (!isToken(token)) {
    res.status(401).json({ error: 'Identifiant de visiteur manquant. Recharge la page pour en créer un.' });
    return null;
  }
  const visitor = findVisitor.get(digest(token));
  if (!visitor) {
    res.status(401).json({ error: 'Visiteur inconnu. Recharge la page pour créer un nouveau pseudo.' });
    return null;
  }
  return visitor;
}

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/session', (req, res) => {
  const token = req.get('X-Visitor-Token');
  if (!isToken(token)) return res.status(400).json({ error: 'Identifiant de visiteur invalide.' });
  const tokenHash = digest(token);
  let visitor = findVisitor.get(tokenHash);
  if (!visitor) {
    const createVisitor = db.transaction(() => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const pseudonym = pseudonymCandidate();
        try {
          insertVisitor.run(tokenHash, pseudonym, Date.now());
          return { token_hash: tokenHash, pseudonym };
        } catch (error) {
          if (error.code !== 'SQLITE_CONSTRAINT_UNIQUE') throw error;
        }
      }
      throw new Error('Impossible de générer un pseudo disponible. Réessaie.');
    });
    visitor = createVisitor();
  }
  res.set('Cache-Control', 'no-store').json({ pseudonym: visitor.pseudonym });
});

app.get('/api/walls', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ today: wallDateAt(Date.now()), timeZone: wallTimeZone });
});

app.get('/api/messages', (req, res) => {
  const visitor = getVisitor(req, res);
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

  const rows = db.prepare(`
    SELECT m.id, m.author, m.text, m.likes, m.ts,
      (m.visitor_hash = @visitorHash) AS isOwner,
      EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = @visitorHash) AS likedByYou
    FROM messages m
    WHERE m.wall_date = @wallDate
      AND (@beforeTs IS NULL OR m.ts < @beforeTs OR (m.ts = @beforeTs AND m.id < @beforeId))
    ORDER BY m.ts DESC, m.id DESC
    LIMIT @limit
  `).all({
    wallDate,
    visitorHash: visitor.token_hash,
    beforeTs: before.ts,
    beforeId: before.id,
    limit,
  });
  const last = rows.at(-1);
  const nextCursor = rows.length === limit
    ? Buffer.from(JSON.stringify([last.ts, last.id])).toString('base64url')
    : null;
  res.set('Cache-Control', 'no-store').json({ date: wallDate, timeZone: wallTimeZone, messages: rows.map(publicMessage), nextCursor });
});

app.post('/api/messages', (req, res) => {
  const visitor = getVisitor(req, res);
  if (!visitor) return;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) return res.status(400).json({ error: 'Écris un message avant de l’épingler.' });
  if (text.length > messageLimit) return res.status(400).json({ error: `Le message est limité à ${messageLimit} caractères.` });
  const timestamp = Date.now();
  const message = {
    id: makeId(), author: visitor.pseudonym, text, ts: timestamp,
    visitorHash: visitor.token_hash, wallDate: wallDateAt(timestamp),
  };
  insertMessage.run(message);
  res.status(201).json(publicMessage({ ...message, likes: 0, isOwner: true, likedByYou: false }));
});

app.post('/api/messages/:id/like', (req, res) => {
  const visitor = getVisitor(req, res);
  if (!visitor) return;
  const result = db.transaction(() => {
    const message = db.prepare('SELECT id, author, text, likes, ts FROM messages WHERE id = ?').get(req.params.id);
    if (!message) return { error: 'Message introuvable.' };
    if (!getLike.get(message.id, visitor.token_hash)) {
      addLike.run(message.id, visitor.token_hash, Date.now());
      incrementLikes.run(message.id);
      message.likes += 1;
    }
    return { message: publicMessage({ ...message, isOwner: findMessage.get(message.id).visitor_hash === visitor.token_hash, likedByYou: true }) };
  })();
  if (result.error) return res.status(404).json({ error: result.error });
  res.json(result.message);
});

app.delete('/api/messages/:id', (req, res) => {
  const visitor = getVisitor(req, res);
  if (!visitor) return;
  const message = findMessage.get(req.params.id);
  if (!message) return res.status(404).json({ error: 'Message introuvable.' });
  if (message.visitor_hash !== visitor.token_hash) return res.status(403).json({ error: 'Ce message ne t’appartient pas.' });
  db.prepare('DELETE FROM messages WHERE id = ?').run(message.id);
  res.status(204).end();
});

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
