'use strict';

const crypto = require('node:crypto');

function createAdminAuth(env = process.env) {
  const configuredPath = String(env.ADMIN_PANEL_PATH || '').trim();
  const panelPath = /^[a-z0-9-]{32,100}$/i.test(configuredPath) ? `/${configuredPath}` : null;
  const password = String(env.ADMIN_PASSWORD || '');
  const sessionSecret = String(env.ADMIN_SESSION_SECRET || '');
  const enabled = Boolean(panelPath && password.length >= 20 && sessionSecret.length >= 32);
  const cookieName = 'mur_admin_session_v2';
  const sessionDurationMs = 12 * 60 * 60 * 1000;

  function safeEqualText(left, right) {
    const a = Buffer.from(String(left));
    const b = Buffer.from(String(right));
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function signExpiry(expiry) {
    return crypto.createHmac('sha256', sessionSecret).update(String(expiry)).digest('base64url');
  }
  function readCookie(req) {
    const raw = req.headers.cookie || '';
    const item = raw.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
    return item ? item.slice(cookieName.length + 1) : '';
  }
  function hasSession(req) {
    if (!enabled) return false;
    const [expiryText, signature, ...extra] = readCookie(req).split('.');
    const expiry = Number(expiryText);
    if (extra.length || !Number.isSafeInteger(expiry) || expiry <= Date.now() || !signature) return false;
    return safeEqualText(signature, signExpiry(expiry));
  }
  function sameOrigin(req) {
    const origin = req.get('Origin');
    if (!origin) return false;
    try {
      const parsed = new URL(origin);
      return parsed.host === req.get('host') && ['https:', 'http:'].includes(parsed.protocol);
    } catch { return false; }
  }
  function cookie(expiry) {
    const secure = env.VERCEL ? '; Secure' : '';
    return `${cookieName}=${expiry}.${signExpiry(expiry)}; HttpOnly; SameSite=Strict; Path=${panelPath}; Max-Age=${Math.floor(sessionDurationMs / 1000)}${secure}`;
  }
  function clearCookie() {
    const secure = env.VERCEL ? '; Secure' : '';
    return `${cookieName}=; HttpOnly; SameSite=Strict; Path=${panelPath || '/'}; Max-Age=0${secure}`;
  }
  return { panelPath, password, enabled, cookieName, sessionDurationMs, safeEqualText, hasSession, sameOrigin, cookie, clearCookie };
}

module.exports = { createAdminAuth };
