'use strict';

// eusolo.ckpool.org left the list in 1.5.0 (it leads to CKPool's French
// server now): a ticked one is unticked, its numbers kept, and frsolo ticked
// in its place - by four processes opening at once, and not during a run.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-euck-'));
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

async function openFour(file) {
  const opener = `process.env.SQLITE_PATH=${JSON.stringify(file)};process.env.DATA_DIR=${JSON.stringify(tmpDir)};process.env.LOG_LEVEL='error';require(${JSON.stringify(path.join(__dirname, '../src/lib/db'))}).open();`;
  const codes = await Promise.all([0, 1, 2, 3].map(() => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', opener], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('exit', (code) => resolve([code, err]));
  })));
  for (const [code, err] of codes) assert.equal(code, 0, err);
}

// A database as 1.4.0 left it, with these rows.
async function withPools(name, sql) {
  const file = path.join(tmpDir, `${name}.db`);
  await openFour(file);
  const db = new Database(file);
  db.exec(sql);
  db.close();
  await openFour(file);
  const out = new Database(file);
  const rows = out.prepare('SELECT label, host, enabled, chosen FROM stratum_pool ORDER BY id').all();
  out.close();
  return rows;
}

const eu = (enabled) => `INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('EU CKPool', 'eusolo.ckpool.org', 3333, ${enabled}, 1, 1);`;

test('a ticked eusolo is unticked and frsolo ticked in its place', async () => {
  assert.deepEqual(await withPools('ticked', eu(1)), [
    { label: 'EU CKPool', host: 'eusolo.ckpool.org', enabled: 0, chosen: 0 },
    { label: 'CKPool Solo France', host: 'frsolo.ckpool.org', enabled: 1, chosen: 1 },
  ]);
});

test('a paused eusolo gives a paused frsolo; one already there is not doubled', async () => {
  const rows = await withPools('paused', eu(0) + `INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at, chosen) VALUES ('CKPool Solo France', 'frsolo.ckpool.org', 3333, 0, 1, 2, 0);`);
  assert.deepEqual(rows, [
    { label: 'EU CKPool', host: 'eusolo.ckpool.org', enabled: 0, chosen: 0 },
    { label: 'CKPool Solo France', host: 'frsolo.ckpool.org', enabled: 0, chosen: 1 },
  ]);
});

test('an unticked eusolo, or one in a running pools test, stays as it is', async () => {
  assert.deepEqual(await withPools('unticked', `INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at, chosen) VALUES ('EU CKPool', 'eusolo.ckpool.org', 3333, 0, 1, 1, 0);`),
    [{ label: 'EU CKPool', host: 'eusolo.ckpool.org', enabled: 0, chosen: 0 }]);
  assert.deepEqual(await withPools('running', eu(1) + `INSERT INTO meta (key, value) VALUES ('stratum_auto', '{"state":"running"}');`),
    [{ label: 'EU CKPool', host: 'eusolo.ckpool.org', enabled: 1, chosen: 1 }]);
});

test('once the test is done, the next open moves it', async () => {
  const rows = await withPools('done', eu(1) + `INSERT INTO meta (key, value) VALUES ('stratum_auto', '{"state":"done"}');`);
  assert.deepEqual(rows.map((r) => [r.host, r.chosen]), [['eusolo.ckpool.org', 0], ['frsolo.ckpool.org', 1]]);
});

test('DownUnderPool moves from port 3333 to 3336, paused if it was; one added by hand on 3336 is not doubled', async () => {
  const at = async (name, sql) => {
    const file = path.join(tmpDir, `${name}.db`);
    await withPools(name, sql);
    const db = new Database(file);
    const rows = db.prepare('SELECT label, port, enabled, chosen FROM stratum_pool ORDER BY id').all();
    db.close();
    return rows;
  };
  const old = (enabled) => `INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('DownUnderPool', 'mine.downunderpool.xyz', 3333, ${enabled}, 1, 1);`;
  assert.deepEqual(await at('dup', old(1)), [
    { label: 'DownUnderPool', port: 3333, enabled: 0, chosen: 0 },
    { label: 'DownUnderPool', port: 3336, enabled: 1, chosen: 1 },
  ]);
  assert.deepEqual((await at('dup-paused', old(0))).map((r) => [r.port, r.enabled, r.chosen]), [[3333, 0, 0], [3336, 0, 1]]);
  assert.deepEqual((await at('dup-hand', old(1) + `INSERT INTO stratum_pool (label, host, port, enabled, is_default, created_at) VALUES ('Mine', 'mine.downunderpool.xyz', 3336, 1, 0, 2);`)).map((r) => [r.port, r.enabled, r.chosen]), [[3333, 0, 0], [3336, 1, 1]]);
});
