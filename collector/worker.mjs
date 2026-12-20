import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAddresses } from '../config/addresses.mjs';

const script = fileURLToPath(new URL('./check.mjs', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** One browser session and one DTEK page load for all addresses; resolves one result per address. */
export function checkAddresses(addresses, shotsDir, deadlineMs) {
  return new Promise((resolve, reject) => {
    const input = addresses.map(address => ({
      street: address.street, building: address.building, shot: path.join(shotsDir, `${address.slug}.png`),
    }));
    const child = spawn(process.execPath, [script], {
      env: { ...process.env, ADDRESSES: JSON.stringify(input), DEADLINE_MS: String(deadlineMs) },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), deadlineMs * addresses.length + 5000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      try {
        if (code !== 0) throw new Error('Collector process failed or timed out');
        const results = JSON.parse(stdout);
        if (!Array.isArray(results) || results.length !== addresses.length) throw new Error('Collector returned no result for some addresses');
        resolve(results);
      } catch (error) { reject(error); }
    });
  });
}

export async function deliver(result, address, { url, secret, fetchImpl = fetch }) {
  if (result.ok !== true || !Array.isArray(result.today?.offWindows) || !Array.isArray(result.tomorrow?.offWindows)) {
    throw new Error('Incomplete or failed schedule; not submitted');
  }
  const response = await fetchImpl(new URL('/api/ingest', url), {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-ingest-secret': secret },
    body: JSON.stringify({ ...result, address: { street: address.street, building: address.building } }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok || (await response.json()).ok !== true) throw new Error('Schedule delivery failed');
}

/**
 * One DTEK check for the given addresses (the worker passes one per cycle),
 * then delivery of each successful schedule. A failed check is not retried
 * here: another page load right away would only be throttled too.
 * Delivery to the dashboard does not touch DTEK and retries with a short backoff.
 */
export async function collectCycle({ addresses, shotsDir, deadlineMs, url, secret,
  check = checkAddresses, send = deliver, deliveryAttempts = 3, pause = sleep }) {
  let results;
  try {
    results = await check(addresses, shotsDir, deadlineMs);
  } catch (error) {
    console.error(`DTEK check failed for all addresses: ${error.message}`);
    results = addresses.map(() => null);
  }
  const statuses = [];
  for (const [index, address] of addresses.entries()) {
    const result = results[index];
    let ok = false;
    if (result?.ok === true) {
      for (let attempt = 0; attempt < deliveryAttempts && !ok; attempt++) {
        try {
          await send(result, address, { url, secret });
          ok = true;
        } catch {
          if (attempt + 1 < deliveryAttempts) await pause(2000 * 2 ** attempt);
        }
      }
    }
    statuses.push({ slug: address.slug, ok, attemptedAt: new Date().toISOString() });
    const outcome = ok ? 'collected' : result?.ok === true ? 'delivery failed' : 'check failed';
    console.log(`${new Date().toISOString()} ${address.slug}: ${outcome}`);
  }
  return statuses;
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

function statusEntries(status) {
  return Array.isArray(status?.addresses) ? status.addresses : [];
}

/**
 * DTEK throttles a second page load within minutes, so each cycle checks one
 * address: the one whose last attempt is oldest. An address never attempted
 * counts as oldest. Ties go to a failed or never-checked address, then to
 * config order. A failure never jumps the queue: an address that always fails
 * must not starve the others.
 */
export function pickNextAddress(addresses, previousStatus) {
  const entries = statusEntries(previousStatus);
  const rank = address => {
    const entry = entries.find(item => item?.slug === address.slug);
    const attemptedAt = Date.parse(entry?.attemptedAt);
    return { attemptedAt: Number.isFinite(attemptedAt) ? attemptedAt : -Infinity, failed: entry?.ok !== true };
  };
  let picked = addresses[0];
  let pickedRank = rank(picked);
  for (const address of addresses.slice(1)) {
    const candidate = rank(address);
    const older = candidate.attemptedAt < pickedRank.attemptedAt;
    const tiedButFailed = candidate.attemptedAt === pickedRank.attemptedAt && candidate.failed && !pickedRank.failed;
    if (older || tiedButFailed) {
      picked = address;
      pickedRank = candidate;
    }
  }
  return picked;
}

/**
 * Status for every configured address: this cycle's result where there is one,
 * otherwise the previous entry unchanged. Addresses no longer configured are dropped.
 */
export function mergeStatuses(addresses, previousStatus, cycleStatuses) {
  const previous = statusEntries(previousStatus);
  return addresses.flatMap(address => {
    const entry = cycleStatuses.find(item => item.slug === address.slug) ?? previous.find(item => item?.slug === address.slug);
    return entry ? [entry] : [];
  });
}

/**
 * Waits until at least `gapMs` has passed since the last recorded DTEK page
 * load, so restarts and redeploys cannot load the page back to back.
 * Without a readable record (first start, or a collector version that did
 * not write one and may have been stopped mid-cycle) it waits one full gap.
 * Returns how long it waited.
 */
export async function waitForPageLoadGap(file, gapMs, { now = Date.now, wait = sleep } = {}) {
  const last = Date.parse((await readJson(file))?.at);
  // A timestamp from the future (clock change) never blocks longer than one gap.
  const remaining = Number.isFinite(last) ? Math.min(gapMs, last + gapMs - now()) : gapMs;
  if (remaining <= 0) return 0;
  console.log(`${new Date(now()).toISOString()} waiting ${Math.ceil(remaining / 1000)} s since the last DTEK page load`);
  await wait(remaining);
  return remaining;
}

export async function recordPageLoad(file, at = new Date()) {
  const temporary = `${file}.tmp`;
  await writeFile(temporary, JSON.stringify({ at: at.toISOString() }));
  await rename(temporary, file);
}

async function main() {
  const addresses = readAddresses();
  const shotsDir = process.env.SHOTS_DIR || path.resolve('data/shots');
  const url = process.env.DTEKTOR_URL || 'http://127.0.0.1:3000';
  const secret = process.env.INGEST_SECRET || '';
  const intervalMs = Number(process.env.COLLECT_INTERVAL_SECONDS || 300) * 1000;
  const deadlineMs = Number(process.env.DEADLINE_MS || 45000);
  const loadGapMs = Number(process.env.MIN_PAGE_LOAD_GAP_SECONDS || 240) * 1000;
  if (!Number.isFinite(intervalMs) || intervalMs < 10000 || !Number.isFinite(deadlineMs) || deadlineMs < 5000 ||
    !Number.isFinite(loadGapMs) || loadGapMs < 0) throw new Error('Invalid collection interval, deadline or page load gap');
  await mkdir(shotsDir, { recursive: true });
  const loadFile = path.join(shotsDir, 'last-page-load.json');
  const statusFile = path.join(shotsDir, 'status.json');
  do {
    await waitForPageLoadGap(loadFile, loadGapMs);
    const previousStatus = await readJson(statusFile);
    const address = pickNextAddress(addresses, previousStatus);
    await recordPageLoad(loadFile);
    const checked = await collectCycle({ addresses: [address], shotsDir, deadlineMs, url, secret });
    const temporary = `${statusFile}.tmp`;
    await writeFile(temporary, JSON.stringify({
      completedAt: new Date().toISOString(), intervalMs, addresses: mergeStatuses(addresses, previousStatus, checked),
    }));
    await rename(temporary, statusFile);
    if (process.argv.includes('--once')) {
      // Only the address checked now decides; others keep their earlier status.
      if (checked.some(s => !s.ok)) process.exitCode = 1;
      return;
    }
    // Await the whole cycle before sleeping: runs cannot overlap in this worker.
    await sleep(intervalMs);
  } while (true);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { console.error('Collector stopped: check configuration and storage permissions'); process.exitCode = 1; });
}
