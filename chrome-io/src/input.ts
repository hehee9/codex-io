import { randomUUID } from 'node:crypto';
import type { ElementHandle, Frame } from 'playwright-core';
import type { BrowserDesktop as B } from './chrome-api.js';
import type { TabContext } from './contracts.js';
import { _dialogAction } from './dialog.js';

type NodeRef = { frame: Frame; documentId: string; localId: number };
type Snapshot = { documentId: string; nodes: { id: number; tag: string; role: string | null; text: string; rect: { x: number; y: number; width: number; height: number } }[] };

export function createInput(ctx: TabContext): { cua: B.CUAAPI; dom_cua: B.DomCUAAPI } {
  const { page } = ctx;
  const frameIds = new WeakMap<Frame, number>();
  const nodes = new Map<string, NodeRef>();
  let nextFrameId = 1;

  const _key = (key: string): string => {
    const aliases: Record<string, string> = {
      CTRL: 'Control', CONTROL: 'Control', CMD: 'Meta', COMMAND: 'Meta', META: 'Meta',
      ALT: 'Alt', OPTION: 'Alt', SHIFT: 'Shift', ENTER: 'Enter', RETURN: 'Enter',
      ESC: 'Escape', ESCAPE: 'Escape', TAB: 'Tab', SPACE: 'Space', BACKSPACE: 'Backspace',
      DELETE: 'Delete', DEL: 'Delete', UP: 'ArrowUp', DOWN: 'ArrowDown', LEFT: 'ArrowLeft',
      RIGHT: 'ArrowRight', ARROWUP: 'ArrowUp', ARROWDOWN: 'ArrowDown', ARROWLEFT: 'ArrowLeft',
      ARROWRIGHT: 'ArrowRight', HOME: 'Home', END: 'End', PAGEUP: 'PageUp', PAGEDOWN: 'PageDown',
    };
    return aliases[key.toUpperCase()] ?? key;
  };

  const _withKeys = async (keys: string[], action: () => Promise<void>): Promise<void> => {
    const held: string[] = [];
    try {
      for (const key of keys) {
        const normalized = _key(key);
        await page.keyboard.down(normalized);
        held.push(normalized);
      }
      await action();
    } finally {
      for (const key of held.reverse()) await page.keyboard.up(key);
    }
  };

  const _keypress = async (options: B.KeypressOptions): Promise<void> => {
    if (options.duration !== undefined && (options.duration < 0 || options.duration > 30)) {
      throw new RangeError('duration must be between 0 and 30 seconds');
    }
    await _withKeys(options.keys, async () => {
      if (options.duration) await new Promise(resolve => setTimeout(resolve, options.duration! * 1000));
    });
  };

  const _click = async (x: number, y: number, button = 1, keys: string[] = [], count = 1): Promise<void> => {
    if (button < 1 || button > 5 || !Number.isInteger(button)) throw new RangeError('Invalid mouse button');
    await _withKeys(keys, async () => {
      if (button <= 3) {
        await page.mouse.click(x, y, { button: (['left', 'middle', 'right'] as const)[button - 1], clickCount: count });
      } else {
        const cdpButton = button === 4 ? 'back' : 'forward';
        const modifierBits: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
        const modifiers = keys.reduce((value, key) => value | (modifierBits[_key(key)] ?? 0), 0);
        await page.mouse.move(x, y);
        await ctx.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: cdpButton, buttons: button === 4 ? 8 : 16, clickCount: count, modifiers });
        await ctx.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: cdpButton, buttons: 0, clickCount: count, modifiers });
      }
    });
  };

  const _scroll = async (x: number, y: number, dx: number, dy: number, keys: string[] = []): Promise<void> => {
    await _withKeys(keys, async () => {
      await page.mouse.move(x, y);
      await page.mouse.wheel(dx, dy);
    });
  };

  const _node = async (id: string): Promise<ElementHandle<Element>> => {
    const ref = nodes.get(id);
    if (!ref || ref.frame.isDetached()) throw new Error(`Unknown or stale DOM node: ${id}`);
    const handle = await ref.frame.evaluateHandle(({ documentId, localId }) => {
      const state = (globalThis as any).__chromeIoVisibleDom;
      if (!state || state.documentId !== documentId) return null;
      const element = state.elements.get(localId) as Element | undefined;
      return element?.isConnected ? element : null;
    }, { documentId: ref.documentId, localId: ref.localId });
    const element = handle.asElement();
    if (!element) {
      await handle.dispose();
      throw new Error(`Unknown or stale DOM node: ${id}`);
    }
    return element;
  };

  const _point = async (id: string): Promise<{ x: number; y: number }> => {
    const element = await _node(id);
    try {
      await ctx.withFrameUpdates(() => element.scrollIntoViewIfNeeded());
      const box = await element.boundingBox();
      if (!box || !await element.isVisible()) throw new Error(`DOM node is not visible: ${id}`);
      const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      const left = Math.max(0, box.x), top = Math.max(0, box.y);
      const right = Math.min(viewport.width, box.x + box.width), bottom = Math.min(viewport.height, box.y + box.height);
      if (right <= left || bottom <= top) throw new Error(`DOM node is outside the viewport: ${id}`);
      return { x: (left + right) / 2, y: (top + bottom) / 2 };
    } finally {
      await element.dispose();
    }
  };

  const _download = async (frame: Frame, element: ElementHandle<Element>, timeoutMs?: number): Promise<void> => {
    const selector = await element.evaluate(node => {
      const parts: string[] = [];
      for (let current: Element | null = node; current; current = current.parentElement) {
        const parent: Element | null = current.parentElement;
        const position = parent ? Array.from(parent.children).indexOf(current) + 1 : 1;
        parts.unshift(`${current.localName}:nth-child(${position})`);
      }
      return parts.join(' > ');
    });
    await ctx.download(frame.locator(selector), timeoutMs);
  };

  const cua: B.CUAAPI = {
    click: ({ x, y, button, keypress }) => _click(x, y, button, keypress),
    double_click: ({ x, y, keypress }) => _click(x, y, 1, keypress, 2),
    async downloadMedia({ x, y, timeoutMs }) {
      const handle = await page.evaluateHandle(({ x, y }) => document.elementFromPoint(x, y), { x, y });
      const element = handle.asElement();
      if (!element) { await handle.dispose(); throw new Error('No element at the requested coordinate'); }
      try { await _download(page.mainFrame(), element, timeoutMs); } finally { await element.dispose(); }
    },
    async drag({ path, keys = [] }) {
      if (path.length < 2) throw new Error('Drag requires at least two points');
      await _withKeys(keys, async () => {
        await page.mouse.move(path[0].x, path[0].y);
        await page.mouse.down();
        try {
          for (const point of path.slice(1)) await page.mouse.move(point.x, point.y);
        } finally { await page.mouse.up(); }
      });
    },
    keypress: _keypress,
    move: ({ x, y, keys = [] }) => _withKeys(keys, () => page.mouse.move(x, y)),
    scroll: ({ x, y, scrollX, scrollY, keypress }) => _scroll(x, y, scrollX, scrollY, keypress),
    type: ({ text }) => page.keyboard.insertText(text),
  };

  const dom_cua: B.DomCUAAPI = {
    async get_visible_dom() {
      const result: { node_id: string; tag: string; role: string | null; text: string; rect: Snapshot['nodes'][number]['rect'] }[] = [];
      for (const frame of page.frames()) {
        let frameId = frameIds.get(frame);
        if (!frameId) { frameId = nextFrameId++; frameIds.set(frame, frameId); }
        const snapshot = await frame.evaluate((documentId): Snapshot => {
          const root = globalThis as any;
          if (!root.__chromeIoVisibleDom || root.__chromeIoVisibleDom.document !== document) {
            root.__chromeIoVisibleDom = { document, documentId, ids: new WeakMap<Element, number>(), elements: new Map<number, Element>(), nextId: 1 };
          }
          const state = root.__chromeIoVisibleDom;
          const result: Snapshot['nodes'] = [];
          for (const element of document.querySelectorAll('*')) {
            const style = getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            if (style.display === 'none' || style.visibility !== 'visible' || rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth) continue;
            const interactive = element.matches('a[href], button, input, select, textarea, summary, [role], [tabindex], [contenteditable], audio, video, img') || element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth;
            if (!interactive) continue;
            let id = state.ids.get(element);
            if (!id) { id = state.nextId++; state.ids.set(element, id); state.elements.set(id, element); }
            const text = (element.getAttribute('aria-label') || (element as HTMLElement).innerText || element.getAttribute('title') || element.getAttribute('placeholder') || (element as HTMLInputElement).value || '').trim().slice(0, 500);
            result.push({ id, tag: element.localName, role: element.getAttribute('role'), text, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } });
          }
          return { documentId: state.documentId, nodes: result };
        }, randomUUID());
        let offset = { x: 0, y: 0 };
        if (frame !== page.mainFrame()) {
          const frameElement = await frame.frameElement();
          try {
            const box = await frameElement.boundingBox();
            if (!box) continue;
            offset = { x: box.x, y: box.y };
          } finally { await frameElement.dispose(); }
        }
        for (const [id, ref] of nodes) if (ref.frame === frame && ref.documentId !== snapshot.documentId) nodes.delete(id);
        for (const node of snapshot.nodes) {
          const id = `${frameId}:${snapshot.documentId}:${node.id}`;
          nodes.set(id, { frame, documentId: snapshot.documentId, localId: node.id });
          result.push({ node_id: id, tag: node.tag, role: node.role, text: node.text, rect: { ...node.rect, x: node.rect.x + offset.x, y: node.rect.y + offset.y } });
        }
      }
      return result;
    },
    async click({ node_id }) { const point = await _point(node_id); await _click(point.x, point.y); },
    async double_click({ node_id }) { const point = await _point(node_id); await _click(point.x, point.y, 1, [], 2); },
    async downloadMedia({ node_id, timeoutMs }) {
      const ref = nodes.get(node_id);
      const element = await _node(node_id);
      try { await _download(ref!.frame, element, timeoutMs); } finally { await element.dispose(); }
    },
    keypress: _keypress,
    async scroll({ node_id, x, y }) {
      const point = node_id ? await _point(node_id) : await page.evaluate(() => ({ x: innerWidth / 2, y: innerHeight / 2 }));
      await _scroll(point.x, point.y, x, y);
    },
    type: ({ text }) => page.keyboard.insertText(text),
  };
  cua.click = _dialogAction(page, cua.click);
  cua.double_click = _dialogAction(page, cua.double_click);
  cua.drag = _dialogAction(page, cua.drag);
  cua.keypress = _dialogAction(page, cua.keypress);
  cua.move = _dialogAction(page, cua.move);
  cua.scroll = _dialogAction(page, cua.scroll);
  cua.type = _dialogAction(page, cua.type);
  dom_cua.click = _dialogAction(page, dom_cua.click);
  dom_cua.double_click = _dialogAction(page, dom_cua.double_click);
  dom_cua.keypress = _dialogAction(page, dom_cua.keypress);
  dom_cua.scroll = _dialogAction(page, dom_cua.scroll);
  dom_cua.type = _dialogAction(page, dom_cua.type);
  return { cua, dom_cua };
}
