'use strict';
/*
 * Packaging Studio server E2E test. Spawns the real server on a test port
 * with a throwaway DATA_DIR, then exercises the REST API over HTTP.
 * Run: npm test (or node test/test-server.js)
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 18000 + Math.floor(Math.random() * 2000);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pkg-test-'));
const OWNER = 'ownerboss';

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

async function api(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = {};
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

async function waitHealth(tries) {
  for (let i = 0; i < (tries || 50); i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return true; } catch (e) {}
    await new Promise(r => setTimeout(r, 100));
  }
  return false;
}

(async () => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: Object.assign({}, process.env, { PORT: String(PORT), DATA_DIR, OWNER_USERNAME: OWNER }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', d => process.stderr.write('[server] ' + d));
  try {
    check('server health up', await waitHealth());

    // Static client is served and carries the login gate.
    const home = await fetch(BASE + '/');
    const html = await home.text();
    check('GET / 200', home.status === 200);
    check('client has login gate', html.includes('id="loginGate"'));
    check('client has cloud panel', html.includes('id="cloudPanel"'));

    // --- registration ---
    const regA = await api('POST', '/api/register', { name: 'Customer A', identifier: 'customer_a', password: 'secret-a1' });
    check('register by username 201', regA.status === 201 && !!regA.data.token, regA);
    const tokA = regA.data.token;
    check('register returns username', regA.data.user && regA.data.user.username === 'customer_a', regA.data.user);

    const regB = await api('POST', '/api/register', { name: 'Customer B', identifier: 'b@example.com', password: 'secret-b1' });
    check('register by email 201', regB.status === 201 && !!regB.data.token, regB);
    const tokB = regB.data.token;
    check('register returns email', regB.data.user && regB.data.user.email === 'b@example.com', regB.data.user);

    const dupU = await api('POST', '/api/register', { name: 'Copy', identifier: 'customer_a', password: 'whatever1' });
    check('duplicate username rejected 409', dupU.status === 409, dupU);
    const dupE = await api('POST', '/api/register', { name: 'Copy', identifier: 'B@Example.com', password: 'whatever1' });
    check('duplicate email rejected 409', dupE.status === 409, dupE);
    const badId = await api('POST', '/api/register', { name: 'Bad', identifier: 'x!', password: 'whatever1' });
    check('invalid identifier rejected 400', badId.status === 400, badId);
    const shortPw = await api('POST', '/api/register', { name: 'Short', identifier: 'shorty', password: '123' });
    check('short password rejected 400', shortPw.status === 400, shortPw);

    // --- login ---
    const badLogin = await api('POST', '/api/login', { identifier: 'customer_a', password: 'wrong-pass' });
    check('wrong password login 401', badLogin.status === 401, badLogin);
    const ghostLogin = await api('POST', '/api/login', { identifier: 'nobody_here', password: 'whatever1' });
    check('unknown user login 401 (same error)', ghostLogin.status === 401 && ghostLogin.data.error === badLogin.data.error, ghostLogin);
    const loginA = await api('POST', '/api/login', { identifier: 'customer_a', password: 'secret-a1' });
    check('login by username 200', loginA.status === 200 && !!loginA.data.token, loginA);
    const loginB = await api('POST', '/api/login', { identifier: 'b@example.com', password: 'secret-b1' });
    check('login by email 200', loginB.status === 200 && !!loginB.data.token, loginB);

    // --- auth guard ---
    const noTok = await api('GET', '/api/projects');
    check('projects without token 401', noTok.status === 401, noTok);
    const badTok = await api('GET', '/api/me', null, 'deadbeef'.repeat(8));
    check('me with bad token 401', badTok.status === 401, badTok);
    const meA = await api('GET', '/api/me', null, tokA);
    check('me with token 200', meA.status === 200 && meA.data.user.username === 'customer_a', meA);

    // --- projects: save -> list -> load ---
    const state = { type: 'box', W: 12, H: 8, D: 5, brand: 'TEST BRAND', projName: 'Alpha Box', artData: {} };
    const save1 = await api('POST', '/api/projects', { name: 'Alpha Box', state }, tokA);
    check('project save 201', save1.status === 201 && !!save1.data.project.id, save1);
    const pid = save1.data.project.id;

    const listA = await api('GET', '/api/projects', null, tokA);
    check('project list has saved project', listA.status === 200 && listA.data.projects.some(p => p.id === pid && p.name === 'Alpha Box'), listA);
    check('list does not leak full state', listA.data.projects.every(p => p.state === undefined), listA.data.projects);

    const load1 = await api('GET', '/api/projects/' + pid, null, tokA);
    check('project load returns state', load1.status === 200 && load1.data.project.state.brand === 'TEST BRAND' && load1.data.project.state.W === 12, load1);

    // Upsert by name updates instead of duplicating.
    const state2 = Object.assign({}, state, { brand: 'TEST BRAND 2' });
    const save2 = await api('POST', '/api/projects', { name: 'Alpha Box', state: state2 }, tokA);
    check('re-save same name updates (same id)', save2.status === 200 && save2.data.project.id === pid, save2);
    const listA2 = await api('GET', '/api/projects', null, tokA);
    check('still exactly one project after upsert', listA2.data.projects.length === 1, listA2.data.projects);

    // --- isolation between users ---
    const listB = await api('GET', '/api/projects', null, tokB);
    check('other user list is empty', listB.status === 200 && listB.data.projects.length === 0, listB);
    const loadB = await api('GET', '/api/projects/' + pid, null, tokB);
    check('other user cannot load project (404)', loadB.status === 404, loadB);
    const delB = await api('DELETE', '/api/projects/' + pid, null, tokB);
    check('other user cannot delete project (404)', delB.status === 404, delB);
    const loadAfter = await api('GET', '/api/projects/' + pid, null, tokA);
    check('project still exists after foreign delete attempt', loadAfter.status === 200, loadAfter);

    // --- admin / owner view ---
    const regOwner = await api('POST', '/api/register', { name: 'Studio Owner', identifier: OWNER, password: 'owner-pass1' });
    check('owner register 201', regOwner.status === 201, regOwner);
    const tokOwner = regOwner.data.token;
    const meOwner = await api('GET', '/api/me', null, tokOwner);
    check('owner account flagged isOwner', meOwner.data.user && meOwner.data.user.isOwner === true, meOwner.data.user);
    const adminByCustomer = await api('GET', '/api/admin/users', null, tokA);
    check('admin list forbidden for customer 403', adminByCustomer.status === 403, adminByCustomer);
    const adminByOwner = await api('GET', '/api/admin/users', null, tokOwner);
    check('admin list works for owner', adminByOwner.status === 200 && adminByOwner.data.users.length === 3, adminByOwner);
    const aInList = (adminByOwner.data.users || []).find(u => u.username === 'customer_a');
    check('admin list shows customer + project count, no password data',
      !!aInList && aInList.projectCount === 1 && aInList.passHash === undefined && JSON.stringify(adminByOwner.data).indexOf('scrypt$') === -1,
      adminByOwner.data.users);

    // --- delete own project ---
    const delA = await api('DELETE', '/api/projects/' + pid, null, tokA);
    check('owner of project can delete 200', delA.status === 200, delA);
    const listA3 = await api('GET', '/api/projects', null, tokA);
    check('list empty after delete', listA3.data.projects.length === 0, listA3);

    // --- logout kills the session ---
    const out = await api('POST', '/api/logout', {}, tokB);
    check('logout 200', out.status === 200, out);
    const meAfterOut = await api('GET', '/api/me', null, tokB);
    check('token invalid after logout 401', meAfterOut.status === 401, meAfterOut);

    // --- stored data hygiene ---
    const raw = fs.readFileSync(path.join(DATA_DIR, 'packaging-db.json'), 'utf8');
    check('no plain-text password in data file',
      raw.indexOf('secret-a1') === -1 && raw.indexOf('secret-b1') === -1 && raw.indexOf('owner-pass1') === -1);
    check('passwords stored as scrypt hashes', raw.indexOf('scrypt$') !== -1);
    check('raw session tokens not stored', raw.indexOf(tokA) === -1 && raw.indexOf(tokOwner) === -1);
  } finally {
    child.kill('SIGKILL');
    try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`\nTOTAL: ${passed}/${passed + failed} passed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
