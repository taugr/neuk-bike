import { expect, test, type Page } from '@playwright/test';
import {
  expectRenderedBasemap,
  installOfflineMapFixture,
} from './offline-map-fixtures';

test.use({
  serviceWorkers: 'block',
  hasTouch: true,
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
});
const url = '/?mockGps=55.9533,-3.1883,5';

async function blockWebGL(page: Page, antialiasOnly = false) {
  await page.addInitScript((onlyAntialias) => {
    const original = HTMLCanvasElement.prototype.getContext;
    window.addEventListener('restore-webgl', () => {
      HTMLCanvasElement.prototype.getContext = original;
    });
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      ...args: Parameters<typeof original>
    ) {
      if (args[0] === 'webgl2' && (!onlyAntialias || args[1]?.antialias))
        return null;
      return original.apply(this, args);
    } as typeof original;
  }, antialiasOnly);
}

test('an antialiasing failure retries flat without changing saved terrain', async ({
  context,
  page,
}) => {
  await installOfflineMapFixture(context);
  await page.addInitScript(() =>
    localStorage.setItem('bike-neuk-map-3d', 'true'),
  );
  await blockWebGL(page, true);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(url);
  const map = page.getByTestId('parking-map');
  await expect(map).toHaveAttribute('data-map-initializing', 'false');
  await expect(map).toHaveAttribute('data-map-pitch', '0');
  await expect(map).toHaveAttribute('data-map-terrain', 'none');
  await expect(page.locator('.parking-marker').first()).toBeVisible();
  await expectRenderedBasemap(page);
  expect(
    await page.evaluate(() => localStorage.getItem('bike-neuk-map-3d')),
  ).toBe('true');
  expect(errors).toEqual([]);
});

test('unavailable WebGL leaves the parking list usable without a rejected startup', async ({
  context,
  page,
}) => {
  await installOfflineMapFixture(context);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await blockWebGL(page);
  await page.goto(url);
  await expect(page.getByTestId('parking-list')).toBeVisible();
  await expect
    .soft(page.getByText('Loading map...', { exact: true }))
    .toHaveCount(0);
  expect(errors).toEqual([]);
  await expect(
    page.getByRole('status').filter({ hasText: 'Map unavailable' }),
  ).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('restore-webgl')));
  await page
    .getByRole('button', { name: 'Retry', exact: true })
    .click({ timeout: 5000 });
  await expectRenderedBasemap(page);
  await expect(page.locator('.parking-marker').first()).toBeVisible();
  expect(errors).toEqual([]);
});

test('stalled tile metadata falls back to a flat map with pins and retries', async ({
  context,
  page,
}) => {
  test.setTimeout(40_000);
  const fixture = await installOfflineMapFixture(context);
  // Leave the first TileJSON request unresolved. No error or online event fires.
  await page.route('https://tiles.openfreemap.org/planet', () => {}, {
    times: 1,
  });
  await page.goto(url);
  const map = page.getByTestId('parking-map');
  await expect(page.locator('canvas.maplibregl-canvas')).toHaveCount(1);
  await expect(map).toHaveAttribute('data-map-initializing', 'false', {
    timeout: 24_000,
  });
  await expect(page.locator('.parking-marker').first()).toBeVisible();
  await expect(map).toHaveAttribute('data-map-pitch', '0');
  await expectRenderedBasemap(page);
  expect(
    fixture.requests.filter((value) => value.includes('/styles/')),
  ).toHaveLength(2);
});

test('a second stalled TileJSON request retries without hiding parking pins', async ({
  context,
  page,
}) => {
  const fixture = await installOfflineMapFixture(context);
  let requests = 0;
  await page.route('https://tiles.openfreemap.org/planet', (route) => {
    requests += 1;
    if (requests > 2) return route.fallback();
  });
  await page.clock.install();
  await page.goto(url);
  await expect.poll(() => requests).toBe(1);
  await page.clock.fastForward(21_000);
  await expect(page.locator('.parking-marker').first()).toBeVisible();
  await expect.poll(() => requests).toBe(2);
  await page.clock.fastForward(21_000);
  await expect(page.locator('.parking-marker').first()).toBeVisible();
  await page.clock.fastForward(5_100);
  await expect.poll(() => requests, { timeout: 7000 }).toBe(3);
  await expectRenderedBasemap(page);
  expect(
    fixture.requests.filter((value) => value.includes('/styles/')),
  ).toHaveLength(3);
});
