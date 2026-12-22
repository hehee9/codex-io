/** @description 공개 Windows 조작 API의 입력 검증과 화면 출력 */
import * as z from 'zod';
import type { ComputerIO, Failure, Screenshot, WindowState } from './computer-api.js';
import type { Invoke, Operation } from './protocol.js';
import { findOnSite } from './site-search.js';

const _positiveId = z.number().int().safe().positive();
const _int32 = z.number().int().min(-2147483648).max(2147483647);
const _timeout = z.number().int().min(0).max(2147483647).default(5000);
const _nonempty = z.string().min(1);
const _noInput = z.undefined();
const _window = z.strictObject({ id: _positiveId, app: z.string(), pid: _positiveId, title: z.string(), taskbar: z.enum(['primary', 'secondary', 'overflow']).optional() });
const _site = z.string().trim().min(1).transform((value, context) => {
  const domainWithPort = /^[^/?#]+:\d+(?:[/?#]|$)/.test(value);
  const hasScheme = /^[a-z][a-z\d+.-]*:/i.test(value) && !domainWithPort;
  let site: URL;
  try {
    site = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    context.addIssue({ code: 'custom', message: 'invalid site URL' });
    return z.NEVER;
  }
  if ((site.protocol !== 'http:' && site.protocol !== 'https:') || site.username !== '' || site.password !== '') {
    context.addIssue({ code: 'custom', message: 'site must be an http(s) URL without credentials' });
    return z.NEVER;
  }
  return site.href;
});
const _siteSearchInput = z.strictObject({ site: _site, query: z.string().trim().min(1), window: _window.optional(), include_screenshot: z.boolean().optional() });
const _selector = z.strictObject({ name: _nonempty.optional(), role: _nonempty.optional(), automationId: _nonempty.optional() })
  .refine(value => value.name !== undefined || value.role !== undefined || value.automationId !== undefined);
const _inWindow = { window: _window };
const _element = [
  { ..._inWindow, element_index: _positiveId },
  { ..._inWindow, target: _selector },
] as const;
const _point = { x: _int32, y: _int32, screenshotId: _nonempty.optional() };
const _rectangle = z.strictObject({ x: _int32, y: _int32, width: _int32.positive(), height: _int32.positive() });
export const watchInput = z.strictObject({
  ..._inWindow,
  region: _rectangle.extend({ x: _int32.nonnegative(), y: _int32.nonnegative() }).optional(),
  duration_ms: _int32.positive().optional(),
  max_frames: _positiveId.optional(),
  interval_ms: _int32.positive().optional(),
});
const _pixelInput = {
  ..._inWindow,
  points: z.array(z.strictObject({ x: _int32.min(0), y: _int32.min(0) })).min(1),
};
const _readPixelsInput = z.strictObject({ ..._pixelInput, screenshotId: _nonempty.optional() });
const _waitForPixelsInput = z.strictObject({
  ..._pixelInput,
  match: z.custom<(colors: number[]) => boolean>(value => typeof value === 'function'),
  timeout_ms: _timeout,
});
const _schemas: Record<Operation, z.ZodType> = {
  list_windows: z.strictObject({ include_taskbar: z.boolean() }),
  get_window: z.strictObject({ id: _positiveId, app: _nonempty.optional() }),
  list_apps: _noInput,
  launch_app: z.strictObject({ app: _nonempty }),
  activate_window: z.strictObject(_inWindow),
  get_window_state: z.strictObject({ ..._inWindow, include_text: z.boolean().default(false), include_screenshot: z.boolean().default(true), region: _rectangle.optional(), emit: z.boolean().default(true) }),
  read_pixels: _readPixelsInput,
  wait_for: z.strictObject({ ..._inWindow, target: _selector, state: z.enum(['visible', 'enabled', 'gone']).default('visible'), timeout_ms: _timeout }),
  wait_for_change: z.strictObject({ ..._inWindow, after_id: _nonempty, region: _rectangle.optional(), timeout_ms: _timeout, emit: z.boolean().default(true) }),
  click: z.union([
    z.strictObject(_element[0]),
    z.strictObject(_element[1]),
    z.strictObject({ ..._inWindow, ..._point, mouse_button: z.enum(['left', 'right', 'middle', 'l', 'r', 'm']).default('left'), click_count: z.union([z.literal(1), z.literal(2)]).default(1) }),
  ]),
  set_value: z.union([
    z.strictObject({ ..._element[0], value: z.string() }),
    z.strictObject({ ..._element[1], value: z.string() }),
  ]),
  perform_secondary_action: z.union([
    z.strictObject({ ..._element[0], action: z.enum(['Expand', 'Collapse', 'Toggle', 'Select', 'Focus', 'ScrollIntoView']) }),
    z.strictObject({ ..._element[1], action: z.enum(['Expand', 'Collapse', 'Toggle', 'Select', 'Focus', 'ScrollIntoView']) }),
  ]),
  type_text: z.strictObject({ ..._inWindow, text: z.string() }),
  press_key: z.strictObject({ ..._inWindow, key: _nonempty }),
  scroll: z.strictObject({ ..._inWindow, ..._point, scrollX: _int32, scrollY: _int32 }),
  drag: z.strictObject({
    ..._inWindow,
    from_x: _int32,
    from_y: _int32,
    to_x: _int32,
    to_y: _int32,
    screenshotId: _nonempty.optional(),
    to_window: _window.optional(),
    toScreenshotId: _nonempty.optional(),
  }).refine(value => value.toScreenshotId === undefined || value.to_window !== undefined),
};
const _voidOperations = new Set<Operation>(['launch_app', 'activate_window', 'click', 'set_value', 'perform_secondary_action', 'type_text', 'press_key', 'scroll', 'drag']);

/** @description Windows 작업별 인수 오류 */
function _invalidArgument(operation: string): Error & Failure {
  return Object.assign(new Error(`Invalid arguments for sky.${operation}.`), {
    code: 'INVALID_ARGUMENT' as const, operation, outcome: 'none' as const,
  });
}

/** @description Windows 실행기와 이미지 출력을 연결하는 공개 API 구성 */
export function createSky(invoke: Invoke, emitImage: (url: string) => Promise<void>): ComputerIO {
  const sky: Record<string, unknown> = { target: 'windows' };
  for (const operation of Object.keys(_schemas) as Operation[]) {
    sky[operation] = async (...args: unknown[]) => {
      const noArgs = operation === 'list_apps';
      const argumentCountIsValid = operation === 'list_windows'
        ? args.length <= 1
        : args.length === (noArgs ? 0 : 1);
      if (!argumentCountIsValid) throw _invalidArgument(operation);
      const inputSchema = operation === 'list_windows' && args.length === 0 ? _noInput : _schemas[operation];
      const result = inputSchema.safeParse(args[0]);
      if (!result.success) throw _invalidArgument(operation);
      const parsed = (result.data ?? {}) as Record<string, unknown>;
      const { emit, ...nativeArgs } = parsed;
      if (operation === 'click' && 'mouse_button' in nativeArgs) {
        const aliases: Record<string, string> = { l: 'left', r: 'right', m: 'middle' };
        const button = nativeArgs.mouse_button as string;
        nativeArgs.mouse_button = aliases[button] ?? button;
      }
      const value = await invoke({ op: operation, args: nativeArgs });
      if (emit && operation === 'get_window_state') {
        for (const screenshot of (value as WindowState).screenshots) await emitImage(screenshot.url);
      } else if (emit && operation === 'wait_for_change') {
        await emitImage((value as Screenshot).url);
      }
      return _voidOperations.has(operation) ? undefined : value;
    };
  }
  sky.wait_for_pixels = async (...args: unknown[]) => {
    if (args.length !== 1) throw _invalidArgument('wait_for_pixels');
    const result = _waitForPixelsInput.safeParse(args[0]);
    if (!result.success) throw _invalidArgument('wait_for_pixels');
    const { window, points, match, timeout_ms } = result.data;
    const deadline = Date.now() + timeout_ms;
    let waitMs: number | undefined;
    while (true) {
      const args = waitMs === undefined ? { window, points } : { window, points, wait_ms: waitMs };
      const colors = await invoke({ op: 'read_pixels', args }) as number[];
      const matched = match(colors);
      if (typeof matched !== 'boolean') throw _invalidArgument('wait_for_pixels');
      if (matched) return colors;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw Object.assign(new Error('sky.wait_for_pixels timed out.'), {
          code: 'TIMEOUT' as const, operation: 'wait_for_pixels', outcome: 'none' as const,
        });
      }
      waitMs = Math.min(50, remaining);
    }
  };
  sky.find_on_site = async (...args: unknown[]) => {
    if (args.length !== 1) throw _invalidArgument('find_on_site');
    const normalizedInput = _siteSearchInput.safeParse(args[0]);
    if (!normalizedInput.success) throw _invalidArgument('find_on_site');
    return findOnSite(sky as unknown as ComputerIO, normalizedInput.data);
  };
  return sky as unknown as ComputerIO;
}
