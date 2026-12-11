const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const express = require('express');
const { createClient } = require('@libsql/client');

const app = express();
app.set('trust proxy', process.env.VERCEL || process.env.TRUST_PROXY === '1' ? 1 : false);
const port = Number(process.env.PORT) || 3001;
const dataDirectory = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const databasePath = path.resolve(process.env.DB_PATH || path.join(dataDirectory, 'messages.db'));
const wallTimeZone = process.env.WALL_TIME_ZONE || 'Europe/Paris';
const messageLimit = 220;
const photoDataLimit = 480_000;
const pageSize = 30;
const windowMs = 60_000;
const retentionCleanupIntervalMs = 24 * 60 * 60 * 1000;
let lastRetentionCleanupAt = 0;
const limits = new Map();
const adminLoginLimits = new Map();
const wallRequestLimits = new Map();
let lastRateLimitCleanupAt = 0;
const rateLimitCleanupIntervalMs = 60_000;
const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: wallTimeZone,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function cleanupRateLimitMaps(now) {
  if (now - lastRateLimitCleanupAt < rateLimitCleanupIntervalMs) return;
  lastRateLimitCleanupAt = now;
  for (const limitsMap of [limits, adminLoginLimits, wallRequestLimits]) {
    for (const [key, entry] of limitsMap) if (entry.expiresAt <= now) limitsMap.delete(key);
  }
}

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
function normalizeRealtimeUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return url.origin;
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)) return url.origin;
  } catch { /* Une URL absente ou invalide désactive le temps réel. */ }
  return '';
}
const supabaseRealtimeUrl = normalizeRealtimeUrl(process.env.SUPABASE_URL || '');
const supabasePublishableKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || '';
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
const supabaseRealtimeEnabled = Boolean(supabaseRealtimeUrl && supabasePublishableKey && supabaseSecretKey);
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
      updated_at INTEGER NOT NULL DEFAULT 0,
      owner_hash TEXT,
      visitor_hash TEXT REFERENCES visitors(token_hash),
      wall_date TEXT NOT NULL DEFAULT '${wallDateAt(Date.now())}',
      photo_data TEXT,
      deleted_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS likes (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      visitor_hash TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (message_id, visitor_hash)
    )`,
    `CREATE TABLE IF NOT EXISTS reactions (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      visitor_hash TEXT NOT NULL,
      emoji TEXT NOT NULL,
      ts INTEGER NOT NULL,
      PRIMARY KEY (message_id, visitor_hash)
    )`,
    `CREATE TABLE IF NOT EXISTS wall_requests (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      occasion TEXT NOT NULL DEFAULT 'other',
      duration_days INTEGER NOT NULL DEFAULT 30,
      theme_id TEXT NOT NULL DEFAULT 'classic',
      code_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      created_at INTEGER NOT NULL,
      reviewed_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS personal_walls (
      id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      owner_code_hash TEXT NOT NULL UNIQUE,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      appearance_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      reporter_hash TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'other',
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'actioned')),
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS moderation_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      blocked_words TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS admin_audit_log (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      target_id TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS global_wall_theme (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      mode TEXT NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'manual')),
      theme_id TEXT NOT NULL DEFAULT 'classic',
      updated_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS site_notice (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
      message TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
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
  if (!names.includes('wall_id')) {
    await db.execute('ALTER TABLE messages ADD COLUMN wall_id TEXT REFERENCES personal_walls(id) ON DELETE CASCADE');
  }
  if (!names.includes('photo_data')) await db.execute('ALTER TABLE messages ADD COLUMN photo_data TEXT');
  if (!names.includes('updated_at')) {
    await db.execute('ALTER TABLE messages ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0');
    await db.execute('UPDATE messages SET updated_at = ts WHERE updated_at = 0');
  }
  const visitorColumns = await db.execute('PRAGMA table_info(visitors)');
  if (!visitorColumns.rows.some((column) => column.name === 'last_seen_at')) {
    await db.execute('ALTER TABLE visitors ADD COLUMN last_seen_at INTEGER NOT NULL DEFAULT 0');
    await db.execute('UPDATE visitors SET last_seen_at = created_at WHERE last_seen_at = 0');
  }
  const wallRequestColumns = await db.execute('PRAGMA table_info(wall_requests)');
  const wallRequestNames = wallRequestColumns.rows.map((column) => column.name);
  if (!wallRequestNames.includes('occasion')) await db.execute("ALTER TABLE wall_requests ADD COLUMN occasion TEXT NOT NULL DEFAULT 'other'");
  if (!wallRequestNames.includes('duration_days')) await db.execute('ALTER TABLE wall_requests ADD COLUMN duration_days INTEGER NOT NULL DEFAULT 30');
  if (!wallRequestNames.includes('theme_id')) await db.execute("ALTER TABLE wall_requests ADD COLUMN theme_id TEXT NOT NULL DEFAULT 'classic'");
  const personalWallColumns = await db.execute('PRAGMA table_info(personal_walls)');
  if (!personalWallColumns.rows.some((column) => column.name === 'expires_at')) await db.execute('ALTER TABLE personal_walls ADD COLUMN expires_at INTEGER');
  await db.batch([
    'CREATE INDEX IF NOT EXISTS messages_wall_date_idx ON messages(wall_date, ts DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS messages_personal_wall_idx ON messages(wall_id, ts DESC, id DESC)',
    'CREATE INDEX IF NOT EXISTS messages_personal_popular_idx ON messages(wall_id, likes DESC, ts DESC, id DESC) WHERE deleted_at IS NULL',
    'CREATE INDEX IF NOT EXISTS messages_daily_popular_idx ON messages(wall_date, likes DESC, ts DESC, id DESC) WHERE wall_id IS NULL AND deleted_at IS NULL',
    'CREATE INDEX IF NOT EXISTS messages_change_sync_idx ON messages(wall_id, updated_at, id)',
    'CREATE INDEX IF NOT EXISTS messages_daily_change_sync_idx ON messages(wall_date, updated_at, id) WHERE wall_id IS NULL',
    'CREATE INDEX IF NOT EXISTS likes_visitor_idx ON likes(visitor_hash, message_id)',
    'CREATE INDEX IF NOT EXISTS reactions_message_idx ON reactions(message_id, emoji)',
    'CREATE INDEX IF NOT EXISTS wall_requests_status_idx ON wall_requests(status, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS personal_walls_activity_idx ON personal_walls(last_activity_at DESC)',
    'CREATE INDEX IF NOT EXISTS personal_walls_expiry_idx ON personal_walls(expires_at)',
    'CREATE INDEX IF NOT EXISTS reports_status_idx ON reports(status, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS reports_message_idx ON reports(message_id, created_at DESC)',
    'CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit_log(created_at DESC)',
    { sql: 'INSERT OR IGNORE INTO global_wall_theme (id, mode, theme_id, updated_at) VALUES (1, \'auto\', \'classic\', ?)', args: [Date.now()] },
    { sql: 'INSERT OR IGNORE INTO site_notice (id, enabled, message, updated_at) VALUES (1, 0, \'\', ?)', args: [Date.now()] },
    { sql: 'INSERT OR IGNORE INTO moderation_settings (id, blocked_words, updated_at) VALUES (1, \'[]\', ?)', args: [Date.now()] },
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
    { sql: 'DELETE FROM personal_walls WHERE last_activity_at < ?', args: [cutoff] },
    { sql: 'DELETE FROM wall_requests WHERE created_at < ?', args: [cutoff] },
    { sql: 'DELETE FROM reports WHERE created_at < ?', args: [cutoff] },
    { sql: 'DELETE FROM admin_audit_log WHERE created_at < ?', args: [cutoff] },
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
app.use(express.json({ limit: '700kb', strict: true }));
app.use('/api', async (req, res, next) => {
  try {
    await databaseReady;
    const now = Date.now();
    cleanupRateLimitMaps(now);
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
app.get('/download/mur-de-messages.apk', (req, res, next) => {
  res.download(path.join(publicDirectory, 'download', 'mur-de-messages.apk'), 'mur-de-messages.apk', {
    headers: { 'Content-Type': 'application/vnd.android.package-archive' },
  }, (error) => error && next(error));
});
app.use(express.static(publicDirectory, {
  etag: true,
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
    if (filePath.endsWith('.apk')) {
      res.setHeader('Content-Type', 'application/vnd.android.package-archive');
      res.setHeader('Content-Disposition', 'attachment; filename="mur-de-messages.apk"');
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  },
}));

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const makeId = () => crypto.randomUUID();
const isToken = (value) => typeof value === 'string' && /^[\w-]{20,100}$/.test(value);
const defaultWallAppearance = Object.freeze({ background: '#c8a06a', frame: '#6b4a31', note: '#f5d982', text: '#2b2118', pin: '#d64550', font: 'handwriting', decoration: 'none' });
const wallFonts = new Set(['handwriting', 'serif', 'sans']);
const wallDecorations = new Set(['none', 'winter', 'spring', 'pink', 'blue', 'autumn', 'new-year', 'love', 'ramadan', 'earth', 'family', 'pride', 'summer', 'school', 'peace', 'halloween', 'movember', 'winter-holidays', 'christmas', 'lunar-new-year', 'diwali', 'hanukkah']);

const globalThemeCatalog = Object.freeze([
  { id: 'classic', label: 'Classique', period: 'Toute l’année', icon: '📌', background: '#c8a06a', corkDot: '#a97f4c', frame: '#6b4a31', frameDark: '#4a3222', frameLight: '#8a6242', note: '#f5d982', text: '#2b2118', pin: '#d64550', accent: '#f5d982' },
  { id: 'new-year', label: 'Nouvelle année', period: '1–7 janvier', icon: '🎉', background: '#24405a', corkDot: '#6d9ab7', frame: '#5e432c', frameDark: '#2c2118', frameLight: '#b1884b', note: '#f4d479', text: '#2b2118', pin: '#e36a5c', accent: '#f4d479' },
  { id: 'winter', label: 'Hiver', period: 'Janvier–février', icon: '❄️', background: '#799db7', corkDot: '#bdd5e2', frame: '#40586e', frameDark: '#263746', frameLight: '#a8c3d5', note: '#f1f6f8', text: '#24323b', pin: '#d96b68', accent: '#eaf5fb' },
  { id: 'love', label: 'Amitié et amour', period: '1–14 février', icon: '💗', background: '#c97988', corkDot: '#e4a6b0', frame: '#763c4d', frameDark: '#3e202b', frameLight: '#b86a7b', note: '#ffe2e8', text: '#48232d', pin: '#c43d5b', accent: '#ffe2e8' },
  { id: 'ramadan', label: 'Ramadan', period: 'Dates variables', icon: '🌙', background: '#34456d', corkDot: '#b29a52', frame: '#4b3827', frameDark: '#211b2d', frameLight: '#b58c45', note: '#f3e6b2', text: '#2b2118', pin: '#d2a84d', accent: '#f3e6b2' },
  { id: 'spring', label: 'Printemps', period: 'Mars–avril', icon: '🌸', background: '#89af83', corkDot: '#c0d99e', frame: '#536a43', frameDark: '#2e3e29', frameLight: '#8fa96b', note: '#fff0c9', text: '#2c3824', pin: '#dc6c67', accent: '#fff0c9' },
  { id: 'earth', label: 'Planète et santé', period: 'Avril', icon: '🌍', background: '#5f9b92', corkDot: '#a6d2b3', frame: '#315f58', frameDark: '#1e3936', frameLight: '#6fa38c', note: '#f8edbd', text: '#27342d', pin: '#d45c55', accent: '#f8edbd' },
  { id: 'family', label: 'Famille et solidarité', period: 'Mai', icon: '🤝', background: '#d59a61', corkDot: '#efc18a', frame: '#87533a', frameDark: '#4c2d25', frameLight: '#c17d4c', note: '#fff0c9', text: '#3f2d22', pin: '#cc6255', accent: '#fff0c9' },
  { id: 'pride', label: 'Diversité', period: 'Juin', icon: '🌈', background: '#7c84b6', corkDot: '#d6b2c7', frame: '#5a4773', frameDark: '#302640', frameLight: '#a06b87', note: '#fff1c6', text: '#352b35', pin: '#d85770', accent: '#fff1c6' },
  { id: 'summer', label: 'Été', period: 'Juillet–août', icon: '☀️', background: '#63a7ad', corkDot: '#b5d9c9', frame: '#2e6870', frameDark: '#1c3f4b', frameLight: '#5e9b79', note: '#ffe19a', text: '#29352b', pin: '#e05d4f', accent: '#ffe19a' },
  { id: 'school', label: 'Jeunesse et rentrée', period: 'Fin août–septembre', icon: '📚', background: '#7c9eaf', corkDot: '#b9c9bb', frame: '#4b6170', frameDark: '#293b48', frameLight: '#b07b45', note: '#f5d982', text: '#2b2118', pin: '#cc5d50', accent: '#f5d982' },
  { id: 'peace', label: 'Paix', period: 'Septembre', icon: '🕊️', background: '#87aeba', corkDot: '#c9e0df', frame: '#527c8a', frameDark: '#2e4f5c', frameLight: '#a9c4c4', note: '#f7f1d2', text: '#28343b', pin: '#bd6d61', accent: '#f7f1d2' },
  { id: 'pink', label: 'Octobre rose', period: '1–19 octobre', icon: '🎀', background: '#c98da5', corkDot: '#edc1ce', frame: '#814b63', frameDark: '#452a3a', frameLight: '#c17b95', note: '#ffe4ed', text: '#442736', pin: '#c5456e', accent: '#ffe4ed' },
  { id: 'halloween', label: 'Halloween', period: '20–31 octobre', icon: '🎃', background: '#8b654e', corkDot: '#d59a58', frame: '#4c332d', frameDark: '#261b20', frameLight: '#b66a36', note: '#f5c871', text: '#34231d', pin: '#c94d47', accent: '#f5c871' },
  { id: 'movember', label: 'Movember', period: 'Novembre', icon: '🧔', background: '#5d7891', corkDot: '#a5b9c3', frame: '#3b4d60', frameDark: '#202b39', frameLight: '#7d6650', note: '#e8d29b', text: '#2b2118', pin: '#bd6655', accent: '#e8d29b' },
  { id: 'winter-holidays', label: 'Fêtes de fin d’année', period: '1–24 décembre', icon: '✨', background: '#496a68', corkDot: '#9ec2b1', frame: '#4b3d32', frameDark: '#28242a', frameLight: '#9c7654', note: '#f2e9c6', text: '#2d3027', pin: '#c94d4e', accent: '#f2e9c6' },
  { id: 'christmas', label: 'Noël', period: '25–31 décembre', icon: '🎄', background: '#54785f', corkDot: '#a9c995', frame: '#633d32', frameDark: '#352525', frameLight: '#a36a43', note: '#f5d982', text: '#2b2118', pin: '#c94b4d', accent: '#f5d982' },
  { id: 'lunar-new-year', label: 'Nouvel an lunaire', period: 'Dates variables', icon: '🏮', background: '#9b514c', corkDot: '#d98b60', frame: '#632e2c', frameDark: '#351c25', frameLight: '#c37b3e', note: '#f6d47a', text: '#38221d', pin: '#d24440', accent: '#f6d47a' },
  { id: 'diwali', label: 'Diwali', period: 'Dates variables', icon: '🪔', background: '#8b5b38', corkDot: '#e3ad5c', frame: '#5c352a', frameDark: '#302025', frameLight: '#c4873d', note: '#f8d67d', text: '#3b241b', pin: '#d04f43', accent: '#f8d67d' },
  { id: 'hanukkah', label: 'Hanoucca', period: 'Dates variables', icon: '🕎', background: '#537da2', corkDot: '#a8c9df', frame: '#3e5978', frameDark: '#22334a', frameLight: '#809fc2', note: '#f5edc9', text: '#28333d', pin: '#c56e5d', accent: '#f5edc9' },
]);
const globalThemeById = new Map(globalThemeCatalog.map((theme) => [theme.id, theme]));
const wallRequestOccasions = Object.freeze([
  { id: 'birthday', label: 'Anniversaire', themeId: 'love' },
  { id: 'wedding', label: 'Mariage ou union', themeId: 'love' },
  { id: 'family', label: 'Famille et proches', themeId: 'family' },
  { id: 'ramadan', label: 'Ramadan ou fête religieuse', themeId: 'ramadan' },
  { id: 'christmas', label: 'Noël ou fin d’année', themeId: 'christmas' },
  { id: 'association', label: 'Association ou événement', themeId: 'classic' },
  { id: 'school', label: 'Classe ou équipe', themeId: 'school' },
  { id: 'other', label: 'Autre occasion', themeId: 'classic' },
]);
const wallRequestOccasionById = new Map(wallRequestOccasions.map((occasion) => [occasion.id, occasion]));
const wallRequestDurations = new Set([7, 30, 90, 365]);
const globalThemeSchedule = [
  ['new-year', 101, 107], ['love', 201, 214], ['winter', 108, 228], ['spring', 301, 331],
  ['earth', 401, 430], ['family', 501, 531], ['pride', 601, 630], ['summer', 701, 831],
  ['school', 825, 915], ['peace', 916, 930], ['pink', 1001, 1019], ['halloween', 1020, 1031],
  ['movember', 1101, 1130], ['winter-holidays', 1201, 1224], ['christmas', 1225, 1231],
];
function themeDayNumber(date) { return Number(date.slice(5, 7)) * 100 + Number(date.slice(8, 10)); }
function scheduledGlobalThemeId(date) {
  const day = themeDayNumber(date);
  const match = globalThemeSchedule.find(([, start, end]) => day >= start && day <= end);
  return match ? match[0] : 'classic';
}
async function getGlobalThemeConfig(date) {
  const result = await db.execute('SELECT mode, theme_id, updated_at FROM global_wall_theme WHERE id = 1');
  const settings = result.rows[0] || { mode: 'auto', theme_id: 'classic', updated_at: 0 };
  const selectedThemeId = settings.mode === 'manual' && globalThemeById.has(settings.theme_id)
    ? settings.theme_id
    : scheduledGlobalThemeId(date);
  return {
    mode: settings.mode === 'manual' ? 'manual' : 'auto',
    selectedThemeId: settings.theme_id,
    updatedAt: Number(settings.updated_at || 0),
    scheduledThemeId: scheduledGlobalThemeId(date),
    theme: globalThemeById.get(selectedThemeId) || globalThemeById.get('classic'),
  };
}
async function getSiteNotice() {
  const result = await db.execute('SELECT enabled, message, updated_at FROM site_notice WHERE id = 1');
  const row = result.rows[0] || { enabled: 0, message: '', updated_at: 0 };
  return { enabled: Number(row.enabled) === 1, message: String(row.message || ''), updatedAt: Number(row.updated_at || 0) };
}
function normalizeWallAppearance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const appearance = {};
  for (const key of ['background', 'frame', 'note', 'text', 'pin']) {
    if (typeof value[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(value[key])) return null;
    appearance[key] = value[key].toLowerCase();
  }
  if (!wallFonts.has(value.font) || !wallDecorations.has(value.decoration)) return null;
  appearance.font = value.font;
  appearance.decoration = value.decoration;
  return appearance;
}
function parseWallAppearance(value) {
  try { return normalizeWallAppearance(JSON.parse(value)) || { ...defaultWallAppearance }; }
  catch { return { ...defaultWallAppearance }; }
}
function colorLuminance(hex) {
  const channels = hex.slice(1).match(/.{2}/g).map((part) => parseInt(part, 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function wallTextIsReadable(appearance) {
  const values = [colorLuminance(appearance.note), colorLuminance(appearance.text)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05) >= 4.5;
}
function normalizeWallTitle(value) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
}
function makeWallSlug(title) {
  const prefix = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'mon-mur';
  return `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
}
function wallResponse(row) {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    appearance: parseWallAppearance(row.appearance_json),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
    expiresAt: row.expires_at ? Number(row.expires_at) : null,
    publicUrl: `/w/${encodeURIComponent(row.slug)}`,
  };
}
function appearanceForTheme(themeId) {
  const theme = globalThemeById.get(themeId) || globalThemeById.get('classic');
  return {
    background: theme.background,
    frame: theme.frame,
    note: theme.note,
    text: theme.text,
    pin: theme.pin,
    font: 'handwriting',
    decoration: wallDecorations.has(theme.id) ? theme.id : 'none',
  };
}
async function ensurePersonalWallForRequest(request) {
  const existing = await db.execute({ sql: 'SELECT id, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at FROM personal_walls WHERE request_id = ?', args: [request.id] });
  if (existing.rows[0]) return existing.rows[0];
  const now = Date.now();
  const durationDays = wallRequestDurations.has(Number(request.duration_days)) ? Number(request.duration_days) : 30;
  const expiresAt = now + durationDays * 24 * 60 * 60 * 1000;
  const row = { id: makeId(), slug: makeWallSlug(request.title), title: request.title, appearance_json: JSON.stringify(appearanceForTheme(request.theme_id)), status: 'active', expires_at: expiresAt, created_at: now, updated_at: now, last_activity_at: now };
  await db.execute({
    sql: `INSERT INTO personal_walls (id, request_id, owner_code_hash, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
      ON CONFLICT(request_id) DO NOTHING`,
    args: [row.id, request.id, request.code_hash, row.slug, row.title, row.appearance_json, row.expires_at, row.created_at, row.updated_at, row.last_activity_at],
  });
  const saved = await db.execute({ sql: 'SELECT id, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at FROM personal_walls WHERE request_id = ?', args: [request.id] });
  return saved.rows[0] || row;
}
const publicMessage = ({ id, author, text, likes, ts, photoData = null, photo_data = null, likedByYou, reactionCounts = {}, myReaction = null }) => ({
  id, author, text, likes, ts, photoData: photoData || photo_data || null, likedByYou: Boolean(likedByYou), reactionCounts, myReaction,
});
const allowedReactions = new Set(['❤️', '😂', '😮', '😢', '😡', '👍', '🎉']);
const allowedReportReasons = new Set(['spam', 'harassment', 'illegal', 'personal-data', 'other']);
function normalizeBlockedWords(value) {
  let words = value;
  if (typeof value === 'string') {
    try { words = JSON.parse(value); } catch { words = value.split(/[,\n]/); }
  }
  if (!Array.isArray(words)) return [];
  return [...new Set(words.map((word) => String(word).trim().toLocaleLowerCase('fr-FR')).filter((word) => word.length >= 2 && word.length <= 40))].slice(0, 100);
}
function normalizePhotoData(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > photoDataLimit) return undefined;
  if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(value)) return undefined;
  return value;
}
async function getModerationSettings() {
  const result = await db.execute('SELECT blocked_words, updated_at FROM moderation_settings WHERE id = 1');
  const row = result.rows[0] || { blocked_words: '[]', updated_at: 0 };
  return { blockedWords: normalizeBlockedWords(row.blocked_words), updatedAt: Number(row.updated_at || 0) };
}
async function validateModerationText(text) {
  const settings = await getModerationSettings();
  const normalized = text.toLocaleLowerCase('fr-FR');
  const blockedWord = settings.blockedWords.find((word) => normalized.includes(word));
  return blockedWord ? { ok: false, blockedWord } : { ok: true };
}
async function enforceMessagePacing(visitorHash, wallId = null, text = '') {
  const cutoff = Date.now() - 5_000;
  const duplicate = await db.execute({
    sql: `SELECT id FROM messages WHERE visitor_hash = ? AND (wall_id = ? OR (wall_id IS NULL AND ? IS NULL)) AND ts >= ? AND text = ? AND deleted_at IS NULL LIMIT 1`,
    args: [visitorHash, wallId, wallId, cutoff, text],
  });
  if (duplicate.rows.length) return 'Ce message vient déjà d’être publié.';
  const recent = await db.execute({
    sql: 'SELECT ts FROM messages WHERE visitor_hash = ? AND (wall_id = ? OR (wall_id IS NULL AND ? IS NULL)) AND ts >= ? ORDER BY ts DESC LIMIT 1',
    args: [visitorHash, wallId, wallId, cutoff],
  });
  if (recent.rows.length && Date.now() - Number(recent.rows[0].ts) < 5_000) return 'Patiente quelques secondes avant de publier un autre message.';
  return null;
}
async function writeAdminAudit(action, targetId, metadata = {}) {
  try {
    await db.execute({ sql: 'INSERT INTO admin_audit_log (id, action, target_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?)', args: [makeId(), action, targetId || null, JSON.stringify(metadata), Date.now()] });
  } catch { /* La modération ne doit pas échouer si le journal est indisponible. */ }
}
async function addReactionData(rows, visitorHash) {
  if (!rows.length) return [];
  const ids = rows.map(row => row.id);
  const placeholders = ids.map(() => '?').join(', ');
  const result = await db.execute({
    sql: `SELECT message_id, emoji, COUNT(*) AS count, MAX(CASE WHEN visitor_hash = ? THEN emoji END) AS my_reaction
      FROM reactions WHERE message_id IN (${placeholders}) GROUP BY message_id, emoji`,
    args: [visitorHash, ...ids],
  });
  const byMessage = new Map();
  for (const row of result.rows) {
    if (!byMessage.has(row.message_id)) byMessage.set(row.message_id, { counts: {}, mine: null });
    const data = byMessage.get(row.message_id);
    data.counts[row.emoji] = Number(row.count);
    if (row.my_reaction) data.mine = row.my_reaction;
  }
  return rows.map(row => {
    const data = byMessage.get(row.id) || { counts: {}, mine: null };
    return { ...row, reactionCounts: data.counts, myReaction: data.mine };
  });
}
const route = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
const realtimeTopicPattern = /^(?:daily:\d{4}-\d{2}-\d{2}|wall:[a-z0-9-]{12,64})$/;
let realtimeFailureLogged = false;

async function publishRealtimeEvent(topic) {
  if (!supabaseRealtimeEnabled || !realtimeTopicPattern.test(topic)) return;
  try {
    const url = `${supabaseRealtimeUrl}/realtime/v1/api/broadcast/${topic}/events/changed?private=true`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { apikey: supabaseSecretKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sentAt: Date.now() }),
      signal: AbortSignal.timeout(1000),
    });
    await response.text();
    if (!response.ok && !realtimeFailureLogged) {
      realtimeFailureLogged = true;
      console.warn('[realtime] Supabase did not accept an update broadcast; polling remains active.');
    } else if (response.ok) {
      realtimeFailureLogged = false;
    }
  } catch {
    if (!realtimeFailureLogged) {
      realtimeFailureLogged = true;
      console.warn('[realtime] Supabase is unavailable; polling remains active.');
    }
  }
}

async function getMessageRealtimeTopic(messageId) {
  const result = await db.execute({
    sql: `SELECT m.wall_id, m.wall_date, w.slug
      FROM messages m LEFT JOIN personal_walls w ON w.id = m.wall_id WHERE m.id = ?`,
    args: [messageId],
  });
  const row = result.rows[0];
  if (!row) return null;
  return row.wall_id ? `wall:${row.slug}` : `daily:${row.wall_date}`;
}

const adminPanelPath = /^[a-z0-9-]{24,100}$/i.test(process.env.ADMIN_PANEL_PATH || '')
  ? `/${process.env.ADMIN_PANEL_PATH}`
  : null;
const adminPassword = process.env.ADMIN_PASSWORD || '';
const adminSessionSecret = process.env.ADMIN_SESSION_SECRET || '';
// The admin password must remain long enough for a strong passphrase while
// allowing the owner's configured 17-character passphrase.
const adminEnabled = Boolean(adminPanelPath && adminPassword.length >= 16 && adminSessionSecret.length >= 32);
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
*{box-sizing:border-box}body{margin:0;background:#221a13;color:#fbf6ea;font:16px system-ui,sans-serif;padding:24px}.wrap{max-width:900px;margin:0 auto}.card{background:#fbf6ea;color:#2b2118;border-radius:12px;padding:22px;margin:18px 0;box-shadow:0 8px 28px #0004}h1,h2,h3{margin-top:0}input,textarea,button{font:inherit}input[type=password],input[type=date],input[type=text]{padding:10px;border:1px solid #b8a88c;border-radius:8px}textarea{display:block;width:100%;min-height:86px;padding:10px;border:1px solid #c8b99e;border-radius:8px;color:#2b2118;background:#fffdf7;resize:vertical}.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.row button,button{border:0;border-radius:8px;padding:9px 14px;background:#6b4a31;color:#fff;cursor:pointer}.row button.danger,button.danger{background:#a62f3a}.row button:disabled,button:disabled{opacity:.5;cursor:wait}.meta{color:#655849;font-size:13px}.deleted{opacity:.68;border-left:4px solid #a62f3a}.status{min-height:1.5em;color:#a62f3a}.empty{color:#655849}.request-entry,.wall-entry{border-top:1px solid #d9cdb6;padding:13px 0}.request-entry h3,.wall-entry h3{margin:0 0 5px;font-size:16px}.request-entry .row,.wall-entry .row{margin-top:9px}.request-entry .decision{min-height:1.3em;color:#655849;font-size:13px}.section-title{display:flex;justify-content:space-between;align-items:center;gap:12px}.wall-entry a{color:#6b4a31}.wall-moderation{margin-top:18px;padding-top:16px;border-top:1px solid #d9cdb6}.admin-hero{display:flex;justify-content:space-between;align-items:flex-end;gap:18px;margin:0 0 22px;padding:22px 24px;border:1px solid #745236;border-radius:18px;background:linear-gradient(135deg,#725034,#38291f 70%);box-shadow:0 12px 32px #0005}.admin-hero h1{margin:0 0 6px;font-size:clamp(28px,5vw,42px)}.admin-hero p{margin:0;color:#f4dfbd;max-width:650px}.admin-hero .badge{padding:7px 11px;border:1px solid #d9b56f66;border-radius:999px;color:#ffe5a3;background:#fff1}.admin-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.theme-card,.wide-card{grid-column:1/-1}.theme-layout{display:grid;grid-template-columns:minmax(0,1fr) 230px;gap:18px;align-items:stretch}.theme-controls{display:grid;gap:12px}.theme-controls label{display:grid;gap:6px;font-weight:650;color:#493426}.theme-controls select{width:100%;padding:10px;border:1px solid #b8a88c;border-radius:8px;background:#fffdf7;color:#2b2118}.theme-preview{min-height:170px;padding:18px;border:10px solid #6b4a31;border-radius:10px;background:#c8a06a;display:flex;align-items:center;justify-content:center;box-shadow:inset 0 0 35px #0003}.theme-preview-note{padding:20px 14px;min-width:150px;border-radius:2px;box-shadow:0 7px 15px #0004;text-align:center;font:700 22px Georgia,serif;transform:rotate(-2deg)}.theme-status{min-height:1.4em;margin:0;color:#655849;font-size:13px}@media(max-width:720px){.admin-grid{grid-template-columns:1fr}.theme-layout{grid-template-columns:1fr}.admin-hero{align-items:flex-start;flex-direction:column}}
</style></head><body><main class="wrap"><h1>Accès privé</h1><p class="status" id="status" role="status"></p><form id="login"><label>Code d’accès <input name="password" type="password" autocomplete="current-password" required></label> <button>Entrer</button></form><section id="panel" hidden><section class="card" aria-labelledby="requestsTitle"><div class="section-title"><div><h2 id="requestsTitle">Demandes de création de mur</h2><p class="meta">Examine les demandes puis approuve ou refuse chacune.</p></div><button type="button" id="refreshRequests">Actualiser</button></div><p class="status" id="requestStatus" role="status" aria-live="polite"></p><div id="wallRequests" aria-live="polite"></div></section><section class="card" aria-labelledby="wallsTitle"><div class="section-title"><div><h2 id="wallsTitle">Murs personnels</h2><p class="meta">Consulte les murs, modère les messages et suspends un mur si nécessaire.</p></div><button type="button" id="refreshWalls">Actualiser</button></div><p class="status" id="wallStatus" role="status" aria-live="polite"></p><div id="personalWalls" aria-live="polite"></div><section class="wall-moderation" id="wallModeration" hidden><h3 id="wallModerationTitle"></h3><div id="wallModerationMessages" aria-live="polite"></div></section></section><section class="card"><div class="row"><label>Date du mur quotidien <input type="date" id="date"></label><button type="button" id="refresh">Actualiser</button><button type="button" id="logout">Fermer la session</button></div><div id="messages" aria-live="polite"></div></section></section></main>
<script>
const API=${JSON.stringify(apiBase)};
const status=document.getElementById('status'), login=document.getElementById('login'), panel=document.getElementById('panel');
const list=document.getElementById('messages'), dateInput=document.getElementById('date');
const wallRequests=document.getElementById('wallRequests'), requestStatus=document.getElementById('requestStatus');
const personalWalls=document.getElementById('personalWalls'), wallStatus=document.getElementById('wallStatus');
const wallModeration=document.getElementById('wallModeration'), wallModerationTitle=document.getElementById('wallModerationTitle'), wallModerationMessages=document.getElementById('wallModerationMessages');
let themeMode, themeSelect, themeStatus, themePreview, themePreviewNote, themeCatalog=[];
let statsValues, statsStatus, reportsList, reportsStatus, moderationWords, moderationStatus, noticeMessage, noticeEnabled, noticeStatus;
function ensureThemePanel(){
 if(document.getElementById('themeCard')) return;
 const style=document.createElement('style');style.textContent='.stats-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px}.stat{padding:14px;border:1px solid #d9cdb6;border-radius:10px;background:#fffdf7}.stat strong{display:block;font-size:25px;color:#6b4a31}.report-entry{border-top:1px solid #d9cdb6;padding:13px 0}.report-entry p{margin:4px 0}.report-entry .report-text{white-space:pre-wrap;overflow-wrap:anywhere}.report-entry.actioned,.report-entry.dismissed{opacity:.65}';document.head.append(style);
 const heading=document.querySelector('.wrap>h1'); if(heading){const hero=document.createElement('div');hero.className='admin-hero';hero.innerHTML='<div><h1>Centre de pilotage</h1><p>Modère les messages, valide les demandes et règle le thème du mur général.</p></div><span class="badge">Accès administrateur</span>';heading.replaceWith(hero)}
 const card=document.createElement('section'); card.id='themeCard'; card.className='card theme-card';
 card.innerHTML='<div class="section-title"><div><h2>Thème du mur général</h2><p class="meta">Le mode automatique suit le calendrier annuel. Tu peux forcer un thème à tout moment.</p></div><button type="button" id="refreshTheme">Actualiser</button></div><div class="theme-layout"><div class="theme-controls"><label>Mode<select id="themeMode"><option value="auto">Automatique selon la période</option><option value="manual">Forcer un thème</option></select></label><label>Thème proposé<select id="themeSelect"></select></label><p class="theme-status" id="themeStatus" role="status" aria-live="polite"></p><div class="row"><button type="button" id="saveTheme">Appliquer au mur</button></div></div><div class="theme-preview" id="themePreview"><div class="theme-preview-note" id="themePreviewNote">📌 Classique</div></div></div>';
 const statsCard=document.createElement('section');statsCard.id='statsCard';statsCard.className='card wide-card';statsCard.innerHTML='<div class="section-title"><div><h2>Vue d’ensemble</h2><p class="meta">Les chiffres utiles pour surveiller le mur.</p></div><button type="button" id="refreshStats">Actualiser</button></div><p class="status" id="statsStatus" role="status"></p><div class="stats-grid" id="statsValues"></div>';
 const reportsCard=document.createElement('section');reportsCard.id='reportsCard';reportsCard.className='card wide-card';reportsCard.innerHTML='<div class="section-title"><div><h2>Signalements</h2><p class="meta">Examine les messages signalés par les visiteurs.</p></div><button type="button" id="refreshReports">Actualiser</button></div><p class="status" id="reportsStatus" role="status"></p><div id="reportsList"></div>';
 const moderationCard=document.createElement('section');moderationCard.id='moderationCard';moderationCard.className='card wide-card';moderationCard.innerHTML='<div class="section-title"><div><h2>Filtre de modération</h2><p class="meta">Un mot par ligne ou séparé par des virgules. Les visiteurs ne voient jamais cette liste.</p></div><button type="button" id="saveModeration">Enregistrer</button></div><textarea id="moderationWords" placeholder="mot à bloquer\nautre terme"></textarea><p class="status" id="moderationStatus" role="status"></p>';
 const noticeCard=document.createElement('section');noticeCard.id='noticeCard';noticeCard.className='card wide-card';noticeCard.innerHTML='<div class="section-title"><div><h2>Message d’information du site</h2><p class="meta">Affiche une courte annonce sur le mur général, par exemple pendant une maintenance.</p></div><button type="button" id="refreshNotice">Actualiser</button></div><label><input type="checkbox" id="noticeEnabled"> Afficher le message</label><textarea id="noticeMessage" maxlength="240" placeholder="Le site est temporairement suspendu pour maintenance."></textarea><div class="row"><button type="button" id="saveNotice">Enregistrer le message</button></div><p class="status" id="noticeStatus" role="status"></p>';
 panel.prepend(card);panel.append(statsCard,reportsCard,moderationCard,noticeCard);
 const grid=document.createElement('div');grid.className='admin-grid';[...panel.children].filter(element=>element!==card).forEach(element=>grid.append(element));panel.append(grid);
 themeMode=document.getElementById('themeMode'); themeSelect=document.getElementById('themeSelect'); themeStatus=document.getElementById('themeStatus'); themePreview=document.getElementById('themePreview'); themePreviewNote=document.getElementById('themePreviewNote');
 themeMode.addEventListener('change',()=>{themeSelect.disabled=themeMode.value==='auto';previewTheme(themeCatalog.find(theme=>theme.id===themeSelect.value))});
 themeSelect.addEventListener('change',()=>previewTheme(themeCatalog.find(theme=>theme.id===themeSelect.value)));
 document.getElementById('refreshTheme').addEventListener('click',loadThemeSettings);
 document.getElementById('saveTheme').addEventListener('click',saveTheme);
 statsValues=document.getElementById('statsValues');statsStatus=document.getElementById('statsStatus');reportsList=document.getElementById('reportsList');reportsStatus=document.getElementById('reportsStatus');moderationWords=document.getElementById('moderationWords');moderationStatus=document.getElementById('moderationStatus');
 document.getElementById('refreshStats').addEventListener('click',loadStats);document.getElementById('refreshReports').addEventListener('click',loadReports);document.getElementById('saveModeration').addEventListener('click',saveModeration);
 noticeMessage=document.getElementById('noticeMessage');noticeEnabled=document.getElementById('noticeEnabled');noticeStatus=document.getElementById('noticeStatus');document.getElementById('refreshNotice').addEventListener('click',loadNotice);document.getElementById('saveNotice').addEventListener('click',saveNotice);
}
function previewTheme(theme){if(!theme||!themePreview)return;themePreview.style.backgroundColor=theme.background;themePreview.style.borderColor=theme.frame;themePreviewNote.style.backgroundColor=theme.note;themePreviewNote.style.color=theme.text;themePreviewNote.textContent=theme.icon+' '+theme.label}
function populateThemes(themes){themeCatalog=themes||[];themeSelect.replaceChildren();themeCatalog.forEach(theme=>{const option=document.createElement('option');option.value=theme.id;option.textContent=theme.icon+' '+theme.label+' · '+theme.period;themeSelect.append(option)})}
async function loadThemeSettings(){ensureThemePanel();themeStatus.textContent='Chargement…';try{const data=await request('/theme');populateThemes(data.themes);themeMode.value=data.mode;themeSelect.value=data.mode==='manual'?data.selectedThemeId:data.scheduledThemeId;themeSelect.disabled=data.mode==='auto';previewTheme(data.theme);themeStatus.textContent=data.mode==='auto'?'Automatique : '+data.theme.label+' pour aujourd’hui.':'Thème forcé : '+data.theme.label+'.'}catch(error){themeStatus.textContent=error.message}}
async function saveTheme(){const button=document.getElementById('saveTheme');button.disabled=true;themeStatus.textContent='Enregistrement…';try{const data=await request('/theme',{method:'PATCH',body:JSON.stringify({mode:themeMode.value,themeId:themeSelect.value})});populateThemes(data.themes);themeMode.value=data.mode;themeSelect.value=data.selectedThemeId;themeSelect.disabled=data.mode==='auto';previewTheme(data.theme);themeStatus.textContent='Thème du mur général mis à jour.'}catch(error){themeStatus.textContent=error.message}finally{button.disabled=false}}
async function loadNotice(){ensureThemePanel();noticeStatus.textContent='Chargement…';try{const data=await request('/site-notice');noticeEnabled.checked=data.enabled;noticeMessage.value=data.message;noticeStatus.textContent=data.enabled?'Message affiché sur le mur général.':'Message masqué.'}catch(error){noticeStatus.textContent=error.message}}
async function saveNotice(){const button=document.getElementById('saveNotice');button.disabled=true;noticeStatus.textContent='Enregistrement…';try{const data=await request('/site-notice',{method:'PATCH',body:JSON.stringify({enabled:noticeEnabled.checked,message:noticeMessage.value})});noticeEnabled.checked=data.enabled;noticeMessage.value=data.message;noticeStatus.textContent=data.enabled?'Message affiché sur le mur général.':'Message masqué.'}catch(error){noticeStatus.textContent=error.message}finally{button.disabled=false}}
const escapeText=value=>String(value).replace(/[&<>"']/g, char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
async function request(path,options={}){const response=await fetch(API+path,{credentials:'same-origin',...options,headers:{...(options.headers||{}),...(options.body?{'Content-Type':'application/json'}:{})}});if(!response.ok){let message='Erreur '+response.status;try{message=(await response.json()).error||message}catch{}throw new Error(message)}return response.status===204?null:response.json()}
function showCard(message,afterChange=loadMessages){const card=document.createElement('article');card.className='card'+(message.deleted_at?' deleted':'');card.innerHTML='<p class="meta">'+escapeText(message.author)+' · '+escapeText(new Date(message.ts).toLocaleString('fr-FR'))+' · '+escapeText(message.wall_date)+(message.deleted_at?' · retiré':'')+'</p><textarea maxlength="220" aria-label="Texte du message">'+escapeText(message.text)+'</textarea><div class="row"><button type="button" data-action="save">Enregistrer</button><button type="button" class="danger" data-action="delete">'+(message.deleted_at?'Restaurer':'Retirer du mur')+'</button></div>';
if(message.photo_data){const image=document.createElement('img');image.src=message.photo_data;image.alt='Photo jointe au message';image.style.cssText='display:block;max-width:220px;max-height:150px;object-fit:cover;border-radius:8px;margin:8px 0';card.insertBefore(image,card.querySelector('.row'))}
card.querySelector('[data-action="save"]').addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;try{await request('/messages/'+encodeURIComponent(message.id),{method:'PATCH',body:JSON.stringify({text:card.querySelector('textarea').value})});status.textContent='Message modifié.';await afterChange()}catch(error){status.textContent=error.message}finally{button.disabled=false}});
card.querySelector('[data-action="delete"]').addEventListener('click',async event=>{const restore=Boolean(message.deleted_at);if(!restore&&!window.confirm('Retirer ce message du mur ?'))return;const button=event.currentTarget;button.disabled=true;try{await request('/messages/'+encodeURIComponent(message.id),{method:restore?'POST':'DELETE'});status.textContent=restore?'Message restauré.':'Message retiré du mur.';await afterChange()}catch(error){status.textContent=error.message;button.disabled=false}});return card}
async function loadMessages(){status.textContent='Chargement…';list.replaceChildren();try{const data=await request('/messages?date='+encodeURIComponent(dateInput.value));if(!data.messages.length){list.innerHTML='<p class="card empty">Aucun message pour ce jour.</p>'}else data.messages.forEach(message=>list.appendChild(showCard(message)));status.textContent=''}catch(error){status.textContent=error.message}}
async function loadWallMessages(id){wallModerationMessages.replaceChildren();try{const data=await request('/walls/'+encodeURIComponent(id)+'/messages');if(!data.messages.length){wallModerationMessages.innerHTML='<p class="empty">Aucun message pour ce mur.</p>';return}data.messages.forEach(message=>wallModerationMessages.appendChild(showCard(message,()=>loadWallMessages(id))))}catch(error){wallStatus.textContent=error.message}}
async function loadPersonalWalls(){wallStatus.textContent='Chargement des murs…';personalWalls.replaceChildren();try{const data=await request('/walls');if(!data.walls.length){wallStatus.textContent='Aucun mur personnel pour le moment.';wallModeration.hidden=true;return}wallStatus.textContent='';for(const wall of data.walls){const entry=document.createElement('article');entry.className='wall-entry';const heading=document.createElement('h3');heading.textContent=wall.title;const details=document.createElement('p');details.className='meta';details.textContent=wall.slug+' · '+(wall.status==='active'?'En ligne':'Suspendu')+' · activité '+new Date(wall.last_activity_at).toLocaleDateString('fr-FR');const controls=document.createElement('div');controls.className='row';const publicLink=document.createElement('a');publicLink.href='/w/'+encodeURIComponent(wall.slug);publicLink.target='_blank';publicLink.rel='noopener noreferrer';publicLink.textContent='Ouvrir le mur';const moderate=document.createElement('button');moderate.type='button';moderate.textContent='Modérer les messages';moderate.addEventListener('click',()=>{wallModeration.hidden=false;wallModerationTitle.textContent='Messages — '+wall.title;loadWallMessages(wall.id)});const toggle=document.createElement('button');toggle.type='button';toggle.className=wall.status==='active'?'danger':'';toggle.textContent=wall.status==='active'?'Suspendre':'Remettre en ligne';toggle.addEventListener('click',async()=>{toggle.disabled=true;try{await request('/walls/'+encodeURIComponent(wall.id),{method:'PATCH',body:JSON.stringify({status:wall.status==='active'?'suspended':'active'})});await loadPersonalWalls();wallStatus.textContent='Statut du mur mis à jour.'}catch(error){wallStatus.textContent=error.message;toggle.disabled=false}});controls.append(publicLink,moderate,toggle);entry.append(heading,details,controls);personalWalls.append(entry)}}catch(error){wallStatus.textContent=error.message}}
async function loadWallRequests(){requestStatus.textContent='Chargement des demandes…';wallRequests.replaceChildren();try{const data=await request('/wall-requests');if(!data.requests.length){requestStatus.textContent='Aucune demande pour le moment.';return}requestStatus.textContent='';for(const item of data.requests){const entry=document.createElement('article');entry.className='request-entry';const heading=document.createElement('h3');heading.textContent=item.title;const details=document.createElement('p');details.className='meta';const occasionLabels={birthday:'Anniversaire',wedding:'Mariage ou union',family:'Famille et proches',ramadan:'Ramadan ou fête religieuse',christmas:'Noël ou fin d’année',association:'Association ou événement',school:'Classe ou équipe',other:'Autre occasion'};details.textContent=(occasionLabels[item.occasion]||'Autre occasion')+' · '+(item.duration_days||30)+' jours · '+new Date(item.created_at).toLocaleString('fr-FR')+' · '+({pending:'En attente',approved:'Approuvée',rejected:'Refusée'}[item.status]||item.status);const decision=document.createElement('p');decision.className='decision';entry.append(heading,details);if(item.status==='pending'){const controls=document.createElement('div');controls.className='row';for(const [action,label] of [['approve','Approuver'],['reject','Refuser']]){const button=document.createElement('button');button.type='button';button.textContent=label;if(action==='reject')button.className='danger';button.addEventListener('click',()=>reviewWallRequest(item.id,action,button,decision));controls.append(button)}entry.append(controls)}else{decision.textContent=item.status==='approved'?(item.wall_slug?'Mur créé automatiquement.':'Demande approuvée.'):'Cette demande a été refusée.';entry.append(decision);if(item.wall_slug){const link=document.createElement('a');link.href='/w/'+encodeURIComponent(item.wall_slug);link.textContent='Ouvrir le mur public';link.target='_blank';link.rel='noopener noreferrer';entry.append(link)}}wallRequests.append(entry)}}catch(error){requestStatus.textContent=error.message}}
async function reviewWallRequest(id,decision,button,message){button.disabled=true;message.textContent='Enregistrement…';try{await request('/wall-requests/'+encodeURIComponent(id),{method:'PATCH',body:JSON.stringify({decision})});requestStatus.textContent=decision==='approve'?'Demande approuvée. La personne pourra continuer avec son code de suivi.':'Demande refusée.';await loadWallRequests()}catch(error){message.textContent=error.message;button.disabled=false}}
async function loadStats(){if(!statsValues)return;statsStatus.textContent='Chargement…';try{const data=await request('/stats');const values=[['Messages aujourd’hui',data.messages.today],['Messages actifs',data.messages.total],['J’aime',data.messages.likes],['Visiteurs',data.visitors],['Murs actifs',data.activeWalls],['Demandes en attente',data.pendingRequests],['Signalements ouverts',data.openReports]];statsValues.innerHTML=values.map(([label,value])=>'<div class="stat"><span class="meta">'+escapeText(label)+'</span><strong>'+escapeText(value)+'</strong></div>').join('');statsStatus.textContent='Mis à jour à '+new Date().toLocaleTimeString('fr-FR')}catch(error){statsStatus.textContent=error.message}}
async function loadReports(){if(!reportsList)return;reportsStatus.textContent='Chargement…';reportsList.replaceChildren();try{const data=await request('/reports');if(!data.reports.length){reportsStatus.textContent='Aucun signalement.';return}reportsStatus.textContent='';for(const item of data.reports){const entry=document.createElement('article');entry.className='report-entry '+item.status;const reasonLabels={spam:'Spam',harassment:'Harcèlement',illegal:'Contenu illégal','personal-data':'Données personnelles',other:'Autre'};entry.innerHTML='<p class="meta">'+escapeText(reasonLabels[item.reason]||item.reason)+' · '+escapeText(new Date(item.created_at).toLocaleString('fr-FR'))+' · '+escapeText(item.wall_title||'Mur général')+' · '+escapeText(item.status)+'</p><p><strong>'+escapeText(item.author)+'</strong></p><p class="report-text">'+escapeText(item.text||'Photo publiée')+'</p>';if(item.photo_data){const image=document.createElement('img');image.src=item.photo_data;image.alt='Photo jointe au message signalé';image.style.cssText='display:block;max-width:220px;max-height:150px;object-fit:cover;border-radius:8px;margin:8px 0';entry.append(image)}if(item.status==='open'){const controls=document.createElement('div');controls.className='row';for(const [decision,label] of [['dismiss','Classer sans suite'],['hide','Retirer le message']]){const button=document.createElement('button');button.type='button';button.textContent=label;if(decision==='hide')button.className='danger';button.addEventListener('click',async()=>{button.disabled=true;try{await request('/reports/'+encodeURIComponent(item.id),{method:'PATCH',body:JSON.stringify({decision})});await Promise.all([loadReports(),loadStats(),loadMessages()])}catch(error){reportsStatus.textContent=error.message;button.disabled=false}});controls.append(button)}entry.append(controls)}reportsList.append(entry)}}catch(error){reportsStatus.textContent=error.message}}
async function loadModeration(){if(!moderationWords)return;try{const data=await request('/moderation');moderationWords.value=(data.blockedWords||[]).join('\n')}catch(error){moderationStatus.textContent=error.message}}
async function saveModeration(){const button=document.getElementById('saveModeration');button.disabled=true;moderationStatus.textContent='Enregistrement…';try{const data=await request('/moderation',{method:'PATCH',body:JSON.stringify({blockedWords:moderationWords.value.split(/[\n,]/)})});moderationWords.value=(data.blockedWords||[]).join('\n');moderationStatus.textContent='Filtre enregistré.'}catch(error){moderationStatus.textContent=error.message}finally{button.disabled=false}}
async function checkSession(){try{const data=await request('/session');if(data.authenticated){login.hidden=true;panel.hidden=false;dateInput.value=data.today;dateInput.max=data.today;await Promise.all([loadMessages(),loadWallRequests(),loadPersonalWalls(),loadThemeSettings(),loadNotice(),loadStats(),loadReports(),loadModeration()])}}catch{}}
login.addEventListener('submit',async event=>{event.preventDefault();status.textContent='';try{await request('/login',{method:'POST',body:JSON.stringify({password:new FormData(login).get('password')})});login.reset();await checkSession()}catch(error){status.textContent=error.message;login.reset()}});
document.getElementById('refresh').addEventListener('click',loadMessages);document.getElementById('refreshRequests').addEventListener('click',loadWallRequests);document.getElementById('refreshWalls').addEventListener('click',loadPersonalWalls);document.getElementById('logout').addEventListener('click',async()=>{try{await request('/logout',{method:'POST'})}finally{panel.hidden=true;login.hidden=false;status.textContent='Session fermée.'}});dateInput.addEventListener('change',loadMessages);checkSession();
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

async function rotateVisitorPseudonym(tokenHash) {
  const transaction = await db.transaction('write');
  try {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const pseudonym = pseudonymCandidate();
      try {
        const result = await transaction.execute({
          sql: 'UPDATE visitors SET pseudonym = ?, last_seen_at = ? WHERE token_hash = ?',
          args: [pseudonym, Date.now(), tokenHash],
        });
        if (!result.rowsAffected) throw new Error('Visiteur introuvable pendant le renouvellement du pseudo.');
        await transaction.commit();
        return pseudonym;
      } catch (error) {
        if (String(error.code || error.message).toUpperCase().includes('UNIQUE')) continue;
        throw error;
      }
    }
    throw new Error('Impossible de générer un pseudo disponible. Réessaie.');
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}

app.get('/api/health', route(async (req, res) => {
  await databaseReady;
  await db.execute('SELECT 1');
  res.json({ status: 'ok' });
}));

app.get('/api/realtime-config', (req, res) => {
  res.set('Cache-Control', 'no-store').json({
    enabled: supabaseRealtimeEnabled,
    url: supabaseRealtimeEnabled ? supabaseRealtimeUrl : null,
    publishableKey: supabaseRealtimeEnabled ? supabasePublishableKey : null,
  });
});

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
  visitor = { ...visitor, pseudonym: await rotateVisitorPseudonym(tokenHash) };
  await db.execute({ sql: 'UPDATE visitors SET last_seen_at = ? WHERE token_hash = ?', args: [Date.now(), tokenHash] });
  res.set('Cache-Control', 'no-store').json({ pseudonym: visitor.pseudonym });
}));

app.get('/api/walls', route(async (req, res) => {
  await databaseReady;
  const today = wallDateAt(Date.now());
  const date = req.query.date || today;
  if (!isCalendarDate(date) || date > today) return res.status(400).json({ error: 'Date de mur invalide.' });
  const themeConfig = await getGlobalThemeConfig(date);
  res.set('Cache-Control', 'no-store').json({
    today,
    date,
    timeZone: wallTimeZone,
    theme: themeConfig.theme,
    themeMode: themeConfig.mode,
    selectedThemeId: themeConfig.selectedThemeId,
    scheduledThemeId: themeConfig.scheduledThemeId,
    notice: await getSiteNotice(),
  });
}));

app.get('/api/public-walls/:slug', route(async (req, res) => {
  const result = await db.execute({
    sql: 'SELECT id, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at FROM personal_walls WHERE slug = ?',
    args: [req.params.slug],
  });
  const wall = result.rows[0];
  if (!wall) return res.status(404).json({ error: 'Ce mur est introuvable.' });
  if (wall.status !== 'active' || (wall.expires_at && Number(wall.expires_at) <= Date.now())) return res.status(410).json({ error: 'Ce mur est temporairement indisponible.' });
  res.set('Cache-Control', 'no-store').json({ slug: wall.slug, title: wall.title, appearance: parseWallAppearance(wall.appearance_json) });
}));

app.get('/api/public-walls/:slug/messages', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const foundWall = await db.execute({ sql: 'SELECT id, status, expires_at FROM personal_walls WHERE slug = ?', args: [req.params.slug] });
  const wall = foundWall.rows[0];
  if (!wall) return res.status(404).json({ error: 'Ce mur est introuvable.' });
  if (wall.status !== 'active' || (wall.expires_at && Number(wall.expires_at) <= Date.now())) return res.status(410).json({ error: 'Ce mur est temporairement indisponible.' });

  if (req.query.changes) {
    let cursor;
    try {
      cursor = JSON.parse(Buffer.from(String(req.query.changes), 'base64url').toString('utf8'));
      if (!Array.isArray(cursor) || !Number.isSafeInteger(cursor[0]) || typeof cursor[1] !== 'string') throw new Error();
    } catch {
      return res.status(400).json({ error: 'Curseur de synchronisation invalide.' });
    }
    const changed = await db.execute({
      sql: `SELECT m.id, m.author, m.text, m.photo_data, m.likes, m.ts, m.updated_at, m.deleted_at,
          (m.visitor_hash = ?1) AS isOwner,
          EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou
        FROM messages m
        WHERE m.wall_id = ?2
          AND (m.updated_at > ?3 OR (m.updated_at = ?3 AND m.id > ?4))
        ORDER BY m.updated_at ASC, m.id ASC LIMIT 101`,
      args: [visitor.token_hash, wall.id, cursor[0], cursor[1]],
    });
    const rows = changed.rows.slice(0, 100);
    const last = rows.at(-1);
    const nextCursor = last
      ? Buffer.from(JSON.stringify([last.updated_at, last.id])).toString('base64url')
      : String(req.query.changes);
      const enriched = await addReactionData(rows, visitor.token_hash);
      const updates = enriched.map((row) => ({ ...publicMessage(row), deleted: row.deleted_at !== null }));
    return res.set('Cache-Control', 'no-store').json({ changes: updates, nextChanges: nextCursor, hasMore: changed.rows.length > 100 });
  }

  const limitValue = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(limitValue) ? Math.max(1, Math.min(limitValue, 50)) : pageSize;
  const syncBaseline = Date.now();
  let before = null;
  let after = null;
  for (const [name, target] of [['cursor', 'before'], ['after', 'after']]) {
    if (!req.query[name]) continue;
    try {
      const decoded = JSON.parse(Buffer.from(String(req.query[name]), 'base64url').toString('utf8'));
      if (target === 'before') {
        if (!Array.isArray(decoded) || decoded.length !== 3 || !Number.isSafeInteger(decoded[0]) || !Number.isSafeInteger(decoded[1]) || typeof decoded[2] !== 'string') throw new Error();
        before = { sortScore: decoded[0], ts: decoded[1], id: decoded[2] };
      } else {
        if (!Array.isArray(decoded) || decoded.length !== 2 || !Number.isSafeInteger(decoded[0]) || typeof decoded[1] !== 'string') throw new Error();
        after = decoded;
      }
    } catch {
      return res.status(400).json({ error: 'Curseur de pagination invalide.' });
    }
  }

  const isIncremental = Boolean(after);
  // Keep new messages chronological for two hours before popularity can move them.
  const popularityCutoff = Date.now() - (2 * 60 * 60 * 1000);
  const result = isIncremental ? await db.execute({
    sql: `SELECT m.id, m.author, m.text, m.photo_data, m.likes, m.ts,
        (m.visitor_hash = ?1) AS isOwner,
        EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou,
        m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) AS reaction_score,
        CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END AS sort_score
      FROM messages m
      WHERE m.wall_id = ?2 AND m.deleted_at IS NULL
        AND (m.ts > ?4 OR (m.ts = ?4 AND m.id > ?5))
      ORDER BY m.ts ASC, m.id ASC LIMIT 50`,
    args: [visitor.token_hash, wall.id, popularityCutoff, after[0], after[1]],
  }) : await db.execute({
    sql: `SELECT m.id, m.author, m.text, m.photo_data, m.likes, m.ts,
        (m.visitor_hash = ?1) AS isOwner,
        EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou,
        m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) AS reaction_score,
        CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END AS sort_score
      FROM messages m
      WHERE m.wall_id = ?2 AND m.deleted_at IS NULL
        AND (?4 IS NULL OR (CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END) < ?4 OR ((CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END) = ?4 AND (m.ts < ?5 OR (m.ts = ?5 AND m.id < ?6))))
      ORDER BY sort_score DESC, m.ts DESC, m.id DESC LIMIT ?7`,
    args: [visitor.token_hash, wall.id, popularityCutoff, before?.sortScore ?? null, before?.ts ?? null, before?.id ?? null, limit],
  });
  const enriched = await addReactionData(result.rows, visitor.token_hash);
  const messages = enriched.map(publicMessage);
  const last = messages.at(-1);
  const nextCursor = !isIncremental && messages.length === limit
    ? Buffer.from(JSON.stringify([last.ts > popularityCutoff ? 1000000000000000 + last.ts : last.likes + Object.values(last.reactionCounts).reduce((sum, count) => sum + count, 0), last.ts, last.id])).toString('base64url')
    : null;
  res.set('Cache-Control', 'no-store').json({
    messages,
    nextCursor,
    hasMore: isIncremental && messages.length === 50,
    changeCursor: Buffer.from(JSON.stringify([syncBaseline, ''])).toString('base64url'),
  });
}));

app.post('/api/public-walls/:slug/messages', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const photoData = normalizePhotoData(req.body?.photoData);
  if (photoData === undefined) return res.status(400).json({ error: 'La photo est invalide ou trop volumineuse.' });
  if (!text && !photoData) return res.status(400).json({ error: 'Ajoute un message ou une photo avant de l’épingler.' });
  if (text.length > messageLimit) return res.status(400).json({ error: `Le message est limité à ${messageLimit} caractères.` });
  const foundWall = await db.execute({ sql: 'SELECT id, slug, status, expires_at FROM personal_walls WHERE slug = ?', args: [req.params.slug] });
  const wall = foundWall.rows[0];
  if (!wall) return res.status(404).json({ error: 'Ce mur est introuvable.' });
  if (wall.status !== 'active' || (wall.expires_at && Number(wall.expires_at) <= Date.now())) return res.status(410).json({ error: 'Ce mur est temporairement indisponible.' });
  const pacingError = await enforceMessagePacing(visitor.token_hash, wall.id, text || '[photo]');
  if (pacingError) return res.status(429).json({ error: pacingError });
  const moderation = await validateModerationText(text);
  if (!moderation.ok) return res.status(400).json({ error: 'Ce message contient un terme bloqué par la modération.' });
  const timestamp = Date.now();
  const message = { id: makeId(), author: visitor.pseudonym, text, photoData, ts: timestamp, visitorHash: visitor.token_hash };
  await db.batch([
    { sql: 'INSERT INTO messages (id, author, text, photo_data, likes, ts, updated_at, visitor_hash, wall_date, wall_id) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)', args: [message.id, message.author, message.text, message.photoData, timestamp, timestamp, message.visitorHash, wallDateAt(timestamp), wall.id] },
    { sql: 'UPDATE personal_walls SET last_activity_at = ?, updated_at = ? WHERE id = ?', args: [timestamp, timestamp, wall.id] },
  ], 'write');
  let nextPseudonym = visitor.pseudonym;
  try { nextPseudonym = await rotateVisitorPseudonym(visitor.token_hash); }
  catch (error) { console.warn('[visitor] Could not rotate pseudonym after a personal-wall post.'); }
  await publishRealtimeEvent(`wall:${wall.slug}`);
  res.status(201).json({ ...publicMessage({ ...message, likes: 0, isOwner: true, likedByYou: false }), nextPseudonym });
}));

app.post('/api/public-walls/:slug/messages/:id/like', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const transaction = await db.transaction('write');
  try {
    const wallResult = await transaction.execute({ sql: 'SELECT id, slug, status, expires_at FROM personal_walls WHERE slug = ?', args: [req.params.slug] });
    const wall = wallResult.rows[0];
    if (!wall) {
      await transaction.rollback();
      return res.status(404).json({ error: 'Ce mur est introuvable.' });
    }
    if (wall.status !== 'active' || (wall.expires_at && Number(wall.expires_at) <= Date.now())) {
      await transaction.rollback();
      return res.status(410).json({ error: 'Ce mur est temporairement indisponible.' });
    }
    const found = await transaction.execute({
      sql: 'SELECT id, author, text, photo_data, likes, ts, visitor_hash FROM messages WHERE id = ? AND wall_id = ? AND deleted_at IS NULL',
      args: [req.params.id, wall.id],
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
      await transaction.execute({ sql: 'UPDATE messages SET likes = likes + 1, updated_at = MAX(?, updated_at + 1) WHERE id = ?', args: [Date.now(), row.id] });
      row.likes = Number(row.likes) + 1;
      await transaction.execute({ sql: 'UPDATE personal_walls SET last_activity_at = ?, updated_at = ? WHERE id = ?', args: [Date.now(), Date.now(), wall.id] });
    }
    await transaction.commit();
    if (added.rowsAffected > 0) await publishRealtimeEvent(`wall:${wall.slug}`);
    res.json(publicMessage({ ...row, isOwner: row.visitor_hash === visitor.token_hash, likedByYou: true }));
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}));

app.post('/api/public-walls/:slug/messages/:id/reaction', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const emoji = req.body?.emoji === null ? null : String(req.body?.emoji || '');
  if (emoji && !allowedReactions.has(emoji)) return res.status(400).json({ error: 'Réaction non autorisée.' });
  const wallResult = await db.execute({ sql: 'SELECT id, slug, status, expires_at FROM personal_walls WHERE slug = ?', args: [req.params.slug] });
  const wall = wallResult.rows[0];
  if (!wall) return res.status(404).json({ error: 'Mur introuvable.' });
  if (wall.status !== 'active' || (wall.expires_at && Number(wall.expires_at) <= Date.now())) return res.status(410).json({ error: 'Ce mur est temporairement indisponible.' });
  const message = await db.execute({ sql: 'SELECT id FROM messages WHERE id = ? AND wall_id = ? AND deleted_at IS NULL', args: [req.params.id, wall.id] });
  if (!message.rows.length) return res.status(404).json({ error: 'Message introuvable.' });
  if (emoji) await db.execute({ sql: `INSERT INTO reactions (message_id, visitor_hash, emoji, ts) VALUES (?, ?, ?, ?)
    ON CONFLICT(message_id, visitor_hash) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts`, args: [req.params.id, visitor.token_hash, emoji, Date.now()] });
  else await db.execute({ sql: 'DELETE FROM reactions WHERE message_id = ? AND visitor_hash = ?', args: [req.params.id, visitor.token_hash] });
  await db.execute({ sql: 'UPDATE messages SET updated_at = MAX(?, updated_at + 1) WHERE id = ?', args: [Date.now(), req.params.id] });
  await publishRealtimeEvent(`wall:${wall.slug}`);
  const data = await addReactionData([{ id: req.params.id }], visitor.token_hash);
  res.set('Cache-Control', 'no-store').json({ reactionCounts: data[0].reactionCounts, myReaction: data[0].myReaction });
}));

app.post('/api/wall-requests', route(async (req, res) => {
  await databaseReady;
  // Hidden honeypot field: bots are silently accepted without creating a request.
  if (typeof req.body?.website === 'string' && req.body.website.trim()) {
    return res.status(202).json({ accepted: true });
  }
  const clientKey = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  cleanupRateLimitMaps(now);
  let limit = wallRequestLimits.get(clientKey);
  if (!limit || limit.expiresAt <= now) limit = { count: 0, expiresAt: now + 60 * 60 * 1000 };
  limit.count += 1;
  wallRequestLimits.set(clientKey, limit);
  if (limit.count > 5) return res.status(429).json({ error: 'Trop de demandes depuis cet appareil. Réessaie dans une heure.' });
  if (wallRequestLimits.size > 10_000) {
    for (const [key, value] of wallRequestLimits) if (value.expiresAt <= now) wallRequestLimits.delete(key);
  }

  const title = typeof req.body?.title === 'string' ? req.body.title.trim().replace(/\s+/g, ' ') : '';
  if (title.length < 3 || title.length > 60) {
    return res.status(400).json({ error: 'Le nom du mur doit contenir entre 3 et 60 caractères.' });
  }
  const occasionId = wallRequestOccasionById.has(req.body?.occasion) ? req.body.occasion : 'other';
  const occasion = wallRequestOccasionById.get(occasionId);
  const durationDays = wallRequestDurations.has(Number(req.body?.durationDays)) ? Number(req.body.durationDays) : 30;
  const requestedThemeId = typeof req.body?.themeId === 'string' && globalThemeById.has(req.body.themeId) ? req.body.themeId : occasion.themeId;
  const trackingCode = crypto.randomBytes(18).toString('base64url');
  const id = makeId();
  await db.execute({
    sql: 'INSERT INTO wall_requests (id, title, occasion, duration_days, theme_id, code_hash, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    args: [id, title, occasionId, durationDays, requestedThemeId, digest(trackingCode), 'pending', now],
  });
  res.set('Cache-Control', 'no-store').status(201).json({ accepted: true, trackingCode, occasion: occasion.label, durationDays, theme: globalThemeById.get(requestedThemeId) });
}));

app.post('/api/wall-request-status', route(async (req, res) => {
  await databaseReady;
  const code = req.body?.code;
  if (!isToken(code)) return res.status(404).json({ error: 'Code de suivi introuvable.' });
  const result = await db.execute({
    sql: `SELECT r.id, r.title, r.occasion, r.duration_days, r.theme_id, r.code_hash, r.status, r.created_at, r.reviewed_at, w.slug, w.status AS wall_status
      FROM wall_requests r LEFT JOIN personal_walls w ON w.request_id = r.id
      WHERE r.code_hash = ?`,
    args: [digest(code)],
  });
  let request = result.rows[0];
  if (!request) return res.status(404).json({ error: 'Code de suivi introuvable.' });
  if (request.status === 'approved' && !request.slug) {
    const wall = await ensurePersonalWallForRequest(request);
    request = { ...request, slug: wall.slug, wall_status: wall.status };
  }
  res.set('Cache-Control', 'no-store').json({
    id: request.id,
    title: request.title,
    status: request.status,
    createdAt: request.created_at,
    reviewedAt: request.reviewed_at,
    occasion: wallRequestOccasionById.get(request.occasion)?.label || 'Autre occasion',
    durationDays: Number(request.duration_days || 30),
    theme: globalThemeById.get(request.theme_id) || globalThemeById.get('classic'),
    creationUrl: request.status === 'approved' ? `/create-wall.html#request=${encodeURIComponent(code)}` : null,
    wallUrl: request.slug ? `/w/${encodeURIComponent(request.slug)}` : null,
    wallStatus: request.wall_status || null,
  });
}));

app.post('/api/personal-walls', route(async (req, res) => {
  const ownerCode = req.get('X-Wall-Owner-Code');
  if (!isToken(ownerCode)) return res.status(401).json({ error: 'Code de suivi manquant. Retrouve-le dans la page de demande.' });
  const requestResult = await db.execute({
    sql: 'SELECT id, title, duration_days, theme_id FROM wall_requests WHERE code_hash = ? AND status = \'approved\'',
    args: [digest(ownerCode)],
  });
  const approvedRequest = requestResult.rows[0];
  if (!approvedRequest) return res.status(403).json({ error: 'Cette demande doit être approuvée avant de créer le mur.' });
  const title = normalizeWallTitle(req.body?.title);
  const appearance = normalizeWallAppearance(req.body?.appearance);
  if (title.length < 3 || title.length > 60) return res.status(400).json({ error: 'Le nom du mur doit contenir de 3 à 60 caractères.' });
  if (!appearance) return res.status(400).json({ error: 'Les réglages d’apparence ne sont pas valides.' });
  if (!wallTextIsReadable(appearance)) return res.status(400).json({ error: 'Améliore le contraste entre le texte et les papiers avant d’enregistrer.' });

  const ownerHash = digest(ownerCode);
  const existing = await db.execute({ sql: 'SELECT * FROM personal_walls WHERE owner_code_hash = ?', args: [ownerHash] });
  const now = Date.now();
  let row = existing.rows[0];
  if (row) {
    await db.execute({
      sql: 'UPDATE personal_walls SET title = ?, appearance_json = ?, updated_at = ?, last_activity_at = ? WHERE id = ?',
      args: [title, JSON.stringify(appearance), now, now, row.id],
    });
  } else {
    const durationDays = wallRequestDurations.has(Number(approvedRequest.duration_days)) ? Number(approvedRequest.duration_days) : 30;
    row = { id: makeId(), slug: makeWallSlug(title), title, appearance_json: JSON.stringify(appearance), status: 'active', expires_at: now + durationDays * 24 * 60 * 60 * 1000, created_at: now, updated_at: now, last_activity_at: now };
    await db.execute({
      sql: `INSERT INTO personal_walls (id, request_id, owner_code_hash, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        ON CONFLICT(owner_code_hash) DO UPDATE SET title = excluded.title, appearance_json = excluded.appearance_json,
          updated_at = excluded.updated_at, last_activity_at = excluded.last_activity_at`,
      args: [row.id, approvedRequest.id, ownerHash, row.slug, title, row.appearance_json, row.expires_at, now, now, now],
    });
  }
  const saved = await db.execute({
    sql: 'SELECT id, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at FROM personal_walls WHERE owner_code_hash = ?',
    args: [ownerHash],
  });
  await publishRealtimeEvent(`wall:${saved.rows[0].slug}`);
  res.set('Cache-Control', 'no-store').status(existing.rows[0] ? 200 : 201).json({ wall: wallResponse(saved.rows[0]) });
}));

app.get('/api/my-wall', route(async (req, res) => {
  const ownerCode = req.get('X-Wall-Owner-Code');
  if (!isToken(ownerCode)) return res.status(401).json({ error: 'Saisis le code de suivi de ta demande.' });
  const result = await db.execute({
    sql: 'SELECT id, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at FROM personal_walls WHERE owner_code_hash = ?',
    args: [digest(ownerCode)],
  });
  if (!result.rows[0]) return res.status(404).json({ error: 'Aucun mur approuvé ne correspond à ce code.' });
  res.set('Cache-Control', 'no-store').json({ wall: wallResponse(result.rows[0]) });
}));

app.patch('/api/my-wall', route(async (req, res) => {
  const ownerCode = req.get('X-Wall-Owner-Code');
  if (!isToken(ownerCode)) return res.status(401).json({ error: 'Saisis le code de suivi de ta demande.' });
  const title = normalizeWallTitle(req.body?.title);
  const appearance = normalizeWallAppearance(req.body?.appearance);
  if (title.length < 3 || title.length > 60) return res.status(400).json({ error: 'Le nom du mur doit contenir de 3 à 60 caractères.' });
  if (!appearance) return res.status(400).json({ error: 'Les réglages d’apparence ne sont pas valides.' });
  if (!wallTextIsReadable(appearance)) return res.status(400).json({ error: 'Améliore le contraste entre le texte et les papiers avant d’enregistrer.' });
  const now = Date.now();
  const updated = await db.execute({
    sql: 'UPDATE personal_walls SET title = ?, appearance_json = ?, updated_at = ?, last_activity_at = ? WHERE owner_code_hash = ?',
    args: [title, JSON.stringify(appearance), now, now, digest(ownerCode)],
  });
  if (!updated.rowsAffected) return res.status(404).json({ error: 'Aucun mur approuvé ne correspond à ce code.' });
  const result = await db.execute({
    sql: 'SELECT id, slug, title, appearance_json, status, expires_at, created_at, updated_at, last_activity_at FROM personal_walls WHERE owner_code_hash = ?',
    args: [digest(ownerCode)],
  });
  await publishRealtimeEvent(`wall:${result.rows[0].slug}`);
  res.set('Cache-Control', 'no-store').json({ wall: wallResponse(result.rows[0]) });
}));

app.get('/api/wall-requests/:code', route(async (req, res) => {
  await databaseReady;
  const code = req.params.code;
  if (!isToken(code) || code.length < 20) return res.status(404).json({ error: 'Code de suivi introuvable.' });
  const result = await db.execute({
    sql: `SELECT r.id, r.title, r.occasion, r.duration_days, r.theme_id, r.code_hash, r.status, r.created_at, r.reviewed_at, w.slug, w.status AS wall_status
      FROM wall_requests r LEFT JOIN personal_walls w ON w.request_id = r.id WHERE r.code_hash = ?`,
    args: [digest(code)],
  });
  let request = result.rows[0];
  if (!request) return res.status(404).json({ error: 'Code de suivi introuvable.' });
  if (request.status === 'approved' && !request.slug) {
    const wall = await ensurePersonalWallForRequest(request);
    request = { ...request, slug: wall.slug, wall_status: wall.status };
  }
  res.set('Cache-Control', 'no-store').json({
    id: request.id,
    title: request.title,
    status: request.status,
    createdAt: request.created_at,
    reviewedAt: request.reviewed_at,
    occasion: wallRequestOccasionById.get(request.occasion)?.label || 'Autre occasion',
    durationDays: Number(request.duration_days || 30),
    wallUrl: request.slug ? `/w/${encodeURIComponent(request.slug)}` : null,
    creationUrl: request.status === 'approved' ? `/create-wall.html#request=${encodeURIComponent(code)}` : null,
  });
}));

app.get('/api/messages', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const today = wallDateAt(Date.now());
  const wallDate = req.query.date || today;
  if (!isCalendarDate(wallDate) || wallDate > today) {
    return res.status(400).json({ error: 'Choisis une date de mur valide, aujourd’hui ou avant.' });
  }
  if (req.query.changes) {
    let cursor;
    try {
      cursor = JSON.parse(Buffer.from(String(req.query.changes), 'base64url').toString('utf8'));
      if (!Array.isArray(cursor) || !Number.isSafeInteger(cursor[0]) || typeof cursor[1] !== 'string') throw new Error();
    } catch {
      return res.status(400).json({ error: 'Curseur de synchronisation invalide.' });
    }
    const changed = await db.execute({
      sql: `SELECT m.id, m.author, m.text, m.photo_data, m.likes, m.ts, m.updated_at, m.deleted_at,
          (m.visitor_hash = ?1) AS isOwner,
          EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou
        FROM messages m
        WHERE m.wall_id IS NULL AND m.wall_date = ?2
          AND (m.updated_at > ?3 OR (m.updated_at = ?3 AND m.id > ?4))
        ORDER BY m.updated_at ASC, m.id ASC LIMIT 101`,
      args: [visitor.token_hash, wallDate, cursor[0], cursor[1]],
    });
    const rows = changed.rows.slice(0, 100);
    const last = rows.at(-1);
    constmoi  nextCursor = last
      ? Buffer.from(JSON.stringify([last.updated_at, last.id])).toString('base64url')
      : String(req.query.changes);
    const enriched = await addReactionData(rows, visitor.token_hash);
    const updates = enriched.map((row) => ({ ...publicMessage(row), deleted: row.deleted_at !== null }));
    return res.set('Cache-Control', 'no-store').json({ changes: updates, nextChanges: nextCursor, hasMore: changed.rows.length > 100 });
  }
  const syncBaseline = Date.now();
  const requestedLimit = Number.parseInt(req.query.limit, 10);
  const limit = Number.isInteger(requestedLimit) ? Math.max(1, Math.min(requestedLimit, 50)) : pageSize;
  let before = { sortScore: null, ts: null, id: null };
  if (req.query.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8'));
      if (!Array.isArray(decoded) || decoded.length !== 3 || !Number.isSafeInteger(decoded[0]) || !Number.isSafeInteger(decoded[1]) || typeof decoded[2] !== 'string') throw new Error();
      before = { sortScore: decoded[0], ts: decoded[1], id: decoded[2] };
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
      sql: `SELECT m.id, m.author, m.text, m.photo_data, m.likes, m.ts,
          (m.visitor_hash = ?1) AS isOwner,
          EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou,
          m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) AS reaction_score
        FROM messages m
        WHERE m.wall_id IS NULL AND m.wall_date = ?2 AND m.deleted_at IS NULL
          AND (m.ts > ?3 OR (m.ts = ?3 AND m.id > ?4))
        ORDER BY m.ts ASC, m.id ASC
        LIMIT ?5`,
      args: [visitor.token_hash, wallDate, after.ts, after.id, 50],
    });
    const messages = (await addReactionData(result.rows, visitor.token_hash)).map(publicMessage);
    res.set('Cache-Control', 'no-store').json({ date: wallDate, timeZone: wallTimeZone, messages, hasMore: messages.length === 50 });
    return;
  }

  const result = await db.execute({
    sql: `SELECT m.id, m.author, m.text, m.photo_data, m.likes, m.ts,
        (m.visitor_hash = ?1) AS isOwner,
        EXISTS (SELECT 1 FROM likes l WHERE l.message_id = m.id AND l.visitor_hash = ?1) AS likedByYou,
        m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) AS reaction_score,
        CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END AS sort_score
      FROM messages m
      WHERE m.wall_id IS NULL AND m.wall_date = ?2 AND m.deleted_at IS NULL
        AND (?4 IS NULL OR (CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END) < ?4 OR ((CASE WHEN m.ts > ?3 THEN 1000000000000000 + m.ts ELSE m.likes + (SELECT COUNT(*) FROM reactions r WHERE r.message_id = m.id) END) = ?4 AND (m.ts < ?5 OR (m.ts = ?5 AND m.id < ?6))))
      ORDER BY sort_score DESC, m.ts DESC, m.id DESC
      LIMIT ?7`,
    args: [visitor.token_hash, wallDate, Date.now() - (2 * 60 * 60 * 1000), before.sortScore, before.ts, before.id, limit],
  });
  const enriched = await addReactionData(result.rows, visitor.token_hash);
  const messages = enriched.map(publicMessage);
  const last = messages.at(-1);
  const nextCursor = messages.length === limit
    ? Buffer.from(JSON.stringify([last.ts > Date.now() - (2 * 60 * 60 * 1000) ? 1000000000000000 + last.ts : last.likes + Object.values(last.reactionCounts).reduce((sum, count) => sum + count, 0), last.ts, last.id])).toString('base64url')
    : null;
  res.set('Cache-Control', 'no-store').json({
    date: wallDate,
    timeZone: wallTimeZone,
    messages,
    nextCursor,
    changeCursor: Buffer.from(JSON.stringify([syncBaseline, ''])).toString('base64url'),
  });
}));

app.post('/api/messages', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const photoData = normalizePhotoData(req.body?.photoData);
  if (photoData === undefined) return res.status(400).json({ error: 'La photo est invalide ou trop volumineuse.' });
  if (!text && !photoData) return res.status(400).json({ error: 'Ajoute un message ou une photo avant de l’épingler.' });
  if (text.length > messageLimit) return res.status(400).json({ error: `Le message est limité à ${messageLimit} caractères.` });
  const pacingError = await enforceMessagePacing(visitor.token_hash, null, text || '[photo]');
  if (pacingError) return res.status(429).json({ error: pacingError });
  const moderation = await validateModerationText(text);
  if (!moderation.ok) return res.status(400).json({ error: 'Ce message contient un terme bloqué par la modération.' });
  const timestamp = Date.now();
  const message = {
    id: makeId(), author: visitor.pseudonym, text, photoData, ts: timestamp,
    visitorHash: visitor.token_hash, wallDate: wallDateAt(timestamp),
  };
  await db.execute({
    sql: 'INSERT INTO messages (id, author, text, photo_data, likes, ts, updated_at, visitor_hash, wall_date) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)',
    args: [message.id, message.author, message.text, message.photoData, message.ts, message.ts, message.visitorHash, message.wallDate],
  });
  let nextPseudonym = visitor.pseudonym;
  try { nextPseudonym = await rotateVisitorPseudonym(visitor.token_hash); }
  catch (error) { console.warn('[visitor] Could not rotate pseudonym after a daily-wall post.'); }
  await publishRealtimeEvent(`daily:${message.wallDate}`);
  res.status(201).json({ ...publicMessage({ ...message, likes: 0, isOwner: true, likedByYou: false }), nextPseudonym });
}));

app.post('/api/messages/:id/like', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const transaction = await db.transaction('write');
  try {
    const found = await transaction.execute({
      sql: 'SELECT id, author, text, photo_data, likes, ts, visitor_hash, wall_date FROM messages WHERE id = ? AND wall_id IS NULL AND deleted_at IS NULL',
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
      await transaction.execute({ sql: 'UPDATE messages SET likes = likes + 1, updated_at = MAX(?, updated_at + 1) WHERE id = ?', args: [Date.now(), row.id] });
      row.likes = Number(row.likes) + 1;
    }
    await transaction.commit();
    if (added.rowsAffected > 0) await publishRealtimeEvent(`daily:${row.wall_date}`);
    res.json(publicMessage({ ...row, isOwner: row.visitor_hash === visitor.token_hash, likedByYou: true }));
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
}));

app.post('/api/messages/:id/reaction', route(async (req, res) => {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const emoji = req.body?.emoji === null ? null : String(req.body?.emoji || '');
  if (emoji && !allowedReactions.has(emoji)) return res.status(400).json({ error: 'Réaction non autorisée.' });
  const message = await db.execute({ sql: 'SELECT id, wall_date FROM messages WHERE id = ? AND wall_id IS NULL AND deleted_at IS NULL', args: [req.params.id] });
  if (!message.rows.length) return res.status(404).json({ error: 'Message introuvable.' });
  if (emoji) await db.execute({ sql: `INSERT INTO reactions (message_id, visitor_hash, emoji, ts) VALUES (?, ?, ?, ?)
    ON CONFLICT(message_id, visitor_hash) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts`, args: [req.params.id, visitor.token_hash, emoji, Date.now()] });
  else await db.execute({ sql: 'DELETE FROM reactions WHERE message_id = ? AND visitor_hash = ?', args: [req.params.id, visitor.token_hash] });
  await db.execute({ sql: 'UPDATE messages SET updated_at = MAX(?, updated_at + 1) WHERE id = ?', args: [Date.now(), req.params.id] });
  await publishRealtimeEvent(`daily:${message.rows[0].wall_date}`);
  const data = await addReactionData([{ id: req.params.id }], visitor.token_hash);
  res.set('Cache-Control', 'no-store').json({ reactionCounts: data[0].reactionCounts, myReaction: data[0].myReaction });
}));

async function createMessageReport(req, res, { messageId, wallId = null, topic }) {
  const visitor = await getVisitor(req, res);
  if (!visitor) return;
  const reason = allowedReportReasons.has(req.body?.reason) ? req.body.reason : 'other';
  const message = await db.execute({
    sql: 'SELECT id FROM messages WHERE id = ? AND (wall_id = ? OR (wall_id IS NULL AND ? IS NULL)) AND deleted_at IS NULL',
    args: [messageId, wallId, wallId],
  });
  if (!message.rows.length) return res.status(404).json({ error: 'Message introuvable.' });
  const existing = await db.execute({
    sql: "SELECT id FROM reports WHERE message_id = ? AND reporter_hash = ? AND status = 'open' LIMIT 1",
    args: [messageId, visitor.token_hash],
  });
  if (existing.rows.length) return res.status(200).json({ reported: true, duplicate: true });
  const recent = await db.execute({ sql: "SELECT COUNT(*) AS count FROM reports WHERE reporter_hash = ? AND created_at >= ?", args: [visitor.token_hash, Date.now() - 60 * 60 * 1000] });
  if (Number(recent.rows[0]?.count || 0) >= 10) return res.status(429).json({ error: 'Trop de signalements depuis cet appareil. Réessaie plus tard.' });
  await db.execute({ sql: 'INSERT INTO reports (id, message_id, reporter_hash, reason, status, created_at) VALUES (?, ?, ?, ?, \'open\', ?)', args: [makeId(), messageId, visitor.token_hash, reason, Date.now()] });
  if (topic) await publishRealtimeEvent(topic);
  res.set('Cache-Control', 'no-store').json({ reported: true });
}

app.post('/api/messages/:id/report', route(async (req, res) => {
  await createMessageReport(req, res, { messageId: req.params.id, topic: await getMessageRealtimeTopic(req.params.id) });
}));

app.post('/api/public-walls/:slug/messages/:id/report', route(async (req, res) => {
  const wallResult = await db.execute({ sql: 'SELECT id, slug, status, expires_at FROM personal_walls WHERE slug = ?', args: [req.params.slug] });
  const wall = wallResult.rows[0];
  if (!wall) return res.status(404).json({ error: 'Ce mur est introuvable.' });
  if (wall.status !== 'active' || (wall.expires_at && Number(wall.expires_at) <= Date.now())) return res.status(410).json({ error: 'Ce mur est temporairement indisponible.' });
  await createMessageReport(req, res, { messageId: req.params.id, wallId: wall.id, topic: `wall:${wall.slug}` });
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
  cleanupRateLimitMaps(now);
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

  app.get(`${adminApiPath}/theme`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    await databaseReady;
    const today = wallDateAt(Date.now());
    const config = await getGlobalThemeConfig(today);
    res.set('Cache-Control', 'no-store').json({ ...config, themes: globalThemeCatalog });
  }));

  app.patch(`${adminApiPath}/theme`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    await databaseReady;
    const mode = req.body?.mode;
    const themeId = typeof req.body?.themeId === 'string' ? req.body.themeId : '';
    if (!['auto', 'manual'].includes(mode)) return res.status(400).json({ error: 'Mode de thème invalide.' });
    if (mode === 'manual' && !globalThemeById.has(themeId)) return res.status(400).json({ error: 'Thème inconnu.' });
    const now = Date.now();
    await db.execute({
      sql: 'INSERT INTO global_wall_theme (id, mode, theme_id, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, theme_id = excluded.theme_id, updated_at = excluded.updated_at',
      args: [mode, mode === 'manual' ? themeId : 'classic', now],
    });
    const topic = `daily:${wallDateAt(now)}`;
    await publishRealtimeEvent(topic);
    const config = await getGlobalThemeConfig(wallDateAt(now));
    res.set('Cache-Control', 'no-store').json({ ...config, themes: globalThemeCatalog });
  }));

  app.get(`${adminApiPath}/site-notice`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    res.set('Cache-Control', 'no-store').json(await getSiteNotice());
  }));

  app.patch(`${adminApiPath}/site-notice`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const enabled = req.body?.enabled === true;
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 240) : '';
    if (enabled && !message) return res.status(400).json({ error: 'Écris un message avant de l’afficher.' });
    const now = Date.now();
    await db.execute({ sql: 'INSERT INTO site_notice (id, enabled, message, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, message = excluded.message, updated_at = excluded.updated_at', args: [enabled ? 1 : 0, message, now] });
    await writeAdminAudit('site-notice.update', 'site-notice', { enabled, length: message.length });
    await publishRealtimeEvent(`daily:${wallDateAt(now)}`);
    res.set('Cache-Control', 'no-store').json(await getSiteNotice());
  }));

  app.get(`${adminApiPath}/moderation`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    const settings = await getModerationSettings();
    res.set('Cache-Control', 'no-store').json(settings);
  }));

  app.patch(`${adminApiPath}/moderation`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const blockedWords = normalizeBlockedWords(req.body?.blockedWords);
    const now = Date.now();
    await db.execute({ sql: 'INSERT INTO moderation_settings (id, blocked_words, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET blocked_words = excluded.blocked_words, updated_at = excluded.updated_at', args: [JSON.stringify(blockedWords), now] });
    await writeAdminAudit('moderation.update', 'settings', { blockedWordsCount: blockedWords.length });
    res.set('Cache-Control', 'no-store').json({ blockedWords, updatedAt: now });
  }));

  app.get(`${adminApiPath}/stats`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    const today = wallDateAt(Date.now());
    const [messages, reports, requests, walls, visitors] = await Promise.all([
      db.execute({ sql: 'SELECT COUNT(*) AS total, SUM(CASE WHEN wall_date = ? THEN 1 ELSE 0 END) AS today, COALESCE(SUM(likes), 0) AS likes FROM messages WHERE deleted_at IS NULL', args: [today] }),
      db.execute("SELECT COUNT(*) AS open FROM reports WHERE status = 'open'"),
      db.execute("SELECT COUNT(*) AS pending FROM wall_requests WHERE status = 'pending'"),
      db.execute({ sql: "SELECT COUNT(*) AS active FROM personal_walls WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)", args: [Date.now()] }),
      db.execute('SELECT COUNT(*) AS total FROM visitors'),
    ]);
    res.set('Cache-Control', 'no-store').json({
      today,
      messages: { total: Number(messages.rows[0]?.total || 0), today: Number(messages.rows[0]?.today || 0), likes: Number(messages.rows[0]?.likes || 0) },
      openReports: Number(reports.rows[0]?.open || 0),
      pendingRequests: Number(requests.rows[0]?.pending || 0),
      activeWalls: Number(walls.rows[0]?.active || 0),
      visitors: Number(visitors.rows[0]?.total || 0),
    });
  }));

  app.get(`${adminApiPath}/reports`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    const result = await db.execute({
      sql: `SELECT r.id, r.message_id, r.reason, r.status, r.created_at, r.resolved_at,
          m.author, m.text, m.photo_data, m.likes, m.wall_date, m.wall_id, w.slug AS wall_slug, w.title AS wall_title
        FROM reports r JOIN messages m ON m.id = r.message_id LEFT JOIN personal_walls w ON w.id = m.wall_id
        ORDER BY CASE r.status WHEN 'open' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 250`,
    });
    res.set('Cache-Control', 'no-store').json({ reports: result.rows });
  }));

  app.patch(`${adminApiPath}/reports/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const decision = req.body?.decision;
    if (!['dismiss', 'hide'].includes(decision)) return res.status(400).json({ error: 'Décision de signalement invalide.' });
    const report = await db.execute({ sql: 'SELECT id, message_id, status FROM reports WHERE id = ?', args: [req.params.id] });
    if (!report.rows[0]) return res.status(404).json({ error: 'Signalement introuvable.' });
    const now = Date.now();
    if (decision === 'hide') {
      await db.execute({ sql: 'UPDATE messages SET deleted_at = COALESCE(deleted_at, ?), updated_at = MAX(?, updated_at + 1) WHERE id = ?', args: [now, now, report.rows[0].message_id] });
    }
    await db.execute({ sql: 'UPDATE reports SET status = ?, resolved_at = ? WHERE id = ?', args: [decision === 'hide' ? 'actioned' : 'dismissed', now, req.params.id] });
    await writeAdminAudit(`report.${decision}`, report.rows[0].message_id, { reportId: req.params.id });
    const topic = await getMessageRealtimeTopic(report.rows[0].message_id);
    if (topic) await publishRealtimeEvent(topic);
    res.set('Cache-Control', 'no-store').json({ updated: true, status: decision === 'hide' ? 'actioned' : 'dismissed' });
  }));

  app.get(`${adminApiPath}/audit`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    const result = await db.execute('SELECT id, action, target_id, metadata_json, created_at FROM admin_audit_log ORDER BY created_at DESC LIMIT 100');
    res.set('Cache-Control', 'no-store').json({ entries: result.rows });
  }));

  app.get(`${adminApiPath}/wall-requests`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    await databaseReady;
    const result = await db.execute({
      sql: `SELECT r.id, r.title, r.occasion, r.duration_days, r.theme_id, r.status, r.created_at, r.reviewed_at, w.slug AS wall_slug, w.status AS wall_status
        FROM wall_requests r LEFT JOIN personal_walls w ON w.request_id = r.id
        ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC LIMIT 200`,
    });
    for (const item of result.rows) {
      if (item.status === 'approved' && !item.wall_slug) {
        const requestRow = await db.execute({ sql: 'SELECT id, title, code_hash, duration_days, theme_id FROM wall_requests WHERE id = ?', args: [item.id] });
        if (requestRow.rows[0]) { const wall = await ensurePersonalWallForRequest(requestRow.rows[0]); item.wall_slug = wall.slug; item.wall_status = wall.status; }
      }
    }
    res.set('Cache-Control', 'no-store').json({ requests: result.rows });
  }));

  app.patch(`${adminApiPath}/wall-requests/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const decision = req.body?.decision;
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Choisis une décision valide.' });
    await databaseReady;
    const result = await db.execute({
      sql: 'UPDATE wall_requests SET status = ?, reviewed_at = ? WHERE id = ? AND status = \'pending\'',
      args: [decision === 'approve' ? 'approved' : 'rejected', Date.now(), req.params.id],
    });
    if (!result.rowsAffected) {
      const existing = await db.execute({ sql: 'SELECT status FROM wall_requests WHERE id = ?', args: [req.params.id] });
      if (!existing.rows[0]) return res.status(404).json({ error: 'Demande introuvable.' });
      return res.status(409).json({ error: 'Cette demande a déjà été traitée.' });
    }
    let wall = null;
    if (decision === 'approve') {
      const approved = await db.execute({ sql: 'SELECT id, title, code_hash, duration_days, theme_id FROM wall_requests WHERE id = ?', args: [req.params.id] });
      if (approved.rows[0]) wall = await ensurePersonalWallForRequest(approved.rows[0]);
    }
    await writeAdminAudit(`wall-request.${decision}`, req.params.id);
    res.set('Cache-Control', 'no-store').json({ reviewed: true, status: decision === 'approve' ? 'approved' : 'rejected', wallUrl: wall ? `/w/${encodeURIComponent(wall.slug)}` : null, creationUrl: decision === 'approve' ? `/create-wall.html` : null });
  }));

  app.get(`${adminApiPath}/walls`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    const result = await db.execute({
      sql: 'SELECT id, slug, title, status, expires_at, created_at, last_activity_at FROM personal_walls ORDER BY last_activity_at DESC LIMIT 500',
    });
    res.set('Cache-Control', 'no-store').json({ walls: result.rows });
  }));

  app.get(`${adminApiPath}/walls/:id/messages`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    const result = await db.execute({
      sql: 'SELECT id, author, text, photo_data, likes, ts, wall_date, deleted_at FROM messages WHERE wall_id = ? ORDER BY ts DESC, id DESC LIMIT 250',
      args: [req.params.id],
    });
    res.set('Cache-Control', 'no-store').json({ messages: result.rows });
  }));

  app.patch(`${adminApiPath}/walls/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    const nextStatus = req.body?.status;
    if (!['active', 'suspended'].includes(nextStatus)) return res.status(400).json({ error: 'Choisis un état de mur valide.' });
    const wall = await db.execute({ sql: 'SELECT slug FROM personal_walls WHERE id = ?', args: [req.params.id] });
    if (!wall.rows[0]) return res.status(404).json({ error: 'Mur introuvable.' });
    const result = await db.execute({
      sql: 'UPDATE personal_walls SET status = ?, updated_at = ? WHERE id = ?',
      args: [nextStatus, Date.now(), req.params.id],
    });
    if (!result.rowsAffected) return res.status(404).json({ error: 'Mur introuvable.' });
    await writeAdminAudit('wall.status', req.params.id, { status: nextStatus });
    await publishRealtimeEvent(`wall:${wall.rows[0].slug}`);
    res.set('Cache-Control', 'no-store').json({ updated: true, status: nextStatus });
  }));

  app.get(`${adminApiPath}/messages`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    await databaseReady;
    const today = wallDateAt(Date.now());
    const wallDate = req.query.date || today;
    if (!isCalendarDate(wallDate) || wallDate > today) return res.status(400).json({ error: 'Date de mur invalide.' });
    const result = await db.execute({
      sql: 'SELECT id, author, text, photo_data, likes, ts, wall_date, deleted_at FROM messages WHERE wall_id IS NULL AND wall_date = ? ORDER BY ts DESC, id DESC LIMIT 250',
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
    const topic = await getMessageRealtimeTopic(req.params.id);
    if (!topic) return res.status(404).json({ error: 'Message introuvable.' });
    const result = await db.execute({ sql: 'UPDATE messages SET text = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ?', args: [text, Date.now(), req.params.id] });
    if (!result.rowsAffected) return res.status(404).json({ error: 'Message introuvable.' });
    await writeAdminAudit('message.edit', req.params.id);
    await publishRealtimeEvent(topic);
    res.set('Cache-Control', 'no-store').json({ updated: true });
  }));

  app.delete(`${adminApiPath}/messages/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    await databaseReady;
    const topic = await getMessageRealtimeTopic(req.params.id);
    if (!topic) return res.status(404).json({ error: 'Message introuvable.' });
    const now = Date.now();
    const result = await db.execute({ sql: 'UPDATE messages SET deleted_at = ?, updated_at = MAX(?, updated_at + 1) WHERE id = ? AND deleted_at IS NULL', args: [now, now, req.params.id] });
    if (result.rowsAffected) await publishRealtimeEvent(topic);
    if (result.rowsAffected) await writeAdminAudit('message.hide', req.params.id);
    res.status(204).end();
  }));

  app.post(`${adminApiPath}/messages/:id`, route(async (req, res) => {
    if (rejectAdminRequest(req, res)) return;
    if (!sameOriginRequest(req)) return res.status(403).json({ error: 'Requête refusée.' });
    await databaseReady;
    const topic = await getMessageRealtimeTopic(req.params.id);
    if (!topic) return res.status(404).json({ error: 'Message introuvable.' });
    const result = await db.execute({ sql: 'UPDATE messages SET deleted_at = NULL, updated_at = MAX(?, updated_at + 1) WHERE id = ? AND deleted_at IS NOT NULL', args: [Date.now(), req.params.id] });
    if (result.rowsAffected) await publishRealtimeEvent(topic);
    if (result.rowsAffected) await writeAdminAudit('message.restore', req.params.id);
    res.status(204).end();
  }));
}

app.get('/w/:slug', (req, res, next) => {
  if (!/^[a-z0-9-]{12,64}$/i.test(req.params.slug)) return res.status(404).send('Mur introuvable.');
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' })
    .sendFile(path.join(publicDirectory, 'wall.html'), (error) => error && next(error));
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
