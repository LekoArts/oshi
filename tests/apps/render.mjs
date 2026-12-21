// Run with node tests/apps/render.mjs. No Simkl account or network required.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const browser = await chromium.launch({ channel: process.env.APPS_BROWSER_CHANNEL ?? 'chrome', args: ['--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process'] });
try {
  const page = await browser.newPage({ timezoneId: 'UTC', viewport: { width: 340, height: 600 } });
  await page.route('**/*', route => route.abort());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.setContent(`<iframe sandbox="allow-scripts" width="320"></iframe><script>
    const frame = document.querySelector('iframe');
    window.onmessage = ({ data: m }) => {
      if (m.method === 'ui/initialize') frame.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result: {} }, '*');
      if (m.method === 'ui/notifications/initialized') frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: window.result } }, '*');
    };
  </script>`);
  async function render(app, action, results, expected) {
    const html = await readFile(new URL(`../../src/mastra/public/apps/${app}.html`, import.meta.url), 'utf8');
    await page.evaluate(({ html, action, results }) => {
      window.result = { action, results, timezone: 'America/New_York' };
      document.querySelector('iframe').srcdoc = html;
    }, { html, action, results });
    const root = page.frameLocator('iframe').locator('#root');
    await root.filter({ hasText: expected }).waitFor({ timeout: 4000 });
    assert.doesNotMatch(await root.innerText(), /Untitled|Your Simkl library is empty/);
    assert.ok(await root.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    return root;
  }
  const board = 'library-board';
  const movie = { title: 'The Third Man' };
  const rows = Array.from({ length: 51 }, (_, i) => ({ status: 'completed', movie: { title: `Movie ${i}` } }));
  assert.equal(await (await render(board, 'items', rows, 'Movie 50')).locator('li').count(), 51);
  for (const n of [4, 10]) await render(board, 'watched_status', Array(n).fill({ result: true }), 'view unavailable');
  for (const action of ['activities', 'playback', 'ratings', 'community_ratings']) await render(board, action, [], 'view unavailable');
  await render(board, 'items', [{}], 'view unavailable');
  await render(board, 'items', [], 'No titles match');
  await render(board, 'user_lists', { lists: [{ name: 'Favourites' }] }, 'Favourites');
  await render(board, 'list', { items: [{ movie }] }, movie.title);
  await render(board, 'list', { items: [{}] }, 'No list data');
  await render(board, 'user_lists', { error: 'premium_only' }, 'PRO or VIP');
  await render('item-card', 'get', movie, movie.title);
  await render('item-card', 'get', {}, 'No item');
  await render('item-card', 'items', movie, 'No item');
  await render('calendar', 'calendar', [{ ...movie, date: '2026-03-09T03:59:59Z' }], 'Mar 8');
  await render('calendar', 'calendar', [], 'No releases match');
  await render('calendar', 'calendar', [{}], 'No calendar');
  await render('calendar', 'items', [movie], 'No calendar');
  assert.deepEqual(errors, []);
  console.log('Offline MCP App regressions passed');
} finally {
  await browser.close();
}
