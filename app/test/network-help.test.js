'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peerlab-network-'));
process.env.SQLITE_PATH = path.join(tmpDir, 'test.db');
process.env.DATA_DIR = tmpDir;
process.env.LOG_LEVEL = 'error';

const db = require('../src/lib/db');
const queries = require('../src/lib/queries');

test.before(() => db.open());
test.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const now = Date.UTC(2026, 11, 13, 20, 0, 0);
const race = (hash, at, fees, mid = null, minfee = 0.1) => db.instance
  .prepare(`INSERT INTO relay_race (block_hash, block_height, detected_at, template_tx, template_fees, template_fees_mid, template_minfee) VALUES (?, ?, ?, ?, ?, ?, ?)`)
  .run(hash, 900000, at, fees[0][1], JSON.stringify(fees), mid && JSON.stringify(mid), minfee);

test('no template: only the sync count, and nothing yet', () => {
  assert.deepEqual(queries.networkHelp(now), { helped: null, template: null });
});

test('a template older than a day is not used', () => {
  race('a'.repeat(64), now - 25 * 3600 * 1000, [[0.1, 7000, 9e6], [1, 500, 8e6]]);
  assert.equal(queries.networkHelp(now).template, null);
});

test('the newest template, the read five minutes on when there is one', () => {
  race('b'.repeat(64), now - 3600 * 1000, [[0.1, 7825, 9e6], [1, 696, 8e6]]);
  assert.deepEqual(queries.networkHelp(now).template, { at: now - 3600 * 1000, minfee: 0.1, tx: 7825, rates: [[0.1, 7825], [1, 696]] });
  race('c'.repeat(64), now - 600 * 1000, [[0.1, 3000, 2e6], [1, 300, 1e6]], [[0.1, 4100, 3e6], [1, 350, 2e6]]);
  const t = queries.networkHelp(now).template;
  assert.equal(t.tx, 4100);
  assert.deepEqual(t.rates, [[0.1, 4100], [1, 350]]);
});
