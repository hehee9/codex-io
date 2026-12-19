/** @description 접근성 입력, 편집 영역 선택과 세션 클립보드 처리 */
import type { ElementHandle, Locator, Page } from 'playwright-core';
import type { BrowserDesktop as B } from './chrome-api.js';
import type { TabContext } from './contracts.js';
import { _runDialogAction } from './dialog.js';

/** @description 입력 전후 키 알림을 포함한 컨트롤 값 교체 */
export async function setControlValue(ctx: TabContext, locator: Locator, value: string): Promise<void> {
  const kind = await locator.evaluate(element => {
    if (element instanceof HTMLSelectElement) return 'select';
    if (element.matches('input[type=checkbox],input[type=radio]')) return 'check';
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return 'input';
    return 'other';
  });
  if (kind === 'select') {
    await _runDialogAction(ctx.page, () => locator.selectOption(value));
  } else if (kind === 'check') {
    if (!['true', 'false', '1', '0'].includes(value)) throw new Error('Checked state must be true, false, 1, or 0.');
    await ctx.withFrameUpdates(() => _runDialogAction(ctx.page, () => locator.setChecked(value === 'true' || value === '1')));
  } else if (kind === 'input') {
    await _runDialogAction(ctx.page, async () => {
      await locator.focus();
      const event = { key: 'Unidentified', keyCode: 229, bubbles: true, composed: true };
      await locator.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keydown', init)), event);
      await locator.fill(value);
      await locator.evaluate((el, init) => el.dispatchEvent(new KeyboardEvent('keyup', init)), event);
    });
  } else {
    await _runDialogAction(ctx.page, () => locator.fill(value));
  }
}

/** @description 입력란 또는 여러 텍스트 노드에 걸친 편집 영역의 선택 범위 설정 */
export async function selectEditableText(locator: Locator, text: string, options: B.AXSelectTextOptions): Promise<void> {
  const { prefix = '', suffix = '', selectionType = 'text' } = options;
  if (!['text', 'cursor_before', 'cursor_after'].includes(selectionType)) throw new Error('Invalid text selection mode.');
  await locator.evaluate((element, { text, prefix, suffix, selectionType }) => {
    const field = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
    if (!field && !(element instanceof HTMLElement && element.isContentEditable)) {
      throw new Error('Element is not editable.');
    }
    const value = field ? element.value : element.textContent;
    const match = value.indexOf(prefix + text + suffix);
    if (match < 0) throw new Error('Text to select was not found.');
    const offset = match + prefix.length;
    const start = selectionType === 'cursor_after' ? offset + text.length : offset;
    const end = selectionType === 'cursor_before' ? offset : offset + text.length;
    element.focus();
    if (field) {
      element.setSelectionRange(start, end);
      return;
    }
    const range = document.createRange();
    range.selectNodeContents(element);
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let base = 0;
    for (let current = walker.nextNode(); current; current = walker.nextNode()) {
      const limit = base + (current as Text).length;
      if (base <= start && start <= limit) range.setStart(current, start - base);
      if (end <= limit) {
        range.setEnd(current, end - base);
        break;
      }
      base = limit;
    }
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  }, { text, prefix, suffix, selectionType });
}

/** @description 중첩 프레임과 섀도 DOM 내부의 실제 입력 대상 탐색 */
async function _focusedElement(page: Page): Promise<ElementHandle<Element>> {
  let frame = page.mainFrame();
  for (;;) {
    const element = await frame.evaluateHandle(() => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active ?? document.body;
    });
    const child = await element.contentFrame();
    if (!child) return element;
    await element.dispose();
    frame = child;
  }
}

/** @description 텍스트, 마크다운, HTML을 세션 클립보드 항목으로 변환 */
export async function writePasteData(ctx: TabContext, text: string, format: 'text' | 'md' | 'html'): Promise<void> {
  if (format === 'text') return ctx.clipboard.writeText(text);
  if (format !== 'md' && format !== 'html') throw new Error('Invalid paste format.');
  let html = text;
  if (format === 'md') {
    const { marked } = await import('marked');
    html = marked.parse(text, { async: false });
  }
  const plain = format === 'md' ? text : await ctx.page.evaluate(html => {
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content.textContent;
  }, html);
  await ctx.clipboard.write([{ entries: [
    { mimeType: 'text/plain', text: plain },
    { mimeType: 'text/html', text: html },
  ] }]);
}

/** @description 시스템 클립보드에 접근하지 않는 붙여넣기, 복사와 잘라내기 */
export async function clipboardAction(ctx: TabContext, action: 'paste' | 'copy' | 'cut'): Promise<void> {
  const items = action === 'paste' ? await ctx.clipboard.read() : [];
  const focused = await _focusedElement(ctx.page);
  try {
    const entries = await focused.evaluate((element, { items, action }) => {
      const data = new DataTransfer();
      for (const item of items) {
        for (const entry of item.entries) {
          if (entry.text !== undefined) data.setData(entry.mimeType, entry.text);
          else if (entry.base64 !== undefined) {
            const bytes = Uint8Array.from(atob(entry.base64), char => char.charCodeAt(0));
            if (entry.mimeType.startsWith('text/')) data.setData(entry.mimeType, new TextDecoder().decode(bytes));
            else data.items.add(new File([bytes], 'clipboard', { type: entry.mimeType }));
          }
        }
      }
      const event = new ClipboardEvent(action, { clipboardData: data, bubbles: true, cancelable: true, composed: true });
      const useDefault = element.dispatchEvent(event);
      const input = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;
      if (action === 'paste') {
        if (!useDefault) return;
        const rich = element instanceof HTMLElement && element.isContentEditable && element.contentEditable !== 'plaintext-only';
        const html = data.getData('text/html');
        if (rich && html) document.execCommand('insertHTML', false, html);
        else if (data.types.includes('text/plain')) document.execCommand('insertText', false, data.getData('text/plain'));
        return;
      }
      if (useDefault) {
        if (input && element.type === 'password') return;
        const text = input ? element.value.substring(element.selectionStart!, element.selectionEnd!) : window.getSelection()!.toString();
        if (!text) return;
        data.setData('text/plain', text);
        if (action === 'cut') document.execCommand('delete');
      }
      return data.types.map(mimeType => ({ mimeType, text: data.getData(mimeType) }));
    }, { items, action });
    if (entries?.length) await ctx.clipboard.write([{ entries }]);
  } finally {
    await focused.dispose();
  }
}
