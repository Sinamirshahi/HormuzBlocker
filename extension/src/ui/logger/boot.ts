// Runs before the logger's own script (a classic script in <head>): starts the
// Analyzer's worker and asks it for the engine at once, so a cached snapshot
// is loaded while the page is still starting (DESIGN.md section 9). The page
// takes over the worker and this first answer (analyzerClient.ts).

import { analyzerKey, BOOT_OPEN_ID, type BootState } from './analyzerClient.ts';

const startedAt = performance.now();
const worker = new Worker(chrome.runtime.getURL('ui/logger/analyzer.js'), { type: 'module' });
const opened = analyzerKey().then(
  (key) =>
    new Promise<{ key: string; result: unknown }>((resolve) => {
      const onMessage = (e: MessageEvent<{ id: number; ok: boolean; result?: unknown }>) => {
        if (e.data.id !== BOOT_OPEN_ID) return;
        worker.removeEventListener('message', onMessage);
        resolve({ key, result: e.data.ok ? e.data.result : { need: 'input' } });
      };
      worker.addEventListener('message', onMessage);
      worker.postMessage({ id: BOOT_OPEN_ID, op: 'open', key });
    }),
);
(globalThis as { __hzAnalyzerBoot?: BootState }).__hzAnalyzerBoot = { worker, opened, startedAt };
