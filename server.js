'use strict';
/*
 * Packaging 3D Mockup Studio - server edition.
 * Single-file HTTP server, zero npm dependencies (Node built-ins only).
 *
 * What it does:
 *  - Serves the studio client from ./public. The client shows a login gate;
 *    the studio cannot be used until the visitor registers / logs in.
 *  - REST accounts: register / login / logout / me.
 *    Login identifier = username OR email, plus password.
 *    Passwords are scrypt-hashed (see auth.js). Sessions are random tokens;
 *    only their SHA-256 hash is stored.
 *  - Cloud projects: a logged-in user's designs are saved on the server
 *    (per-user), so they can be opened from any device after login.
 *    POST /api/projects (upsert by name for that user), GET /api/projects
 *    (own list), GET /api/projects/:id (own only), DELETE /api/projects/:id
 *    (own only). Another user's project id returns 404, never the data.
 *  - Owner view: GET /api/admin/users returns the registered customer list
 *    ONLY when the caller's username equals the OWNER_USERNAME env var.
 *  - Data: JSON file store in DATA_DIR (see store.js), atomic writes.
 *
 * Env: PORT (default 10000), DATA_DIR (default ./data),
 *      TOKEN_SECRET (accepted for future signed tokens; sessions are
 *      server-side, so it is not required in this version),
 *      OWNER_USERNAME (username of the service owner's account).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const Store = require('./store');
const auth = require('./auth');

const PORT = parseInt(process.env.PORT || '10000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PUBLIC_DIR = path.join(__dirname, 'public');
const OWNER_USERNAME = String(process.env.OWNER_USERNAME || '').trim().toLowerCase().replace(/^@/, '');
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days
const MAX_BODY = 12 * 1024 * 1024; // project state can carry artwork data URLs

const store = new Store(DATA_DIR);

/* ---------------- helpers ---------------- */
class ApiError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
function publicUser(u) {
  return {
    id: u.id, name: u.name,
    username: u.username || '', email: u.email || '',
    createdAt: u.createdAt,
    isOwner: !!OWNER_USERNAME && u.username === OWNER_USERNAME
  };
}
function projectMeta(p) {
  return {
    id: p.id, name: p.name,
    createdAt: p.createdAt, updatedAt: p.updatedAt,
    size: JSON.stringify(p.state || {}).length
  };
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new ApiError(413, 'too_large', 'Request body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new ApiError(400, 'bad_json', 'Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function bearer(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}
async function requireAuth(req) {
  const token = bearer(req);
  if (!token) throw new ApiError(401, 'no_token', 'Login required');
  const sess = store.findSession(auth.tokenHash(token));
  if (!sess || sess.expiresAt < Date.now()) throw new ApiError(401, 'bad_token', 'Session expired or invalid');
  const user = store.findUserById(sess.userId);
  if (!user) throw new ApiError(401, 'bad_token', 'Session user missing');
  return { user, token };
}
async function issueSession(user) {
  const token = auth.newToken();
  await store.addSession({ tokenHash: auth.tokenHash(token), userId: user.id, createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL_MS });
  return token;
}

/* Simple in-memory login throttle (single-instance note: on a multi-instance
 * deployment this must move to a shared store - see README). */
const loginHits = new Map();
function throttle(key) {
  const now = Date.now(), win = 10 * 60 * 1000, max = 30;
  const arr = (loginHits.get(key) || []).filter(ts => now - ts < win);
  arr.push(now); loginHits.set(key, arr);
  if (arr.length > max) throw new ApiError(429, 'too_many', 'Too many login attempts, try again later');
}

/* ---------------- REST: accounts ---------------- */
async function handleRegister(req, res) {
  const b = await readBody(req);
  const name = String(b.name || '').trim();
  const password = String(b.password || '');
  const cls = auth.classifyIdentifier(b.identifier);
  if (!name || name.length > 60) throw new ApiError(400, 'bad_name', 'Name is required (max 60 chars)');
  if (!cls) throw new ApiError(400, 'bad_identifier', 'Identifier must be a username (4-20, a-z 0-9 _) or an email');
  if (password.length < 6 || password.length > 128) throw new ApiError(400, 'bad_password', 'Password must be 6-128 characters');
  let username = '', email = '';
  if (cls.kind === 'username') username = cls.value;
  if (cls.kind === 'email') email = cls.value;
  // Optional second identifier, validated when given.
  if (b.username) {
    const u = String(b.username).trim().replace(/^@/, '').toLowerCase();
    if (!auth.USERNAME_RE.test(u)) throw new ApiError(400, 'bad_username', 'Invalid username');
    username = u;
  }
  if (b.email) {
    const e = String(b.email).trim().toLowerCase();
    if (!auth.EMAIL_RE.test(e)) throw new ApiError(400, 'bad_email', 'Invalid email');
    email = e;
  }
  if (!username && !email) throw new ApiError(400, 'bad_identifier', 'At least one identifier is required');
  if (username && store.findUserByUsername(username)) throw new ApiError(409, 'username_taken', 'This username is already taken');
  if (email && store.findUserByEmail(email)) throw new ApiError(409, 'email_taken', 'This email is already registered');
  const user = {
    id: auth.newId('usr_'), name, username, email,
    passHash: await auth.hashPassword(password),
    createdAt: Date.now()
  };
  await store.addUser(user);
  const token = await issueSession(user);
  sendJson(res, 201, { token, user: publicUser(user) });
}

async function handleLogin(req, res) {
  const b = await readBody(req);
  throttle(String(b.identifier || '') + '|' + (req.socket.remoteAddress || ''));
  const user = store.findByIdentifier(b.identifier);
  // Same error for unknown user and wrong password (no account enumeration).
  if (!user) throw new ApiError(401, 'bad_credentials', 'Wrong identifier or password');
  const ok = await auth.verifyPassword(String(b.password || ''), user.passHash);
  if (!ok) throw new ApiError(401, 'bad_credentials', 'Wrong identifier or password');
  const token = await issueSession(user);
  sendJson(res, 200, { token, user: publicUser(user) });
}

/* ---------------- REST: projects ---------------- */
async function handleCreateProject(req, res, user) {
  const b = await readBody(req);
  const name = String(b.name || '').trim();
  if (!name || name.length > 120) throw new ApiError(400, 'bad_name', 'Project name is required (max 120 chars)');
  if (!b.state || typeof b.state !== 'object' || Array.isArray(b.state)) throw new ApiError(400, 'bad_state', 'Project state must be a JSON object');
  const existing = store.findProjectByName(user.id, name);
  if (existing) {
    existing.state = b.state;
    existing.updatedAt = Date.now();
    await store.updateProject(existing);
    return sendJson(res, 200, { project: projectMeta(existing) });
  }
  if (store.countProjectsFor(user.id) >= 200) throw new ApiError(400, 'too_many_projects', 'Project limit reached (200)');
  const p = { id: auth.newId('prj_'), userId: user.id, name, state: b.state, createdAt: Date.now(), updatedAt: Date.now() };
  await store.addProject(p);
  sendJson(res, 201, { project: projectMeta(p) });
}

function ownProjectOr404(user, id) {
  const p = store.findProjectById(id);
  // Never reveal whether another user's project id exists.
  if (!p || p.userId !== user.id) throw new ApiError(404, 'not_found', 'Project not found');
  return p;
}

/* ---------------- static ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.mp4': 'video/mp4' };
function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found');
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

/* ---------------- router ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, users: store.data.users.length, projects: store.data.projects.length, uptime: Math.round(process.uptime()) });
    if (req.method === 'POST' && url.pathname === '/api/register') return await handleRegister(req, res);
    if (req.method === 'POST' && url.pathname === '/api/login') return await handleLogin(req, res);
    if (req.method === 'POST' && url.pathname === '/api/logout') {
      const t = bearer(req); if (t) await store.removeSession(auth.tokenHash(t));
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/me') {
      const { user } = await requireAuth(req);
      return sendJson(res, 200, { user: publicUser(user) });
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/users') {
      const { user } = await requireAuth(req);
      if (!OWNER_USERNAME || user.username !== OWNER_USERNAME) throw new ApiError(403, 'forbidden', 'Owner only');
      const users = store.listUsers().map(u => ({
        id: u.id, name: u.name, username: u.username || '', email: u.email || '',
        createdAt: u.createdAt, projectCount: store.countProjectsFor(u.id)
      }));
      return sendJson(res, 200, { users });
    }
    if (url.pathname === '/api/projects' && req.method === 'GET') {
      const { user } = await requireAuth(req);
      return sendJson(res, 200, { projects: store.listProjectsFor(user.id).map(projectMeta) });
    }
    if (url.pathname === '/api/projects' && req.method === 'POST') {
      const { user } = await requireAuth(req);
      return await handleCreateProject(req, res, user);
    }
    const pm = url.pathname.match(/^\/api\/projects\/([A-Za-z0-9_-]+)$/);
    if (pm && req.method === 'GET') {
      const { user } = await requireAuth(req);
      const p = ownProjectOr404(user, pm[1]);
      return sendJson(res, 200, { project: { id: p.id, name: p.name, state: p.state, createdAt: p.createdAt, updatedAt: p.updatedAt } });
    }
    if (pm && req.method === 'DELETE') {
      const { user } = await requireAuth(req);
      const p = ownProjectOr404(user, pm[1]);
      await store.deleteProject(p.id);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, req.url);
    return sendJson(res, 404, { error: 'not_found', message: 'Route not found' });
  } catch (err) {
    if (err instanceof ApiError) return sendJson(res, err.status, { error: err.code, message: err.message });
    console.error('[http]', err);
    return sendJson(res, 500, { error: 'server_error', message: 'Internal server error' });
  }
});

/* ---------------- boot ---------------- */
store.pruneSessions(Date.now()).catch(() => {});
if (require.main === module) {
  server.listen(PORT, () => console.log(`Packaging Studio server listening on :${PORT} (data: ${DATA_DIR})`));
}
module.exports = { server, store };
