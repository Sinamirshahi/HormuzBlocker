# HormuzBlocker

A Manifest V3 ad and content blocker for Chromium-based browsers. Rust filter compiler (native CLI and WASM) plus a TypeScript extension. The design is complete; the code is written milestone by milestone.

## Read before writing code

1. `docs/DESIGN.md`: architecture, decisions (D1 to D11), semantics. It is the specification.
2. `docs/ROADMAP.md`: the milestones with acceptance criteria, the build order, and a status line per finished milestone.
3. `docs/VERIFIED.md`: what was tested in real browsers, with the testing notes at the end.

## How to work

- Work on one milestone at a time, in the build order of `docs/ROADMAP.md`. Stop when its acceptance criteria pass and report which criteria were checked and how. Do not start the next milestone unasked.
- A fact marked **[VERIFY]** in the design is an assumption: test it in a real browser, record the result in `docs/VERIFIED.md`, and edit `docs/DESIGN.md` if the result differs. Do not build on an unverified assumption.
- If the design turns out to be wrong or impossible somewhere, say so, propose the change, and update `docs/DESIGN.md` in the same change as the code. The document and the code must not drift apart.
- Decisions D1 to D11 are settled. Do not revisit them unless a platform check disproves the fact underneath.
- Browser extension APIs change between versions. When unsure how an API behaves, check the current Chrome documentation or test it; do not rely on memory.
- The owner's split: one model (Claude Fable) wrote the design; Claude Opus implements it from these documents.

## Rules that are easy to break

- Storage is the source of truth. UI code writes configuration to storage; only the reconciler (`extension/src/sw/reconciler.ts`) changes DNR rules and content-script registrations.
- `extension/src/sw/index.ts` registers every event listener synchronously at the top level and holds no logic (a unit test enforces it).
- The service worker keeps no state in module variables and does no per-request work (the one exception is the opt-in background observer, DESIGN.md section 12, rule 3). WASM is loaded there only for compile jobs.
- Rule priorities, rule id ranges and budgets are defined once, in `extension/src/shared/priorities.ts`, `ids.ts` and `budgets.ts`.
- The compiler never broadens a filter. What it cannot express exactly, it drops and reports with a reason.
- Compiler output is deterministic.
- No remotely fetched code is ever executed. Filter lists are data and are treated as hostile input.
- Vendored uBlock Origin code (`extension/vendor/ubo/`, `extension/src/war/`) is never edited by hand. Refresh it with `npm run vendor-ubo`, which records the commit.
- Content scripts are untrusted (DESIGN.md 19.1). They never read or write the configuration: `storage.local` is closed to them, `storage.session` is open to them and holds only the runtime cosmetic data (`cs:` keys), and state that lasts for a browser session goes under `tmp.` keys in `storage.local`. A content script asks the worker with a message; every handler checks its sender (19.4).
- Never let two browsers load the same unpacked extension folder: Chrome writes into it (`_metadata/`). Tests use private copies; `npm run package` makes one folder per browser.
- The project licence is GPL-3.0-or-later. Peter Lowe's list is personal use only: builds given to others need `npm run build-rulesets -- --distributable`.

## Environment

The project was developed on Windows 11 until 2026-12-10, then moved to Linux. All scripts are Node (`.mjs`), not shell, and run on both.

Toolchains:
- Rust stable with the `wasm32-unknown-unknown` target.
- `wasm-bindgen-cli` at exactly the version of the `wasm-bindgen` crate pinned in `crates/hormuz-wasm/Cargo.toml` (0.2.130); `scripts/build-wasm.mjs` checks.
- Node 22 or newer, with npm.
- Playwright's Chromium (1.65.2, Chromium 159). The build also uses it, to check every regex with Chrome itself.

Set up a fresh machine (Linux):

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.130 --locked
npm install
npx playwright install chromium               # Debian/Ubuntu: add --with-deps for Chromium's system libraries (it calls apt-get, so it fails on Fedora, where they are already present)
npm run fetch-lists && npm run build-rulesets && npm run build:wasm
npm test && npm run test:e2e                  # everything should pass before you change anything
npm run package                               # release/chrome, release/edge, release/brave
```

`CARGO_TARGET_DIR` is honoured by every script. On Windows it was set outside the OneDrive-synced folder; on Linux the default `target/` is fine.

## Commands

Environment variables are shown in bash syntax (PowerShell: `$env:NAME='value'; command`).

| Task | Command |
|------|---------|
| Install dependencies | `npm install`, then `npx playwright install chromium` (`--with-deps` on Debian/Ubuntu only) |
| Download the catalog's filter lists → `lists/cache/` | `npm run fetch-lists` |
| Compile them into static rulesets and content data → `rulesets/` | `npm run build-rulesets` (`-- --distributable` leaves out non-redistributable lists) |
| Refresh vendored uBO files: redirect resources → `extension/src/war/`, scriptlet library → `extension/vendor/ubo/` | `npm run vendor-ubo` (`-- --commit SHA` to pin) |
| Re-render the icons from `extension/src/icons/logo.svg` | `node scripts/render-icons.mjs` |
| Check live YouTube with and without the build | `node scripts/m3/check-youtube.mjs dist` |
| Build the WASM module (needed before typecheck and the test build) | `npm run build:wasm` |
| Fresh lists, rebuilt release folders, in one go | `npm run update-lists` |
| Production build → `dist/` (builds the WASM module first) | `npm run build` |
| Load-ready folders, one per browser → `release/chrome`, `release/edge`, `release/brave` | `npm run package` |
| Release archive with the distributable lists → `release/hormuzblocker-<version>.zip` (leaves `rulesets/` and `dist/` alone) | `npm run release` (`-- --personal` for every list) |
| Load the release archive in every installed browser and check it blocks | `node scripts/m8/check-release.mjs` (`HZ_BROWSER=<path>` adds a browser) |
| Run e2e tests in another Chromium build (e.g. Chrome for Testing 145) | `HZ_BROWSER=<path> npx playwright test smoke m2 --project=e2e` |
| Test build with probes → `dist-test/` | `npm run build:test` |
| Type-check | `npm run typecheck` |
| Rust tests (release: the differential test takes about 2 minutes) | `npm run test:rust` |
| Compiler tests only | `cargo test --release -p hormuz-filters` |
| Longer fuzzing | `PROPTEST_CASES=1000000 cargo test --release -p hormuz-filters --test robustness` |
| Unit tests (vitest, `extension/test/unit/`) | `npm run test:unit` |
| End-to-end tests (builds first) | `npm run test:e2e` |
| One spec, headed | `HZ_HEADED=1 npx playwright test m3/scriptlets` |
| The timing tests alone (project `timing`, which otherwise runs after all others) | `npx playwright test --project=timing --no-deps` |
| Cross-browser check (installed Chrome, Edge, Brave, …); add `HZ_EXT_DIR=dist` for the production build | `HZ_CROSS_BROWSER=1 npx playwright test cross-browser --workers=1` |
| Analyzer benchmark | `node scripts/m0/bench-analyzer.mjs easylist` |
| Browser facts behind the page tools (throwaway extension; results in `docs/VERIFIED.md`, "Page tools") | `node scripts/m4/platform-probe.mjs` |
| Browser facts behind list updates (results in `docs/VERIFIED.md`, "List updates") | `node scripts/m4/update-probe.mjs` |
| How much the core lists change over time (results in `docs/VERIFIED.md`, "List updates") | `node scripts/m4/measure-drift.mjs` |
| Live list update against the real list servers | `node scripts/m4/check-list-update.mjs dist` |
| Re-import the regional and annoyance lists from uBO's catalog at the vendored commit (reads each list's licence) | `node scripts/import-ubo-catalog.mjs` |

End-to-end tests run headless in Playwright's bundled Chromium with fresh profiles, each loading a private copy of the extension folder. Read the "Testing notes" at the end of `docs/VERIFIED.md` before writing new ones.

## State (2026-12-11)

Done:
- **M0** (platform checks), **M1** (filter compiler) and **M2** (extension shell). Status lines are in `docs/ROADMAP.md`.
- **M3 part 1:** cosmetic filtering and scriptlets from the bundled lists. This is what blocks YouTube ads, verified on live YouTube: ad placements 1 → 0, feed ad cards 8 → 0.
- **The logo:** the Strait of Hormuz with a red barrier.
- **Full Blockade** (2026-12-10, asked for by the owner, outside the milestone order): a global text-only mode. Design in DESIGN.md section 11, tests in `extension/test/e2e/blockade/`.

Test status at the move, identical on Windows and on Linux (Fedora 43, set up 2026-12-10 from `HormuzBlocker-2026-12-10.zip`):
- `npm test` passes (type check, 23 unit tests, all Rust tests).
- `npm run test:e2e`: 50 passed, 7 skipped (the opt-in cross-browser tests).

After Full Blockade: `npm test` passes (28 unit tests), `npm run test:e2e` 60 passed, 7 skipped.

After M4 (2026-12-11): `npm test` passes (44 unit tests and the Rust tests), `npm run test:e2e` 74 passed, 7 skipped.

After M4b (2026-12-11): `npm test` passes (55 unit tests and the Rust tests), `npm run test:e2e` 86 passed, 7 skipped.

After M4u (2026-12-11): `npm test` passes (65 unit tests and the Rust tests), `npm run test:e2e` 96 passed, 7 skipped.

After the rest of M3 (2026-12-11): `npm test` passes (69 unit tests and the Rust tests), `npm run test:e2e` 100 passed, 7 skipped.

After Lists (2026-12-11): `npm test` passes (74 unit tests and the Rust tests), `npm run test:e2e` 104 passed, 7 skipped.

After M4c (2026-12-11): `npm test` passes (74 unit tests and the Rust tests), `npm run test:e2e` 107 passed, 7 skipped.

After M4d (2026-12-11): `npm test` passes (74 unit tests and the Rust tests), `npm run test:e2e` 112 passed, 7 skipped.

After M5 (2026-12-11): `npm test` passes (78 unit tests and the Rust tests), `npm run test:e2e` 116 passed, 7 skipped.

After M6 (2026-12-11): `npm test` passes (92 unit tests and the Rust tests), `npm run test:e2e` 123 passed, 7 skipped (the timing test runs last, alone, in the Playwright project `timing`).

After M7 (2026-12-11): `npm test` passes (102 unit tests and the Rust tests), `npm run test:e2e` 127 passed, 7 skipped.

After M8 (2026-12-11): `npm test` passes (113 unit tests and the Rust tests), `npm run test:e2e` 134 passed, 7 skipped.

The move to Linux:
- The vendored uBO files arrived with Windows line endings (CRLF), from a Windows git checkout. They were re-vendored at the same commit (`npm run vendor-ubo -- --commit 81f8231aa46a9147121b190c364fb644831f1c19`). The content is unchanged and no file has CRLF line endings now.
- The cross-browser check on Linux matches Windows (`docs/VERIFIED.md`, "Linux re-check").

Design v1.5 (2026-12-11, written by Claude Fable; built in M4, M4b, M4c and Lists): the user's own filters and the page tools, DESIGN.md section 19 (right-click "Block element…", picker, zapper, reveal, the popup's list of the site's rules with undo), the rule that content scripts are untrusted (19.1), and more bundled lists with a first-run selection (section 20). The top slider preset was renamed from "Full" to "Complete". The browser facts under it were probed (`scripts/m4/platform-probe.mjs`, results in VERIFIED.md); the milestones turn them into tests.

Design v1.6 (2026-12-11, Claude Opus; built in M4u): list updates in the browser, automatic and on request, as a delta on top of the bundled rulesets (DESIGN.md section 21; probe `scripts/m4/update-probe.mjs`; measurements in VERIFIED.md). Found on the way: the build did not follow `!#include`, so the bundled uBlock filters missed about 32,600 lines, most of uBO's site fixes among them. Fixed the same day (`extension/src/shared/listText.ts`, used by `fetch-lists`): core now has 20,859 rules and 10,319 scriptlet filters (before: 18,001 and 3,177).

Next, in the build order of `docs/ROADMAP.md` (changed 2026-12-11 at the owner's request):
0. ~~Follow `!#include`~~ done 2026-12-11.
1. ~~**M4, My filters**~~ done 2026-12-11: the dashboard's My filters tab and the popup's "Your rules on this site"; compiled in the browser with `hormuz-wasm`; `storage.local` closed to content scripts; runtime cosmetic data in `storage.session`.
2. ~~**M4b, Page tools**~~ done 2026-12-11: right-click "Block element…", picker, zapper, shortcuts, undo.
3. ~~**M4u, List updates**~~ done 2026-12-11: automatic and "Update now" in the Lists tab; `npm run update-lists` for a fresh build.
4. ~~**The rest of M3**~~ done 2026-12-11: generic hiding (Complete mode), the per-site switches and the popup's mode slider, strict blocking with a warning page.
5. ~~**Lists**~~ done 2026-12-11: 27 regional and 2 annoyance rulesets from uBO's catalog, first-run selection by language, the welcome panel.
6. ~~**M4c, Reveal**~~ done 2026-12-11: the popup's "Show hidden", with "Keep showing" and "Delete this rule".
7. ~~**M4d**~~ done 2026-12-11: subscribed lists, the budget planner, scriptlets from the user's filters and subscriptions as user scripts.
8. ~~**M5**~~ done 2026-12-11: the per-site firewall (popup matrix, Firewall tab, uBO rules import, expiring rules).
9. ~~**M6**~~ done 2026-12-11: the logger with three attribution tiers, the Analyzer and its cache, the URL tester, the traffic journal with the background observer, "Try this list".
10. ~~**M7**~~ done 2026-12-11: the Breakage Doctor (popup "Doctor", side panel or window; bisection in at most 7 reloads for 32 suspects; the exception, a firewall noop or the scriptlet switch as the fix).
11. ~~**M8**~~ built 2026-12-11: privacy switches, pause on a tab, profiles and schedules, configuration as text and uBO backup import, managed settings, the release zip. Not checked: the smoke run on Chromium 145 (needs a Chrome for Testing 145 binary, see ROADMAP M8), Edge (not installed).

Every milestone of the roadmap is built.

Open with the owner:
- **GitHub:** public at github.com/Sinamirshahi/HormuzBlocker (the owner's personal account, not FH-Prevail; pushed 2026-12-11). Commits are authored `Sina <69137750+Sinamirshahi@users.noreply.github.com>`, with no co-author lines (the owner's decision). Ask before pushing.
- **Releases:** `npm run release`, then attach `release/hormuzblocker-<version>.zip` and its `.sha256` to a GitHub Release. A store listing (Chrome Web Store, Edge Add-ons) is not set up.
- **Packaging:** builds are loaded unpacked, one `release/<browser>` folder per browser. Rebuild and press Reload on the extension card to update.
