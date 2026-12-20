# DTEK collector

The packaged worker runs independently of Next.js, reads the same
`config/addresses.json` as the dashboard, checks one address per cycle in turn
and submits successful schedules to `/api/ingest`. Docker Compose includes Chromium,
scheduling and shared persistent screenshot storage. See the root README for
setup, configuration, backup and migration instructions.

## Run without Docker

From the repository root, `npm run dev` starts the dashboard and this collector
together, installs missing collector dependencies/Chromium, loads the same
Next.js development environment files for both processes and stops both on Ctrl+C.

For a standalone worker after setup, use Node.js 20 or newer:

```sh
node --env-file=.env.local collector/worker.mjs
# Or one cycle (the next address in turn):
node --env-file=.env.local collector/worker.mjs --once
```

The worker defaults to `http://127.0.0.1:3000`, `./data/shots`, a 45-second check
deadline and a five-minute pause after each completed cycle. It publishes cycle
status for the UI.

DTEK's WAF cuts connections when the page is loaded again from the same IP
within a few minutes. Selecting a second address in an already loaded page is
throttled as well. So each cycle loads the page once for one address: the one
whose last attempt in `status.json` is oldest. With two addresses each one
refreshes about every 11 minutes. A failed check is not retried by reloading;
the address waits for its next turn, so one failing address cannot block the
others. Delivery to `/api/ingest` retries up to three times without touching
DTEK. `last-page-load.json` in the screenshot directory records the last page
load, so restarts and redeploys still keep `MIN_PAGE_LOAD_GAP_SECONDS` (default
240) between loads. Without that file the worker waits one full gap first.
Avoid scraping DTEK from another machine behind the same public IP while the
worker runs.

## Low-level scraper

`check.mjs` performs one browser check for a list of addresses and prints only
a JSON array of schedules, one per address in the same order, to stdout;
diagnostics go to stderr, including every DTEK `/ua/ajax` request and its
outcome. The worker supplies `ADDRESSES` (a JSON array of
`{street, building, shot}`, one address per cycle) and `DEADLINE_MS`. Before each further address the
scraper clears the form and requires DTEK to reset it, and it rejects a
selection that does not match the requested street and building. To check one
address directly:

```sh
STREET='Березняківська' HOUSE='12' SHOT=/tmp/dtek-graph.png node collector/check.mjs
```

The scraper dismisses DTEK modals during interactions and before capturing the
graph. It checks for another popup after capture and retries when necessary.
Successful screenshots replace the old file atomically. Failed capture leaves
the previous PNG intact. Incomplete or unrecognized schedule tables are rejected.

## Existing server

The systemd deployment at `192.168.0.120` remains independent of this repository
update. Its old wrapper lives at `/home/ded/projects/shutdown/run-check.sh`.
Follow the root README migration steps before switching that server to Compose;
keep only one collector active during migration.
