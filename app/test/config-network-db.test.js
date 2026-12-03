'use strict';

// peerlab.db stays with the network it was used on; another network gets a
// file of its own (R-0312-02 0C). Each case in a fresh process, as config
// works the path out once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-net-'));
function openAs(network) {
  const res = spawnSync(process.execPath, ['-e', `
    const db = require(${JSON.stringify(path.join(__dirname, '../src/lib/db'))});
    const config = require(${JSON.stringify(path.join(__dirname, '../src/lib/config'))});
    db.open();
    console.log(require('path').basename(config.sqlitePath));`], {
    env: { ...process.env, SQLITE_PATH: '', DATA_DIR: dataDir, BITCOIN_NETWORK: network, APP_BITCOIN_NETWORK: '', LOG_LEVEL: 'error' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return res.stdout.trim().split('\n').pop();
}

test('peerlab.db stays with its network; a switch gets its own file, and back finds the old one', () => {
  assert.equal(openAs('mainnet'), 'peerlab.db');
  assert.equal(openAs('mainnet'), 'peerlab.db');
  assert.equal(openAs('testnet4'), 'peerlab-testnet4.db');
  assert.equal(openAs('mainnet'), 'peerlab.db');
});

test('a node that always ran testnet keeps its peerlab.db', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-net-'));
  // From before the note: the file exists without it.
  const Database = require('better-sqlite3');
  fs.mkdirSync(path.join(dir, 'sqlite'));
  const h = new Database(path.join(dir, 'sqlite', 'peerlab.db'));
  h.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
  h.close();
  const res = spawnSync(process.execPath, ['-e', `
    const config = require(${JSON.stringify(path.join(__dirname, '../src/lib/config'))});
    console.log(require('path').basename(config.sqlitePath));`], {
    env: { ...process.env, SQLITE_PATH: '', DATA_DIR: dir, BITCOIN_NETWORK: 'testnet4', APP_BITCOIN_NETWORK: '' }, encoding: 'utf8',
  });
  assert.equal(res.stdout.trim(), 'peerlab.db');
});
