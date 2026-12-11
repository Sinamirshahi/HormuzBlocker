# HormuzBlocker: platform checks (M0)

Results of the M0 checks in [ROADMAP.md](ROADMAP.md), run on 2026-12-10. Each entry gives the method, what was observed, and what changed in [DESIGN.md](DESIGN.md) as a result.

**Environment.** Windows 11. Playwright 1.65.2 with its bundled Chromium 159.0.8154.6, headless. Cross-browser run: Microsoft Edge 158.0.4370.61, Brave 158.1.100.62 (Chromium 158), Google Chrome 149.0.7827.156. Re-run on Fedora Linux 43 the same day, with the same results (see "Linux re-check" below).

**Where the evidence lives.** Every check except 7 is an end-to-end test under `extension/test/e2e/m0/`, named by check number. The tests assert the observed behaviour, so a browser update that changes it fails the suite. Check 7 is `scripts/m0/bench-analyzer.mjs` plus the Rust tests in `crates/hormuz-wasm`. Check 4's packed-build question was settled by reading the Chromium source, not by observation.

**Test setup.** One local HTTP server answers for fake hostnames (`site-a.test`, `sub.site-a.test`, `site-b.test`, `ads.test`, `cdn.test`), mapped to 127.0.0.1 with `--host-resolver-rules`. "Blocked" means "the request never reached the server". Rules under test are installed as session or dynamic rules through the service worker.

## Summary

| # | Check | Result | Design change |
|---|-------|--------|---------------|
| 1 | `topDomains` | Works as documented. For `main_frame`, the top domain is the **destination**. Service-worker requests fall back to the initiator. | Fact recorded; no change needed |
| 2 | Trusted-site rule pair | Works; both halves are required | None |
| 3 | `allow` vs `modifyHeaders`; redirect re-matching | `allow` at ≥ priority stops `modifyHeaders`. Redirected requests are re-matched, **but a strip rule that still matches becomes a no-op that shadows lower-priority blocks**. | **removeparam encoding changed** (section 5) |
| 4 | `getMatchedRules` | Works with the feedback permission. Quota of 20 per 10 minutes applies even with it; gesture calls are exempt. Packed builds: allowed (from source). | Fact recorded |
| 5 | `webRequest` on DNR-blocked requests | `onBeforeRequest` then `onErrorOccurred` with `net::ERR_BLOCKED_BY_CLIENT` | Fallback not needed |
| 6 | Optional `webRequest` gate | Granted with no prompt and available at once. After one worker restart, the top-level gate registers, and requests wake the worker. | Small addition (section 12) |
| 7 | adblock-rust as WASM | Builds unmodified. 2.7 MB. EasyList engine in 219 ms, 20 µs per check. Snapshots keep filter text. | Fallback not needed |
| 8 | WASM under the extension CSP | Works in the worker and in pages. **The MV3 default CSP blocks WASM.** | None (manifest already declares it) |
| 9 | `userScripts` | Toggle takes effect live. MAIN world at `document_start` runs before the page's first script. `execute()` exists. | None |
| 10 | User-origin CSS via the worker | Awake: median 13 to 17 ms, before first paint. **Asleep: median 200 to 400 ms, always after first paint.** A sheet adopted by the content script applies synchronously. | **Cosmetic injection changed** (section 8) |
| 11 | Static ruleset limits | 329,999 available on a clean profile. Regex limit spans rulesets, and the excess ruleset is silently left off. **One invalid rule stops the extension loading.** | **Build validation added** (sections 5, 6, 17) |
| 12 | Optional `userScripts` / `sidePanel`; other browsers | Both can be optional, neither warns. Optional `userScripts` still needs the toggle. Edge and Brave load the build; branded Chrome does not. | Both stay required (section 15) |
| 13 | Redirect to a web-accessible resource | Works for scripts and images | None |

## 1. `topDomains` and `excludedTopDomains`

Test: `01-top-domains.spec.ts`.

- A block rule with `topDomains: ['site-a.test']` and `requestDomains: ['ads.test']` blocked ads.test on site-a.test and on sub.site-a.test. That covered both the page's own request and a request from a cross-origin cdn.test frame. On site-b.test nothing was blocked, either directly or in the frame.
- The rule also matches the `sub_frame` request itself.
- `excludedTopDomains: ['site-a.test']` gives the exact complement.
- **`main_frame` (undocumented).** The top domain of a navigation is the domain being navigated **to**. A rule naming site-b.test blocked both a typed navigation and a link click from site-a.test to site-b.test. A rule naming site-a.test blocked loading site-a.test itself, but not navigating from site-a.test to site-b.test. For `main_frame`, `topDomains` therefore behaves like `requestDomains`.
- **Service-worker requests** (no top-level frame): `topDomains: ['site-a.test']` blocked a fetch made by site-a.test's service worker, and `topDomains: ['site-b.test']` did not. The initiator's domain is used, as documented. `initiatorDomains` gives the same result.

Design: the fallback ("use `requestDomains` for `main_frame`") stays, because `requestDomains` states the intent plainly and the `main_frame` behaviour is undocumented. Nothing in the design depends on the observed behaviour.

## 2. Trusted-site rule pair

Test: `02-trusted-site.spec.ts`.

The pair from section 8 sat at priority 5000: `allowAllRequests` on `main_frame` with `requestDomains`, plus `allow` with `topDomains`. It allowed everything on site-a.test and sub.site-a.test against a list block on ads.test: direct requests, a cdn.test frame's requests, the page's service worker, and site-a's own document under a `$document`-style block. On site-b.test everything stayed blocked.

Each half was also tested alone:
- `allowAllRequests` alone does **not** cover the page's service-worker requests.
- `allow` + `topDomains` alone does not cover the document itself, because rules without `resourceTypes` exclude `main_frame`.

The pair is needed as designed.

## 3. Priorities: `allow` vs `modifyHeaders`, and redirect re-matching

Test: `03-priorities.spec.ts`.

**`allow` vs `modifyHeaders`.** A `modifyHeaders` rule at priority 25 set a request header on cdn.test requests:

| Allow rule | Header modified? |
|---|---|
| `allow` 20 | yes |
| `allow` 25 | **no** |
| `allow` 30 | no |
| page `allowAllRequests` 5000 | no |
| page `allowAllRequests` 20 | yes |

An `allow` at equal or higher priority stops it. `modifyHeaders` at 25 does not stop a `block` at 10 for the same request. Header rules never shadow blocks.

**Redirect re-matching.** A `queryTransform` redirect (strip `utm_source`, priority 25) was combined with a block (priority 10) matching only the stripped URL.

- When the strip rule's condition required the parameter (`urlFilter: 'utm_source='`), the stripped request was blocked. **Redirected requests are matched again.**
- When the strip rule's condition still matched the stripped URL, the request went through **unblocked**. On re-matching, the strip rule wins again at 25, its transform changes nothing, and lower-priority rules are never consulted.
- The same happened for a URL that **never had the parameter**. A broad strip rule disables every lower-priority block rule for all URLs it matches.

**Design change (section 5, removeparam).** `removeparam=name` compiles to two redirect rules whose `urlFilter` requires the parameter: `?name=` (first position) and `&name=` (later positions), with `isUrlFilterCaseSensitive: true`. This was verified:
- The parameter was stripped in first and later positions.
- A block applied whether or not the parameter was present.
- An upper-case variant was left alone rather than turned into a no-op.

The general rule now in section 5: a redirect with a URL transform must never match its own output.

## 4. `getMatchedRules`

Test: `04-matched-rules.spec.ts`. Packed-build question: Chromium source, main branch, read 2026-12-10.

- **Return value.** Each entry is `{ rule: { ruleId, rulesetId }, tabId, timeStamp }`, with no URL. Static rules report their ruleset id (`test-smoke`), dynamic rules report `_dynamic`.
- **Quota.** The 21st call within the interval failed with "This request exceeds the MAX_GETMATCHEDRULES_CALLS_PER_INTERVAL quota.", **even with `declarativeNetRequestFeedback`**. A call from a click handler then succeeded: user-gesture calls are exempt.
- **Packed builds (from source, not observed).**
  - `getMatchedRules` checks only `HasDNRFeedbackPermission`, in `declarative_net_request_api.cc` and `utils.cc`. Recording matched rules is likewise gated by the feedback permission (or `activeTab` for a tab), in `action_tracker.cc`. `_api_features.json` declares no entry, and so no location restriction, for `getMatchedRules`. **It works in packed builds.**
  - By contrast, `_api_features.json` gives both `declarativeNetRequest.onRuleMatchedDebug` and `declarativeNetRequest.testMatchOutcome` the setting `"location": "unpacked"`.
  - The quota's only exemption in code is `ShouldSkipQuotaLimiting() { return user_gesture() || … }`.

Testing pitfall: Playwright's `page.evaluate()` runs with a user gesture, so a "no gesture" call must come from the service worker.

Design: tier 2 attribution (section 9) stands. Calls without a gesture must stay within 20 per 10 minutes, which is what "at most once every 30 seconds" gives.

## 5. `webRequest` events for requests blocked by our own rules

Test: `05-web-request.spec.ts`. Listeners ran in an extension page, as the logger will.

- Blocked request: `onBeforeRequest`, then `onErrorOccurred` with `error: "net::ERR_BLOCKED_BY_CLIENT"`, plus type, tab id and initiator.
- Request redirected by `queryTransform`: `onBeforeRequest`, then `onBeforeRedirect` with `statusCode: 307` and `redirectUrl`. The new URL then gets its own `onBeforeRequest` and `onCompleted`.

Design: the logger can show blocked requests from `webRequest` alone. The fallback is not needed.

## 6. Optional `webRequest` and the top-level gate

Test: `05-web-request.spec.ts`.

- `permissions.request({ permissions: ['webRequest'] })` from a click resolved `true` with **no prompt**, because `webRequest` carries no warning.
- `chrome.webRequest` appeared at once in the open page **and in the running worker**, with no reload.
- The running worker evaluated its gate before the grant, so it had no listener. After one restart, the gate saw the API and registered `onBeforeRequest`. With the worker then stopped, loading a page **woke it**, and the listener recorded the request.

Design (section 12): add a `permissions.onAdded` handler that also registers the observer listeners in the current worker instance, so observation starts at once rather than at the next worker start.

Testing pitfall: Playwright does not report a stopped worker as closed, and keeps one `Worker` handle across restarts (`evaluate` reaches the new instance). The `WorkerMonitor` helper in `support/fixtures.ts` follows worker status through the DevTools `ServiceWorker` domain and stops it with `ServiceWorker.stopWorker`.

## 7. adblock-rust compiled to WASM

Method: `crates/hormuz-wasm` wraps `adblock` 0.13.6 with `wasm-bindgen` 0.2.130 (Analyzer: `fromFilters`, `check`, `toBytes`, `fromBytes`). It is built with `cargo build --target wasm32-unknown-unknown --release` and `wasm-bindgen --target web`, then measured in Node 24 by `scripts/m0/bench-analyzer.mjs`. Rust tests cover verdicts and snapshot round trips natively.

- The crate builds for `wasm32-unknown-unknown` **with no changes or extra features**. The browser-side binding layer is ours (adblock-rust's npm package is a native Node addon).
- `hormuz_wasm_bg.wasm`: **2.7 MB** (`opt-level = "s"`, LTO; `wasm-opt` not yet applied). Instantiation: 10 to 20 ms.

| Filters | Engine build | Per check | Snapshot | Snapshot load |
|---|---|---|---|---|
| EasyList (82,518 lines) | 219 ms | 20 µs | 6.0 MB | 10 ms |
| core: uBO filters + EasyList + EasyPrivacy + Peter Lowe (158,650 lines) | 693 ms | 30 µs | 13.6 MB | 15 ms |

- Debug mode returns the matching filter text, and the exception text when an exception wins.
- **The filter text survives a snapshot round trip** (`snapshot_round_trip_keeps_filter_text`). The logger's IndexedDB cache (section 9) works as designed.

Design: D5 stands and its fallback is not needed. The numbers go into section 9.

## 8. WASM under the extension CSP

Test: `08-wasm.spec.ts`.

- With `script-src 'self' 'wasm-unsafe-eval'`, the module instantiated in the service worker (89 ms including fetch) and in an extension page. The Analyzer returned the correct verdict in both.
- An extension with **no** `content_security_policy` failed: "WebAssembly.compile(): … neither 'wasm-eval' nor 'unsafe-eval' is an allowed source of script … script-src 'self'". **The MV3 default does not allow WASM.**

Design: section 15 already declares `'wasm-unsafe-eval'`. Now recorded as required.

## 9. `userScripts`

Test: `09-user-scripts.spec.ts`.

- With "Allow User Scripts" off (the default), `chrome.userScripts` is undefined in the worker.
- Switching it on (`chrome://extensions/?id=<id>`, row `#allow-user-scripts`) made the API available **in the running worker, without a restart**. `userScripts.execute` exists.
- A user script registered with `world: 'MAIN'`, `runAt: 'document_start'` ran before the page's first inline script in `<head>` (the inline script saw its global).

Design: D8 and section 8 stand.

## 10. User-origin CSS through the worker

Test: `10-insert-css.spec.ts`. A registered `document_start` content script sends CSS to the worker, which calls `scripting.insertCSS({ origin: 'USER' })` for the sender's frame. The test measures the time from content-script start until the call resolves, compared with first contentful paint. 5 runs each.

| Worker | Median (two runs) | Max | CSS in place before first paint |
|---|---|---|---|
| awake | 17 ms / 13 ms | 56 ms | 5 of 5, both runs (first paint ≈ 40 to 60 ms) |
| asleep | **414 ms / 197 ms** | 603 ms | **0 of 5, both runs** |

The worker is asleep for the first page after about 30 seconds idle, which is the common case. Ads would visibly flash for a few hundred milliseconds.

**Provisional path, also tested.** The content script built a `CSSStyleSheet` in its isolated world and added it to `document.adoptedStyleSheets` at `document_start`. The rule was in effect **synchronously, 1.4 ms after script start**. The page's main world can see that adopted sheet (`document.adoptedStyleSheets.length` is 1), so it is detectable and removable by the page. It **cannot** see the user-origin sheet in `document.styleSheets`.

**Design change (section 8).** The provisional path becomes the primary one:
1. `cosmetic.js` applies the selectors it computes from local data **itself, synchronously**, through an adopted stylesheet.
2. Only then does it ask the worker for the user-origin sheet.
3. It removes the provisional sheet once the worker confirms.

No first paint waits on the worker, and the page can see the provisional sheet only for that short window.

## 11. Static rulesets

Test: `11-static-rulesets.spec.ts`. Each case used a small ad-hoc extension.

- **Available count:** `getAvailableStaticRuleCount()` returned **329,999** with one rule enabled. That is 30,000 guaranteed plus a global pool of 300,000, matching the historical figure.
- **Regex limit across rulesets:** two rulesets of 600 regex rules each, both `enabled: true` in the manifest. After loading, only the first was enabled. The second was **left disabled silently**. Enabling both with `updateEnabledRulesets` failed with "The set of enabled rulesets exceeds the regular expression rule count limit."
- **Invalid rules:**

| Invalid rule in a static ruleset | Result |
|---|---|
| non-ASCII `urlFilter` | **extension fails to load** |
| regex with lookahead (not RE2) | **extension fails to load** |
| regex over the memory limit | loads; the rule is skipped silently |
| unknown action type | loads; the rule is skipped silently |

  These were observed with unpacked extensions; a packed build may skip instead of failing. Either way, rules are lost without notice.
- `getEnabledRulesets()` does not wait for ruleset loading; right after startup it can return `[]`. The test fixtures poll (`waitForRulesets`).

**Design changes.** Every static rule is validated at build time, which turns a load failure into a build failure:
- Section 5: `scripts/validate-regex.mjs` runs every regex through Chromium's `isRegexSupported()`, which also catches the memory limit.
- Section 17: the e2e suite loads the built extension, so any rule that fails validation fails CI.
- Section 6: the regex budget of all default-enabled rulesets together must stay under 1,000, because the browser silently leaves the excess ruleset off at install.

## 12. Permissions, install warnings, other browsers

Tests: `12-permissions.spec.ts`, and `12-cross-browser.spec.ts` (opt-in: `HZ_CROSS_BROWSER=1`). Warnings come from `management.getPermissionWarningsByManifest`.

| Manifest | Install warnings |
|---|---|
| full manifest (section 15) | "Read and change all your data on all websites" (only this one) |
| only `declarativeNetRequest` | "Block content on any page" |
| only `declarativeNetRequestFeedback` | "Read your browsing history" |
| only `scripting`, `activeTab`, `userScripts`, `sidePanel`, `webRequest`, `storage`, `unlimitedStorage`, `alarms` | none |

The host permission's warning covers the others. The feedback permission's warning is subsumed by it in the full manifest.

- `userScripts` and `sidePanel` can both be optional permissions, granted from a click without a prompt. `sidePanel`'s API appeared at once. **`userScripts` stayed undefined after the grant**, because the toggle is still required.

Cross-browser (same test build, fresh temporary profile):

| Browser | Chromium | Loads unpacked via `--load-extension` | `sidePanel` | `topDomains` accepted | Available static rules |
|---|---|---|---|---|---|
| Playwright Chromium | 159 | yes | yes | yes | 329,999 |
| Google Chrome | 149 | **no** (ignored in branded builds) | n/a | n/a | n/a |
| Microsoft Edge | 158 | yes | yes | yes | 329,999 |
| Brave | 158 | yes | yes | yes | 329,999 |
| Opera, Vivaldi | n/a | not installed, not tested | | | |

Design: `userScripts` and `sidePanel` stay **required** (section 15). They add no warning, and making `userScripts` optional would add a second step before the toggle.

## 13. Redirect to a web-accessible resource

Test: `13-redirect-war.spec.ts`.

`redirect.extensionPath` (priority 11, over a block at 10) served `/war/hz-test-marker.js` for a script request and `/war/hz-test.svg` for an image request.
- The script's `onload` fired, and the redirected script ran while the original did not.
- The image loaded at the resource's size.
- Neither request reached the server.

Design: `redirect=` (section 5) stands.

## Later findings (M1 and M2)

Found while building the compiler and the extension shell. Each item is covered by a test.

**Domain lists accept IPs and bracketed IPv6** (M1, `scripts`-side probe; `m2/install.spec.ts`).
- `updateSessionRules` accepted all of these in both `excludedInitiatorDomains` and `requestDomains`: `[::1]`, `::1`, `[::]`, `127.0.0.1`, `0.0.0.0`, `localhost`, `local`, a punycode host, and a host with `_`.
- A rule with `requestDomains: ["127.0.0.1"]` blocked a request to `http://127.0.0.1:PORT/…` and nothing else.
- Design: the compiler puts IP hosts into `requestDomains` and keeps `~[::1]` exclusions (DESIGN.md section 5).

**Chrome writes into an unpacked extension's folder** (M2).
- Loading an unpacked extension creates `_metadata/generated_indexed_rulesets/_rulesetN` inside the extension folder; about 6 MB for the test build.
- Three test browsers loading the same folder in parallel failed to load the extension in 3 to 4 of 24 launches: no extension target at all, and an empty `chrome://extensions`. This was the cause of M0's one unidentified intermittent failure.
- Design: each test browser loads a private copy; `npm run package` produces one folder per browser (DESIGN.md sections 2 and 17).

**Rule matches show up on every page** (M2, `m0/04-matched-rules.spec.ts`). uBO's privacy list sets Permissions-Policy on every document (`*$permissions=browsing-topics=()`, `join-ad-interest-group=()`, … ten rules). `getMatchedRules` therefore reports `core` matches for any page; tests filter by ruleset.

**Startup timing** (M2). With the core ruleset (18,000 rules, 4.6 MB JSON), measured over a fresh profile:
- the service worker appears within 0 to 120 ms of launch;
- `core` is enabled 120 to 280 ms later.

**Production build across browsers** (M2, `m0/12-cross-browser.spec.ts` with `HZ_EXT_DIR=dist`):

| Browser | Loads | Default rulesets enabled | Ad script matched by `core` |
|---|---|---|---|
| Chromium 159 | yes | `core`, `peter-lowe` | yes |
| Edge 158 | yes | `core`, `peter-lowe` | yes |
| Brave 159 | yes | `core`, `peter-lowe` | yes |
| Chrome 149 | via DevTools only (see below) | not observed | not observed |

**Branded Chrome 149.**
- `--load-extension` is ignored, also with `--disable-features=DisableLoadExtensionCommandLineSwitch`.
- With `--enable-unsafe-extension-debugging` over Playwright's DevTools pipe, `Extensions.loadUnpacked` loaded the production build and returned an id. Loading validates the manifest and every static rule.
- Driving the loaded extension from a test did not work (the page session cannot reach it), so Chrome is the one browser checked by hand.

**Linux re-check** (2026-12-10, Fedora Linux 43, test build, `m0/12-cross-browser.spec.ts`).
- The full suite gives the same result as on Windows: 50 passed, 7 skipped (the opt-in cross-browser tests).
- Playwright Chromium 159 and Brave 158.1.100.62 load the build: `core` and `peter-lowe` enabled, the ad script matched by `core`, 31 `hz-*` content scripts registered (the test build adds the test rulesets' scripts).
- Google Chrome 159.0.8154.58 ignores `--load-extension`, also with `--disable-features=DisableLoadExtensionCommandLineSwitch`, like Chrome 149 on Windows.
- Edge, Opera and Vivaldi are not installed there.

## M3 findings

**How YouTube ads are stopped** (researched in uBO's lists and uBO Lite's source, 2026-12-10).
- YouTube serves video ads from the same hosts as the videos, so network rules cannot separate them.
- uBO's lists instead carry about 41 YouTube scriptlet filters, which edit the player's ad data (`adPlacements`, `adSlots`, `playerAds`) in `ytInitialPlayerResponse`, `JSON.parse`, and `fetch`/XHR responses before YouTube reads it: `json-prune`, `json-prune-fetch-response`, `trusted-replace-xhr-response`, `trusted-rpfr`, `set`, `trusted-edit-inbound-object` and others.
- About 30 cosmetic filters hide feed and search ad slots.
- The `$replace=` network versions of those filters work only in Firefox.
- uBO Lite runs the same scriptlets in Chromium as registered `document_start` content scripts: one per world, framework plus per-ruleset tables. HormuzBlocker does the same with uBO's scriptlet code vendored unchanged.

**Live check** (`scripts/m3/check-youtube.mjs`, Playwright Chromium 159, fresh profiles, Austria):

| | `ytInitialPlayerResponse.adPlacements` on a monetised video | Home-feed ad cards visible |
|---|---|---|
| without the extension | 1 | 8 of 8 |
| with the production build | 0 | 0 of 8 |

The player did not reach ad playback in either headless run within 20 s, so the placements count is the meaningful signal. YouTube changes its ad delivery often; the filters change with it. Rebuilding with fresh lists (`npm run fetch-lists; npm run build-rulesets; npm run package`) is how HormuzBlocker keeps up, since lists are compiled into the extension.

**Content scripts across browsers** (`m0/12-cross-browser.spec.ts`, production build): 29 `hz-*` content scripts registered in Chromium 159, Edge 158 and Brave 159.

**Registered MAIN-world content scripts run before page scripts** (`m3/scriptlets.spec.ts`): a `set-constant` value is visible to the page's first inline script in `<head>`. The same was shown for `userScripts` in check 9.

## Full Blockade findings

Checked on 2026-12-10 on Fedora Linux 43, Playwright Chromium 159, test build (`extension/test/e2e/blockade/blockade.spec.ts`). Rule numbers are those of DESIGN.md section 11.

**What gets through** (`richPage`: one page with every kind of request; subresources on another host):

| Request | Mode off (control) | Mode on |
|---|---|---|
| the document | loads | loads |
| own and third-party stylesheet | load, styles apply | load, styles apply |
| image, external script, frame | load | blocked; the script request never reaches the server |
| inline script | runs | does not run (rule 4's CSP) |
| web font and CSS background image (from the stylesheet) | load | blocked |
| third-party `fetch` from the page | goes out | blocked |
| first-party `fetch` from the page | goes out | blocked by the CSP (no network rule blocks it) |

- `fetch()` called through Playwright's `page.evaluate` is subject to the page's CSP.
- The rules still block with an `allowAllRequests` for the page at priority 20 or 2999 and `allow` rules for the subresources' host at 131 or 2999, and the CSP stays.
- A trusted site (priority 5000 rule pair) loads everything, inline script included, so the CSP is not appended there.
- A page served from the HTTP cache (`max-age=600`, reached by a link, no new request to the server) gets the CSP too: its inline script did not run and its image did not load.

**A site's own service worker.** The first version of the mode had one block rule for everything except `main_frame` and `stylesheet`. With a pass-through worker (`respondWith(fetch(event.request))`) installed before the mode was switched on, the next page on that site failed with `net::ERR_FAILED`. `onRuleMatchedDebug` showed why: the worker's fetch of the page was `type: "xmlhttprequest"`, `tabId: -1`, `frameId: -1`, initiator the site. The rules were changed (rules 1 to 3); with them, through the same worker:

| | Mode off (control) | Mode on |
|---|---|---|
| document text | loads | loads |
| first-party stylesheet | applies | applies |
| third-party stylesheet and image | load | blocked (rule 2: `domainType: "thirdParty"` works for the worker's requests) |
| first-party image | shows | does not show; the request reached the server (rule 3 acts on response headers) |
| first-party external script | runs | does not run; the request reached the server |
| inline script | runs | **runs**, and its first-party `fetch` of text goes out: the page is not a `main_frame` response, so rule 4's CSP never reaches it |

Appending the CSP to `xmlhttprequest` responses too was considered and rejected: a worker stores the responses it fetches in its cache, so the strict CSP would stay on cached pages after the mode is switched off.

**Files opened directly in a tab** (rule 3 on `main_frame`): an image (`image/gif`) and a video (`video/mp4`) end in `ERR_BLOCKED_BY_CLIENT`; a `text/plain` file and an `application/json` file load.

**The extension's own requests** (probe, then a test).
- Without an exemption the first block rule also blocked `fetch` from the extension's service worker and from its dashboard page (`Failed to fetch`; the same request succeeded with the mode off).
- `excludedInitiatorDomains: [<extension id>]` lets both through; a web page's `fetch` to the same server stays blocked.
- A second, unrelated extension's service worker fetched successfully with the mode on: an extension's DNR rules do not apply to other extensions' requests.

**Toolbar badge.** `action.getBadgeBackgroundColor({})` returns `[0, 0, 0, 0]` before any colour is set, and the same after setting `[0, 0, 0, 0]`. The default title is the manifest's `default_title`. After a browser restart with the mode on, the badge colour is red again once the worker has started. The toolbar rendering itself was not observed (headless).

**Seen on a live page** (`en.wikipedia.org`, mode on, final rules): the article text, links, infobox and table of contents render with the site's styles; images show as their alt text or an empty frame.

**Popup text size.** The popup's text computes to 10.5 px, 75 % of the 14 px that `shared.css` sets on `:root`; the same CSS on a web page gives 14 px, so the browser shrinks text in the extension page. This predates Full Blockade; the popup's new help text inherits the same size.

## Page tools: platform probe and competitor check (2026-12-11)

For DESIGN.md section 19 (the user's own filters, the picker, zapper and reveal, and the rule that content scripts are untrusted).

**Probe.** `node scripts/m4/platform-probe.mjs` loads a throwaway extension (not HormuzBlocker) into Playwright's Chromium 159 on Fedora Linux 43, headless, and prints what the browser does. These are first observations by a script, not yet tests in the suite: M4 and M4b turn the facts they rely on into end-to-end tests (ROADMAP).

| # | Question | Observed |
|---|----------|----------|
| 1 | Does a script injected with `scripting.executeScript` (isolated world) share globals with the extension's registered content script in that frame? | Yes. |
| 2 | What storage can a content script reach by default? | `storage.local`: read and write both succeed. `storage.session`: refused ("Access to storage is not allowed from this context"). |
| 3 | Can a content script learn which element was right-clicked? | A capturing `contextmenu` listener on `window`, registered at `document_start`, ran although the page's own capturing listener calls `stopImmediatePropagation()`. `composedPath()[0]` was the element; inside an open shadow root the inner element; inside a closed one the host. The event is trusted. |
| 4 | `chrome.dom.openOrClosedShadowRoot` in a content script? | Works; returns the closed root. |
| 5 | An overlay with `popover="manual"` and a closed shadow root, shown by a content script, on a page whose own element covers the window at `z-index: 2147483647`? | The overlay's button received the click. The page sees `shadowRoot === null`. Two clicks the page synthesised on the host did not reach the button. |
| 6 | The same overlay while the page has a modal `<dialog>` open? | Outside the dialog: shown, but no click arrives (inert), whether it was shown before or after `showModal()`. Inside the dialog: the click arrives. |
| 7 | Is `navigator.locks` in a content script the extension's lock manager? | No. With `hz-config` held by an extension page, the service worker finds it busy, and a content script on a secure page is granted it at once. (Web Locks is a secure-context API, so on an insecure page a content script has none at all.) |
| 8 | Does a strict page CSP (`default-src 'none'; style-src 'none'; script-src 'none'; require-trusted-types-for 'script'`) stop a content script from styling its own elements? | No: an adopted stylesheet, a `<style>` element and a `style` attribute all applied, and `innerHTML` worked. |
| 9 | Context-menu items and the service worker | `create` with an id that exists fails ("Cannot create item with duplicate id"), also after the worker was stopped and had started again: items outlive the worker. `update` on a missing id fails ("Cannot find menu item with id …"). A command declared without `suggested_key` has an empty shortcut. |
| 10 | Limits | `storage.session.QUOTA_BYTES` is 10,485,760. `storage.local.getKeys` exists. |
| 11 | After `storage.local.setAccessLevel("TRUSTED_CONTEXTS")` and `storage.session.setAccessLevel("TRUSTED_AND_UNTRUSTED_CONTEXTS")`? | A content script is refused `storage.local` (read and write) and can read `storage.session`. Its `storage.session.get` of three keys at `document_start` took 0.8 to 3.3 ms over six loads. |
| 12 | After a browser restart, before the extension has run any code? | Both access levels are still in force. `storage.session` is empty. The context-menu item was gone (unpacked build loaded with `--load-extension`); Chromium's source (`chrome/browser/extensions/menu_manager.cc`) stores items of service-worker extensions and reads them back when the extension loads, so an installed build should keep them. The design relies on neither. |

**From documentation and source, not observed here** (read 2026-12-11):

- `contextMenus.OnClickData` has no element, coordinates or target id (`menuItemId`, `mediaType`, `linkUrl`, `srcUrl`, `pageUrl`, `frameUrl`, `frameId`, `selectionText`, `editable`). `targetElementId` exists in Firefox only. A click on an item grants `activeTab`. The `contextMenus` permission has no install warning. If an extension shows more than one item, Chrome collapses them into one parent menu. https://developer.chrome.com/docs/extensions/reference/api/contextMenus , https://developer.chrome.com/docs/extensions/reference/permissions-list
- `commands`: at most four suggested shortcuts; a command grants `activeTab`. https://developer.chrome.com/docs/extensions/reference/api/commands
- Storage access levels: "By default, `session` storage is restricted to trusted contexts … while `managed`, `local`, and `sync` storage allow access from both trusted and untrusted contexts." https://developer.chrome.com/docs/extensions/reference/api/storage/StorageArea#method-StorageArea-setAccessLevel
- Modal dialogs make every node outside the dialog inert, top-layer popovers included: https://html.spec.whatwg.org/multipage/interaction.html#modal-dialogs-and-inert-subtrees
- Native context menus cannot be automated in Playwright (https://github.com/microsoft/playwright/issues/16792). Chromium's event objects have an undocumented `dispatch()`; not tried, not relied on.

**Other blockers** (for DESIGN.md section 1; read in their repositories and documentation on 2026-12-11):

- **uBlock Origin Lite 2026.1210.1510** (`platform/mv3/extension/` in gorhill/uBlock; https://github.com/uBlockOrigin/uBOL-home).
  - Picker, zapper and "unpicker" are popup buttons; two commands without default keys; no `contextMenus` permission.
  - The picker (`js/scripting/picker.js`, `js/picker-ui.js`) builds cosmetic selectors only and saves them per hostname under `site.<hostname>` in `storage.local` (`js/filter-manager.js`). A registered content script (`css-user.js`) asks the worker, which calls `scripting.insertCSS` with `origin: "USER"`.
  - Its tool UI is an iframe from a web-accessible page (`use_dynamic_url`) inside a closed shadow root, fixed at `z-index: 2147483647` through a user-origin sheet; no popover.
  - A "sandbox" takes full uBO syntax and list subscriptions: network filters become dynamic rules; cosmetic and scriptlet filters are registered with `userScripts` and need "Allow User Scripts".
  - Strict blocking (default on) and popup filters (default on, since 2026.322) exist. 57 rulesets, 6 on by default; regional ones are enabled from `navigator.languages` and `i18n.getUILanguage()`.
- **uBlock Origin (MV2)**: `src/js/contentscript.js` records the last trusted `mousedown` position; `src/js/contextmenu.js` adds a hint from `frameUrl`, `srcUrl` or `linkUrl`; `src/js/scriptlets/epicker.js` tries the position first, then the hint. Its picker appends `! <date> <origin>` (date in the locale's medium style) and the filter to "My filters", writing the comment only when it differs from the last one (`src/js/storage.js`).
- **AdGuard Browser Extension 5.6.2 (MV3)**: "Block ads manually" from the popup and the context menu; the menu handler passes only the item id, so the clicked element is not preselected (`Extension/src/background/api/ui/context-menu/`). User rules have an editor and a list view with undo on delete. Its filtering log shows "assumed" rules in MV3 (https://adguard.com/kb/adguard-browser-extension/mv3-version/). `$popup` is not converted.
- **Brave Shields**: "Block elements" in the page's context menu starts the picker without a target (`browser/cosmetic_filters/cosmetic_filters_tab_helper.cc` in brave-core). Rules are appended as `host##selector` to one custom-filters text. Per site there is "Clear all blocked elements"; no undo for a single rule.

## List updates: probe and measurements (2026-12-11)

For DESIGN.md section 21.

**Probe.** `node scripts/m4/update-probe.mjs` loads a throwaway extension with one small static ruleset into Playwright's Chromium 159 on Fedora Linux 43, headless, next to a local server whose `/list.txt` sends an ETag and honours `If-None-Match`. First observations by a script; M4u turns the facts it relies on into tests.

| # | Question | Observed |
|---|----------|----------|
| 1 | Do the extension's own static rules apply to its service worker's `fetch`? | Yes: with a static `block` on `list.test`, the worker's fetch failed. A dynamic `allow` with `initiatorDomains: [<extension id>]`, `requestDomains: ["list.test"]`, `resourceTypes: ["xmlhttprequest"]` at priority 4500 let it through (200). A web page's fetch of `list.test` stayed blocked. |
| 2 | Fetching a list from the worker | A response without CORS headers is readable (200). With `cache: "no-store"` and the worker's own `If-None-Match: "v1"`, the worker saw `304`. With `credentials: "omit"` the server received no cookie. |
| 3 | `updateStaticRules` | After disabling rule 1, `getDisabledRuleIds` returned `[1]`; the host of rule 1 was reachable at once, the host of rule 2 still blocked. |
| 4 | Large dynamic rules | Four rules with 25,000 `requestDomains` each were added in 119 ms; one rule with 120,000 `requestDomains` was accepted too. |
| 5 | After a browser restart (the harness starts the browser with `--load-extension`) | `onInstalled` fired again with reason `install`. Disabled static rules: `[]`. The alarm was gone. Dynamic rules and `storage.local` were kept. This also explains the context-menu item that was gone after a restart in the page-tools probe. |
| 6 | `runtime.reload()` | The extension did not come back: its pages answer `ERR_BLOCKED_BY_CLIENT`. What an update or reload does to disabled static rules was therefore not observed; DESIGN.md 21.4 re-applies them on every reconciler run, so it does not depend on the answer. |

**Includes in uBlock filters.** `lists/cache/ublock-filters.txt` (fetched 2026-12-10) holds eleven `!#include` lines that the build did not follow: `filters-general.txt`, `filters-2020.txt` to `filters-2026.txt`, `ubo-link-shorteners.txt`, `filters-mobile.txt` (inside `!#if env_mobile`) and, from `privacy.txt`, `resource-abuse.txt`. Together 32,608 lines, against 10,481 lines before the first include in `filters.txt`. None of them includes another file. EasyList and EasyPrivacy have no includes.

**Drift.** `node scripts/m4/measure-drift.mjs` compiled the core ruleset from list versions of uBO's mirror `github.com/uBlockOrigin/uAssetsCDN` (files `filters/{filters,badware,privacy,unbreak,quick-fixes}.txt` with their includes, `thirdparties/easylist.txt`, `thirdparties/easyprivacy.txt`) with the current `hormuz-cli`, and compared the newest version (commit of 2026-12-10 23:59 UTC) with older ones. Rules are compared as JSON without the `id`, cosmetic and scriptlet filters without their source.

| | Rules | regex | redirect / modifyHeaders | Network filters | Hiding filters | Scriptlet filters |
|---|---|---|---|---|---|---|
| Without includes | 17,988 | 159 | 702 | 124,374 | 27,140 | 3,177 |
| With includes | 20,899 | 344 | 1,049 | 129,241 | 32,635 | 10,313 |

| Older version from | Rules removed | Rules added | regex added | unsafe added | Hiding removed / added | Scriptlet removed / added | Hosts with changed scriptlets |
|---|---|---|---|---|---|---|---|
| 2026-12-09 16:25 | 11 | 19 | 1 | 2 | 3 / 22 | 15 / 19 | 320 |
| 2026-12-07 15:03 | 17 | 29 | 3 | 4 | 7 / 47 | 35 / 57 | 647 |
| 2026-12-03 11:23 | 67 | 108 | 11 | 8 | 74 / 90 | 134 / 136 | 1,311 |
| 2026-11-26 23:46 | 143 | 203 | 13 | 18 | 159 / 172 | 324 / 292 | 5,000 |
| 2026-11-10 23:12 | 254 | 449 | 25 | 25 | 293 / 390 | 530 / 525 | 9,420 |
| 2026-10-11 20:12 | 324 | 728 | 37 | 41 | 379 / 652 | 635 / 722 | 10,497 |
| 2026-09-11 21:41 | 391 | 1,021 | 58 | 54 | 455 / 894 | 683 / 878 | 11,470 |

In every row four of the added rules are merged rules with over 1,000 domains each (about 100,000 domains together).

**The build with includes** (2026-12-11, `npm run fetch-lists && npm run build-rulesets` after the fix): core 20,859 rules from 129,454 network filters, 32,637 hiding and 10,319 scriptlet filters. Chromium's `isRegexSupported` refused 51 of the newly included regexes, which the build drops and reports (291 regex rules remain). `node scripts/m3/check-youtube.mjs dist`, live, Austria: player ad placements 1 without the extension, 0 with it; home-feed ad cards 8 visible without, 0 with, as before the fix.

**Compile cost, native.** `hormuz-cli build` for the full core (with includes): 0.96 s wall clock, 316 MB peak resident memory. The WASM figure in the service worker is the [VERIFY] of DESIGN.md 21.3.

**List headers and servers** (2026-12-11). `! Expires:` is 8 hours for `quick-fixes.txt`; 5 days for `filters.txt`, `badware.txt`, `unbreak.txt`; 7 days for `privacy.txt`; 6 days for EasyList and EasyPrivacy (which also announce `! Diff-Expires: 317 minutes`); 5 days for AdGuard URL Tracking (with a `! Diff-Path:`); none for Peter Lowe's list. `ublockorigin.github.io` and `easylist.to` both send `ETag`, `Last-Modified` and `Content-Type: text/plain; charset=utf-8`.

## M4 findings (2026-12-11)

Tests: `extension/test/e2e/m4/` in Playwright's Chromium 159, Fedora Linux 43.

- **Storage access levels** (`m4/platform.spec.ts`): with the reconciler's `setAccessLevel` calls, a content script is refused `storage.local` (read and write) and reads `storage.session`; the same after a browser restart, before the new worker has run.
- **Speed.** A user block filter stored in `storage.local` blocks a page's request in under a second (the test asserts < 1,000 ms; the compile of a few lines in WASM is part of it). A content script's `storage.session.get` of three keys takes well under 50 ms (asserted); the page-tools probe measured 1 to 5 ms.
- **Before first paint.** With the service worker stopped through DevTools, a page with a user cosmetic filter has the element hidden in its first animation frame, which runs just before the first paint: 8 of 8 runs (`--repeat-each 8`). The runtime data comes straight from `storage.session`; the worker is not involved.
- **Tampering.** Records written straight into `storage.session` (as a compromised page process could) are validated: a `:style()` with `url(` and a selector that closes a CSS rule are skipped, and the `url(` target is never requested.
- **Compile refused by Chrome.** A regex the compiler accepts and Chromium refuses (`memoryLimitExceeded`, one of the build's own rejects) is reported as `regex-chromium:memoryLimitExceeded`; the other lines apply. 5,001 single-host lines give 5,000 rules and one `over-budget` line.
- **Harness note.** A browser restart in the harness reinstalls the extension (section 2), and content scripts are registered again only by the first reconciler run; the restart test waits for it. The slow path (`storage.session` empty) is tested on its own by clearing it.

## M4b findings (2026-12-11)

Tests: `extension/test/e2e/m4b/tools.spec.ts`, Playwright's Chromium 159, Fedora Linux 43.

- **Right-click.** Playwright's right-click is a real `contextmenu` event: the recorder in `cosmetic.js` gets the element although the page stops the event in its own capturing listener, and the picker opens with that element selected.
- **Overlay.** A real click on the panel lands above a page element at `z-index: 2147483647`, and, with the page's modal `<dialog>` open, on the overlay mounted inside the dialog. With `html > * { display: none !important }` in the page, the host computes to `display: block` and spans the window. `html { display: none }` hides it, with the rest of the page.
- **Hide.** The element disappears at once (through the cosmetic runtime's `add`), the line lands under `! <date> <origin>`, and after a reload the element is hidden as the page loads. In the first animation frame it was hidden in 5 of 6 runs on its own and 4 of 6 with a second test running: the user's rules come from `storage.session`, an asynchronous read of 1 to 5 ms, which now and then loses the race with the first frame. Rules from the bundled lists do not have this race (they are packaged with the content scripts).
- **Stop it from loading.** With a port in the image's address, the narrow candidate `||cdn.test:PORT/hzt/hzasset.gif$image,domain=site-a.test` blocks the image after a reload.
- **Refusals.** `hz:tool.save` from a page with a wrong nonce, without a session, or with a line for another site, a `:style()`, an exception, a scriptlet, an `@@` rule or a network rule without `domain=`, is refused; clicks the page synthesises on the overlay host reach nothing.
- **Harness.** `chrome.commands.getAll()` also lists Chrome's own `_execute_action`. `chrome.tabs.query` does not report the address of an `about:blank` tab (no host access), so a test creates such a tab itself to know its id.

## M4u findings (2026-12-11)

- **WASM compile in the worker** (`m4u/wasm-compile.spec.ts`, settles the [VERIFY] of DESIGN.md 21.3): the full core lists (uBlock filters with includes, EasyList, EasyPrivacy; 7 MB of text) compile in the test build's service worker in 1.06 s (two runs: 1,056 and 1,061 ms). The JSON result is 18.5 MB; the module's linear memory grows to 209 MB (it never shrinks; it is released when the idle worker stops).
- **Effective rules after an update** (`m4u/updates.spec.ts`): with the bundled `test-content` ruleset and a newer version of its list served by the test server, the static rules left enabled plus the update's dynamic rules equal, as a set, the rules of a fresh compile of the new text. Adding `||added.test^` to a list that already had `||lists.test^` replaced the merged rule: two bundled rules disabled, one merged rule added.
- **Requests.** The second check sent `If-None-Match` and got `304`; no list request carried the cookie the test server had set for the list host. With a bundled filter blocking the list host, the extension's download went through (LIST_FETCH rule) and a web page's fetch of it stayed blocked. With Full Blockade on, the update downloaded too.
- **Restart.** After a browser restart in the harness (a fresh install, section 2) the reconciler restored the two disabled static rules and the dynamic rule, and compiled nothing (no WASM loaded).
- **Alarm.** With updates on "manual", no alarm exists; switched to automatic with a file due, the alarm fired with no page open and the update was applied.
- **Refusals.** An HTML page, an empty file and a file under half its bundled size were refused at download; a version with under 80 % of the build's network filters was refused at compile (`looks-truncated`); 4,001 added rules exceeded the update budget (`over-budget`). Each time the previous update stayed in force.
- **Scriptlets.** With "Allow User Scripts" off, the packaged scriptlets kept running and the Lists tab said why; after switching it on, the reconciler registered the updated set as user scripts, the packaged file was left out, and on reload the added scriptlet ran and the removed one did not.
- **Live** (`node scripts/m4/check-list-update.mjs dist`, production build, real list servers, Austria): "Update now" took 5.4 s for 19 files (7.1 MB) including compile and apply. Core had changed since the morning's build (one rule replaced); Peter Lowe's list was the bundled version; the next check was scheduled 8 hours ahead.

## M3 findings, the rest (2026-12-11)

Tests: `extension/test/e2e/m3/modes.spec.ts`, Playwright's Chromium 159.
- **Strict blocking.** A dynamic `redirect` rule with `regexSubstitution` to a web-accessible extension page (`…/ui/strict/index.html?r=core#\\0`), `regexFilter: "^https?://.*$"`, `resourceTypes: ["main_frame"]` and 92,959 `requestDomains` is accepted, and a navigation to one of those hosts lands on the page with the full URL in the fragment; the server is not reached. A list exception `@@||host^$document` (allowAllRequests at 20) wins over the redirect at 15. A session `allow` for the host's `main_frame` with `tabIds` lets that tab through and no other.
- **Generic hiding.** With the Complete mode, an element whose class appears only after a 200 ms timeout is hidden too (MutationObserver). Core's generic file is 590 KB.
- **Reconciler speed.** `getDynamicRules()` with the strict rules returns about 2.1 MB in 60 to 85 ms; one read per run brought a run with nothing to change from about 420 ms to about 115 ms.

## Lists milestone findings (2026-12-11)

- **Languages in the worker** (a throwaway probe, Playwright's Chromium 159, Fedora Linux 43, headless): with no switch, `navigator.languages` is `["en-US","en"]`, `getUILanguage()` `en-US`, `getAcceptLanguages()` `["en-US","en"]`. `--accept-lang=de-DE,de` makes `navigator.languages` and `getAcceptLanguages()` `["de-DE","de"]`; the UI language stays `en-US`. `--lang=de-DE` changes none of the three. Playwright's `locale: "de-DE"` makes `navigator.languages` `["de-DE"]` and leaves `getAcceptLanguages()` alone.
- **Licences of uBO's regional and annoyance lists** (their headers, 2026-12-11): 27 of 38 regional lists state one, all 6 annoyance lists used do. Left out for stating none: BGR-0, HRV-0, ISL-0, ITA-0, LTU-0, MKD-0, NOR-0, POL-3, ROU-1, RUS-0, RUS-1. Stated but not named by the import (personal builds only): IDN-0, IRN-0, KOR-1, THA-0; POL-0 is CC BY-NC-SA 4.0.
- **Build** (`npm run build-rulesets`, 32 rulesets): the regional rulesets have 29 (Albanian) to 5,976 (Chinese) rules; Chromium refused 44 of their regexes, dropped and reported. Cookie notices: 59 rules, 157 hiding and 2,114 scriptlet filters; other annoyances: 880 rules, 10,164 hiding filters.
- **First run** (`lists/first-run.spec.ts`): with `--accept-lang=de-DE,de` the German test ruleset (and the real German one) is enabled on the first start; with English only none is; a later start with German changes nothing; with French, a test ruleset declaring 400,000 rules is left off and reported.

## M6 findings (2026-12-11)

Tests: `extension/test/e2e/m6/`. Browser: Playwright's Chromium 159.

- **Tier 1 from a page.** `declarativeNetRequest.onRuleMatchedDebug` works when an extension page registers it (unpacked build), and its `request.requestId` is the `webRequest` request id: the logger keeps one row per request with both.
- **Tier 2.** `getMatchedRules({ minTimeStamp })` without a tab id returns the matches of every tab; paired by tab and time (3 s window, action fits outcome, filter host covers URL), each request in the test got its own rule, including a firewall rule and a merged rule.
- **Giving the permission back.** `permissions.remove({ permissions: ['webRequest'] })` called from the logger's `pagehide` takes effect: afterwards `permissions.contains` is false, and with the worker stopped, page traffic does not start it.
- **WASM in a dedicated worker.** A module `Worker` started from an extension page instantiates `hormuz-wasm` under `script-src 'self' 'wasm-unsafe-eval'`.
- **Snapshot cache, timings** (test build: core, Peter Lowe and the test rulesets; snapshot 11.6 MB):
  - building: reading and splitting the maps 110 to 160 ms, the engine 130 ms; the page is ready 320 to 350 ms after its first script;
  - reading the snapshot back in the worker: as a stored `Uint8Array` 54 ms, as a Blob 25 ms; the origin-private file system with a synchronous handle was no faster than the Blob, so the cache stays in IndexedDB as designed. In a page, the same reads take 6 to 14 ms; the worker is slower because it also compiles the WASM module (about 25 ms) at the same time;
  - `Analyzer.fromBytes`: 14 ms;
  - a cached open is ready 50 to 60 ms after the logger's first script, 62 to 75 ms after navigation start. Fetching `build.json` at page start took 30 ms, which is why the cache key comes from the reconciler's status instead.
  - With a second browser busy beside it (the e2e suite runs two), the cached open took up to 100 ms from navigation. The timing test therefore runs alone, last, and compares the fastest of five runs of each path: on a busy machine (the whole suite 2.4 times slower than usual) the medians of three gave 4.2x, the minimums of five 6.4x to 6.7x.
- **A late stylesheet** (a bug from M3, seen once in four runs of an M4 test with the worker asleep): the cosmetic script's `hz:insertCSS` woke the worker, which answered after the tab had navigated to the next page, and `insertCSS` by tab and frame id put the old page's sheet into the new document. The worker now targets the sender's `documentId`; six runs of six passed after.
- **A message key with a hyphen** (`tryHint_first-party-script`) makes Chromium refuse to load the whole extension, with no error in any worker; the extension simply does not appear. A unit test now checks the keys (`extension/test/unit/locales.test.ts`).

## M7 findings (2026-12-11)

Tests: `extension/test/e2e/m7/doctor.spec.ts`.

- **What matches every page** in a build with the bundled lists: five uBO rules `*$permissions=…` (Permissions-Policy headers on documents, `core` rules 5323 to 5331), and generic scriptlets (the scriptlet content scripts cover every page). A Doctor run therefore starts with at least six suspects that have nothing to do with the page.
- **`getMatchedRules({ tabId })` from the Start click** returns the rules of the tab's current page load and needs no quota (as M0 found for gestures).
- **A session `allow` at 9000 with `tabIds`** lifts every kind of block for that tab only: rules from static rulesets, the user's dynamic rules, the firewall, and the modifyHeaders rules.
- **Site switches do not cover the user's own hiding filters**; the Doctor's "all off" uses the runtime record's `off: ['all']`, which does.
- **`tabs.reload(tabId, { bypassCache: true })`** from an extension page, then `tabs.onUpdated` with `status: 'complete'`: Playwright's page object follows the reload, so a test can read the page's state after each step.

## M8 findings (2026-12-11)

Tests: `extension/test/e2e/m8/controls.spec.ts`; release check `scripts/m8/check-release.mjs`.

- **Sec-GPC** set by a `modifyHeaders` rule arrives at the server on the navigation and on subresources; a rule without `resourceTypes` would leave the navigation out.
- **`navigator.sendBeacon`** is a `ping` request for DNR: the ping rule blocks it.
- **Strip rules** in the removeparam encoding: `?utm_source=news&keep=1&fbclid=abc` reached the server as `?keep=1`, and the page's `location.search` is `?keep=1`; a frame URL with a parameter was stripped and then still blocked by a list rule.
- **A schedule alarm** a few seconds ahead fires in the test build (unpacked) with no extension page open, and the profile is activated and applied.
- **Export and import across two installs** (two copies of the extension, so two ids): the desired-state hash, the enabled rulesets, the dynamic rules and the content-script registrations are identical once the extension id is taken out of the rules.
- **Release archive**: Playwright Chromium 159.0.8154.6 and Brave 158.0.8127.108 load the unzipped archive, run the reconciler, and block `pagead2.googlesyndication.com` while loading an unlisted host. Google Chrome 159.0.8154.58 does not load it from the command line (no service worker), as in check 12.
- **Not checked**: Chromium 145 (no binary on the machine; its download was not allowed in this session), Microsoft Edge (not installed), managed settings in a browser (needs a policy, so administrator rights).
- **Found on the way**: the dashboard picks its tab from the address when it loads; going from `#lists` to `#backup` on an open dashboard changes only the hash (tests open a new page). The "Use the bundled version" checkbox could flip back on a re-render before storage caught up; it now shows the change at once, like the other checkboxes.

## Testing notes for later milestones

- URLs in the e2e suite carry a port (`http://ads.test:PORT/…`), so `||ads.test/path` never matches. Use `requestDomains` (or `||ads.test^`) plus a separate path filter.
- Headless extension tests need Playwright's Chromium (`channel: 'chromium'`). Branded Chrome ignores `--load-extension`. Edge and Brave accept it.
- Service workers on the fake hosts need `--unsafely-treat-insecure-origin-as-secure` (set by the fixtures).
- `page.evaluate()` carries a user gesture; worker `evaluate()` does not.
- Playwright does not report a stopped service worker; use `WorkerMonitor`.
- Never let two browsers load the same extension folder; `launchWithExtension` copies it.
- With the real rulesets enabled, name test assets so no filter list matches them (`/hzt/hzasset.gif`).
- Fixture filters for the test server must allow for the port: `||ads.test^*/path`, not `||ads.test/path`.
- The fixture list `extension/test/fixtures/lists/test-content.txt` is compiled into the test-only ruleset `test-content` by `build.mjs --profile=test`; add cosmetic and scriptlet cases there.
- A test that checks the worker is not woken must load a page on a host no hiding filter names (`quiet.test`): on `site-a.test` the cosmetic script sends `hz:insertCSS`, which wakes the worker.
- `^` is not a separator before `.`: `||ads.test^*/hzt/content-net^` matches `/hzt/content-net?t=1`, not `/hzt/content-net.gif`.
- Timing tests go in `*.timing.spec.ts`; the Playwright project `timing` runs them after the rest, alone.
