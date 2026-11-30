'use strict';
/*
 * Client check for public/index.html:
 *  - every inline <script> block parses (vm.Script compile = syntax only)
 *  - the server-edition pieces are present: login gate, account bar,
 *    cloud panel, and the cloud functions wired to snapshot()/restoreSnapshot()
 *  - the original studio pieces the patch relies on are still there
 * Run: node test/check-client.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('PASS', name); }
  else { failed++; console.log('FAIL', name, extra || ''); }
}

// Inline scripts: <script> without a src attribute.
const blocks = [];
const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
let m;
while ((m = re.exec(html))) blocks.push(m[1]);
check('inline script blocks found', blocks.length >= 3, blocks.length);

let syntaxOk = true, syntaxErr = '';
blocks.forEach((code, i) => {
  try { new vm.Script(code, { filename: 'inline-' + i + '.js' }); }
  catch (e) { syntaxOk = false; syntaxErr = 'block ' + i + ': ' + e.message; }
});
check('all inline scripts parse', syntaxOk, syntaxErr);

// Server-edition markers.
for (const marker of [
  'id="loginGate"', 'id="gateIdentifier"', 'id="gatePassword"', 'id="gateSubmit"',
  'id="accountBar"', 'id="cloudPanel"', 'id="cloudList"',
  'function gateSubmitForm', 'function cloudSave', 'function cloudLoad',
  'function cloudDelete', 'function cloudRefresh', 'function doLogout',
  "'/api/projects'", 'pkgStudioToken'
]) check('client marker: ' + marker, html.includes(marker));

// Original studio pieces the patch depends on / must not lose.
for (const marker of [
  'function snapshot()', 'function restoreSnapshot(', 'function saveProject()',
  'function loadProject()', 'id="inpProjName"', 'id="projMsg"', 'THREE'
]) check('studio marker kept: ' + marker, html.includes(marker));

// Cloud load must feed the studio's own restore path; cloud save its snapshot.
check('cloudSave uses snapshot()', /cloudSave[\s\S]{0,600}?snapshot\(\)/.test(html));
check('cloudLoad uses restoreSnapshot()', /cloudLoad[\s\S]{0,600}?restoreSnapshot\(/.test(html));

console.log(`\nCLIENT TOTAL: ${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
