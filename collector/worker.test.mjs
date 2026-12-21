import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { collectCycle, deliver, mergeStatuses, pickNextAddress, recordPageLoad, waitForPageLoadGap } from './worker.mjs';

const address = { street: 'Test', building: '1', slug: 'test' };
const second = { street: 'Second', building: '2', slug: 'second' };
const result = { ok: true, today: { offWindows: [] }, tomorrow: { offWindows: [] } };

test('failed or incomplete scrape is never sent to ingest', async () => {
  let sent = false;
  for (const bad of [{ ok: false }, { ok: true, today: { offWindows: [] } }]) {
    await assert.rejects(deliver(bad, address, { url: 'http://localhost', secret: 'test', fetchImpl: () => { sent = true; } }));
  }
  assert.equal(sent, false);
});
test('delivery authenticates and replaces string address with API address object', async () => {
  await deliver(result, address, { url: 'http://dtektor:3000', secret: 'test', fetchImpl: async (url, options) => {
    assert.equal(url.href, 'http://dtektor:3000/api/ingest');
    assert.equal(options.headers['x-ingest-secret'], 'test');
    assert.deepEqual(JSON.parse(options.body).address, { street: 'Test', building: '1' });
    return { ok: true, json: async () => ({ ok: true }) };
  } });
});
test('one DTEK check covers every address in a cycle', async () => {
  const checks = [];
  const sent = [];
  const statuses = await collectCycle({ addresses: [address, second], pause: async () => {},
    check: async addresses => { checks.push(addresses.map(a => a.slug)); return addresses.map(() => result); },
    send: async (_, a) => { sent.push(a.slug); },
  });
  assert.deepEqual(checks, [['test', 'second']]);
  assert.deepEqual(sent, ['test', 'second']);
  assert.deepEqual(statuses.map(s => [s.slug, s.ok]), [['test', true], ['second', true]]);
});
test('a failed address is reported without a second page load and others are still delivered', async () => {
  let checks = 0;
  const sent = [];
  const statuses = await collectCycle({ addresses: [address, second], pause: async () => {},
    check: async () => { checks++; return [{ ok: false, error: 'throttled' }, result]; },
    send: async (_, a) => { sent.push(a.slug); },
  });
  assert.equal(checks, 1);
  assert.deepEqual(sent, ['second']);
  assert.deepEqual(statuses.map(s => s.ok), [false, true]);
});
test('a failed browser session marks every address failed and sends nothing', async () => {
  let sent = false;
  const statuses = await collectCycle({ addresses: [address, second], pause: async () => {},
    check: async () => { throw new Error('Collector process failed or timed out'); },
    send: async () => { sent = true; },
  });
  assert.equal(sent, false);
  assert.deepEqual(statuses.map(s => s.ok), [false, false]);
});
test('delivery retries with backoff without checking DTEK again', async () => {
  let checks = 0;
  const pauses = [];
  const attempts = { test: 0, second: 0 };
  const statuses = await collectCycle({ addresses: [address, second], pause: async ms => { pauses.push(ms); },
    check: async addresses => { checks++; return addresses.map(() => result); },
    send: async (_, a) => { attempts[a.slug]++; if (a.slug === 'test' || attempts.second === 1) throw new Error('offline'); },
  });
  assert.equal(checks, 1);
  assert.deepEqual(attempts, { test: 3, second: 2 });
  assert.deepEqual(pauses, [2000, 4000, 2000]);
  assert.deepEqual(statuses.map(s => s.ok), [false, true]);
});
test('page loads keep the minimum gap across restarts', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dtektor-worker-'));
  const file = path.join(dir, 'last-page-load.json');
  try {
    const waits = [];
    const wait = async ms => { waits.push(ms); };
    const now = () => Date.parse('2026-12-20T10:05:00Z');

    // No record: first start, or an older collector that may have been stopped mid-cycle.
    assert.equal(await waitForPageLoadGap(file, 240000, { now, wait }), 240000, 'no record waits one full gap');
    await recordPageLoad(file, new Date('2026-12-20T10:04:00Z'));
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { at: '2026-12-20T10:04:00.000Z' });
    assert.equal(await waitForPageLoadGap(file, 240000, { now, wait }), 180000);
    await recordPageLoad(file, new Date('2026-12-20T10:00:00Z'));
    assert.equal(await waitForPageLoadGap(file, 240000, { now, wait }), 0, 'an old load does not delay');
    await recordPageLoad(file, new Date('2026-12-21T10:00:00Z'));
    assert.equal(await waitForPageLoadGap(file, 240000, { now, wait }), 240000, 'a future timestamp waits one gap at most');
    await writeFile(file, 'not json');
    assert.equal(await waitForPageLoadGap(file, 240000, { now, wait }), 240000, 'an unreadable record waits one full gap');
    assert.equal(await waitForPageLoadGap(file, 0, { now, wait }), 0, 'a zero gap never waits');
    assert.deepEqual(waits, [240000, 180000, 240000, 240000]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('each cycle picks the address whose last attempt is oldest', () => {
  const third = { street: 'Third', building: '3', slug: 'third' };
  const addresses = [address, second, third];
  const status = entries => ({ completedAt: '2026-12-20T10:00:00Z', addresses: entries });

  assert.equal(pickNextAddress(addresses, null), address, 'no status: config order');
  assert.equal(pickNextAddress(addresses, status([
    { slug: 'test', ok: true, attemptedAt: '2026-12-20T10:00:00Z' },
    { slug: 'second', ok: true, attemptedAt: '2026-12-20T09:55:00Z' },
    { slug: 'third', ok: true, attemptedAt: '2026-12-20T09:50:00Z' },
  ])), third);
  assert.equal(pickNextAddress(addresses, status([
    { slug: 'test', ok: true, attemptedAt: '2026-12-20T09:50:00Z' },
    { slug: 'second', ok: true, attemptedAt: '2026-12-20T09:55:00Z' },
  ])), third, 'a newly configured address counts as never attempted');
  assert.equal(pickNextAddress(addresses, status([
    { slug: 'test', ok: false, attemptedAt: '2026-12-20T10:00:00Z' },
    { slug: 'second', ok: true, attemptedAt: '2026-12-20T09:55:00Z' },
    { slug: 'third', ok: true, attemptedAt: '2026-12-20T09:57:00Z' },
  ])), second, 'a failed address waits for its turn and cannot starve the others');
  // status.json from the collector before rotation: entries without attemptedAt.
  assert.equal(pickNextAddress([address, second], status([
    { slug: 'test', ok: true, checkedAt: '2026-12-20T09:59:00Z' },
    { slug: 'second', ok: false, checkedAt: '2026-12-20T10:00:00Z' },
  ])), second, 'on a tie a failed address goes first');
});
test('status keeps the unchecked addresses as they were', () => {
  const third = { street: 'Third', building: '3', slug: 'third' };
  const previous = { completedAt: '2026-12-20T10:00:00Z', addresses: [
    { slug: 'test', ok: true, attemptedAt: '2026-12-20T09:55:00Z' },
    { slug: 'second', ok: false, attemptedAt: '2026-12-20T10:00:00Z' },
    { slug: 'removed', ok: true, attemptedAt: '2026-12-20T10:00:00Z' },
  ] };
  const checked = [{ slug: 'test', ok: false, attemptedAt: '2026-12-20T10:05:00Z' }];
  assert.deepEqual(mergeStatuses([address, second, third], previous, checked), [
    { slug: 'test', ok: false, attemptedAt: '2026-12-20T10:05:00Z' },
    { slug: 'second', ok: false, attemptedAt: '2026-12-20T10:00:00Z' },
  ]);
  assert.deepEqual(mergeStatuses([address, second], null, checked), checked);
});
