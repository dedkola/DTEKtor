import { chromium } from 'playwright'
import { writeFile, rename, rm } from 'node:fs/promises'

// A supervisor may close the result pipe during shutdown.
process.stdout.on('error', error => {
  if (error.code === 'EPIPE') process.exit(0)
  throw error
})

const URL = 'https://www.dtek-kem.com.ua/ua/shutdowns'
// DTEK's WAF throttles repeated page loads from one IP, so all addresses are
// checked in a single page load: the first one after loading, the rest by
// re-selecting the address in the same page. The worker passes them as
// ADDRESSES; STREET/HOUSE/SHOT remain for checking one address by hand.
const ADDRESSES = process.env.ADDRESSES
  ? JSON.parse(process.env.ADDRESSES)
  : [{ street: process.env.STREET || 'Березняківська', building: process.env.HOUSE || '12', shot: process.env.SHOT ?? './data/shots/shot.png' }]
if (!Array.isArray(ADDRESSES) || !ADDRESSES.length ||
  ADDRESSES.some(a => typeof a?.street !== 'string' || typeof a?.building !== 'string' || typeof a?.shot !== 'string')) {
  throw new Error('ADDRESSES must be a nonempty JSON array of {street, building, shot}')
}
// Budget per address; the first address also pays for the page load.
const DEADLINE_MS = Number(process.env.DEADLINE_MS || 45000)
const log = (...a) => console.error(...a)

// DTEK uses MicroModal close buttons, including the initial attention notice.
// Escape alone does not reliably close these, and more can open after selection.
const POPUP_CLOSE = 'button[aria-label="Close modal"]:visible, button.modal__close:visible'
const POPUP_OPEN = '.modal__overlay:visible, [role="dialog"]:visible'
async function dismissPopups(page) {
  for (let attempt = 0; attempt < 12; attempt++) {
    // Resolve without an actionability wait, which would trigger the handler
    // and remove the very control that an outer locator was waiting for.
    const controls = await page.$$(POPUP_CLOSE)
    if (controls.length) {
      try {
        const control = controls.at(-1)
        await control.click({ force: true, timeout: 1500 })
        await control.waitForElementState('hidden', { timeout: 1500 })
      } finally {
        await Promise.all(controls.map(control => control.dispose()))
      }
      continue
    }
    if (!(await page.locator(POPUP_OPEN).count())) return
    await page.keyboard.press('Escape')
    await page.waitForTimeout(100)
  }
  throw new Error('DTEK popup remained open; screenshot not replaced')
}

// The inline yellow "attention" card (#showCurOutage) sits between the address
// fields and the outage graph, so cropping cannot skip it. Hide it for the
// capture only, then restore it so the schedule/date extraction still reads it.
const NOTICE_SELECTOR = '#showCurOutage'
async function setNoticeHidden(page, hidden) {
  await page.evaluate(([selector, hide]) => {
    const el = document.querySelector(selector)
    if (!el) return
    if (hide) {
      el.style.setProperty('display', 'none', 'important')
    } else {
      el.style.removeProperty('display')
    }
  }, [NOTICE_SELECTOR, hidden])
}

const stateOf = (cls) => {
  const c = String(cls)
  if (c.includes('non-scheduled')) return 'on'
  if (c.includes('second-half')) return 'off-2nd30'
  if (c.includes('first-half')) return 'off-1st30'
  if (c.includes('scheduled')) return 'off'
  return 'unknown'
}

function windows(cells, hours) {
  const out = []
  let cur = null
  const minute = (h) => parseInt(h.slice(0, 2), 10) * 60
  cells.forEach((c, idx) => {
    const h = hours[idx] || ''
    if (c === 'on' || !h) {
      if (cur) out.push(cur)
      cur = null
      return
    }
    const start = minute(h)
    const a = c === 'off-2nd30' ? start + 30 : start
    const b = c === 'off-1st30' ? start + 30 : start + 60
    if (cur && cur.end === a) cur.end = b
    else {
      if (cur) out.push(cur)
      cur = { start: a, end: b }
    }
  })
  if (cur) out.push(cur)
  const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  return out.map((w) => `${fmt(w.start)}-${fmt(w.end)}`)
}

// Kyiv wall-clock minutes now, and a filter that drops outage windows which have already ENDED.
const kyivNowMinutes = () => {
  const s = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Kyiv',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date())
  const [h, m] = s.split(':').map(Number)
  return h * 60 + m
}
const upcomingOnly = (list) => {
  const now = kyivNowMinutes()
  return (list || []).filter((w) => {
    const end = String(w).split('-')[1] || ''
    const [h, m] = end.split(':').map(Number)
    if (Number.isNaN(h)) return true
    return h * 60 + (m || 0) > now
  })
}


// Activate a field even when a WAF/consent overlay intercepts pointer events.
const activate = async (loc) => {
  await loc.click({ timeout: 4000 }).catch(() => {})
  await loc.focus().catch(() => {})
}


// Pick the first autocomplete suggestion even when an overlay intercepts clicks.
const pickFirst = async (page) => {
  const item = page.locator('.autocomplete-items > *').first()
  await item.waitFor({ timeout: 9000 })
  try {
    await item.click({ timeout: 3000 })
  } catch {
    await page.keyboard.press('ArrowDown').catch(() => {})
    await page.keyboard.press('Enter').catch(() => {})
  }
}

const STREET_PLACEHOLDER = /Почніть вводити/i
const HOUSE_PLACEHOLDER = /Номер будинку|Почніть вводити номер/i
// Graphs rendered for an earlier address carry this marker, so a later
// address can never wait for, capture or extract one of them.
const STALE = 'data-dtektor-stale'
const FRESH_TABLE = `table:not([${STALE}])`

// Functions run in the page cannot see this module's constants: pass the
// house placeholder pattern to them as plain data.
const housePattern = { source: HOUSE_PLACEHOLDER.source, flags: HOUSE_PLACEHOLDER.flags }

async function captureGraph(page, shot) {
  // Keep the selected address, outage notice, graph and legend. Crop away the
  // site navigation, breadcrumbs and page title above the address fields.
  try {
    const grid = page.locator(FRESH_TABLE).first()
    await dismissPopups(page)
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(300)
    let image
    for (let attempt = 0; attempt < 3; attempt++) {
      await dismissPopups(page)
      // Re-hide on every attempt: DTEK re-renders the notice after the graph loads.
      await setNoticeHidden(page, true)
      const box = await grid.boundingBox()
      const addressBox = await page.locator('#discon_form .discon-inputs').boundingBox()
      if (!box || !addressBox) throw new Error('Screenshot crop bounds not found; screenshot not replaced')
      const vw = page.viewportSize()?.width ?? 1366
      const top = Math.max(0, Math.floor(addressBox.y) - 8)
      const bottom = Math.ceil(box.y + box.height + 60)
      const options = { clip: { x: 0, y: top, width: vw, height: Math.min(bottom - top, 1400) } }
      const candidate = await page.screenshot({ ...options, animations: 'disabled' })
      // Catch popups that opened while the screenshot was being rendered.
      if (!(await page.locator(POPUP_OPEN).count()) && !(await page.locator(POPUP_CLOSE).count())) {
        image = candidate
        break
      }
    }
    if (!image) throw new Error('DTEK popup interrupted capture; screenshot not replaced')
    const temporary = `${shot}.${process.pid}.tmp`
    try {
      await writeFile(temporary, image)
      await rename(temporary, shot)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
    log('shot saved')
  } catch (e) {
    log('screenshot failed:', String(e).slice(0, 120))
  } finally {
    // Restore the notice so the extraction below can still read its text.
    await setNoticeHidden(page, false).catch(() => {})
  }
}

async function checkAddress(page, address, { deadline, reset }) {
  const left = () => deadline - Date.now()
  const checkpoint = () => {
    if (left() < 2500) throw new Error('deadline')
  }
  const street = page.getByPlaceholder(STREET_PLACEHOLDER).first()
  const house = page.getByPlaceholder(HOUSE_PLACEHOLDER).first()

  await dismissPopups(page)
  if (reset) {
    // Clearing the street makes DTEK empty and disable the house field and
    // drop the previous graph. Mark the old tables anyway, then insist on the
    // reset, so the previous address's schedule cannot be read as this one's.
    await page.evaluate((stale) => {
      document.querySelectorAll('table').forEach((table) => table.setAttribute(stale, ''))
    }, STALE)
    await activate(street)
    await street.press('ControlOrMeta+A')
    await street.press('Backspace')
    await page
      .waitForFunction(
        ({ source, flags, fresh }) => {
          const field = [...document.querySelectorAll('input')].find((input) => new RegExp(source, flags).test(input.placeholder || ''))
          return field && field.disabled && !field.value && !document.querySelector(fresh)
        },
        { ...housePattern, fresh: FRESH_TABLE },
        { timeout: Math.min(5000, left()) },
      )
      .catch(() => {
        throw new Error('DTEK address form did not reset for the next address')
      })
    checkpoint()
  }

  await activate(street)
  await street.pressSequentially(address.street, { delay: 25 })
  await pickFirst(page)
  checkpoint()

  // Picking the street posts DTEK's house lookup (/ua/ajax getHomeNum); the
  // house field enables only when it answers. A throttled lookup never does.
  await page
    .waitForFunction(
      ({ source, flags }) => {
        const field = [...document.querySelectorAll('input')].find((input) => new RegExp(source, flags).test(input.placeholder || ''))
        return field && !field.disabled
      },
      housePattern,
      { timeout: Math.min(9000, left()) },
    )
    .catch(() => {
      throw new Error('house field stayed disabled: DTEK address lookup did not answer')
    })
  checkpoint()

  await activate(house)
  await house.pressSequentially(address.building, { delay: 60 })
  await pickFirst(page)
  checkpoint()

  // The first suggestion can differ from the request (e.g. "34/А" for "34").
  const selectedStreet = await street.inputValue()
  const selectedHouse = (await house.inputValue()).trim()
  if (!selectedStreet.toLowerCase().includes(address.street.toLowerCase()) || selectedHouse !== address.building) {
    throw new Error(`DTEK selected "${selectedStreet} ${selectedHouse}" instead of "${address.street} ${address.building}"`)
  }

  await page.waitForSelector(FRESH_TABLE, { timeout: Math.min(9000, left()) })
  await page.waitForTimeout(600)
  await captureGraph(page, address.shot)

  const data = await page.evaluate((fresh) => {
    const cls = (td) => String(td.className).replace('cell-', '')
    const body = (document.body.innerText || '').replace(/\s+/g, ' ')
    const dates = [...body.matchAll(/(на сьогодні|на завтра)\s*(\d{2}\.\d{2}\.\d{2})/g)].map((x) => ({ which: x[1], date: x[2] }))
    const tables = [...document.querySelectorAll(fresh)].map((t) => ({
      hours: [...t.rows[0].cells].slice(1).map((c) => (c.innerText || '').replace(/\s+/g, '').trim()),
      classes: [...t.rows[1].cells].slice(1).map(cls),
    }))
    const upd = (body.match(/Дата оновлення інформації[^0-9]{0,6}([\d.: ]{6,20})/) || [])[1] || null
    const graphUpd = (body.match(/на графіку:?\s*([\d.]+ [\d:]+)/) || [])[1] || null
    return { dates, upd: upd && upd.trim(), graphUpd, tables }
  }, FRESH_TABLE)

  if (!data.tables.length || data.tables.some(t => t.hours.length !== 24 || t.classes.length !== 24 || t.classes.some(c => stateOf(c) === 'unknown'))) throw new Error('Incomplete or unrecognized DTEK schedule')
  const todayT = data.tables[0] || { hours: [], classes: [] }
  const tomorrowT = data.tables[1] || { hours: [], classes: [] }
  const result = {
    ok: true,
    address: `${address.street} ${address.building}`,
    checkedAt: new Date().toISOString(),
    updated: data.upd,
    graphUpdated: data.graphUpd,
    dayLabels: data.dates,
    today: { available: true, offWindows: windows(todayT.classes.map(stateOf), todayT.hours), classes: todayT.classes },
    tomorrow: { available: !!data.tables[1], offWindows: windows(tomorrowT.classes.map(stateOf), tomorrowT.hours), classes: tomorrowT.classes },
  }
  result.today.upcoming = upcomingOnly(result.today.offWindows)
  // Tomorrow is entirely in the future — never filter it by today's clock.
  result.tomorrow.upcoming = result.tomorrow.offWindows
  return result
}

const started = Date.now()
const browser = await chromium.launch({ headless: true })
const watchdog = setTimeout(() => browser.close().catch(() => {}), DEADLINE_MS * ADDRESSES.length)
const results = ADDRESSES.map(a => ({ ok: false, address: `${a.street} ${a.building}`, error: 'not checked' }))
try {
  const ctx = await browser.newContext({
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 1000 },
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(8000)
  page.on('dialog', dialog => dialog.dismiss().catch(() => {}))
  page.on('popup', popup => popup.close().catch(() => {}))
  await page.addLocatorHandler(page.locator(POPUP_CLOSE).first(), () =>
    dismissPopups(page).catch(error => log('popup dismissal failed:', String(error).slice(0, 160))),
  )
  // DTEK's address lookups go to /ua/ajax. Log each one so a throttled lookup
  // (connection closed by the WAF) can be told apart from one never sent.
  const ajaxMethod = request => (/(?:^|&)method=(\w+)/.exec(request.postData() || '') || [])[1] || '?'
  const ajaxSent = new Map()
  page.on('request', request => {
    if (!request.url().includes('/ua/ajax')) return
    ajaxSent.set(request, Date.now())
    log(`ajax ${ajaxMethod(request)}: sent`)
  })
  page.on('requestfinished', async request => {
    if (!ajaxSent.has(request)) return
    const response = await request.response().catch(() => null)
    log(`ajax ${ajaxMethod(request)}: HTTP ${response?.status() ?? '?'} in ${Date.now() - ajaxSent.get(request)} ms`)
  })
  page.on('requestfailed', request => {
    if (!ajaxSent.has(request)) return
    log(`ajax ${ajaxMethod(request)}: failed after ${Date.now() - ajaxSent.get(request)} ms: ${request.failure()?.errorText}`)
  })

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 20000 })
  await page.waitForTimeout(400)
  await dismissPopups(page)
  // No reload on failure: another page load only extends DTEK's WAF throttling.
  // The worker tries again in its next cycle.
  await page
    .getByPlaceholder(STREET_PLACEHOLDER)
    .first()
    .waitFor({ state: 'visible', timeout: 15000 })
    .catch(() => {
      throw new Error('street field not found')
    })

  for (const [index, address] of ADDRESSES.entries()) {
    const addressStarted = Date.now()
    try {
      results[index] = await checkAddress(page, address, {
        deadline: index === 0 ? started + DEADLINE_MS : addressStarted + DEADLINE_MS,
        reset: index > 0,
      })
      log(`${results[index].address}: ok in ${Date.now() - addressStarted} ms`)
    } catch (e) {
      results[index] = { ...results[index], error: String(e).slice(0, 200), ms: Date.now() - addressStarted }
      log(`${results[index].address}: FAILED in ${Date.now() - addressStarted} ms:`, String(e).slice(0, 160))
    }
  }
} catch (e) {
  // The page itself did not become usable, so no address was checked.
  for (const result of results) Object.assign(result, { error: String(e).slice(0, 200), ms: Date.now() - started })
  log('FAILED in', Date.now() - started, 'ms:', String(e).slice(0, 160))
} finally {
  clearTimeout(watchdog)
  await browser.close().catch(() => {})
}
process.stdout.write(JSON.stringify(results))
