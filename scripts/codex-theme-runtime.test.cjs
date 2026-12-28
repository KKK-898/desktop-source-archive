const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const sharp = require('sharp');
const { themeRuntimeSource, nativeThemeAnchors, nativeFixture } = require('./codex-theme-native-fixture.cjs');
let browser, wallpaper;
const runtimeSource = themeRuntimeSource();
const rustThemeStatusSource = fs.readFileSync(path.join(__dirname, '../src-tauri/src/codex_theme_status.rs'), 'utf8');
const expectedRuntimeVersion = Number(rustThemeStatusSource.match(/pub const RUNTIME_VERSION: u64 = (\d+);/)?.[1]);
before(async () => {
  const bundled = chromium.executablePath();
  const candidates = process.platform === 'win32' ? ['C:/Program Files/Google/Chrome/Application/chrome.exe']
    : process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
    : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome'];
  const executablePath = process.env.CODEX_THEME_TEST_BROWSER || [bundled, ...candidates].find(value => fs.existsSync(value));
  browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  const image = await sharp({ create: { width: 40, height: 24, channels: 3, background: '#385a82' } }).webp().toBuffer();
  wallpaper = 'data:image/webp;base64,' + image.toString('base64');
});
after(async () => { await browser?.close(); });
function payload(overrides = {}) {
  return { id: 'fixture-theme', version: '1.0.0', signature: 'fixture-content-one', runtime: 'wallpaper', appearance: 'dark',
    backgroundDataUrl: wallpaper, background: { positionX: 50, positionY: 50, overlayOpacity: 0.2 },
    colors: { surface: '#142236', text: '#f8fafc', muted: '#b6c5d8', border: '#52627a', accent: '#67cfe8', secondary: '#8b84e6' },
    effects: { panelOpacity: 0.84, panelBlur: 8, radius: 8 }, ...overrides };
}
async function fixture(t, viewport = { width: 1440, height: 900 }) {
  const page = await browser.newPage({ viewport });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.setContent(nativeFixture);
  await page.evaluate('(() => {\n' + runtimeSource + '\n})()');
  return { page, errors, apply: theme => page.evaluate(value => window.__gaogeCodexThemeController.apply(value), theme),
    status: () => page.evaluate(() => window.__gaogeCodexThemeController.status()) };
}
const geometrySelectors = ['[data-app-navigation-rail]', 'aside', '[data-app-shell-surface-backing]', '[data-sidebar-navigation-root]', '#nested-sidebar', '[data-app-shell-main-surface]', '.thread-footer',
  '[data-app-shell-main-surface] [data-composer-layout]', '#scroll', '#portal', '[data-sonner-toaster]', '[data-image-preview-composer]'];
async function geometry(page) {
  return page.evaluate(selectors => selectors.map(selector => {
    const element = document.querySelector(selector), r = element.getBoundingClientRect(), style = getComputedStyle(element);
    return { selector, x: r.x, y: r.y, width: r.width, height: r.height, position: style.position,
      display: style.display, transform: style.transform, zIndex: style.zIndex, pointerEvents: style.pointerEvents };
  }), geometrySelectors);
}
async function paints(page) {
  return page.evaluate(() => {
    const css = selector => { const s = getComputedStyle(document.querySelector(selector)); return { color: s.backgroundColor, image: s.backgroundImage, radius: s.borderRadius }; };
    return { body: css('body'), frame: css('[data-app-shell-frame]'), rail: css('[data-app-navigation-rail]'),
      sidebar: css('aside'), backing: css('[data-app-shell-surface-backing]'), sidebarRoot: css('[data-sidebar-navigation-root]'), nestedSidebar: css('#nested-sidebar'), footer: css('.thread-footer'), surface: css('.surface-nr8PSS'), fade: css('.fade-AcMqqj'),
      composer: css('[data-composer-layout]'), tooltip: css('.Tooltip-FE0nMY'), toast: css('[role=alert]'), scroll: css('#scroll') };
  });
}
const fullPageSurfaceSelectors = ['html', 'body', '#root', '[data-app-shell-frame]', '[data-app-shell-surface-backing]',
  'main[data-app-shell-main-surface]', '.thread-scroll-container', '.thread-footer',
  '.background-uNUrfY.surface-nr8PSS', '.background-uNUrfY.fade-AcMqqj'];
async function filterEffects(page, selectors) {
  return page.evaluate(values => values.map(selector => {
    const style = getComputedStyle(document.querySelector(selector));
    return { selector, filter: style.filter, backdrop: style.backdropFilter,
      webkitBackdrop: style.getPropertyValue('-webkit-backdrop-filter') || 'none' };
  }), selectors);
}
async function assertClearPageSurfaces(page) {
  for (const effect of await filterEffects(page, fullPageSurfaceSelectors)) {
    assert.equal(effect.filter, 'none', effect.selector + ' must not filter the wallpaper or all page content');
    assert.equal(effect.backdrop, 'none', effect.selector + ' must not blur the wallpaper across the page');
    assert.equal(effect.webkitBackdrop, 'none', effect.selector + ' must not apply a prefixed full-page blur');
  }
}
test('JavaScript controller, applied runtime and restore status use the Rust runtime version', async t => {
  assert.ok(Number.isInteger(expectedRuntimeVersion) && expectedRuntimeVersion > 0, 'Rust runtime version is available');
  assert.equal(Number(runtimeSource.match(/const runtimeVersion = (\d+);/)?.[1]), expectedRuntimeVersion);
  const f = await fixture(t);
  assert.equal(await f.page.evaluate(() => __gaogeCodexThemeController.version), expectedRuntimeVersion);
  assert.equal((await f.status()).version, expectedRuntimeVersion);
  assert.equal((await f.apply(payload())).version, expectedRuntimeVersion);
  assert.equal(await f.page.evaluate(() => __gaogeCodexThemeRuntime.version), expectedRuntimeVersion);
  assert.equal((await f.apply(null)).version, expectedRuntimeVersion);
});
for (const width of [1440, 390]) {
  test(`wallpaper stays sharp on full-page shell state flags at ${width}px while local panels keep their blur`, async t => {
    const f = await fixture(t, { width, height: 900 });
    await f.page.evaluate(() => {
      const dialog = document.createElement('div');
      dialog.id = 'local-dialog'; dialog.setAttribute('role', 'dialog');
      dialog.textContent = 'Local dialog surface';
      document.querySelector('#portal').appendChild(dialog);
    });
    const localSelectors = ['[data-app-shell-main-surface] [data-composer-layout]', '#local-dialog', '.Tooltip-FE0nMY'];
    const before = await filterEffects(f.page, [...fullPageSurfaceSelectors, ...localSelectors]);
    assert.deepEqual(await f.page.locator('[data-app-shell-frame]').evaluate(e => ({
      frame: e.getAttribute('data-app-shell-frame'), page: e.getAttribute('data-app-shell-page-surface'),
      sidebar: e.getAttribute('data-app-shell-page-sidebar'), width: e.getBoundingClientRect().width,
      height: e.getBoundingClientRect().height,
    })), { frame: 'true', page: 'true', sidebar: 'true', width, height: 900 });
    for (const panelBlur of [14, 0, 24]) {
      const result = await f.apply(payload({ signature: 'fixture-blur-' + panelBlur,
        effects: { panelOpacity: 0.84, panelBlur, radius: 8 } }));
      assert.equal(result.ready, true);
      await assertClearPageSurfaces(f.page);
      for (const effect of await filterEffects(f.page, localSelectors)) {
        assert.equal(effect.filter, 'none', effect.selector + ' must keep its own text and controls sharp');
        assert.ok(effect.backdrop.includes('blur(' + panelBlur + 'px)'), effect.selector + ' follows panelBlur');
      }
    }
    assert.equal((await f.apply(null)).ready, true);
    assert.deepEqual(await filterEffects(f.page, [...fullPageSurfaceSelectors, ...localSelectors]), before);
    assert.equal(await f.page.locator('#gaoge-codex-theme-style').count(), 0);
    assert.deepEqual(f.errors, []);
  });
}
for (const width of [1440, 390]) {
  test(`wallpaper paints native two-sidebar and footer surfaces at ${width}px without changing geometry or events`, async t => {
    const f = await fixture(t, { width, height: 900 });
    const beforeGeometry = await geometry(f.page);
    const result = await f.apply(payload());
    assert.equal(result.ready, true); assert.equal(result.version, expectedRuntimeVersion); assert.equal(result.themeVersion, '1.0.0');
    assert.deepEqual(await geometry(f.page), beforeGeometry);
    const colors = await paints(f.page);
    assert.match(colors.body.image, /blob:/);
    for (const name of ['frame', 'backing', 'footer', 'surface', 'fade']) assert.equal(colors[name].color, 'rgba(0, 0, 0, 0)', name);
    assert.equal(colors.fade.image, 'none');
    for (const name of ['rail', 'sidebar', 'composer', 'tooltip', 'toast', 'scroll']) assert.match(colors[name].color, /^rgba\(20, 34, 54, 0\./, name);
    assert.equal(colors.scroll.radius, '50%');
    assert.equal(colors.composer.radius, '24px');
    await f.page.locator('#scroll').click(); await f.page.locator('#native-home').click();
    await f.page.locator('textarea').fill('Native input stays usable'); await f.page.locator('#send').click();
    assert.deepEqual(await f.page.evaluate(() => [scrollClicks, nativeHomeClicks, sendClicks]), [1, 1, 1]);
    assert.equal(await f.page.locator('textarea').inputValue(), 'Native input stays usable');
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(f.errors, []);
  });
}
const sidebarLayers = ['aside', '[data-sidebar-navigation-root]', '#app-shell-sidebar', '#nested-sidebar'];
async function sidebarPaints(page) {
  return page.evaluate(selectors => selectors.map(selector => {
    const style = getComputedStyle(document.querySelector(selector));
    // A canvas normalizes both legacy rgb() and CSS relative color syntax.
    const context = document.createElement('canvas').getContext('2d');
    context.fillStyle = style.backgroundColor; context.fillRect(0, 0, 1, 1);
    return { selector, alpha: context.getImageData(0, 0, 1, 1).data[3] / 255,
      image: style.backgroundImage, blur: style.backdropFilter, shadow: style.boxShadow };
  }), sidebarLayers);
}
test('Codex 26.1120 sibling backing stays transparent and a docked sidebar has one glass layer', async t => {
  const f = await fixture(t), beforeGeometry = await geometry(f.page), beforePaint = await paints(f.page);
  const beforeSidebar = await sidebarPaints(f.page);
  assert.equal(await f.page.locator('[data-app-shell-surface-backing]').evaluate(element =>
    element.parentElement === document.querySelector('main').parentElement && !element.closest('main')), true);
  await f.apply(payload());
  assert.equal((await paints(f.page)).backing.color, 'rgba(0, 0, 0, 0)');
  const layers = await sidebarPaints(f.page), painted = layers.filter(layer => layer.alpha > 0);
  assert.equal(painted.length, 1, JSON.stringify(layers));
  assert.ok(Math.abs(painted[0].alpha - 0.72) < 0.005, 'one panelSoft layer preserves configured opacity');
  assert.ok(painted[0].blur.includes('blur(8px)'));
  assert.equal(layers.filter(layer => layer.blur !== 'none').length, 1, 'nested sidebar cannot blur the same wallpaper again');
  await assertClearPageSurfaces(f.page);
  assert.deepEqual(await geometry(f.page), beforeGeometry);
  await f.page.locator('#sidebar-chat').click();
  assert.equal(await f.page.evaluate(() => sidebarClicks), 1);
  await f.apply(null);
  assert.deepEqual(await paints(f.page), beforePaint);
  assert.deepEqual(await sidebarPaints(f.page), beforeSidebar);
  assert.deepEqual(await geometry(f.page), beforeGeometry);
  assert.deepEqual(f.errors, []);
});
test('a nested floating sidebar keeps one translucent layer instead of native forced opaque RGB', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => {
    document.querySelector('aside').setAttribute('data-app-shell-left-panel-appearance', 'default');
    document.querySelector('#nested-sidebar').classList.add('bg-(--app-shell-sidebar-popover-background)');
  });
  const beforeGeometry = await geometry(f.page), beforePaint = await sidebarPaints(f.page);
  assert.equal(beforePaint.at(-1).alpha, 1, 'native popover formula deliberately forces alpha to one');
  await f.apply(payload());
  const layers = await sidebarPaints(f.page), painted = layers.filter(layer => layer.alpha > 0);
  assert.equal(painted.length, 1, JSON.stringify(layers));
  assert.equal(painted[0].selector, '#nested-sidebar', 'the floating panel owns its local glass');
  assert.ok(Math.abs(painted[0].alpha - 0.72) < 0.005);
  assert.ok(painted[0].blur.includes('blur(8px)'));
  assert.equal(layers.filter(layer => layer.blur !== 'none').length, 1);
  assert.equal(painted[0].shadow, beforePaint.at(-1).shadow);
  assert.deepEqual(await geometry(f.page), beforeGeometry);
  await f.page.locator('#sidebar-chat').click();
  assert.equal(await f.page.evaluate(() => sidebarClicks), 1);
  await f.apply(null);
  assert.deepEqual(await sidebarPaints(f.page), beforePaint);
  assert.deepEqual(await geometry(f.page), beforeGeometry);
  assert.deepEqual(f.errors, []);
});
test('active signature is idempotent and updated same-id content replaces the owned blob once', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => { window.revoked = []; const revoke = URL.revokeObjectURL.bind(URL); URL.revokeObjectURL = value => { revoked.push(value); revoke(value); }; });
  await f.apply(payload());
  const before = await f.page.evaluate(() => ({ blob: __gaogeCodexThemeRuntime.blobUrl, style: document.querySelector('#gaoge-codex-theme-style').textContent }));
  await f.apply(payload());
  assert.equal(await f.page.evaluate(() => __gaogeCodexThemeRuntime.blobUrl), before.blob);
  assert.deepEqual(await f.page.evaluate(() => revoked), []);
  const result = await f.apply(payload({ version: '1.0.1', signature: 'fixture-content-two' }));
  assert.equal(result.ready, true); assert.equal(result.themeVersion, '1.0.1'); assert.equal(result.signature, 'fixture-content-two');
  assert.deepEqual(await f.page.evaluate(() => revoked), [before.blob]);
  assert.equal(await f.page.locator('#gaoge-codex-theme-style').count(), 1);
});
test('a ready v4 runtime upgrades the same theme and removes the new native backing obstruction', async t => {
  const f = await fixture(t);
  const before = await paints(f.page);
  await f.apply(payload());
  const olderVersion = 4;
  assert.ok(expectedRuntimeVersion >= 5, 'the v4 theme cache must be invalidated');
  await f.page.evaluate(version => {
    const runtime = window.__gaogeCodexThemeRuntime;
    const status = runtime.status();
    window.olderThemeRuntime = runtime;
    window.olderThemeBlob = runtime.blobUrl;
    runtime.version = version;
    // A previously loaded controller considers its own old stylesheet valid.
    runtime.status = () => ({ ...status, version });
    window.__gaogeCodexThemeController.version = version;
    document.querySelector('#gaoge-codex-theme-style').textContent =
      '[data-app-shell-surface-backing]{background:rgb(20,34,54)!important}' +
      'aside,[data-sidebar-navigation-root]{background:rgba(20,34,54,.72)!important;backdrop-filter:blur(8px)}';
    window.upgradeRevoked = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = value => { upgradeRevoked.push(value); revoke(value); };
  }, olderVersion);
  assert.equal((await f.status()).version, olderVersion);
  assert.equal((await f.status()).ready, true);
  assert.equal((await paints(f.page)).backing.color, 'rgb(20, 34, 54)');
  assert.equal((await sidebarPaints(f.page)).filter(layer => layer.alpha > 0).length, 2);
  await f.page.evaluate('(() => {\n' + runtimeSource + '\n})()');
  const result = await f.apply(payload());
  assert.equal(result.version, expectedRuntimeVersion); assert.equal(result.ready, true);
  assert.equal(result.themeVersion, '1.0.0'); assert.equal(result.signature, 'fixture-content-one');
  assert.deepEqual(await f.page.evaluate(() => ({
    controller: __gaogeCodexThemeController.version, runtime: __gaogeCodexThemeRuntime.version,
    status: __gaogeCodexThemeController.status().version,
    replaced: __gaogeCodexThemeRuntime !== olderThemeRuntime,
    newBlob: __gaogeCodexThemeRuntime.blobUrl !== olderThemeBlob,
    released: upgradeRevoked.length === 1 && upgradeRevoked[0] === olderThemeBlob,
  })), { controller: expectedRuntimeVersion, runtime: expectedRuntimeVersion, status: expectedRuntimeVersion,
    replaced: true, newBlob: true, released: true });
  await assertClearPageSurfaces(f.page);
  assert.equal((await paints(f.page)).backing.color, 'rgba(0, 0, 0, 0)');
  assert.equal((await sidebarPaints(f.page)).filter(layer => layer.alpha > 0).length, 1);
  assert.equal(await f.page.locator('#gaoge-codex-theme-style').count(), 1);
  await f.apply(payload());
  assert.equal(await f.page.evaluate(() => upgradeRevoked.length), 1);
  await f.apply(null);
  assert.deepEqual(await paints(f.page), before);
  await assertClearPageSurfaces(f.page);
  assert.deepEqual(f.errors, []);
});
test('restore removes theme surfaces and observers and restores the original native appearance', async t => {
  const f = await fixture(t); const before = await paints(f.page);
  await f.apply(payload());
  const result = await f.apply(null);
  assert.deepEqual(result, { version: expectedRuntimeVersion, enabled: false, applied: true, ready: true, id: '', themeVersion: '', signature: '', error: '' });
  assert.deepEqual(await paints(f.page), before);
  assert.deepEqual(await f.page.evaluate(() => ({ css: document.documentElement.style.getPropertyValue('--color-native-test'),
    mode: document.documentElement.style.colorScheme, light: document.documentElement.classList.contains('electron-light'),
    active: document.documentElement.hasAttribute('data-gaoge-codex-theme') })), { css: '#123456', mode: 'light', light: true, active: false });
  assert.equal((await f.apply(payload({ appearance: 'light' }))).ready, true);
});
test('late native tooltip and Sonner alert inherit local surfaces without changing portal stacking', async t => {
  const f = await fixture(t); await f.apply(payload());
  await f.page.evaluate(() => {
    document.querySelector('#portal').innerHTML = '<div id="late-tooltip" class="Tooltip-FE0nMY" data-side="bottom">Later tooltip</div>';
    document.querySelector('[data-sonner-toast]').innerHTML = '<div role="alert" class="alert-ZnLiYv">Later toast</div>';
  });
  const value = await f.page.evaluate(() => { const e = document.querySelector('#late-tooltip'), r = e.getBoundingClientRect(); return {
    top: document.elementFromPoint(r.x + 5, r.y + 5) === e, z: getComputedStyle(e.parentElement).zIndex,
    position: getComputedStyle(e.parentElement).position, color: getComputedStyle(e).backgroundColor,
    toast: getComputedStyle(document.querySelector('[role=alert]')).backgroundColor }; });
  assert.equal(value.top, true); assert.equal(value.z, '100'); assert.equal(value.position, 'fixed');
  assert.match(value.color, /^rgba\(20, 34, 54, 0\./); assert.match(value.toast, /^rgba\(20, 34, 54, 0\./);
});
test('status detects removed styles and apply repairs them instead of returning stale success', async t => {
  const f = await fixture(t); await f.apply(payload());
  await f.page.locator('#gaoge-codex-theme-style').evaluate(e => e.remove());
  assert.equal((await f.status()).ready, false);
  assert.equal((await f.apply(payload())).ready, true);
});
test('status rejects a native backing obstruction even while the owned theme style remains intact', async t => {
  const f = await fixture(t);
  await f.apply(payload());
  const owned = await f.page.locator('#gaoge-codex-theme-style').textContent();
  await f.page.evaluate(() => {
    const override = document.createElement('style');
    override.id = 'native-obstruction-fixture';
    override.textContent = '#root [data-app-shell-surface-backing]{background-color:rgb(20,34,54)!important}';
    document.head.appendChild(override);
  });
  assert.equal(await f.page.locator('#gaoge-codex-theme-style').textContent(), owned);
  const obstructed = await f.status();
  assert.equal(obstructed.applied, false);
  assert.equal(obstructed.ready, false);
  assert.equal(obstructed.error, 'theme-wallpaper-obscured');
  await f.page.locator('#native-obstruction-fixture').evaluate(element => element.remove());
  assert.equal((await f.status()).ready, true, 'removing the obstruction restores verified status');
  assert.deepEqual(f.errors, []);
});
test('26.1218 clears shell pseudo backing, auxiliary sidebar and both footer layers without changing controls', async t => {
  const f = await fixture(t);
  await f.page.addStyleTag({ content: `
    [data-app-shell-surface-backing]::before { content:""; position:absolute; inset:0; background:#151515 }
    [data-app-shell-surface-backing]::after { content:""; outline:1px solid red }
    [data-app-shell-fade], .from-surface { background-image:linear-gradient(#111,transparent) }
    [data-app-shell-focus-area], [data-dot-sidebar], .bg-surface { background-color:#151515 }
  ` });
  await f.page.locator('main').evaluate(main => {
    main.insertAdjacentHTML('beforeend', `
      <div aria-hidden="true" data-app-shell-fade></div>
      <aside data-app-shell-focus-area="right-panel"><div data-dot-sidebar></div></aside>
      <div class="thread-scroll-container">
        <div aria-hidden="true" class="clearance-S2v1c2"><div aria-hidden="true" class="pointer-events-none absolute from-surface"></div></div>
        <div data-thread-scroll-footer><div aria-hidden="true" class="pointer-events-none absolute bg-surface"></div>
          <button class="bg-surface">Keep native control</button>
        </div>
      </div>`);
  });
  const read = () => f.page.evaluate(() => {
    const backing = document.querySelector('[data-app-shell-surface-backing]');
    const bg = selector => getComputedStyle(document.querySelector(selector));
    return {
      colors: [getComputedStyle(backing, '::before').backgroundColor,
        ...['[data-app-shell-focus-area]', '[data-dot-sidebar]', '[data-thread-scroll-footer] > [aria-hidden]'].map(s => bg(s).backgroundColor)],
      outline: getComputedStyle(backing, '::after').outline,
      gradients: ['[data-app-shell-fade]', '.from-surface'].map(s => bg(s).backgroundImage),
      button: bg('[data-thread-scroll-footer] button').backgroundColor,
    };
  });
  const initial = await read();
  assert.ok(initial.colors.every(c => c === 'rgb(21, 21, 21)'));
  assert.ok(initial.gradients.every(g => g.includes('linear-gradient')));
  assert.ok((await f.apply(payload())).ready);
  assert.deepEqual(await read(), { ...initial, colors: Array(4).fill('rgba(0, 0, 0, 0)'), gradients: ['none', 'none'] });
  const obstruction = await f.page.addStyleTag({content:'#root [data-app-shell-surface-backing]::before{background:#222!important}'});
  assert.equal((await f.status()).error, 'theme-wallpaper-obscured');
  await obstruction.evaluate(node => node.remove());
  assert.equal((await f.apply(null)).ready, true);
  assert.deepEqual(await read(), initial);
});
test('unknown native layout and undecodable background are not reported as applied', async t => {
  const f = await fixture(t);
  await f.page.locator('[data-app-shell-main-surface]').evaluate(e => e.removeAttribute('data-app-shell-main-surface'));
  let result = await f.apply(payload()); assert.equal(result.applied, false); assert.equal(result.reason, 'native-theme-surface-unavailable'); assert.equal(result.error, '');
  await f.page.locator('main').evaluate(e => e.setAttribute('data-app-shell-main-surface', 'default'));
  result = await f.apply(payload({ signature: 'bad-image', backgroundDataUrl: 'data:image/webp;base64,YmFk' }));
  assert.equal(result.applied, false); assert.equal(result.error, 'theme-image-load-failed');
  assert.equal((await f.status()).enabled, false);
  assert.equal(await f.page.locator('#gaoge-codex-theme-style').count(), 0);
  assert.equal(await f.page.evaluate(() => document.documentElement.classList.contains('electron-light')), true);
});
test('a pending image completion cannot reenable a theme after restoring native appearance', async t => {
  const f = await fixture(t);
  await f.page.evaluate(() => { window.imageFinish = null; window.Image = class { set src(value) { imageFinish = () => this.onload?.(); } }; });
  await f.page.evaluate(theme => { window.pendingTheme = window.__gaogeCodexThemeController.apply(theme); }, payload());
  await f.page.waitForFunction(() => typeof imageFinish === 'function');
  assert.equal((await f.apply(null)).enabled, false);
  const result = await f.page.evaluate(async () => { imageFinish(); return pendingTheme; });
  assert.equal(result.applied, false);
  assert.equal((await f.status()).enabled, false);
  assert.equal(await f.page.locator('#gaoge-codex-theme-style').count(), 0);
});
test('installed native bundle contains the reviewed semantic surface contracts', { skip: !process.env.CODEX_NATIVE_APP_ASAR }, () => {
  const anchors = nativeThemeAnchors(process.env.CODEX_NATIVE_APP_ASAR);
  assert.ok(anchors['data-app-shell-surface-backing']);
  assert.ok(anchors['data-thread-footer-background']);
});
test('QQ cleanup releases its own decorations when switching back to wallpaper', async t => {
  const f = await fixture(t);
  await f.page.evaluate(image => {
    window.__GAOGE_QQ2007_CSS__ = ':root.codex-dream-skin { --qq-fixture: 1; }';
    window.__GAOGE_QQ2007_UPSTREAM_COMMIT__ = 'fixture';
    window.__GAOGE_QQ2007_ASSETS__ = { iconSprite: image, assistant: image, qqShow: image };
  }, wallpaper);
  const qq = await f.apply(payload({ id: 'qq-retro', runtime: 'qq-retro', signature: 'fixture-qq' }));
  assert.equal(qq.ready, true);
  assert.equal(await f.page.locator('#codex-dream-skin-chrome').count(), 1);
  assert.equal((await f.apply(payload())).ready, true);
  await f.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await f.page.locator('#codex-dream-skin-chrome, #gaoge-codex-qq2007-upstream-style, [data-qq2007-styled], [data-ds2007-native-dock]').count(), 0);
  assert.deepEqual(await f.page.evaluate(() => ({ dream: document.documentElement.hasAttribute('data-dream-shell'),
    sprite: document.documentElement.style.getPropertyValue('--ds2007-icon-sprite'), root: !!document.querySelector('.ds2007-app-root') })),
    { dream: false, sprite: '', root: false });
  assert.deepEqual(f.errors, []);
});
