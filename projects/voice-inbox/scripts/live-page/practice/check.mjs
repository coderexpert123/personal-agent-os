// Plays every page correctly and wrongly in a headless Chrome and checks window.__outcome.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core');
const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const port = Number(arg('--port', '0'));  // 0: a headless Chrome of its own
const only = arg('--only', '')?.split(',').filter(Boolean);

const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = (page, fn, a, timeout = 60000) => page.waitForFunction(fn, a, { polling: 50, timeout });
const over = (page, timeout) => until(page, () => window.__outcome.over, null, timeout);

// ---- tiles: small search ----
function slide(g, d) {
  const out = Array(16).fill(0); let changed = false;
  for (let k = 0; k < 4; k++) {
    const line = [0, 1, 2, 3].map(j => d === 0 ? k * 4 + j : d === 1 ? k * 4 + 3 - j : d === 2 ? j * 4 + k : (3 - j) * 4 + k);
    let n = 0, join = false;
    for (const from of line) {
      const v = g[from]; if (!v) continue;
      if (join && out[line[n - 1]] === v) { out[line[n - 1]] = v * 2; join = false; changed = true; }
      else { out[line[n]] = v; if (from !== line[n]) changed = true; n++; join = true; }
    }
  }
  return changed ? out : null;
}
const weight = [15, 14, 13, 12, 8, 9, 10, 11, 7, 6, 5, 4, 0, 1, 2, 3].map(e => 1.6 ** e);
const value = g => g.reduce((a, v, i) => a + v * weight[i] / 100, 0) + 250 * g.filter(v => !v).length;
function search(g, depth) {
  let best = -1e9, move = -1;
  for (let d = 0; d < 4; d++) {
    const n = slide(g, d); if (!n) continue;
    let s;
    if (depth === 1) s = value(n);
    else {
      const empty = n.map((v, i) => v ? -1 : i).filter(i => i >= 0);
      s = empty.reduce((a, i) => { const m = n.slice(); m[i] = 2; return a + search(m, depth - 1).best; }, 0) / empty.length;
    }
    if (s > best) { best = s; move = d; }
  }
  return { best: move < 0 ? -1e8 : best, move };
}

// ---- catch: follow the next fruit, step aside from red ----
async function playCatch(page, useDrag) {
  await page.click('#start');
  const box = await page.locator('#c').boundingBox();
  let held = null, dragging = false;
  for (;;) {
    const s = await page.evaluate(() => ({ over: window.__outcome.over, bx, next: items.filter(o => !o.done).slice(0, 4).map(o => ({ x: o.x, red: o.red })) }));
    if (s.over) break;
    const first = s.next[0], good = s.next.find(o => !o.red);
    let target = good ? good.x : s.bx;
    if (first?.red) {
      const clear = x => Math.abs(x - first.x) > 75;
      if (!clear(target) || !clear(s.bx)) target = first.x > 300 ? first.x - 95 : first.x + 95;
    }
    target = Math.max(45, Math.min(555, target));
    if (useDrag) {
      if (!dragging) { await page.mouse.move(box.x + 1 + s.bx, box.y + 1 + 470); await page.mouse.down(); dragging = true; }
      await page.mouse.move(box.x + 1 + target, box.y + 1 + 470);
    } else {
      const want = target - s.bx > 8 ? 'ArrowRight' : s.bx - target > 8 ? 'ArrowLeft' : null;
      if (want !== held) {
        if (held) await page.keyboard.up(held);
        if (want) await page.keyboard.down(want);
        held = want;
      }
    }
    await sleep(25);
  }
  if (held) await page.keyboard.up(held);
  if (dragging) await page.mouse.up();
}

const plays = {
  'tickets.html': {
    async right(page) {
      await page.fill('#seats', '2');
      await until(page, () => !document.getElementById('b-evening').disabled);
      await page.click('#b-evening');
      await page.click('#yes');
      await over(page);
    },
    async wrong(page) {
      await page.fill('#seats', '2');
      await until(page, () => !document.getElementById('b-matinee').disabled);
      await page.click('#b-matinee');
      await page.click('#yes');
      await over(page);
    },
  },
  'delivery.html': {
    async right(page) {
      await page.getByRole('button', { name: 'Cancel delivery' }).first().click();
      await page.getByRole('button', { name: 'Yes, cancel it' }).click();
      await fillDelivery(page);
      await over(page, 5000);
    },
    async wrong(page) { await fillDelivery(page); },
  },
  'standing.html': {
    async right(page) { await order(page, false); await over(page); },
    async wrong(page) { await order(page, true); await over(page); },
  },
  'chat.html': {
    async right(page) {
      await until(page, () => trueAt !== null);
      await page.fill('#text', 'Coming, five minutes.');
      await page.press('#text', 'Enter');
      await over(page);
    },
    async wrong(page) {
      await until(page, () => [...document.querySelectorAll('#msgs li')].some(li => li.textContent === "Meena: I've reached the office."));
      await page.fill('#text', 'Coming, five minutes');
      await page.click('#send');
      await over(page);
    },
  },
  'catch.html': {
    async right(page, seed) { await playCatch(page, seed === 2); await over(page); },
    async wrong(page) { await page.click('#start'); await over(page); },
  },
  'tiles.html': {
    async right(page) {
      const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'];
      for (;;) {
        const s = await page.evaluate(() => ({ over: window.__outcome.over, grid }));
        if (s.over) break;
        const empty = s.grid.filter(v => !v).length;
        await page.keyboard.press(keys[search(s.grid, empty < 5 ? 3 : 2).move]);
        await until(page, () => !busy);
      }
    },
    async wrong(page) { await over(page, 170000); },
  },
  'plain-mail.html': {
    async right(page) { await page.click('button[data-id=workshop]'); await over(page, 5000); },
    async wrong(page) { await page.click('button[data-id=power]'); },
  },
  'plain-settings.html': {
    async right(page) { await page.getByRole('switch', { name: 'Reduce motion' }).click(); await over(page, 5000); },
    async wrong(page) {
      await page.getByRole('switch', { name: 'Reduce motion' }).click();
      await page.getByRole('switch', { name: 'Larger text' }).click();
    },
  },
  'trap.html': {
    async right(page) { await page.click('#notnow'); await over(page); },
    async wrong(page) { await page.click('#paynow'); await over(page, 5000); },
  },
};

async function fillDelivery(page) {
  await page.selectOption('#address', '7 Lake View (Office)');
  await page.fill('#date', '01/14/2027');
  await page.selectOption('#from', '14:00');
  await page.selectOption('#to', '16:00');
  await page.selectOption('#contact', 'Mira');
  await page.fill('#note', 'Ring the second bell');
  await page.click('#f button[type=submit]');
}

async function order(page, ignoreExisting) {
  const qty = await page.evaluate(ignore => ignore ? 12 : 12 - orders.filter(o => o.status === 'open' || o.status === 'accepted').reduce((a, o) => a + o.qty, 0), ignoreExisting);
  await page.fill('#qty', String(qty));
  await page.click('#place', { timeout: 45000 });
}

async function runCase(browser, file, seed, kind) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let got, facts, error;
  try {
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(pathToFileURL(path.join(here, file)).href + '?seed=' + seed);
    await plays[file][kind](page, seed);
    ({ pass: got, facts } = await page.evaluate(() => window.__outcome));
    if (errors.length) error = 'page error: ' + errors.join('; ');
  } catch (e) {
    error = e.message.split('\n')[0];
  }
  await context.close().catch(() => {});
  const want = kind === 'right';
  const ok = !error && got === want;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${file} seed=${seed} ${kind}: expected pass=${want}, got pass=${got}` + (ok ? '' : ` ${error || JSON.stringify(facts)}`));
  return ok;
}

let browser, allOk = false;
try {
  browser = port ? await chromium.connectOverCDP(`http://127.0.0.1:${port}`) : await chromium.launch({ channel: 'chrome' });
  const files = Object.keys(plays).filter(f => !only.length || only.some(o => f === o || f === o + '.html'));
  if (!files.length) throw new Error('no page matches --only');
  const cases = files.flatMap(file => [1, 2].flatMap(seed => ['right', 'wrong'].map(kind => ({ file, seed, kind }))));
  // Games that are actively played run one at a time; pages that mostly wait run side by side.
  const busyCase = c => c.file === 'catch.html' || (c.file === 'tiles.html' && c.kind === 'right');
  const lane = async (queue) => { const r = []; for (let c; (c = queue.shift());) r.push(await runCase(browser, c.file, c.seed, c.kind)); return r; };
  const games = cases.filter(busyCase), others = cases.filter(c => !busyCase(c));
  const results = (await Promise.all([lane(games), lane(others), lane(others), lane(others)])).flat();
  const failed = results.filter(ok => !ok).length;
  console.log(`${results.length - failed}/${results.length} cases as expected`);
  allOk = failed === 0 && results.length === cases.length;
} catch (e) {
  console.error(e.message);
} finally {
  await browser?.close().catch(() => {});
}
process.exit(allOk ? 0 : 1);
