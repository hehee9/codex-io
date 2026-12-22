/** @description Windows 요청 인수, 기본값, 이미지 출력과 실패 전달 검증 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSky } from '../dist/sky.js';

const window = { id: 123, app: 'app', pid: 42, title: '' };

test('관찰 기본값과 이미지 자동 출력', async () => {
  const calls = [];
  const images = [];
  const screenshot = { url: 'data:image/png;base64,AA==' };
  const sky = createSky(async request => {
    calls.push(request);
    return request.op === 'get_window_state' ? { screenshots: [screenshot] } : screenshot;
  }, async url => { images.push(url); });
  await sky.get_window_state({ window });
  await sky.get_window_state({ window, emit: false, include_screenshot: false });
  await sky.wait_for_change({ window, after_id: 'frame' });
  assert.deepEqual(calls[0], { op: 'get_window_state', args: { window, include_text: false, include_screenshot: true } });
  assert.deepEqual(calls[1], { op: 'get_window_state', args: { window, include_text: false, include_screenshot: false } });
  assert.deepEqual(calls[2], { op: 'wait_for_change', args: { window, after_id: 'frame', timeout_ms: 5000 } });
  assert.deepEqual(images, [screenshot.url, screenshot.url]);
});

test('대기와 좌표 클릭의 기본값 및 반환값', async () => {
  const calls = [];
  const sky = createSky(async request => { calls.push(request); return null; }, async () => {});
  assert.equal(await sky.click({ window, x: -1, y: 2, mouse_button: 'r' }), undefined);
  assert.equal(await sky.wait_for({ window, target: { role: 'button' } }), null);
  assert.deepEqual(calls[0].args, { window, x: -1, y: 2, mouse_button: 'right', click_count: 1 });
  assert.deepEqual(calls[1].args, { window, target: { role: 'button' }, state: 'visible', timeout_ms: 5000 });
});

test('드래그는 출발 창, 목적 창과 각각의 스크린샷 식별자를 전달', async () => {
  const calls = [];
  const sourceWindow = { ...window, taskbar: 'primary' };
  const destinationWindow = { ...window, id: 124, app: 'explorer', taskbar: 'overflow' };
  const sky = createSky(async request => { calls.push(request); }, async () => {});
  await sky.drag({ window, from_x: 1, from_y: 2, to_x: 3, to_y: 4, screenshotId: 'source-frame' });
  await sky.drag({ window, from_x: 5, from_y: 6, to_x: 7, to_y: 8, to_window: window });
  await sky.drag({
    window: sourceWindow,
    from_x: 9,
    from_y: 10,
    to_x: 11,
    to_y: 12,
    screenshotId: 'source-frame',
    to_window: destinationWindow,
    toScreenshotId: 'destination-frame',
  });
  assert.deepEqual(calls, [
    { op: 'drag', args: { window, from_x: 1, from_y: 2, to_x: 3, to_y: 4, screenshotId: 'source-frame' } },
    { op: 'drag', args: { window, from_x: 5, from_y: 6, to_x: 7, to_y: 8, to_window: window } },
    {
      op: 'drag',
      args: {
        window: sourceWindow,
        from_x: 9,
        from_y: 10,
        to_x: 11,
        to_y: 12,
        screenshotId: 'source-frame',
        to_window: destinationWindow,
        toScreenshotId: 'destination-frame',
      },
    },
  ]);
});

test('작업 표시줄 창 검색 옵션 전달과 반환된 창 참조 재사용', async () => {
  const calls = [];
  const ordinaryWindow = { ...window, app: 'notepad' };
  const shellWindows = [
    { ...window, app: 'explorer', taskbar: 'primary' },
    { ...window, id: 124, app: 'explorer', taskbar: 'secondary' },
    { ...window, id: 125, app: 'explorer', taskbar: 'overflow' },
  ];
  const sky = createSky(async request => {
    calls.push(request);
    if (request.op === 'list_windows') {
      return request.args.include_taskbar ? [ordinaryWindow, ...shellWindows] : [ordinaryWindow];
    }
    return { window: request.args.window, accessibility: null, screenshots: [] };
  }, async () => {});
  assert.deepEqual(await sky.list_windows(), [ordinaryWindow]);
  const returnedShellWindows = await sky.list_windows({ include_taskbar: true });
  assert.deepEqual(returnedShellWindows, [ordinaryWindow, ...shellWindows]);
  assert.deepEqual(await sky.list_windows({ include_taskbar: false }), [ordinaryWindow]);
  await sky.activate_window({ window: returnedShellWindows[1] });
  await sky.get_window_state({ window: returnedShellWindows[3], emit: false });
  assert.deepEqual(calls, [
    { op: 'list_windows', args: {} },
    { op: 'list_windows', args: { include_taskbar: true } },
    { op: 'list_windows', args: { include_taskbar: false } },
    { op: 'activate_window', args: { window: shellWindows[0] } },
    { op: 'get_window_state', args: { window: shellWindows[2], include_text: false, include_screenshot: true } },
  ]);
});

test('영역 스크린샷과 픽셀 읽기를 네이티브에 전달', async () => {
  const calls = [];
  const colors = [0x123456, 0x00ff00];
  const sky = createSky(async request => {
    calls.push(request);
    return request.op === 'read_pixels' ? colors : { window, accessibility: null, screenshots: [] };
  }, async () => {});
  const region = { x: 4, y: 8, width: 30, height: 20 };
  const points = [{ x: 5, y: 9 }, { x: 10, y: 12 }];
  await sky.get_window_state({ window, region, emit: false });
  assert.deepEqual(await sky.read_pixels({ window, points, screenshotId: 'latest-frame' }), colors);
  assert.deepEqual(calls, [
    { op: 'get_window_state', args: { window, include_text: false, include_screenshot: true, region } },
    { op: 'read_pixels', args: { window, points, screenshotId: 'latest-frame' } },
  ]);
});

test('새 픽셀 프레임에서 즉시 재확인하고 남은 시간만큼 네이티브 대기', async () => {
  const calls = [];
  const originalNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  let now = 1000;
  let usedJavaScriptTimer = false;
  Date.now = () => now;
  globalThis.setTimeout = (...args) => {
    usedJavaScriptTimer = true;
    return originalSetTimeout(...args);
  };
  const sky = createSky(async request => {
    calls.push(request);
    if (calls.length === 1) {
      now = 1030;
      return [0x000000];
    }
    return [0xffffff];
  }, async () => {});
  let result;
  try {
    result = await sky.wait_for_pixels({
      window,
      points: [{ x: 10, y: 20 }],
      match: colors => colors[0] === 0xffffff,
      timeout_ms: 40,
    });
  } finally {
    Date.now = originalNow;
    globalThis.setTimeout = originalSetTimeout;
  }
  assert.deepEqual(result, [0xffffff]);
  assert.equal(calls.length, 2);
  assert.equal(usedJavaScriptTimer, false);
  assert.deepEqual(calls.map(({ op, args }) => ({ op, args })), [
    { op: 'read_pixels', args: { window, points: [{ x: 10, y: 20 }] } },
    { op: 'read_pixels', args: { window, points: [{ x: 10, y: 20 }], wait_ms: 10 } },
  ]);
});

test('픽셀 조건 대기 시간 초과와 동기 boolean 조건 검증', async () => {
  let calls = 0;
  const sky = createSky(async () => { calls++; return [0]; }, async () => {});
  await assert.rejects(
    () => sky.wait_for_pixels({ window, points: [{ x: 0, y: 0 }], match: () => false, timeout_ms: 0 }),
    error => error.code === 'TIMEOUT' && error.operation === 'wait_for_pixels' && error.outcome === 'none',
  );
  assert.equal(calls, 1);
  await assert.rejects(
    () => sky.wait_for_pixels({ window, points: [{ x: 0, y: 0 }], match: () => Promise.resolve(true), timeout_ms: 0 }),
    error => error.code === 'INVALID_ARGUMENT' && error.operation === 'wait_for_pixels' && error.outcome === 'none',
  );
  assert.equal(calls, 2);
});

test('잘못된 인수는 네이티브 호출 전 실패', async () => {
  let calls = 0;
  const sky = createSky(async () => { calls++; }, async () => {});
  const invalid = [
    () => sky.list_windows({}),
    () => sky.list_windows(undefined),
    () => sky.list_windows({ include_taskbar: 'yes' }),
    () => sky.list_windows({ include_taskbar: true, extra: true }),
    () => sky.list_windows({ include_taskbar: true }, {}),
    () => sky.list_apps(undefined),
    () => sky.get_window({ id: Number.MAX_SAFE_INTEGER + 1 }),
    () => sky.activate_window({ window: { ...window, extra: true } }),
    () => sky.activate_window({ window: { ...window, taskbar: 'unknown' } }),
    () => sky.wait_for({ window, target: {} }),
    () => sky.wait_for({ window, target: { name: '' } }),
    () => sky.wait_for({ window, target: { name: 'a' }, timeout_ms: -1 }),
    () => sky.wait_for_change({ window, after_id: 'x', region: { x: 0, y: 0, width: 0, height: 1 } }),
    () => sky.get_window_state({ window, region: { x: 0, y: 0, width: 0, height: 1 } }),
    () => sky.read_pixels({ window, points: [] }),
    () => sky.read_pixels({ window, points: [{ x: -1, y: 0 }] }),
    () => sky.read_pixels({ window, points: [{ x: 0.5, y: 0 }] }),
    () => sky.read_pixels({ window, points: [{ x: 0, y: 0 }], screenshotId: '' }),
    () => sky.wait_for_pixels({ window, points: [{ x: 0, y: 0 }], match: true }),
    () => sky.wait_for_pixels({ window, points: [{ x: 0, y: 0 }], match: () => true, timeout_ms: -1 }),
    () => sky.click({ window, element_index: 1, target: { name: 'x' } }),
    () => sky.click({ window, element_index: 1, mouse_button: 'left' }),
    () => sky.click({ window, x: 2147483648, y: 0 }),
    () => sky.scroll({ window, x: 0, y: 0, scrollX: 0.5, scrollY: 0 }),
    () => sky.drag({ window, from_x: 0, from_y: 0, to_x: 1, to_y: 1, toScreenshotId: 'destination-frame' }),
    () => sky.drag({ window, from_x: 0, from_y: 0, to_x: 1, to_y: 1, to_window: window, toScreenshotId: '' }),
    () => sky.drag({ window, from_x: 0, from_y: 0, to_x: 1, to_y: 1, to_window: { ...window, extra: true } }),
    () => sky.press_key({ window, key: '' }),
    () => sky.type_text({ window, text: 'x', extra: 1 }),
    () => sky.find_on_site(),
    () => sky.find_on_site({}, {}),
    () => sky.find_on_site({ site: '', query: 'search' }),
    () => sky.find_on_site({ site: 'example.com', query: '' }),
    () => sky.find_on_site({ site: 'example.com', query: '   ' }),
    () => sky.find_on_site({ site: 'ftp://example.com', query: 'search' }),
    () => sky.find_on_site({ site: 'javascript:alert(1)', query: 'search' }),
    () => sky.find_on_site({ site: 'https://user:secret@example.com', query: 'search' }),
    () => sky.find_on_site({ site: 'example.com', query: 'search', window: { ...window, extra: true } }),
    () => sky.find_on_site({ site: 'example.com', query: 'search', include_screenshot: 'yes' }),
    () => sky.find_on_site({ site: 'example.com', query: 'search', extra: true }),
  ];
  for (const run of invalid) {
    await assert.rejects(run, error => error instanceof Error && error.code === 'INVALID_ARGUMENT' && error.outcome === 'none' && typeof error.operation === 'string');
  }
  assert.equal(calls, 0);
});

test('네이티브 실패는 그대로 전달', async () => {
  const failure = new Error('native failure');
  const sky = createSky(async () => { throw failure; }, async () => {});
  await assert.rejects(() => sky.launch_app({ app: 'test' }), error => error === failure);
});
