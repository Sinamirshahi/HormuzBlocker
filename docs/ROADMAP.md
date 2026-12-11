# HormuzBlocker: roadmap

Milestones, built one at a time in the order given under "Build order" below. Each one ends with something that runs and with its acceptance criteria met. Section numbers refer to [DESIGN.md](DESIGN.md).

A milestone is done when: its acceptance criteria pass, `cargo test` and the TypeScript unit tests pass, the end-to-end suite passes, and no [VERIFY] marker remains for anything the milestone depends on.

| # | Milestone | Result |
|---|-----------|--------|
| M0 | Toolchain and platform checks | Every [VERIFY] fact settled; empty extension loads |
| M1 | Filter compiler, network part | Lists compile to DNR rulesets with source maps and reports |
| M2 | Extension shell | Installs, blocks from bundled lists, per-site on/off |
| M3 | Cosmetic filtering and scriptlets (bundled lists) | Parity with a basic MV3 blocker |
| M4 | My filters | The user's own filters, compiled in the browser; content scripts cut off from the configuration |
| M4b | Page tools | Right-click "Block element…", picker, zapper, shortcuts, undo (F8) |
| M4c | Reveal | What is hidden on a page, by which filter; un-hide in one click (F8) |
| M4u | List updates | Bundled lists update in the browser, automatically and on request |
| M4d | Subscribed lists | Lists by URL, budget planner (F4) |
| Lists | More bundled lists, first run | Regional and annoyance lists, switched on from the browser's languages |
| M5 | Firewall | Per-site matrix (F1) |
| M6 | Logger and analysis engine | Explainable blocking (F2), dry run (F5) |
| M7 | Breakage Doctor | F3 |
| M8 | Profiles, schedules, privacy switches, config as text, packaging | F6, F7, release candidate |

## Build order

Changed on 2026-12-11 at the owner's request: the user's own filters and the right-click picker come first. The old M4 is split (M4, M4b, M4c, M4d), the picker and zapper moved from M7 into M4b, and a "Lists" milestone was added. The same day the owner asked for list updates, automatic and manual: milestone M4u, which also takes over the `userScripts` path for scriptlets from M4d.

0. **Follow `!#include`** in `scripts/fetch-lists.mjs` (DESIGN.md 21.2), as a fix on its own before M4. The bundled uBlock filters miss about 32,600 lines today, among them most of uBO's site fixes (scriptlet filters 3,177 instead of 10,313).
1. **M4** My filters. Everything after it builds on its pipeline.
2. **M4b** Page tools.
3. **M4u** List updates. Needs M4's compile job, unit store and runtime cosmetic data.
4. **M3, the rest:** generic cosmetic filtering, the per-site switches and the mode slider, strict blocking.
5. **Lists.** After M3, because annoyance lists depend on generic cosmetic filtering.
6. **M4c** Reveal. After M3, so it covers generic filters too.
7. **M4d** Subscribed lists. Reuses M4u's fetcher and `userScripts` path.
8. **M5**, **M6**, **M7**, **M8**.

Why this order: against uBlock Origin Lite, AdGuard and Brave (DESIGN.md section 1, "Compared with other blockers"), the gaps a user meets first are making their own rules, lists that go stale, cookie notices and non-English ads. Steps 0 to 5 close them. The features nobody else has (firewall, logger, Doctor) follow.

Candidates, not designed and not scheduled:

- **Popup filters (`$popup`).** uBlock Origin Lite has had them since March 2026. Read how it does it (`platform/mv3/extension/js/` in gorhill/uBlock) and check whether it fits decision D2 (no per-request work in the worker) before designing anything.
- **Picking inside a frame.** The first version works in the top frame (DESIGN.md 19.11).
- **Picker rules by text** (`:has-text()`), for "Sponsored" cards whose markup is identical to real ones.

## M0. Toolchain and platform checks

**Status: done, 2026-12-10.** Results in [VERIFIED.md](VERIFIED.md). Three design changes followed: removeparam encoding (DESIGN.md section 5, rule 6), cosmetic injection order (section 8), and build-time rule validation (sections 5, 6, 17). M1 must also implement `scripts/validate-regex.mjs` and the default-enabled regex guard.

Purpose: remove the risk from every assumption before code depends on it.

Deliverables:

- `git init`; `.gitignore`; GPL-3.0-or-later `LICENSE`; Rust workspace with the four empty crates; `extension/` with `build.mjs`, TypeScript config, an empty MV3 extension (service worker, popup saying "HormuzBlocker") that loads unpacked.
- Playwright harness: launches the bundled Chromium with the unpacked extension, serves test pages for fake hostnames (`site-a.test`, `ads.test`, `cdn.test`) from one local server.
- `docs/VERIFIED.md`: one entry per check below, with the method, the observed result, the browser version, and what changes in the design if the result differs from the assumption.

Checks (each is a small throwaway experiment or an e2e test that stays):

1. `topDomains` / `excludedTopDomains`: match on subresource and `sub_frame` requests by top-level site; behaviour on `main_frame` requests; behaviour for requests made by a page's service worker.
2. Trusted-site rule pair (section 8) allows everything on the site, including service-worker requests, and nothing elsewhere.
3. An `allow` rule at equal or higher priority stops a `modifyHeaders` rule; a request redirected by `queryTransform` is matched again.
4. `getMatchedRules`: works with `declarativeNetRequestFeedback`; what it returns; quota and the user-gesture exemption (does opening the popup count?). Whether it works in a packed build: install a locally packed CRX in Chromium if possible; otherwise read the Chromium source and record the conclusion as "from source, not observed".
5. `webRequest` (non-blocking): which events fire for a request blocked by our own DNR rule, and with what fields.
6. Optional `webRequest` permission: after `permissions.request`, does `chrome.webRequest` appear in the running service worker and in an open extension page without a reload? Does the top-level gate (section 12) wake the worker correctly afterwards?
7. `adblock` crate builds for `wasm32-unknown-unknown` behind a `wasm-bindgen` wrapper; record the `.wasm` size, time to build an engine from EasyList, time for `check`, and that debug mode returns the matching filter text.
8. WASM instantiates in the service worker and in an extension page with the CSP of section 15.
9. `userScripts`: can it be an optional permission; what the API looks like with the toggle off; a MAIN-world user script at `document_start` runs before the page's first inline script.
10. `scripting.insertCSS` with `origin: "USER"` through the message path: measure time from `document_start` to applied, with the worker awake and asleep.
11. Static rulesets: `getAvailableStaticRuleCount()` on a clean profile; how regex rules are counted across several enabled static rulesets; what the browser does with an invalid rule in a static ruleset.
12. `sidePanel`: can it be optional; does it exist in current Brave, Edge, Opera, Vivaldi (record what could be tested).
13. `redirect.extensionPath` to a web-accessible resource works for script and image requests.

Acceptance: `docs/VERIFIED.md` is complete; DESIGN.md is edited wherever a check contradicted it (markers changed to [VERIFIED] or the fallback adopted); the harness runs headless with one passing test that blocks `ads.test` by a static rule.

## M1. Filter compiler, network part

**Status: done, 2026-12-10.**
- `core` compiles 124,445 network filters into about 18,000 rules (145 regex) in 1.3 s.
- Differential test: 17,773 requests, 0 unexplained disagreements.
- Fuzzing: 1.5 million generated inputs (39 minutes) without a panic.
- Transform check: 4,406 transform rules, none matching its own output.

Changes the work forced are recorded in DESIGN.md sections 5, 6 and 16:
- Peter Lowe's list moved to its own ruleset (licence).
- URLhaus not bundled.
- `domain=` on `main_frame` uses `topDomains`.
- `ext_ubol` is true.
- Whole-web block filters are dropped.
- `$badfilter` compares parsed filters.
- Value-less modifier exceptions are approximated.

Commands: `cargo test --release -p hormuz-filters` (the differential test skips itself if `lists/cache` is empty).

Scope: `hormuz-filters` (parser for network filters, comments, metadata; compiler to DNR; merging; map; report), `hormuz-dnr` (types and naive matcher), `hormuz-cli`, `scripts/fetch-lists.mjs`, `scripts/build-rulesets.mjs`, `lists/catalog.json`. Cosmetic and scriptlet lines are recognised and counted but not yet compiled. Section 5 and 6.

Acceptance:

- Every row of the option table in section 5 has a unit test for the supported form and for each drop reason.
- Snapshot tests cover at least 150 hand-picked filters.
- Differential test against adblock-rust on EasyList + EasyPrivacy + uBO filters with a request corpus of at least 2,000 entries: every disagreement is attributed automatically to a drop reason in the report; unexplained disagreements = 0.
- No panic under fuzzing for 10 minutes; byte-identical output on repeated runs.
- `core` builds to fewer than 28,000 rules and at most 800 regex rules; `rulesets/index.json` lists every ruleset with rule, regex and unsafe counts.
- Every regex in every ruleset passes `isRegexSupported()` (`scripts/validate-regex.mjs`), and the default-enabled rulesets together hold fewer than 1,000 regex rules; the build fails otherwise.
- removeparam filters compile to the `?name=` / `&name=` rule pair (DESIGN.md section 5); a compiler test asserts that no emitted transform rule matches its own output for the test corpus.
- The e2e suite loads a test build containing `core` and passes (an invalid static rule would stop the extension from loading).
- Compiling the three lists takes under 10 seconds on a laptop.

## M2. Extension shell

**Status: done, 2026-12-10.**
- All criteria are covered by `extension/test/e2e/m2/` and `extension/test/unit/`.
- The production build was checked in Chromium 159, Edge 158 and Brave 159. Chrome 149 loads it (validated through DevTools `Extensions.loadUnpacked`) but was not driven by tests.
- Found on the way: Chrome writes indexed rulesets into an unpacked extension's folder. Test browsers therefore load private copies, and `npm run package` makes one folder per browser (DESIGN.md sections 2 and 17).
- The reconciler diffs against the browser's state on every run instead of short-circuiting on a stored hash (section 12).

Scope: manifest generation from `rulesets/index.json`; `shared/` (storage with schema version, priorities, ids, budgets, hostname helpers); reconciler for static rulesets and site switches; popup with on/off for the current site and the blocked-count badge; dashboard with the Lists tab for bundled rulesets, including the static budget bar. Sections 12 to 15.

Acceptance:

- Fresh install blocks `ads.test` on `site-a.test` (e2e, via `testMatchOutcome` and an actual page load).
- Switching a site off allows everything there and nothing elsewhere, survives a browser restart, and survives killing the service worker mid-update (test: terminate the worker during reconciliation, then trigger again).
- Enabling a ruleset that would exceed the available static rule count is refused with an explanation.
- The service worker file contains only top-level listener registration; a lint rule or test enforces that no listener is added after an `await`.

## M3. Cosmetic filtering and scriptlets from bundled lists

**Status: done, 2026-12-11** (part 1 on 2026-12-10). The rest, built 2026-12-11 and covered by `extension/test/e2e/m3/modes.spec.ts` and `extension/test/unit/modes.test.ts`: generic cosmetic filtering in the Complete mode (keyed by class and id tokens, also for elements added later; a site exception honoured), the four per-site switches each turning off exactly its layer, the popup's mode slider and the default mode in the Sites tab, and strict blocking of documents (warning page, "Open it this time" per tab, "Don't warn me again", `$document` exceptions, the switch, the user's own hosts). Found on the way: the lists' `$specifichide` had also turned off their generic filters (fixed), and reading all dynamic rules per owner made each reconciler run 420 ms (now about 115 ms). Decision recorded in DESIGN.md section 8: the user's own filters follow every mode except Off.

Done in part 1, covered by `extension/test/e2e/m3/`:
- cosmetic and scriptlet compilation (`cosmetic.rs`);
- uBO's scriptlet library vendored, packaged by `extension/scriptlets.mjs`;
- specific cosmetic filters in hostname buckets (`extension/content.mjs`);
- the cosmetic runtime with procedural operators;
- user-origin CSS;
- trusted sites excluded from all content scripts.

Acceptance criteria met:
- specific, exception, entity, procedural (each supported operator) and `:style()` filters;
- `set-constant`, `abort-on-property-read`, `no-setTimeout-if`, `json-prune` and others;
- `redirect=noopjs`;
- user-origin CSS that the page can neither see nor remove;
- hiding in place before first paint with the worker asleep;
- no globals left on `window`.

Checked against live YouTube (`scripts/m3/check-youtube.mjs`): video ad placements in the player data go from 1 to 0, and home-feed ad cards from 8 visible to 0 (docs/VERIFIED.md).


Scope: cosmetic, procedural and scriptlet compilation in `hormuz-filters`; `scripts/vendor-ubo.mjs`; generation of content data files and scriptlet files in `build.mjs`; `cosmetic.ts`, `generic.ts`, `procedural.ts`; redirect resources; the four per-site switches and the mode slider. Section 8.

Acceptance:

- E2E on test pages: a specific selector hides its element; an exception un-hides it; an entity filter (`site-a.*##…`) applies; a generic class filter applies only in Complete mode; each supported procedural operator has a test; `:style()` applies.
- Scriptlet tests: `set-constant`, `abort-on-property-read`, `no-setTimeout-if` (or its current uBO name) and `json-prune` each change observable page behaviour, running before the page's first script.
- A `redirect=noopjs` filter serves the neutered script.
- Each per-site switch turns off exactly its layer (four e2e tests).
- With the service worker stopped beforehand, a specific selector is in effect before first contentful paint (provisional sheet, DESIGN.md section 8).
- Once the worker has confirmed, the provisional sheet is gone and the hiding comes from the user-origin sheet, which a page script can neither find nor remove.
- Nothing is left on the page's `window` by scriptlet files (test enumerates new globals).

## Full Blockade (text-only mode), added outside the milestone order

**Status: done, 2026-12-10.** Asked for by the owner: a mode in which pages load only their text. Design in DESIGN.md section 11, browser evidence in VERIFIED.md, tests in `extension/test/e2e/blockade/` and `extension/test/unit/desired.test.ts`.

Acceptance criteria met:
- with the mode on, a page loads its document, its own stylesheet and a third-party stylesheet, and the styles apply; its image, external script, frame, web font, CSS background image and first- and third-party `fetch` do not reach the server, and its inline script does not run; the same page with the mode off loads all of them (control);
- a site whose own service worker delivers its pages still shows its text and first-party styles; images, external scripts and third-party requests do not load or run there (its inline scripts do run and can fetch first-party text: a documented limit, asserted by the test);
- a page served from the HTTP cache is restricted too;
- an image and a video opened directly in a tab are blocked; plain text and JSON load (PDFs, downloads and unlisted types are not blocked: rule 3 is a list of types);
- trusted sites load everything under the mode; other sites stay text-only;
- list exceptions (`$document` at 20), user-level allows (131) and firewall-band allows (2999) cannot let a request through;
- the extension's own requests (service worker, dashboard) still go out, a web page's do not;
- the popup switch turns it on and off and offers the reload only once the rules are in place (after a failed run it says so instead); the dashboard banner turns it off and then reminds the user to reload open pages, or reports the failure; the toolbar badge turns red and the tooltip names the mode, and both return to the defaults;
- the mode, its rules and the badge survive a browser restart.

Reviewed by Codex (gpt-6-astra) twice on 2026-12-10. First pass: seven points, all accepted (popup waits for the reconciler, a lock around configuration writes, wording that no longer promises an end to tracking, service-worker and cache tests, a reload reminder in the dashboard, rule 3 for files opened directly, a transfer check for scripts). Second pass: failures of the reconciler now reach the UI; wording no longer claims every script is blocked or every non-text file; the docs say which rules exempt the extension (its suggestion to exempt rule 4 too was rejected: pages the extension opens are ordinary pages). Not added: tests for Cache Storage and the back/forward cache, and a configuration-lock test (the limits are documented instead).

## M4. My filters

**Status: done, 2026-12-11.** Tests in `extension/test/e2e/m4/` (14) and `extension/test/unit/` (`userFilters.test.ts`, `senders.test.ts`, `listText.test.ts`), Rust tests in `crates/hormuz-filters/src/lines.rs` and `crates/hormuz-wasm`. A user block filter takes effect in under a second of being stored; a user cosmetic filter is hidden in the first animation frame of a page loaded with the worker stopped (8 of 8 runs); `storage.session` answers a content script in about 1 to 5 ms. Changes the work brought into DESIGN.md: the `n` field of the runtime records, user filters without a host applying on every page, procedural filters waiting for the runtime data, the cosmetic runtime registered on every page, `build.json`, and the editor compiling the whole text for its line status.

Scope: DESIGN.md 19.1 to 19.3, the `hz:cs` message and the sender check of 19.4, and the My filters tab and the popup's rule list of 19.10.
- `hormuz-wasm`: `compile` and `validateFilter`, with `lines` and `scope`.
- `sw/userfilters.ts` (compile job), the unit store in IndexedDB, the reconciler steps for user rules, access levels and `cs:` keys.
- `shared/userFilters.ts` (text edits, undo), `tmp.` keys and their removal at start.
- `cosmetic.ts`: reading and validating the runtime data. (No content script may use `chrome.storage.local` any more; today none does.)
- Budgets for user filters in `budgets.ts`.

First, turn the facts this milestone rests on into tests that stay (`extension/test/e2e/m4/platform.spec.ts`), from the probe recorded in VERIFIED.md ("Page tools"): storage access levels and their persistence, `storage.session` read time, the lock managers.

Acceptance:

- A user network filter blocks within one second of Apply, without reloading the extension. A user exception overrides a bundled `$important` filter (D11).
- A user cosmetic filter hides its element on the next page load, in place before first contentful paint with the service worker stopped beforehand, and with "Allow User Scripts" off. A user `#@#` exception shows an element that a bundled list hides.
- From a content script, reading and writing `storage.local` are refused. `storage.session` holds only `cs:` keys.
- After a browser restart, the first page load still has the user's cosmetic filters (through the refill or the `hz:cs` path), every `tmp.` key is gone, and with unchanged filters no WASM was loaded.
- Stopping the worker in the middle of a compile job leaves the previous rules in force; the next run finishes the job.
- A runtime entry that fails validation (a `style` action with `url(`) written straight into `storage.session` is not applied.
- A regex filter that Chrome refuses is reported as dropped and the other lines still apply. A text that needs more than the budget reports the lines that were cut as `over-budget`. Scriptlet lines are reported as `pending`.
- My filters tab: per-line status for a good line, a dropped line with its reason and a switched-off line; Apply and Revert; importing a uBO "My filters" file.
- Popup: "Your rules on this site" lists exactly the lines whose scope covers the site, including one written for the parent domain and one for an entity (`site-a.*`). Switching a line off turns it into `!~ …` and it no longer applies; delete removes it; Undo brings the text back.
- Unit tests: the text edits, `runtimeCosmetic`, and the sender check (a message that only extension pages may send is refused when it comes from a content script).

## M4b. Page tools: picker, zapper, right-click, shortcuts

**Status: done, 2026-12-11.** Tests in `extension/test/e2e/m4b/tools.spec.ts` (12, stable over three repeats) and `extension/test/unit/candidates.test.ts`. One criterion was narrowed: page CSS that hides everything below the root (`html > *`) does not hide the overlay, but a page that hides its root element (`html { display: none }`) blanks itself, overlay included (DESIGN.md 19.11). Changes the work brought into DESIGN.md: the overlay host takes no pointer events itself (the layers inside do), path candidates keep a port, a tool may not save regex rules, and the `tool-reveal` shortcut comes with M4c.

Scope: DESIGN.md 19.4 (the tool messages except `hz:tool.explain` and `hz:tool.remove`), 19.5 to 19.8, the popup's tools row; `contextMenus` and `commands` in the manifest; `sw/tools.ts`; `content/tools/`; `ctx` and `add` of the tools API in `cosmetic.ts`.

Acceptance:

- **Right-click.** After a real right-click on an element, starting the picker the way the menu does opens the panel with that element selected, also on a page that swallows `contextmenu`. Without the recorder (trusted site), the `srcUrl` hint finds the image and the `frameUrl` hint finds the frame; with nothing, the picker starts in hover mode.
- **Candidates.** For a test element with an id, two classes and three similar siblings: "only this one" matches 1 and "all like it" matches 4, with the counts shown; the size slider moves the target to the parent. The table of generated names passes (unit). An element with only generated class names gets a by-position rule and the warning.
- **Hide.** The element disappears at once; the user's filters end with the dated comment and `site-a.test##…`; after a reload it is hidden before first paint. Undo, within the notice, restores both the text and the element.
- **Stop it from loading.** On a third-party image, the saved network line carries `domain=` and the image's request no longer reaches the server after a reload.
- **Zapper and "Just this once".** The element is removed, nothing is stored, a reload brings it back; Ctrl+Z restores it; removing a fixed overlay that covers the window makes the page scroll again.
- **Refusals.** `hz:tool.save` is refused, and the filters stay unchanged, when sent without a tool session, with a wrong nonce, from a sub-frame, for another host, or with a `:style()` filter, a scriptlet, an `@@` exception or a network filter without `domain=`. A click the page synthesises on the overlay saves nothing.
- **Overlay.** It takes clicks above a page element with the highest `z-index`, and inside an open modal dialog. Page CSS that hides everything below the root (`html > * { display: none !important }`, with the popover attribute's position overridden) does not hide it. When the page removes it twice, the tool quits.
- **Where a rule would not apply.** On a trusted site Hide is disabled and zapping works.
- **Menu and shortcuts.** The item exists after install, after a worker restart and after a browser restart; the setting removes and restores it. `commands.getAll()` lists the three commands, with no key assigned.
- **Pages without tools.** On `chrome://` and extension pages `startTool` refuses and the popup's buttons are disabled with the reason.
- **Nothing left behind.** After quitting: no overlay element, no adopted sheet, no `tmp.tool:` key. Closing the tab removes its key too.

## Fix before M4: follow `!#include`

**Status: done, 2026-12-11.** `npm run build-rulesets` now builds core with 20,859 rules (291 regex after Chromium refused 51 new ones, 1,048 redirect or modifyHeaders), 32,637 hiding and 10,319 scriptlet filters, from 129,454 network filters; before: 18,001 rules and 3,177 scriptlet filters. Unit tests in `extension/test/unit/listText.test.ts`; `npm test` and `npm run test:e2e` (60 passed, 7 skipped) pass; the live YouTube check is unchanged (player ad placements 1 to 0, feed ad cards 8 visible to 0). `lists/cache/lists.json` records the files of every list; `rulesets/index.json` carries them with each ruleset's compile options.

Scope: DESIGN.md 21.2, "`!#include`": `extension/src/shared/listText.ts` (joining parts, resolving includes, reading `! Expires:`), used by `scripts/fetch-lists.mjs`; `rulesets/index.json` records every URL with its `sha256`, `bytes` and `fetchedAt`, and each ruleset's build options; DESIGN.md section 5's row on `!#if` is already updated.

Acceptance:

- `npm run fetch-lists && npm run build-rulesets` follows the eleven includes of uBlock filters: core has about 20,900 rules and about 10,300 scriptlet filters (the numbers of DESIGN.md 21.2, give or take the lists' daily changes), and stays inside every build guard.
- Unit tests for `listText.ts`: an include in the same directory is followed; one in another directory or on another origin, an absolute URL, and an include inside an included file are reported and not followed; `!#if` around an include still applies; the marker lines are written.
- `npm test` and `npm run test:e2e` pass, and `node scripts/m3/check-youtube.mjs dist` still shows no ads.

## M4u. List updates

**Status: done, 2026-12-11.** Tests in `extension/test/e2e/m4u/` (10, stable over two repeats) and `extension/test/unit/` (`listDelta.test.ts`, `listSchedule.test.ts`). The [VERIFY] is settled: the worker compiles the full core in 1.06 s (VERIFIED.md). Live check against the real list servers with the production build (`node scripts/m4/check-list-update.mjs dist`): "Update now" downloaded 19 files (7.1 MB), compiled and applied them in 5.4 s; core had changed since the build (one rule), Peter Lowe's list had not; the next check was set 8 hours ahead (uBO's quick-fixes list). `npm run update-lists` rebuilds with fresh lists.

Scope: DESIGN.md section 21 and the `d` records of 19.3.
- `sw/lists/update.ts` (fetcher, schedule, checks), `sw/lists/compile.ts` (compile job and deltas), the reconciler steps (`hz-lists` alarm, `LIST_FETCH` rule, update ranges, disabled static rules, `d` records, the `userScripts` path for an updated scriptlet set).
- The build packages `content/source/<id>.json.gz`, and `rulesets/index.json` carries the URLs, the build options and the build id.
- `cosmetic.ts` applies `d` records.
- The Lists tab of 21.6; `settings.listUpdates`; `npm run update-lists`.
- `priorities.ts` (`LIST_FETCH`), `ids.ts` (`SYSTEM_RULES.LIST_FETCH`, the update ranges), `budgets.ts` (the update budget).

First, settle the [VERIFY] of 21.3: compile the full core with `hormuz-wasm` in the service worker of the test build, and record time and peak memory in VERIFIED.md. If the worker cannot do it reliably, move the compile job to an offscreen document and say so in DESIGN.md.

Acceptance, against list versions served by the test server:

- **Network.** A new version that adds a block filter and removes one: after "Update now", the added filter blocks, the removed one's static rule is disabled, and nothing else changed: the effective rules equal those of a fresh compile of the new text (the test compares them).
- **Cosmetic.** In the same update, an added hiding filter hides its element on the next page load and a removed one no longer hides; a removed exception lets the bundled filter hide again.
- **Scriptlets.** With "Allow User Scripts" on, an added scriptlet runs on the next page load and a removed one does not. With it off, the packaged scriptlets keep running and the Lists tab says why they were not updated.
- **Restart.** After a browser restart the update is still in force (the reconciler restores the disabled static rules and the alarm), and an unchanged list is not compiled again.
- **Automatic.** With a list's `! Expires:` short and the alarm made to fire, the update happens without any page open; with updates set to manual, it does not; "Update now" works in both modes.
- **Requests.** The server sees `If-None-Match` on the second check and no cookie on any. A `304` changes nothing. A list host that a filter of the bundled lists would block is still reachable for the extension, and still blocked for web pages.
- **Refusals.** An HTML error page, an empty file, a file under half its bundled size, and a version with under 80 % of the build's network filters are each refused, and the previous state stays in force. A delta larger than the update budget leaves the ruleset on its previous state with the "rebuild" message.
- **Way back.** "Use the bundled version" removes the delta (the static rules are enabled again before the dynamic ones go) and stops updates for that ruleset; switching it back on restores them.
- **New build.** With a unit stored for an older build id, the reconciler drops it and compiles against the new baseline; downloads older than the new build's own versions are not used.
- **Full Blockade.** With the mode on, updates still download.
- Unit tests: the schedule (intervals, clamping, back-off), the download checks, the delta computation (network and cosmetic, with merged rules), and `d` records in `cosmetic.ts`.
- `npm run update-lists` rebuilds the release folders with fresh lists.

## M4c. Reveal

**Status: done, 2026-12-11.** Tests in `extension/test/e2e/m4c/reveal.spec.ts` (3). Two production builds gave byte-identical `content/source/*.json.gz` (2,681 KiB in all); the build prints the size.

Scope: DESIGN.md 19.9; the cosmetic source map in `extension/content.mjs`; `applied`, `suspend`, `resume` and `except` in the tools API; the messages `hz:removeCSS`, `hz:tool.explain` and `hz:tool.remove`.

Acceptance:

- On a page with an element hidden by a specific filter, one by a procedural filter and one by a user filter: all three show again, each with its box; the panel names each filter, and for the bundled ones the list and line.
- "Keep showing" saves `host#@#selector`. After quitting, and after a reload, that element is visible and the others are hidden.
- For the user's own rule the offer is "Delete this rule", and it is undoable.
- Quitting without a choice restores the hiding exactly: the user-origin sheet is back and the page cannot see it.
- A page with nothing hidden says so.
- The map is byte-identical across builds, and the build prints its size.

## M4d. Subscribed lists, budget planner

**Status: done, 2026-12-11.** Tests in `extension/test/e2e/m4d/subscriptions.spec.ts` (5) and the compiler test `untrusted_sources_lose_actions_and_trusted_scriptlets`. Found on the way: checkboxes in the dashboard that read their state inside an asynchronous callback wrote it back unchanged (fixed: read at once, shown at once); the compiler did not drop `:style()` and `trusted-*` scriptlets from untrusted sources (added).

Scope: subscriptions (add by URL, slots, ordering), fetched and scheduled by M4u's fetcher; dynamic-rule budget allocation and the planner view; subscribed lists' cosmetic data in the `cs:` keys; scriptlets from user filters and subscribed lists, and scriptlet exceptions, through M4u's `userScripts` path; trusted/untrusted handling. Sections 5, 6, 8, 12, 16, 19.3, 21.

Acceptance:

- Subscribing to a list served by the test server: network filters become dynamic rules in the list's id range; its report shows converted, merged and dropped counts with reasons.
- A list larger than the remaining budget is cut at the boundary, and the cut filters are listed as `over-budget`. Reordering two subscriptions changes which one is cut. The same for cosmetic data against its 8 MB limit (`over-budget:cosmetic`).
- An untrusted subscription's `trusted-*` scriptlet, `csp=` and `redirect=` filters are dropped and reported; marking it trusted converts them.
- With "Allow User Scripts" off, runtime scriptlets are shown as inactive with a link to the setting; with it on, a user scriptlet filter takes effect (e2e).
- A failed update keeps the previous version of the list.

## Lists. More bundled lists and the first run

**Status: done, 2026-12-11.** 27 regional rulesets and 2 annoyance rulesets added from uBO's catalog (`scripts/import-ubo-catalog.mjs`); 11 regional lists left out because they state no licence. Tests: `extension/test/e2e/lists/first-run.spec.ts` (4), `extension/test/unit/catalog.test.ts` and `firstRun.test.ts`. Found on the way: strict-blocking rule ids were numbered among all declared rulesets and ran out of range with the new ones (now among the enabled ones, range 20–79).

Scope: DESIGN.md section 20. Catalog entries with `group` and `languages`, taken from uBO's `assets.json` at the vendored commit; licences checked and recorded; Lists tab grouped; first-run selection; the welcome panel. Do the [VERIFY] of section 20 first.

Acceptance:

- The build produces one ruleset per added list, prints rule, regex and unsafe counts for each, and fails if the catalog declares more than 90 rulesets or a list has no recorded licence.
- A fresh install in a browser whose languages include German enables the German regional ruleset; one with English only enables none. An update changes nothing.
- A regional ruleset that does not fit the remaining static budget is reported and left off.
- The welcome panel opens once on install and not on update; answering yes to the cookie-notice question enables that ruleset.
- With the cookie-notice ruleset on, the notice on a test page is hidden; with it off, it shows.
- `--distributable` builds leave out every list marked not redistributable.

## M5. Firewall

**Status: done, 2026-12-11.** The matrix shows the hosts a page contacted from resource timing and element URLs, and since M6 also those the traffic journal saw (`extension/test/e2e/m6/logger.spec.ts`, "background observer"). Tests: `extension/test/unit/firewall.test.ts` (the 10,000-case property test, uBO import, inline-script) and `extension/test/e2e/m5/firewall.spec.ts` (4). The design changed in one place: the temporary set is a full copy, as uBO keeps it (DESIGN.md section 7).

Scope: rule model and text syntax, `reference.ts` (`decide`), compiler with carve-outs, temporary and permanent sets, expiring rules, popup matrix, dashboard rule editor, import of uBO "My rules". Section 7.

Acceptance:

- Property test: 10,000 random cases, compiled DNR evaluation equals `decide`.
- E2E with `topDomains`: `* * 3p-script block` blocks `cdn.test` scripts on `site-a.test`; adding `site-a.test * 3p-script noop` restores list-only behaviour there (a list-blocked script stays blocked, an unlisted one loads); `site-a.test cdn.test * allow` overrides a list block.
- Temporary rules vanish on browser restart; Save makes them permanent; Revert discards them.
- A rule with `expiresAt` is gone after the alarm fires.
- A uBO rules file using its seven standard types imports without loss.
- The matrix shows contacted hostnames with and without the background observer.

## M6. Logger and analysis engine

**Status: done, 2026-12-11.** Tests: `extension/test/e2e/m6/logger.spec.ts` (6: tier 1 for a list filter, a merged rule, a user filter, a firewall rule and a subscribed list; tiers 2 and 3 with a disagreement; no listeners left in the worker; URL tester; dry run; background observer and the matrix), `extension/test/e2e/m6/analyzer-cache.timing.spec.ts` (in its own Playwright project, after the rest), `extension/test/unit/attribution.test.ts`, the `dnrTest` tests in `crates/hormuz-wasm`. On the cache criterion: measured from the logger's first script, the built engine is ready in 320 to 350 ms and the cached one in 50 to 60 ms (about 6x); from navigation start, which adds the same 15 to 20 ms to both, about 5x. The test asserts the first measure on the minimums of five runs each (load elsewhere on the machine only adds time; with medians of three, a busy machine gave 4.2x). Findings in VERIFIED.md, "M6 findings".

Scope: `Analyzer` in `hormuz-wasm`; logger page with the three attribution tiers; optional `webRequest` flow; source-map lookup including merged rules and dynamic id ranges; URL tester; traffic journal; dry run. Section 9.

Acceptance:

- Unpacked build: each blocked request in the e2e scenario shows the exact filter and list (tier 1), including one from a merged rule, one firewall rule, one user filter and one subscribed list.
- With tier 1 disabled by a test flag: tiers 2 and 3 produce an answer labelled with its tier; a constructed case where prediction and observation disagree shows both.
- The logger registers no listeners in the service worker; closing it leaves none behind.
- Analyzer cache: second open of the logger is at least five times faster to first attribution than the first.
- Dry run of a test list against a recorded journal reports the expected would-block set and enables nothing.

## M7. Breakage Doctor

**Status: done, 2026-12-11.** Tests: `extension/test/e2e/m7/doctor.spec.ts` (4) and `extension/test/unit/doctor.test.ts`. Network case: 30 matching rules (the user's filters plus the five Permissions-Policy header rules uBO applies to every page) and the scriptlet layer, which generic scriptlets put on every page: 31 suspects, found in 7 reloads. Cosmetic case: 14 suspects, 6 reloads. The design changed in three places, recorded in DESIGN.md section 10: probes go through the reconciler, cosmetic and scriptlet probes are per host, and the bisection runs over all suspects at once after step 1.

Scope: section 10. (The picker and zapper moved to M4b.)

Acceptance:

- Doctor e2e: a test page broken by one specific network rule among 30 matching rules is diagnosed in at most 7 reloads, and the offered exception fixes the page. The same for a cosmetic selector.
- Doctor leaves no session rules or `tmp.` keys behind after finishing, cancelling, or closing the tab mid-run.
- When the blocker is not the cause, the Doctor says so after step 1.

## M8. Profiles, schedules, privacy switches, config as text, packaging

**Status: built, 2026-12-11; one criterion not checked.** Tests: `extension/test/e2e/m8/controls.spec.ts` (7: the three privacy switches, a scheduled switch with no extension page open, export then import on a clean profile with the desired-state hash, the rules and the registrations identical, a uBO backup, pause on a tab), `extension/test/unit/m8.test.ts`. The release zip (`npm run release`, 26 rulesets, 11.7 MiB) loads and blocks in Playwright's Chromium 159 and Brave 158 (`scripts/m8/check-release.mjs`); Google Chrome ignores command-line loading (as found in M0) and must be checked by hand with "Load unpacked"; Edge is not installed on the development machine. **Not done: the smoke run on Chromium 145**, which needs a Chrome for Testing 145 binary; with one, `HZ_BROWSER=<path> npx playwright test smoke m2 --project=e2e` runs it, and `HZ_BROWSER=<path> node scripts/m8/check-release.mjs` checks the zip there. Also built: the managed-settings schema (not testable without administrator rights), the i18n pass, the user-facing README.

Scope: section 11; `storage.managed` schema; i18n pass; About page with licences and list attributions; release build script producing a zip; user-facing README.

Acceptance:

- Export then import on a clean profile reproduces identical DNR rules and registrations (compare via the reconciler's desired-state hash).
- A scheduled profile switch happens with the browser running and no UI open.
- Each privacy switch has an e2e test (parameter stripped, `Sec-GPC` header present and `navigator.globalPrivacyControl` true, `ping` blocked).
- Importing a uBO backup brings in "My filters" and "My rules".
- The release zip loads in current stable Chrome, Edge and Brave and passes a smoke run of the e2e suite on Chromium 145.
