/** @description 브라우저 접근성 API와 탭 바로가기 메서드 */
import type { BrowserDesktop as B, CuaWrapper } from './chrome-api.js';
import type { TabContext } from './contracts.js';
import { clipboardAction, selectEditableText, setControlValue, writePasteData } from './ax-edit.js';
import { withKeys } from './ax-keys.js';
import { AXState } from './ax-state.js';
import { _dialogAction, _runDialogAction } from './dialog.js';

const buttons = { l: 'left', left: 'left', m: 'middle', middle: 'middle', r: 'right', right: 'right' } as const;
const directions = {
  l: [-1, 0], left: [-1, 0], r: [1, 0], right: [1, 0],
  u: [0, -1], up: [0, -1], d: [0, 1], down: [0, 1],
} as const;

/** @description 화면 좌표 검증 */
function _point([x, y]: B.AXPoint): [number, number] {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('Coordinates must be two finite numbers.');
  }
  return [x, y];
}
/** @description 접근성 API의 초 단위를 Playwright의 밀리초로 변환 */
function _milliseconds(seconds = 0): number {
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > 30) throw new RangeError('duration must be between 0 and 30 seconds.');
  return seconds * 1000;
}
/** @description 탭 바로가기 메서드의 밀리초 단위 검증 및 변환 */
function _seconds(ms = 0): number {
  if (!Number.isInteger(ms) || ms < 0 || ms > 30000) throw new RangeError('durationMs must be an integer between 0 and 30000.');
  return ms / 1000;
}

/** @description 동일한 상태와 인덱스를 공유하는 두 접근성 인터페이스 생성 */
export function createAX(ctx: TabContext): { ax: B.AXAPI; surface: CuaWrapper.TabTargetSurface } {
  const { page, output } = ctx;
  const state = new AXState(page);
  let lastInput = 0;

  async function _focus(index: number | null) {
    if (index === null) return;
    const locator = await state.locator(index);
    await locator.focus();
    if (!await locator.evaluate(element => (element.getRootNode() as Document | ShadowRoot).activeElement === element)) {
      throw new Error(`Could not focus element ${index}.`);
    }
  }

  async function get(mode?: 'state', options?: B.AXStateOptions): Promise<string>;
  async function get(mode: 'screenshot'): Promise<Uint8Array>;
  async function get(mode: 'both', options?: B.AXStateOptions): Promise<CuaWrapper.StateAndScreenshot>;
  async function get(mode: 'state' | 'screenshot' | 'both' = 'state', options?: B.AXStateOptions):
    Promise<string | Uint8Array | CuaWrapper.StateAndScreenshot> {
    // 키 입력 및 휠 이벤트 처리 직후에는 다음 화면 갱신까지 대기
    const remaining = lastInput + 80 - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
    if (mode === 'screenshot') return page.screenshot({ type: 'jpeg' });
    if (mode === 'state') return state.capture(options?.disableDiffing);
    if (mode !== 'both') throw new Error('Unknown accessibility query mode.');
    return state.capture(options?.disableDiffing, true);
  }

  async function _emit({ state, screenshot }: CuaWrapper.StateAndScreenshot) {
    await output.write(state);
    if (screenshot) await output.emitImage(screenshot);
  }

  async function _move(target: number | B.AXPoint) {
    if (typeof target === 'number') {
      const locator = await state.locator(target);
      await ctx.withFrameUpdates(() => _runDialogAction(page, () => locator.hover()));
    } else await _runDialogAction(page, () => page.mouse.move(..._point(target)));
    lastInput = Date.now();
  }

  const ax: B.AXAPI = {
    get,
    async write(mode = 'state', options?: B.AXStateOptions) {
      if (mode === 'state') return output.write(await get('state', options));
      if (mode === 'screenshot') return output.emitImage(await get('screenshot'));
      if (mode !== 'both') throw new Error('Unknown accessibility query mode.');
      await _emit(await get('both', options));
    },
    async click(target, { mouseButton = 'left', clickCount = 1, key, duration } = {}) {
      const delay = _milliseconds(duration);
      if (!Object.hasOwn(buttons, mouseButton)) throw new Error('Invalid mouse button.');
      if (!Number.isInteger(clickCount) || clickCount < 1) throw new Error('Click count must be a positive integer.');
      const options = { button: buttons[mouseButton], clickCount, delay };
      const destination = typeof target === 'number' ? await state.locator(target) : _point(target);
      const _click = () => Array.isArray(destination)
        ? _runDialogAction(page, () => page.mouse.click(...destination, options))
        : ctx.withFrameUpdates(() => _runDialogAction(page,
          () => destination.click({ ...options, timeout: 5000 + delay * (2 * clickCount - 1) })));
      if (key === undefined) await _click();
      else await withKeys(ctx, key, delay, _click);
      lastInput = Date.now();
    },
    move: _move,
    async drag(from, to) {
      const start = _point(from);
      const end = _point(to);
      await page.mouse.move(...start);
      await page.mouse.down();
      try {
        await page.mouse.move(...end, { steps: 12 });
      } finally {
        await page.mouse.up();
      }
      lastInput = Date.now();
    },
    async scroll(target, direction, pages = 1) {
      if (!Object.hasOwn(directions, direction)) throw new Error('Invalid scroll direction.');
      if (!Number.isFinite(pages) || pages < 0) throw new Error('Scroll amount must be a non-negative number.');
      const [dx, dy] = directions[direction];
      const _scroll = async () => {
        let size: number;
        if (typeof target === 'number') {
          await (await state.locator(target)).hover();
          size = await (await state.locator(target)).evaluate((element, horizontal) => {
            for (let node: Element | null = element; node; node = node.parentElement) {
              const style = getComputedStyle(node);
              const overflow = horizontal ? style.overflowX : style.overflowY;
              const length = horizontal ? node.clientWidth : node.clientHeight;
              if (['auto', 'scroll'].includes(overflow) && (horizontal ? node.scrollWidth : node.scrollHeight) > length) return length;
            }
            return horizontal ? innerWidth : innerHeight;
          }, !!dx);
        } else {
          await page.mouse.move(..._point(target));
          size = await page.evaluate(horizontal => horizontal ? innerWidth : innerHeight, !!dx);
        }
        await page.mouse.wheel(dx * pages * size, dy * pages * size);
      };
      if (typeof target === 'number') await ctx.withFrameUpdates(() => _runDialogAction(page, _scroll));
      else await _runDialogAction(page, _scroll);
      lastInput = Date.now();
    },
    async setValue(index, value) {
      await setControlValue(ctx, await state.locator(index), value);
      lastInput = Date.now();
    },
    async typeText(index, text) {
      await _focus(index);
      await page.keyboard.insertText(text);
      lastInput = Date.now();
    },
    async selectText(index, text, options = {}) {
      await selectEditableText(await state.locator(index), text, options);
      lastInput = Date.now();
    },
    async paste(index, text, { format = 'text' } = {}) {
      await _focus(index);
      await writePasteData(ctx, text, format);
      await clipboardAction(ctx, 'paste');
      lastInput = Date.now();
    },
    async pressKey(index, key, { duration } = {}) {
      const delay = _milliseconds(duration);
      await _focus(index);
      await withKeys(ctx, key, delay);
      lastInput = Date.now();
    },
    async performSecondaryAction(index, action) {
      const locator = await state.locator(index, action);
      switch (action) {
        case 'Expand':
        case 'Collapse': {
          const toggle = await locator.evaluate((element, open) => {
            if (element instanceof HTMLDetailsElement) {
              element.open = open;
              return false;
            }
            return element.getAttribute('aria-expanded') !== String(open);
          }, action === 'Expand');
          if (toggle) await ctx.withFrameUpdates(() => _runDialogAction(page, () => locator.click()));
          break;
        }
        case 'Check':
        case 'Uncheck':
          await ctx.withFrameUpdates(() => _runDialogAction(page, () => locator.setChecked(action === 'Check')));
          break;
        case 'Increment':
        case 'Decrement':
          await _runDialogAction(page, () => locator.press(action === 'Increment' ? 'ArrowUp' : 'ArrowDown'));
          break;
        case 'ShowContextMenu':
          await ctx.withFrameUpdates(() => _runDialogAction(page, () => locator.click({ button: 'right' })));
          break;
      }
      lastInput = Date.now();
    },
  };

  ax.drag = _dialogAction(page, ax.drag);
  ax.typeText = _dialogAction(page, ax.typeText);
  ax.selectText = _dialogAction(page, ax.selectText);
  ax.paste = _dialogAction(page, ax.paste);
  ax.pressKey = _dialogAction(page, ax.pressKey);

  const surface: CuaWrapper.TabTargetSurface = {
    async getAXState(options = {}) {
      const result = await ax.get('state', options);
      if (options.emit !== false) await output.write(result);
      return result;
    },
    async getScreenshot(options = {}) {
      const result = await ax.get('screenshot');
      if (options.emit !== false) await output.emitImage(result);
      return result;
    },
    async getAXStateAndScreenshot(options = {}) {
      const result = await ax.get('both', options);
      if (options.emit !== false) await _emit(result);
      return result;
    },
    async click(target, { durationMs, ...options } = {}) {
      await ax.click(target, { ...options, duration: _seconds(durationMs) });
    },
    async pressKey(index, key, { durationMs } = {}) {
      await ax.pressKey(index, key, { duration: _seconds(durationMs) });
    },
    move: ax.move, drag: ax.drag, scroll: ax.scroll, setValue: ax.setValue,
    selectText: ax.selectText, paste: ax.paste, typeText: ax.typeText, performSecondaryAction: ax.performSecondaryAction,
  };
  return { ax, surface };
}
