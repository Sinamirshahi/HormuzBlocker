#!/usr/bin/env node
// Builds crates/hormuz-wasm for the browser:
//   cargo build --target wasm32-unknown-unknown --release -p hormuz-wasm
//   wasm-bindgen --target web  ->  extension/generated/wasm/
//
// Honours CARGO_TARGET_DIR (useful to keep build output out of synced folders).

import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'extension', 'generated', 'wasm');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...opts });
}

// The wasm-bindgen crate and CLI must be the same version, or the CLI refuses the module.
function checkBindgenVersions() {
  let cli;
  try {
    cli = run('wasm-bindgen', ['--version']).trim().split(/\s+/)[1];
  } catch {
    fail('wasm-bindgen CLI not found. Install it with: cargo install wasm-bindgen-cli --version <crate version>');
  }
  const lock = readFileSync(path.join(ROOT, 'Cargo.lock'), 'utf8');
  const m = lock.match(/\[\[package\]\]\r?\nname = "wasm-bindgen"\r?\nversion = "([^"]+)"/);
  if (!m) fail('wasm-bindgen not found in Cargo.lock; run cargo fetch first');
  if (m[1] !== cli) {
    fail(`wasm-bindgen crate is ${m[1]} but the CLI is ${cli}. Run: cargo install wasm-bindgen-cli --version ${m[1]}`);
  }
}

function fail(msg) {
  console.error(`build-wasm: ${msg}`);
  process.exit(1);
}

checkBindgenVersions();

run('cargo', ['build', '-p', 'hormuz-wasm', '--release', '--target', 'wasm32-unknown-unknown'], { stdio: 'inherit' });

const meta = JSON.parse(run('cargo', ['metadata', '--format-version', '1', '--no-deps']));
const wasm = path.join(meta.target_directory, 'wasm32-unknown-unknown', 'release', 'hormuz_wasm.wasm');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
run('wasm-bindgen', ['--target', 'web', '--out-dir', OUT, wasm], { stdio: 'inherit' });

const size = statSync(path.join(OUT, 'hormuz_wasm_bg.wasm')).size;
console.log(`build-wasm: extension/generated/wasm/hormuz_wasm_bg.wasm (${(size / 1024).toFixed(0)} KiB)`);
