/** @description xdotool 키 조합과 세션 클립보드 단축키 처리 */
import type { TabContext } from './contracts.js';
import { clipboardAction } from './ax-edit.js';

const aliases: Record<string, string> = {
  ctrl: 'Control', control: 'Control', shift: 'Shift', alt: 'Alt', option: 'Alt',
  super: 'Meta', meta: 'Meta', command: 'Meta', cmd: 'Meta', win: 'Meta',
  return: 'Enter', enter: 'Enter', esc: 'Escape', escape: 'Escape', tab: 'Tab',
  space: 'Space', backspace: 'Backspace', del: 'Delete', delete: 'Delete', insert: 'Insert',
  left: 'ArrowLeft', right: 'ArrowRight', up: 'ArrowUp', down: 'ArrowDown',
  arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', arrowup: 'ArrowUp', arrowdown: 'ArrowDown',
  home: 'Home', end: 'End', pageup: 'PageUp', prior: 'PageUp', pagedown: 'PageDown', next: 'PageDown',
  kpenter: 'NumpadEnter', kpadd: 'NumpadAdd', kpsubtract: 'NumpadSubtract',
  kpmultiply: 'NumpadMultiply', kpdivide: 'NumpadDivide', kpdecimal: 'NumpadDecimal',
  plus: '+', minus: '-', equal: '=', comma: ',', period: '.', slash: '/', backslash: '\\',
  bracketleft: '[', bracketright: ']', semicolon: ';', apostrophe: "'", grave: '`',
  capslock: 'CapsLock', numlock: 'NumLock', print: 'PrintScreen', pause: 'Pause',
};
const modifiers: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** @description 조합을 구성하는 수식 키와 일반 키 하나 분리 */
function _parse(key: string): string[] {
  const keys = key.split('+').map(token => {
    const name = token.trim().toLowerCase().replaceAll('_', '');
    if (!name) throw new Error('Key name cannot be empty.');
    if (/^kp\d$/.test(name)) return 'Numpad' + name.slice(-1);
    if (/^f\d+$/.test(name)) return name.toUpperCase();
    if (/^(control|shift|alt|super|meta)[lr]$/.test(name)) return aliases[name.slice(0, -1)];
    return aliases[name] ?? token.trim();
  });
  const ordinary = keys.filter(name => !Object.hasOwn(modifiers, name));
  if (ordinary.length > 1) throw new Error('Only one non-modifier key can be pressed at a time.');
  return [...new Set(keys.filter(name => Object.hasOwn(modifiers, name))), ...ordinary];
}

/** @description 숫자 패드에서 NumLock과 무관하게 KP_0부터 KP_9까지 숫자 입력 */
async function _numpad(ctx: TabContext, code: string, keys: string[], down: boolean): Promise<void> {
  const digit = code.slice(-1);
  const bits = keys.reduce((bits, key) => bits | (modifiers[key] ?? 0), 0);
  await ctx.send('Input.dispatchKeyEvent', {
    type: down ? 'keyDown' : 'keyUp', key: digit, code,
    windowsVirtualKeyCode: 96 + Number(digit), isKeypad: true, modifiers: bits,
    text: down && !(bits & ~modifiers.Shift) ? digit : '',
  });
}

/** @description 눌린 키를 동작 종료 시 역순으로 해제 */
export async function withKeys(ctx: TabContext, key: string, duration: number, click?: () => Promise<void>): Promise<void> {
  const keys = _parse(key);
  const shortcut = keys.length === 2 && ['Control', 'Meta'].includes(keys[0]) && /^[cvx]$/i.test(keys[1]);
  if (shortcut) {
    if (duration || click) throw new Error('Clipboard shortcuts cannot be held or combined with a click.');
    const letter = keys[1].toLowerCase();
    return clipboardAction(ctx, letter === 'v' ? 'paste' : letter === 'x' ? 'cut' : 'copy');
  }
  const held: string[] = [];
  try {
    for (const name of keys) {
      if (/^Numpad\d$/.test(name)) await _numpad(ctx, name, keys, true);
      else await ctx.page.keyboard.down(name);
      held.push(name);
    }
    if (click) await click();
    else if (duration) await new Promise(resolve => setTimeout(resolve, duration));
  } finally {
    for (const name of held.reverse()) {
      if (/^Numpad\d$/.test(name)) await _numpad(ctx, name, keys, false);
      else await ctx.page.keyboard.up(name);
    }
  }
}
