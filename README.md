# HormuzBlocker

<img src="docs/logo.png" alt="HormuzBlocker logo: the Strait of Hormuz with a red barrier across it" width="96" align="right">

A Manifest V3 ad and tracker blocker for Chromium-based browsers (Chrome, Edge, Brave). It compiles the filter lists uBlock Origin uses into the browser's own blocking rules and content scripts, so blocking keeps working with the extension's background worker asleep.

**Status: version 0.1.0, every milestone of [docs/ROADMAP.md](docs/ROADMAP.md) built (M0 to M8).** What it does:
- **Network blocking** with uBlock filters, EasyList, EasyPrivacy and Peter Lowe's list. Optional: AdGuard URL Tracking, 27 regional lists (the ones for your browser's languages are switched on at install), cookie notices and other annoyances.
- **YouTube ads.** Video ads and feed ad cards are blocked the way uBlock Origin and uBO Lite do it. Scriptlets remove the ads from the player's data before YouTube reads it, because the ads come from the same servers as the videos, and cosmetic filters hide the ad slots.
- **Site-specific hiding** of leftover ad boxes (cosmetic filtering), including uBO's procedural filters.
- **Modes per site:** the popup's slider sets a site to Off, Basic (blocking only), Standard (blocking, hiding and site fixes; the default) or Complete (plus generic hiding rules that apply to every site). The dashboard sets the default for all sites.
- **Strict blocking:** opening a site that a list blocks as a whole shows a warning page first, with "Open it this time" and "Don't warn me again about this site".
- **Full Blockade:** a text-only mode. Pages load only their text and layout; images, video, scripts, fonts, frames and third-party background requests are blocked on every site except the ones where blocking is off.
- **Block element:** right-click anything and choose "Block element…", or use the popup's Block element button: the element is selected, you choose how wide the rule should be (with a live count and a preview), and Hide makes it disappear on that site for good. "Just this once" and the popup's Zap button remove elements until the page reloads. Keyboard shortcuts can be assigned at chrome://extensions/shortcuts.
- **List updates:** the bundled lists update in the browser, on each list's own schedule (every 8 hours for uBlock's quick fixes, every few days for the rest), or at once with "Update now" in the dashboard's Lists tab. An update is applied as changes on top of the lists built into the extension; "Use the bundled version" takes it back. Updated scriptlets (most YouTube fixes) need "Allow User Scripts" switched on for the extension.
- **Subscribed lists:** add any filter list by its address in the Lists tab. It updates like the bundled lists; the planner shows how the browser's rule budget is shared, and the order of your lists decides which one is cut when it runs out. Lists are untrusted unless you tick "Trust this list".
- **Scriptlets in your own filters and subscribed lists** (`##+js(…)`, and exceptions to a list's scriptlets) need "Allow User Scripts" switched on for HormuzBlocker on the browser's extensions page.
- **Firewall:** uBlock Origin's dynamic filtering. In the popup ("Firewall"), block or allow types of requests and the hosts a page contacted, for all sites or this one; changes are temporary until you save them, and "Allow this site for 15 minutes" ends by itself. The dashboard's Firewall tab edits the rules as text and imports uBO's "My rules".
- **Logger:** the popup's "Logger" shows every request of your tabs, what happened to it, and the filter, list and line or the rule responsible, labelled by how sure that answer is: "exact" (the browser named the rule; unpacked builds), "exact rule" (the browser's matched rules paired by time), or "predicted" (the filter text, checked by adblock-rust; shown next to an exact answer when the two disagree). Rows offer an exception, a block, or the URL tester.
- **Breakage Doctor:** something on a page does not work? The popup's "Doctor" reloads the page a few times, asks each time whether it works, and finds the filter or rule behind it (seven reloads for 30 suspects). It then offers the exception for that site, and a report for the list's maintainers.
- **Tools tab:** the URL tester (what would happen to one request, and which rule decides), the traffic journal (the last 5,000 requests, kept on this computer, off by default), and "Try this list", which checks a list against the journal before you use it.
- **Show hidden:** the popup's "Show hidden" outlines everything the filters hide on the page and names each filter and its list; "Keep showing on this site" makes an exception, and your own rules can be deleted from there.
- **Your own filters:** the dashboard's My filters tab takes filters in uBlock Origin's syntax (a uBO "My filters" export imports as it is) and shows for every line whether it is used and why not. The popup lists your rules for the current site, with on/off, delete and undo. Your filters take precedence over every list.
- **Privacy switches** (dashboard, Privacy tab): remove tracking parameters (utm_source, fbclid, gclid and others) from page addresses; send Global Privacy Control (the `Sec-GPC` header and `navigator.globalPrivacyControl`); block pings and security-policy reports.
- **Pause this tab** (popup): nothing is blocked or hidden in that tab until you resume it or close it.
- **Profiles and schedules** (Profiles tab): save the lists, the default mode, the privacy switches and your firewall rules for all sites as a profile ("Focus", "Relaxed"), switch between them, and let a schedule switch them on set days and times, also with no window of the extension open.
- **Backup** (Backup tab): your whole configuration as one file, and import of it or of a uBlock Origin backup (its My filters, My rules and trusted sites). You see what would change before anything is written.
- **For administrators:** lists, trusted sites and privacy switches can be set and locked by policy (`storage.managed`; schema in `extension/managed_schema.json`).
- **Dashboard:** manages all of the above.

## Install

The extension is not in any web store, so each browser loads it as an unpacked folder.

### From a release (the quickest way)

1. Download `hormuzblocker-<version>.zip` from the [Releases page](https://github.com/Sinamirshahi/HormuzBlocker/releases).
2. Unzip it into a folder of its own (one folder per browser).
3. Load that folder as in step 2 below ("Load it").

A release holds the lists that may be passed on (not Peter Lowe's). It does not update itself: for a new version, unzip it over the same folder and click **Reload** on the extension's card. `npm run release` makes the archive from the source.

### 1. Build it

You need Node 22 or newer and Rust (stable). From the project folder:

```powershell
npm install
npx playwright install chromium   # the build uses it to check every regex rule
npm run fetch-lists                # downloads the filter lists
npm run build-rulesets             # compiles them (about a minute)
npm run package                    # release\chrome, release\edge, release\brave
```

Each browser gets its own copy. Browsers write files into an unpacked extension's folder, so two browsers must not share one folder.

### 2. Load it

| Browser | Open | Then |
|---|---|---|
| Google Chrome | `chrome://extensions` | Switch on **Developer mode** (top right), click **Load unpacked**, choose `release\chrome` |
| Microsoft Edge | `edge://extensions` | Switch on **Developer mode** (left), click **Load unpacked**, choose `release\edge` |
| Brave | `brave://extensions` | Switch on **Developer mode** (top right), click **Load unpacked**, choose `release\brave` |

Then pin HormuzBlocker to the toolbar (puzzle-piece icon). The badge shows how many requests it blocked on the current page.

**Brave:** Brave Shields also blocks ads. Running both works, but if a site breaks, try it with one of them switched off for that site.

### 3. Check that it works

- **News site:** open one you know shows ads. The toolbar badge should count blocked requests, and the popup shows the count for the page.
- **YouTube:** open a video. It should start without a pre-roll ad, and the home page should show no "Sponsored" cards.

If you were already on YouTube, reload the tab once after installing.

## Use

- **Popup:** shows whether blocking is on for the current site. **Turn off here** trusts the site and everything it loads, until you turn it back on; **Pause this tab** does the same for one tab only. Reload the page to apply the change. Hover over a button, or over a **?**, for what it does. The icons at the top open the logger, the Breakage Doctor and the dashboard.
- **Full Blockade** (popup checkbox): only the text and layout of pages are loaded, which saves data and stops most page scripts. It does not make you invisible: the page and its stylesheets are still fetched as usual, so the sites still see your visit. Pages that build their text with JavaScript stay empty; turn blocking off for such a site and it loads normally again, Full Blockade or not. Images and videos opened directly in a tab are blocked too; PDFs and downloads are not. A few sites deliver their pages through their own background script (a service worker); on those, some of the page's own scripts still run. Pages already open change when you reload them. While it is on, the toolbar badge is red and the dashboard shows a banner with **Turn off Full Blockade**.
- **Dashboard** (popup → Dashboard, or the extension's Options):
  - **Lists:** list updates (automatic on or off, **Update now**, what each list's update changed, **Use the bundled version**), and enable or disable filter lists. The bars show how much of the browser's rule budget they use.
  - **My filters:** your own filters, with a status for every line.
  - **Firewall:** your firewall rules as text, and import of uBO's "My rules".
  - **Sites:** the default mode, strict blocking, and the sites where blocking is off.
  - **Privacy:** the privacy switches.
  - **Profiles:** profiles and their schedules.
  - **Tools:** the logger, the traffic journal, the URL tester and "Try this list".
  - **Backup:** export and import of your configuration, and of a uBlock Origin backup.
  - **About:** versions, licences and list credits.

## Update the filter lists

The extension updates its lists by itself (see the dashboard's Lists tab), and **Update now** checks at once, for example when YouTube ads come back. Updated scriptlets, which carry most YouTube fixes, need **Allow User Scripts** switched on for HormuzBlocker on the browser's extensions page.

An update is applied on top of the lists built into the extension, within a budget that lasts about a year. To start again from fresh lists (the Lists tab asks for it when a list has changed too much), rebuild:

```bash
npm run update-lists
```

Then click **Reload** on the extension's card in each browser. The folders keep their location, so your settings stay.

## What MV3 cannot block

Chromium's Manifest V3 has no programmable request blocking. HormuzBlocker compiles every filter it can express exactly and reports the rest per list; see each list's numbers in the dashboard. What can't be expressed:
- popup-only filters;
- filters that depend on the server's IP address or CNAME;
- `redirect-rule`;
- regex-based parameter removal;
- domain lists written as `example.*`.

HormuzBlocker never widens a filter to make it fit.

## Licences

HormuzBlocker is free software under the GNU GPL, version 3 or later ([LICENSE](LICENSE)). The scriptlets and redirect resources are uBlock Origin's own (GPL-3.0), vendored unchanged; `extension/vendor/ubo/VENDOR.json` records the commit.

| Filter list | Authors | Licence |
|---|---|---|
| EasyList, EasyPrivacy | The EasyList authors | GPL-3.0-or-later or CC BY-SA 3.0 |
| uBlock filters | uBlock Origin filter authors | GPL-3.0 |
| AdGuard URL Tracking | AdGuard | GPL-3.0 |
| Peter Lowe's list | Peter Lowe | Not for any use that makes money |

Peter Lowe's list is included in personal builds. `npm run build-rulesets -- --distributable` leaves it out.

## Development

Read [CLAUDE.md](CLAUDE.md) for commands and working rules, then the [design](docs/DESIGN.md), [roadmap](docs/ROADMAP.md) and [platform checks](docs/VERIFIED.md).
