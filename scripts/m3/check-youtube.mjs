#!/usr/bin/env node
// Manual check against live YouTube: does the build stop video ads?
//
//   node scripts/m3/check-youtube.mjs [dist] [videoId]
//
// Opens a watch page twice in Playwright's Chromium with fresh profiles: once
// without the extension (baseline), once with it. For each run it reports
// whether the page's player data still carries ad placements, whether the
// player entered ad mode (.ad-showing) and how many feed ad slots are visible.
// Network results depend on YouTube's current experiments and on the region;
// run it a few times before drawing conclusions.

import { chromium } from '@playwright/test';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dist = path.resolve(process.argv[2] ?? 'dist');
const videoId = process.argv[3] ?? 'dQw4w9WgXcQ';
const headless = process.env.HZ_HEADED !== '1';

async function run(withExtension) {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'hz-yt-'));
  let ext;
  const args = ['--autoplay-policy=no-user-gesture-required', '--mute-audio'];
  if (withExtension) {
    ext = await mkdtemp(path.join(os.tmpdir(), 'hz-yt-ext-'));
    await cp(dist, ext, { recursive: true });
    args.push(`--disable-extensions-except=${ext}`, `--load-extension=${ext}`);
  }
  const context = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless, args, locale: 'en-US', viewport: { width: 1280, height: 900 } });
  try {
    // Skip the EU consent interstitial.
    await context.addCookies([
      { name: 'SOCS', value: 'CAI', domain: '.youtube.com', path: '/', secure: true, sameSite: 'Lax' },
      { name: 'CONSENT', value: 'PENDING+987', domain: '.youtube.com', path: '/', secure: true, sameSite: 'Lax' },
    ]);
    if (withExtension) {
      const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker', { timeout: 30_000 }));
      // Wait for the install-time reconciler run (content scripts registered).
      await sw.evaluate(async () => {
        for (let i = 0; i < 100; i++) {
          if ((await chrome.storage.local.get('reconciler')).reconciler) return;
          await new Promise((r) => setTimeout(r, 100));
        }
      });
    }
    const page = await context.newPage();
    const playerResponses = [];
    await page.exposeFunction('hzNotePlayer', (info) => playerResponses.push(info));
    // Observe what the page itself receives from /youtubei/v1/player, after any scriptlet.
    await page.addInitScript(() => {
      const origJson = Response.prototype.json;
      Response.prototype.json = async function () {
        const data = await origJson.call(this);
        if (/\/youtubei\/v1\/player/.test(this.url)) {
          window.hzNotePlayer({ adPlacements: Array.isArray(data?.adPlacements) ? data.adPlacements.length : 0, playerAds: Array.isArray(data?.playerAds) ? data.playerAds.length : 0 });
        }
        return data;
      };
    });
    await page.goto(`https://www.youtube.com/watch?v=${videoId}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    let adShowing = false;
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      adShowing ||= await page.evaluate(() => !!document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting')).catch(() => false);
      await page.waitForTimeout(500);
    }
    const initial = await page.evaluate(() => {
      const r = window.ytInitialPlayerResponse;
      return {
        title: document.title,
        hasPlayerResponse: !!r,
        adPlacements: Array.isArray(r?.adPlacements) ? r.adPlacements.length : 0,
        playerAds: Array.isArray(r?.playerAds) ? r.playerAds.length : 0,
        adSlots: Array.isArray(r?.adSlots) ? r.adSlots.length : 0,
        visibleAdElements: [...document.querySelectorAll('ytd-ad-slot-renderer, ytd-player-legacy-desktop-watch-ads-renderer, #player-ads, ytd-in-feed-ad-layout-renderer, ytd-companion-slot-renderer')]
          .filter((e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0)
          .map((e) => `${e.tagName.toLowerCase()}${e.id ? '#' + e.id : ''} ${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)}`),
      };
    });
    // The home page feed: ad cards among the videos.
    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
    await page.waitForTimeout(6_000);
    const feed = await page.evaluate(() => {
      const ads = [...document.querySelectorAll('ytd-rich-item-renderer:has(ytd-ad-slot-renderer), ytd-ad-slot-renderer')];
      return { feedAdCards: ads.length, feedAdCardsVisible: ads.filter((e) => getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().height > 0).length, videos: document.querySelectorAll('ytd-rich-item-renderer').length };
    });
    return { withExtension, ...initial, playerFetches: playerResponses, adShowingSeen: adShowing, ...feed };
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
    if (ext) await rm(ext, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

for (const withExtension of [false, true]) {
  console.log(JSON.stringify(await run(withExtension)));
}
