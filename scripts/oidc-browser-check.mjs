/**
 * @file Browser regression tests for the built administration console.
 * Uses local intercepted assets and synthetic HTTP responses only; never contacts an
 * actual identity provider, reads real account secrets or modifies a running server.
 * Run npm run build followed by npm run test:oidc with Chromium installed.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = fileURLToPath(new URL('../dist/', import.meta.url)).replace(/\/$/, '');
const mime = {
  '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html',
  '.json': 'application/json', '.woff2': 'font/woff2', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
};
const sso = {
  paired: false, setupComplete: false, hasAdminUser: false,
  loginRequired: true, oidcEnabled: true,
};

/**
 * Mount a built console in a fresh browser context with bounded, synthetic API behavior.
 * @param {import('playwright').Browser} browser Browser shared by the independent scenarios.
 * @param {object} options Origin, capability flags, optional stale-session simulation and locale.
 * @returns {Promise<object>} Page, context, captured errors and observed login/logout counters.
 */
async function scenario(browser, { origin = 'https://audio.example.test', status = sso, suffix = '', stale = false, locale = 'en-US', authenticated = false, stallLogout = false } = {}) {
  const context = await browser.newContext({ locale });
  const page = await context.newPage();
  const errors = [];
  const observed = { info: 0, logout: 0, login: 0, session: 0, failStatus: false, loggedOut: false };
  const identity = { username: 'test-admin', loginAt: Date.now(), expiresAt: Date.now() + 3600000 };
  const managedFixture = status.managedUpdates === true;
  if (managedFixture) await page.addInitScript(() => localStorage.setItem('lox.admin.activeTab', 'setup'));
  if (stale) await page.addInitScript(() => sessionStorage.setItem('lox-admin-workspace', '1'));
  page.on('pageerror', (error) => errors.push(error.message));
  // No test navigation or browser request is allowed to reach an actual external host.
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/admin/api/info') {
      observed.info++;
      if (observed.failStatus) return route.fulfill({ status: 503, json: { error: 'temporarily-unavailable' } });
      if (stale && observed.logout === 0) return route.fulfill({ status: 401, json: { error: 'auth-required' } });
      return route.fulfill({ json: status });
    }
    if (url.pathname === '/admin/api/auth/me') {
      observed.session++;
      return authenticated && !observed.loggedOut
        ? route.fulfill({ json: identity })
        : route.fulfill({ status: 401, json: { error: 'auth-required' } });
    }
    if (url.pathname === '/admin/api/auth/logout') {
      observed.logout++;
      if (stallLogout) {
        // Keep the response pending beyond the application's five-second timeout.
        await new Promise((resolve) => setTimeout(resolve, 6500));
        return route.abort().catch(() => undefined);
      }
      observed.loggedOut = true;
      return route.fulfill({ status: 204 });
    }
    if (url.pathname === '/admin/api/auth/oidc/login') {
      observed.login++;
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>OIDC login endpoint</h1>' });
    }
    if (managedFixture && url.pathname === '/admin/api/config') {
      return route.fulfill({ json: { config: { system: { audioserver: { paired: false }, miniserver: {} }, content: {}, zones: [] } } });
    }
    if (managedFixture && url.pathname === '/admin/api/updates/check') {
      return route.fulfill({ json: { latest: { core: '4.0.0', corePrerelease: '4.0.0-beta.26', ui: '6.11.0', player: '9.0.0', components: { '@sonn-audio/node-sendspin': '0.9.0' } } } });
    }
    if (url.pathname.startsWith('/admin/api/')) {
      // The authenticated workspace may query unrelated content/zone APIs.
      return route.fulfill({ status: 503, json: { error: 'not-in-scope-of-auth-test' } });
    }
    const relative = url.pathname.replace(/^\/admin\//, '') || 'index.html';
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep)) return route.fulfill({ status: 404 });
    try {
      return await route.fulfill({ body: await readFile(file), contentType: mime[path.extname(file)] || 'application/octet-stream' });
    } catch {
      return route.fulfill({ status: 404 });
    }
  });
  await page.goto(origin + '/admin/' + suffix);
  return { context, page, errors, observed };
}

/** Run the isolated browser scenarios; close every context and the browser on failure. */
async function run() {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const contexts = [];
  try {
    let t = await scenario(browser);
    contexts.push(t.context);
    const button = t.page.getByRole('button', { name: 'Sign in with your identity provider' });
    await button.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await t.page.locator('input[autocomplete="current-password"]').count(), 0);
    await Promise.all([
      t.page.waitForRequest((request) => new URL(request.url()).pathname === '/admin/api/auth/oidc/login', { timeout: 10000 }),
      button.click(),
    ]);
    await t.page.waitForURL('https://audio.example.test/admin/api/auth/oidc/login', { timeout: 10000 });
    assert.equal(t.observed.login, 1);
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS OIDC first-run and native login navigation');

    t = await scenario(browser, { status: { ...sso, hasAdminUser: true, setupComplete: true }, suffix: '?oidc_error=denied' });
    contexts.push(t.context);
    await t.page.getByText('Your identity provider account is not authorized to administer this server.', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    await t.page.locator('input[autocomplete="current-password"]').waitFor({ state: 'visible' });
    assert.ok(!new URL(t.page.url()).searchParams.has('oidc_error'));
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS local fallback and safe OIDC denial feedback');

    t = await scenario(browser, { origin: 'http://audio.example.test' });
    contexts.push(t.context);
    await t.page.getByText("For single sign-on, open this server's HTTPS admin address directly.").waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await t.page.getByRole('button', { name: 'Sign in with your identity provider' }).count(), 0);
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS insecure-origin SSO rejection');

    t = await scenario(browser, { status: { ...sso, setupComplete: true }, stale: true });
    contexts.push(t.context);
    await t.page.getByRole('button', { name: 'Sign in with your identity provider' }).waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(t.observed.logout, 1);
    assert.ok(t.observed.info >= 2);
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS stale session revocation and OIDC capability rediscovery');

    t = await scenario(browser, { locale: 'de-DE', suffix: '?oidc_error=denied' });
    contexts.push(t.context);
    await t.page.getByText('Dieses Konto ist nicht zur Administration dieses Servers berechtigt.', { exact: true }).waitFor({ state: 'visible', timeout: 15000 });
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS German OIDC error localization');

    t = await scenario(browser, { status: { ...sso, setupComplete: true }, authenticated: true });
    contexts.push(t.context);
    const menu = t.page.getByRole('button', { name: 'Account menu' });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    assert.equal(await menu.isEnabled(), true);
    const initialChecks = t.observed.session;
    t.observed.failStatus = true;
    await t.page.getByRole('button', { name: 'Not signed in' }).waitFor({ state: 'visible', timeout: 15000 });
    t.observed.failStatus = false;
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    assert.ok(t.observed.session > initialChecks);
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS valid session is revalidated after temporary status outage');

    t = await scenario(browser, { status: { ...sso, setupComplete: true }, authenticated: true, stallLogout: true });
    contexts.push(t.context);
    await t.page.getByRole('button', { name: 'Account menu' }).click();
    await t.page.getByRole('menuitem', { name: 'Sign out' }).click();
    await t.page.getByRole('button', { name: 'Not signed in' }).waitFor({ state: 'visible', timeout: 1500 });
    assert.equal(await t.page.getByRole('button', { name: 'Account menu' }).count(), 0);
    const lockedButton = t.page.getByRole('button', { name: 'Sign in with your identity provider' });
    await lockedButton.waitFor({ state: 'visible', timeout: 1500 });
    assert.equal(await lockedButton.isDisabled(), true);
    await t.page.getByText('Sign-out could not be verified.', { exact: false }).waitFor({ state: 'visible', timeout: 10000 });
    assert.equal(await t.page.getByRole('button', { name: 'Account menu' }).count(), 0);
    assert.equal(t.observed.logout, 1);
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS delayed logout immediately hides workspace and reports unconfirmed revocation');

    t = await scenario(browser, { authenticated: true, status: {
      ...sso, setupComplete: true, managedUpdates: true, version: '4.0.0-beta.25',
      adminUi: { installed: '6.10.2' }, player: { installed: '8.0.0' },
      packages: { '@sonn-audio/node-sendspin': { installed: '0.8.0', declared: '^0.8.0' } },
    } });
    contexts.push(t.context);
    try {
      await t.page.getByRole('tab', { name: /^Updates/ }).click({ timeout: 15000 });
    } catch (error) {
      console.error('Managed update fixture page:', (await t.page.locator('body').innerText()).slice(0, 2500), 'page errors:', t.errors);
      throw error;
    }
    await t.page.getByText('Managed externally', { exact: true }).first().waitFor({ state: 'visible', timeout: 15000 });
    assert.ok(await t.page.getByText('Managed externally', { exact: true }).count() >= 3);
    const managedChips = t.page.getByText('Managed externally', { exact: true });
    for (const chip of await managedChips.all()) {
      assert.equal(await chip.getAttribute('title'), 'Direct updates are disabled. The deployment installs tested release images to preserve its customizations.');
      assert.equal(await chip.evaluate((element) => getComputedStyle(element).cursor), 'help');
    }
    assert.ok(await t.page.getByText('@sonn-audio/node-sendspin', { exact: true }).isVisible());
    assert.equal(await t.page.locator('.setup-update-cards, .setup-update__components').getByRole('button', { name: 'Update', exact: true }).count(), 0);
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS managed updates remain visible but have no in-place installation controls');

    t = await scenario(browser, { locale: 'de-DE', authenticated: true, status: {
      ...sso, setupComplete: true, managedUpdates: true, version: '4.0.0-beta.25',
      adminUi: { installed: '6.10.2' }, player: { installed: '8.0.0' },
      packages: { '@sonn-audio/node-sendspin': { installed: '0.8.0', declared: '^0.8.0' } },
    } });
    contexts.push(t.context);
    await t.page.getByRole('tab', { name: /^(Updates|Aktualisierungen)/ }).click({ timeout: 15000 });
    const germanChips = t.page.getByText('Extern verwaltet', { exact: true });
    await germanChips.first().waitFor({ state: 'visible', timeout: 15000 });
    assert.ok(await germanChips.count() >= 3);
    for (const chip of await germanChips.all()) {
      assert.equal(await chip.getAttribute('title'), 'Direkte Updates sind deaktiviert. Die Installation wird über geprüfte Release-Images aktualisiert, damit ihre Anpassungen erhalten bleiben.');
      assert.equal(await chip.evaluate((element) => getComputedStyle(element).cursor), 'help');
    }
    assert.deepEqual(t.errors, []);
    await t.context.close();
    console.log('PASS managed-update help is available on every status chip in English and German');
  } finally {
    await Promise.all(contexts.map((context) => context.close().catch(() => undefined)));
    await browser.close();
  }
}

await run();
