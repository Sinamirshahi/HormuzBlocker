#!/usr/bin/env node
// Renders extension/src/icons/logo.svg into the PNG sizes the manifest uses,
// with Playwright's Chromium. Small sizes drop the islands (class "detail")
// and thicken the barrier (classes "bar", "bar-outline") so the strait and the
// barrier stay legible in the toolbar.
//
//   node scripts/render-icons.mjs

import { chromium } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const DIR = path.resolve(import.meta.dirname, '..', 'extension', 'src', 'icons');
const SIZES = [16, 32, 48, 128];

const svg = await readFile(path.join(DIR, 'logo.svg'), 'utf8');
const browser = await chromium.launch({ channel: 'chromium', headless: true });
try {
  const page = await browser.newPage({ deviceScaleFactor: 1 });
  for (const size of SIZES) {
    const small = {
      16: '.detail{display:none}.bar{stroke-width:15px}.bar-outline{stroke-width:23px}',
      32: '.detail{display:none}.bar{stroke-width:10px}.bar-outline{stroke-width:16px}',
    };
    const hideDetail = small[size] ?? '';
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<!DOCTYPE html><style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}${hideDetail}</style>${svg}`);
    const png = await page.locator('svg').screenshot({ omitBackground: true });
    await writeFile(path.join(DIR, `icon-${size}.png`), png);
    console.log(`render-icons: icon-${size}.png`);
  }
  // A large rendering for the README.
  await page.setViewportSize({ width: 256, height: 256 });
  await page.setContent(`<!DOCTYPE html><style>html,body{margin:0;background:transparent}svg{display:block;width:256px;height:256px}</style>${svg}`);
  await page.locator('svg').screenshot({ path: path.resolve(DIR, '..', '..', '..', 'docs', 'logo.png'), omitBackground: true });
} finally {
  await browser.close();
}
