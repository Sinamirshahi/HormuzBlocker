// Entry of the page tools (DESIGN.md section 19.5): injected on demand into a
// tab's top frame by the worker, in the extension's isolated world, where it
// shares globals with the cosmetic runtime. Safe to inject twice: a second
// injection restarts the tool with the new session.

import type { Tools } from '../cosmetic.ts';
import { Overlay } from './overlay.ts';
import { initialTarget, Picker, type Boot } from './picker.ts';
import { Reveal } from './reveal.ts';
import { Zapper } from './zapper.ts';

interface Running {
  nonce: string;
  overlay: Overlay;
  tool: Picker | Zapper | Reveal;
  onKey: (e: KeyboardEvent) => void;
}

/** Visible only in the extension's isolated world, never to the page. */
interface ToolsGlobal {
  restart(): void;
  /** The running tool's state and the position of a control in its panel (used by the tests). */
  inspect(): { tool?: string; state?: unknown; attr?: string; rect?(name: string): { x: number; y: number; width: number; height: number } | null };
}

declare global {
  var hzTools: ToolsGlobal | undefined;
}

let running: Running | undefined;

function quit(notify = true): void {
  const r = running;
  if (!r) return;
  running = undefined;
  r.tool.quit();
  r.overlay.destroy();
  removeEventListener('keydown', r.onKey, true);
  if (notify) void chrome.runtime.sendMessage({ type: 'hz:tool.done', nonce: r.nonce }).catch(() => undefined);
}

async function restart(): Promise<void> {
  quit(false);
  const boot = (await chrome.runtime.sendMessage({ type: 'hz:tool.boot' }).catch(() => undefined)) as Boot | undefined;
  if (!boot?.ok) return;
  const overlay = new Overlay(boot.attr, () => quit());
  const cosmetic = (self as { hzCosmetic?: { tools?: Tools } }).hzCosmetic?.tools;
  const tool =
    boot.tool === 'zapper' ? new Zapper(overlay, () => quit()) : boot.tool === 'reveal' ? new Reveal(overlay, boot, cosmetic, () => quit()) : new Picker(overlay, boot, cosmetic, () => quit());
  const onKey = (e: KeyboardEvent) => {
    let handled = e.key === 'Escape';
    if (handled) quit();
    else handled = tool.onKey(e);
    if (handled) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };
  running = { nonce: boot.nonce, overlay, tool, onKey };
  addEventListener('keydown', onKey, true);
  overlay.mount();
  if (tool instanceof Picker) tool.start(initialTarget(cosmetic, boot.hints));
  else void tool.start();
}

if (self.hzTools) self.hzTools.restart();
else {
  self.hzTools = {
    restart: () => void restart(),
    inspect: () => {
      const r = running;
      if (!r) return {};
      return {
        tool: r.tool instanceof Picker ? 'picker' : r.tool instanceof Reveal ? 'reveal' : 'zapper',
        state: r.tool.state(),
        attr: [...r.overlay.host.attributes].find((a) => a.name.startsWith('hz-'))?.name ?? '',
        rect: (name: string) => {
          const el = r.overlay.root.querySelector(`[data-hz="${name}"]`);
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { x: b.x, y: b.y, width: b.width, height: b.height };
        },
      };
    },
  };
  void restart();
}
