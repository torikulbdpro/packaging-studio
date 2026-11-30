'use strict';
/*
 * Packaging Studio server - JSON file store.
 * One file: { users: [], sessions: [], projects: [] }
 * Writes are atomic (write tmp file, then rename) and serialized through a
 * promise chain so concurrent requests never interleave a half-written file.
 * DATA_DIR env var controls the location (point it at a Render persistent
 * disk path in production, e.g. /var/data).
 * Projects are always scoped to their owner user id; handlers must check
 * ownership before returning or deleting a project.
 */
const fs = require('fs');
const path = require('path');

class Store {
  constructor(dataDir) {
    this.dir = dataDir;
    this.file = path.join(dataDir, 'packaging-db.json');
    this.tmp = this.file + '.tmp';
    this.data = { users: [], sessions: [], projects: [] };
    this._chain = Promise.resolve();
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(this.file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (parsed && Array.isArray(parsed.users)) this.data = Object.assign(this.data, parsed);
      } catch (e) {
        // Corrupt file: keep a copy for inspection, start empty rather than crash.
        try { fs.renameSync(this.file, this.file + '.corrupt-' + Date.now()); } catch (_) {}
      }
    }
  }

  save() {
    const snapshot = JSON.stringify(this.data);
    this._chain = this._chain.then(() => {
      fs.writeFileSync(this.tmp, snapshot);
      fs.renameSync(this.tmp, this.file);
    }).catch(err => console.error('[store] save failed:', err.message));
    return this._chain;
  }

  // ---- users ----
  addUser(u) { this.data.users.push(u); return this.save(); }
  findUserById(id) { return this.data.users.find(u => u.id === id) || null; }
  findUserByUsername(username) {
    if (!username) return null;
    const q = String(username).toLowerCase().replace(/^@/, '');
    return this.data.users.find(u => u.username === q) || null;
  }
  findUserByEmail(email) {
    if (!email) return null;
    const q = String(email).toLowerCase();
    return this.data.users.find(u => u.email && u.email === q) || null;
  }
  /* identifier may be username or email */
  findByIdentifier(identifier) {
    if (!identifier) return null;
    const raw = String(identifier).trim();
    return this.findUserByUsername(raw) || this.findUserByEmail(raw);
  }
  listUsers() { return this.data.users.slice(); }

  // ---- projects ----
  addProject(p) { this.data.projects.push(p); return this.save(); }
  findProjectById(id) { return this.data.projects.find(p => p.id === id) || null; }
  findProjectByName(userId, name) {
    return this.data.projects.find(p => p.userId === userId && p.name === name) || null;
  }
  listProjectsFor(userId) {
    return this.data.projects
      .filter(p => p.userId === userId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  countProjectsFor(userId) {
    return this.data.projects.reduce((n, p) => n + (p.userId === userId ? 1 : 0), 0);
  }
  updateProject(p) { return this.save(); }
  deleteProject(id) {
    const before = this.data.projects.length;
    this.data.projects = this.data.projects.filter(p => p.id !== id);
    if (this.data.projects.length !== before) return this.save();
    return Promise.resolve(false);
  }

  // ---- sessions ----
  addSession(s) { this.data.sessions.push(s); return this.save(); }
  findSession(tokenHash) { return this.data.sessions.find(s => s.tokenHash === tokenHash) || null; }
  removeSession(tokenHash) {
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter(s => s.tokenHash !== tokenHash);
    if (this.data.sessions.length !== before) return this.save();
    return Promise.resolve();
  }
  pruneSessions(now) {
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter(s => s.expiresAt > now);
    if (this.data.sessions.length !== before) return this.save();
    return Promise.resolve();
  }
}

module.exports = Store;
