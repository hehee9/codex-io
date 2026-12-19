import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createAX } from '../src/ax.js';
import type { BrowserDesktop as B } from '../src/chrome-api.js';
import type { TabContext } from '../src/contracts.js';

function _frame() {
  const rendered: (object | null)[] = [];
  return {
    rendered,
    isDetached: () => false,
    locator: (_selector: string) => ({
      evaluateAll: async () => [],
      elementHandles: async () => rendered.map(child => ({ contentFrame: async () => child, dispose: async () => {} })),
    }),
  };
}

function _fixture() {
  const calls: unknown[][] = [];
  const emitted: unknown[] = [];
  const screenshot = Uint8Array.of(255, 216, 255);
  const frame = _frame();
  const child = _frame();
  const sibling = _frame();
  let nodes: unknown[] = [];
  const page = Object.assign(new EventEmitter(), {
    mainFrame: () => frame,
    frames: () => [frame],
    title: async () => '예시',
    url: () => 'https://example.test/',
    ariaSnapshotJSON: async () => structuredClone(nodes),
    screenshot: async (options: unknown) => { assert.deepEqual(options, { type: 'jpeg' }); return screenshot; },
    getByRef: (ref: string) => ({
      count: async () => 1,
      elementHandles: async () => [{
        ownerFrame: async () => ref.startsWith('f1e') ? child : sibling,
        evaluate: async () => ({ password: ref === 'e9' }),
        dispose: async () => {},
      }],
      click: async (options: unknown) => { calls.push(['click', ref, options]); },
      hover: async () => { calls.push(['hover', ref]); },
      setChecked: async (checked: boolean) => { calls.push(['setChecked', ref, checked]); },
      evaluate: async () => true,
    }),
    keyboard: {
      down: async (key: string) => { calls.push(['down', key]); },
      up: async (key: string) => { calls.push(['up', key]); },
    },
    mouse: {
      click: async (...args: unknown[]) => { calls.push(['click', ...args]); },
      move: async (...args: unknown[]) => { calls.push(['move', ...args]); },
      wheel: async (...args: unknown[]) => { calls.push(['wheel', ...args]); },
    },
  });
  const ctx = {
    page,
    output: { write: (text: string) => { emitted.push(text); }, emitImage: (image: Uint8Array) => { emitted.push(image); } },
    send: async (method: string, params: unknown) => { calls.push([method, params]); },
    withFrameUpdates: async <T>(action: () => Promise<T>) => {
      calls.push(['frameUpdates', 'start']);
      try {
        return await action();
      } finally {
        calls.push(['frameUpdates', 'end']);
      }
    },
  } as unknown as TabContext;
  return { ...createAX(ctx), page, child, sibling, ctx, calls, screenshot, emitted, setNodes: (value: unknown[]) => { nodes = value; } };
}

test('전체 트리, 변경분과 표시 옵션은 같은 상태를 공유하고 스크린샷은 비교 기준을 바꾸지 않는다', async () => {
  const { ax, surface, emitted, screenshot, setNodes } = _fixture();
  const title = { role: 'heading', name: '제목', ref: 'e1' };
  const button = { role: 'button', name: '열기', ref: 'e3' };
  setNodes([title, button, { role: 'textbox', ref: 'e9', text: '민감한 내용' }, { role: 'textbox', ref: 'e8', text: '일반 입력' }]);
  const first = await surface.getAXState({ emit: false });
  assert.match(first, /Title: 예시\nURL: https:\/\/example.test\//);
  assert.match(first, /\[2\] button "열기"/);
  assert.doesNotMatch(first, /민감한 내용/);
  assert.match(first, /일반 입력/);
  setNodes([{ ...button, expanded: true }, { role: 'text', text: '추가' }]);
  assert.equal(await ax.get('screenshot'), screenshot);
  assert.equal(emitted.length, 0);
  await ax.write('both');
  const diff = String(emitted[0]);
  assert.match(diff, /^- \[1\] heading/m);
  assert.match(diff, /^~ \[2\] button .*Collapse/m);
  assert.match(diff, /^\+ text "추가"/m);
  assert.equal(emitted[1], screenshot);
  assert.match(await ax.get(), /No accessibility tree changes/);
  assert.match((await surface.getAXStateAndScreenshot({ emit: false, disableDiffing: true })).state, /\[2\] button/);
  assert.equal(emitted.length, 2);
  assert.equal(await surface.getScreenshot(), screenshot);
  assert.equal(emitted[2], screenshot);
  await assert.rejects(ax.click(1), /Invalid or expired accessibility element index/);
  await assert.rejects(ax.performSecondaryAction(2, 'Expand'), /not available for element/);
  await ax.performSecondaryAction(2, 'Collapse');
});

test('하위 프레임을 조작하고 이동 뒤 같은 참조 문자열이 재사용되어도 예전 번호를 무효화한다', async () => {
  const { page, child, ax, calls, setNodes } = _fixture();
  setNodes([
    { role: 'iframe', ref: 'e2', children: [{ role: 'button', ref: 'f1e2', name: '보기' }] },
    { role: 'iframe', ref: 'e3', children: [{ role: 'button', ref: 'f10e2', name: '다른 프레임' }] },
  ]);
  assert.match(await ax.get(), /\[2\] button "보기"/);
  await ax.move(2);
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['hover', 'f1e2'], ['frameUpdates', 'end'],
  ]);
  page.emit('framenavigated', child);
  await assert.rejects(ax.click(2), /Invalid or expired accessibility element index/);
  await ax.move(4);
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['hover', 'f10e2'], ['frameUpdates', 'end'],
  ]);
  assert.match(await ax.get(), /\[5\] button "보기"/);
  page.emit('framenavigated', page.mainFrame());
  await assert.rejects(ax.click(1), /Invalid or expired accessibility element index/);
  assert.match(await ax.get(), /^\[6\] iframe/m);
});

test('접근성 상태를 읽는 중 문서가 한 번 바뀌면 최신 상태를 다시 읽는다', async () => {
  const { page, ax, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '이전 문서' }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      const snapshot = await readSnapshot();
      if (reads++ === 0) {
        page.emit('framenavigated', page.mainFrame());
        setNodes([{ role: 'button', ref: 'e2', name: '최신 문서' }]);
      }
      return snapshot;
    },
  });

  const state = await ax.get();
  assert.equal(reads, 2);
  assert.match(state, /button "최신 문서"/);
  assert.doesNotMatch(state, /이전 문서/);
});

test('스크린샷이 나중에 끝나며 문서가 바뀌면 상태와 이미지를 함께 다시 캡처한다', async () => {
  const { page, ax, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '이전 문서' }]);
  const oldImage = Uint8Array.of(1);
  const newImage = Uint8Array.of(2);
  let releaseImage!: () => void;
  let imageStarted!: () => void;
  const started = new Promise<void>(resolve => { imageStarted = resolve; });
  const release = new Promise<void>(resolve => { releaseImage = resolve; });
  let images = 0;
  Object.assign(page, {
    screenshot: async () => {
      if (++images === 1) {
        imageStarted();
        await release;
        return oldImage;
      }
      return newImage;
    },
  });

  const capture = ax.get('both');
  await started;
  await new Promise(resolve => setImmediate(resolve));
  page.emit('framenavigated', page.mainFrame());
  setNodes([{ role: 'button', ref: 'e2', name: '최신 문서' }]);
  releaseImage();
  const result = await capture;
  assert.equal(images, 2);
  assert.equal(result.screenshot, newImage);
  assert.match(result.state, /button "최신 문서"/);
  assert.doesNotMatch(result.state, /이전 문서/);
});

test('하위 프레임 변경이 연속되면 안정화한 뒤 한 번 다시 읽는다', async () => {
  const { page, child, ax, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '이전 문서' }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  let lastChange = 0;
  let retryStarted = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      const snapshot = await readSnapshot();
      if (++reads === 1) {
        page.emit('framedetached', child);
        setTimeout(() => page.emit('framenavigated', child), 50);
        setTimeout(() => {
          setNodes([{ role: 'button', ref: 'e2', name: '최신 문서' }]);
          lastChange = Date.now();
          page.emit('framedetached', child);
        }, 100);
      } else retryStarted = Date.now();
      return snapshot;
    },
  });

  const state = await ax.get();
  assert.equal(reads, 2);
  assert.ok(retryStarted - lastChange >= 240);
  assert.match(state, /button "최신 문서"/);
});

test('보이지 않는 프레임만 계속 바뀌면 같은 재시도의 접근성 상태와 JPEG를 반환한다', async () => {
  const { page, child, sibling, ax, setNodes } = _fixture();
  const main = page.mainFrame();
  const hiddenParent = _frame();
  hiddenParent.rendered.push(sibling);
  main.rendered.push(child);
  setNodes([{ role: 'button', ref: 'e1', name: '이전 문서' }]);
  let frameScans = 0;
  const mainLocator = main.locator.bind(main);
  Object.assign(main, {
    locator: (selector: string) => {
      if (selector === 'iframe:visible, frame:visible') frameScans++;
      return mainLocator(selector);
    },
  });
  await ax.get();
  assert.equal(frameScans, 0);

  const hiddenLocator = sibling.locator.bind(sibling);
  let hiddenReads = 0;
  Object.assign(sibling, {
    locator: (selector: string) => {
      assert.equal(selector, '[aria-expanded], details');
      hiddenReads++;
      return hiddenLocator(selector);
    },
  });
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  let images = 0;
  const oldImage = Uint8Array.of(1);
  const newImage = Uint8Array.of(2);
  Object.assign(page, {
    frames: () => [main, child, hiddenParent, sibling],
    ariaSnapshotJSON: async () => {
      const snapshot = await readSnapshot();
      if (++reads === 1) {
        page.emit('framenavigated', sibling);
        setNodes([{ role: 'iframe', children: [{ role: 'button', ref: 'f1e2', name: '표시 중인 프레임' }] }]);
      }
      return snapshot;
    },
    screenshot: async () => {
      if (++images === 1) return oldImage;
      page.emit('framedetached', sibling);
      page.emit('frameattached', _frame());
      return newImage;
    },
  });

  const result = await ax.get('both', { disableDiffing: true });
  assert.equal(reads, 2);
  assert.equal(images, 2);
  assert.equal(hiddenReads, 1);
  assert.equal(frameScans, 2);
  assert.equal(result.screenshot, newImage);
  assert.match(result.state, /^  \[2\] button "표시 중인 프레임"/m);
  await assert.rejects(ax.click(1), /Invalid or expired accessibility element index/);
});

test('재시도 중 참조 없는 중첩 프레임도 바뀌면 상태와 JPEG를 폐기한다', async () => {
  const { page, child, sibling, ax, setNodes } = _fixture();
  const hidden = _frame();
  page.mainFrame().rendered.push(child);
  child.rendered.push(sibling);
  setNodes([{ role: 'iframe', children: [{ role: 'iframe', children: ['텍스트 전용 프레임'] }] }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  let images = 0;
  let finishRetryImage!: () => void;
  const pendingImage = new Promise<void>(resolve => { finishRetryImage = resolve; });
  let startRetryImage!: () => void;
  const retryImageStarted = new Promise<void>(resolve => { startRetryImage = resolve; });
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      if (++reads === 1) page.emit('framedetached', hidden);
      return readSnapshot();
    },
    screenshot: async () => {
      if (++images === 2) {
        startRetryImage();
        await pendingImage;
      }
      return Uint8Array.of(images);
    },
  });

  const capture = ax.get('both');
  await retryImageStarted;
  await new Promise(resolve => setImmediate(resolve));
  page.emit('framenavigated', sibling);
  finishRetryImage();
  await assert.rejects(capture, /The document changed while reading the state/);
  assert.equal(reads, 2);
  assert.equal(images, 2);
});

test('재시도 중 문서 변경 없이 표시 프레임이 다른 프레임으로 바뀌어도 실패한다', async () => {
  const { page, child, sibling, ax } = _fixture();
  const main = page.mainFrame();
  main.rendered.push(child);
  let reads = 0;
  Object.assign(page, {
    frames: () => [main, child, sibling],
    ariaSnapshotJSON: async () => {
      if (++reads === 1) page.emit('framedetached', _frame());
      else main.rendered[0] = sibling;
      return [];
    },
  });

  await assert.rejects(ax.get(), /The document changed while reading the state/);
  assert.equal(reads, 2);
});

test('재시도 중 숨은 프레임만 바뀌어도 스크린샷 오류는 그대로 반환한다', async () => {
  const { page, child, ax } = _fixture();
  const failure = new Error('스크린샷 캡처 실패');
  const main = page.mainFrame();
  const locator = main.locator.bind(main);
  let visibleReads = 0;
  Object.assign(main, {
    locator: (selector: string) => {
      if (selector === 'iframe:visible, frame:visible') visibleReads++;
      return locator(selector);
    },
  });
  let images = 0;
  Object.assign(page, {
    screenshot: async () => {
      page.emit('framenavigated', child);
      if (++images === 2) throw failure;
      return Uint8Array.of(1);
    },
  });

  await assert.rejects(ax.get('both'), error => error === failure);
  assert.equal(images, 2);
  assert.equal(visibleReads, 1);
});

test('범위를 좁힌 재시도는 프레임 소유자를 다시 확인하고 바뀐 참조에 새 번호를 부여한다', async () => {
  const { page, child, sibling, ax, setNodes } = _fixture();
  const main = page.mainFrame();
  main.rendered.push(child, sibling);
  const ref = 'f1e1';
  setNodes([{ role: 'button', name: '이전 요소', ref }]);
  assert.match(await ax.get(), /^\[1\] button "이전 요소"/m);

  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  const getByRef = page.getByRef.bind(page);
  let reads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      const snapshot = await readSnapshot();
      if (++reads === 1) {
        page.emit('framenavigated', _frame());
        setNodes([{ role: 'button', name: '새 요소', ref }]);
      }
      return snapshot;
    },
    getByRef: (ref: string) => ({
      ...getByRef(ref),
      elementHandles: async () => {
        const [handle] = await getByRef(ref).elementHandles();
        return [{ ...handle, ownerFrame: async () => sibling }];
      },
    }),
  });

  const diff = await ax.get();
  assert.match(diff, /^- \[1\] button "이전 요소"/m);
  assert.match(diff, /^\+ \[2\] button "새 요소"/m);
  await assert.rejects(ax.click(1), /Invalid or expired accessibility element index/);
  page.emit('framenavigated', child);
  await ax.click(2);
  page.emit('framenavigated', sibling);
  await assert.rejects(ax.click(2), /Invalid or expired accessibility element index/);
});

test('범위를 좁힌 재시도는 표시되지 않는 프레임의 요소를 참조로 저장하지 않는다', async () => {
  const { page, child, sibling, ax, setNodes } = _fixture();
  page.mainFrame().rendered.push(child);
  setNodes([{ role: 'button', ref: 'f10e2' }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      if (++reads === 1) page.emit('framenavigated', sibling);
      return readSnapshot();
    },
  });

  await assert.rejects(ax.get(), /The document changed while reading the state/);
  assert.equal(reads, 2);
  await assert.rejects(ax.click(1), /Invalid or expired accessibility element index/);
});

test('표시 프레임을 찾는 동안 해당 프레임이 바뀌어도 재시도가 실패한다', async () => {
  const { page, child, sibling, ax } = _fixture();
  const main = page.mainFrame();
  const locator = main.locator.bind(main);
  let disposed = false;
  Object.assign(main, {
    locator: (selector: string) => selector === 'iframe:visible, frame:visible' ? {
      elementHandles: async () => [{
        contentFrame: async () => {
          page.emit('framenavigated', child);
          return child;
        },
        dispose: async () => { disposed = true; },
      }],
    } : locator(selector),
  });
  let reads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      if (++reads === 1) page.emit('framenavigated', sibling);
      return [];
    },
  });

  await assert.rejects(ax.get(), /The document changed while reading the state/);
  assert.equal(disposed, true);
  assert.equal(reads, 2);
});

test('접근성 상태를 다시 읽는 중에도 문서가 바뀌면 기존 변경 오류를 반환한다', async () => {
  const { page, ax, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '불안정 문서' }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      const snapshot = await readSnapshot();
      reads++;
      page.emit('framenavigated', page.mainFrame());
      return snapshot;
    },
  });

  await assert.rejects(ax.get(), { message: 'The document changed while reading the state. Please query again.' });
  assert.equal(reads, 2);
});

test('프레임 상태 조회가 분리 오류로 끝나며 revision도 바뀌면 최신 문서로 재시도한다', async () => {
  const { page, child, ax, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '분리 전 문서' }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let snapshotReads = 0;
  let includeChild = true;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      snapshotReads++;
      return readSnapshot();
    },
    frames: () => includeChild ? [page.mainFrame(), child] : [page.mainFrame()],
  });
  let childFrameReads = 0;
  Object.assign(child, {
    locator: () => ({
      evaluateAll: async () => {
        childFrameReads++;
        includeChild = false;
        setNodes([{ role: 'button', ref: 'e2', name: '분리 후 문서' }]);
        page.emit('framedetached', child);
        throw new Error('locator.evaluateAll: Frame was detached');
      },
    }),
  });

  const state = await ax.get();
  assert.equal(snapshotReads, 2);
  assert.equal(childFrameReads, 1);
  assert.match(state, /button "분리 후 문서"/);
  assert.doesNotMatch(state, /분리 전 문서/);
});

test('프레임 조회 오류 중 revision이 그대로면 원래 오류를 재시도 없이 반환한다', async () => {
  const { page, ax } = _fixture();
  const failure = new Error('locator.evaluateAll: Frame was detached');
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let snapshotReads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      snapshotReads++;
      return readSnapshot();
    },
  });
  Object.assign(page.mainFrame(), {
    locator: () => ({ evaluateAll: async () => { throw failure; } }),
  });

  await assert.rejects(ax.get(), error => error === failure);
  assert.equal(snapshotReads, 1);
});

test('폐기한 스냅샷은 새 페이지에서 인덱스나 요소 참조를 차지하지 않는다', async () => {
  const { page, ax, calls, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '기존 페이지' }]);
  assert.match(await ax.get(), /^\[1\] button "기존 페이지"/m);

  setNodes([{ role: 'button', ref: 'stale', name: '폐기할 페이지' }]);
  const readSnapshot = page.ariaSnapshotJSON.bind(page);
  let reads = 0;
  Object.assign(page, {
    ariaSnapshotJSON: async () => {
      const snapshot = await readSnapshot();
      if (reads++ === 0) {
        page.emit('framenavigated', page.mainFrame());
        setNodes([{ role: 'button', ref: 'e2', name: '새 페이지' }]);
      }
      return snapshot;
    },
  });

  const state = await ax.get();
  assert.equal(reads, 2);
  assert.match(state, /^\[2\] button "새 페이지"/m);
  assert.doesNotMatch(state, /폐기할 페이지/);
  await assert.rejects(ax.click(1), /Invalid or expired accessibility element index/);
  await ax.click(2);
  assert.deepEqual(calls.splice(0).filter(([name]) => name === 'click'), [
    ['click', 'e2', { button: 'left', clickCount: 1, delay: 0, timeout: 5000 }],
  ]);
});

test('프레임 갱신은 인덱스 입력에만 적용하고 실제 동작을 감싼다', async () => {
  const { ax, calls, setNodes } = _fixture();
  setNodes([
    { role: 'button', ref: 'e1', name: '열기', expanded: true },
    { role: 'checkbox', ref: 'e2', checked: false },
  ]);
  await ax.get();

  await ax.click(1);
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'],
    ['click', 'e1', { button: 'left', clickCount: 1, delay: 0, timeout: 5000 }],
    ['frameUpdates', 'end'],
  ]);
  await ax.click(1, { key: 'shift' });
  assert.deepEqual(calls.splice(0), [
    ['down', 'Shift'],
    ['frameUpdates', 'start'],
    ['click', 'e1', { button: 'left', clickCount: 1, delay: 0, timeout: 5000 }],
    ['frameUpdates', 'end'],
    ['up', 'Shift'],
  ]);
  await ax.click([10, 12]);
  assert.deepEqual(calls.splice(0), [['click', 10, 12, { button: 'left', clickCount: 1, delay: 0 }]]);

  await ax.move(1);
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['hover', 'e1'], ['frameUpdates', 'end'],
  ]);
  await ax.move([10, 12]);
  assert.deepEqual(calls.splice(0), [['move', 10, 12]]);
  await ax.scroll(1, 'down');
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['hover', 'e1'], ['wheel', 0, 1], ['frameUpdates', 'end'],
  ]);

  await ax.performSecondaryAction(1, 'Collapse');
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['click', 'e1', undefined], ['frameUpdates', 'end'],
  ]);
  await ax.performSecondaryAction(2, 'Check');
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['setChecked', 'e2', true], ['frameUpdates', 'end'],
  ]);
  setNodes([
    { role: 'button', ref: 'e1', name: '열기', expanded: true },
    { role: 'checkbox', ref: 'e2', checked: true },
  ]);
  await ax.get();
  await ax.performSecondaryAction(2, 'Uncheck');
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['setChecked', 'e2', false], ['frameUpdates', 'end'],
  ]);
  await ax.performSecondaryAction(1, 'ShowContextMenu');
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'], ['click', 'e1', { button: 'right' }], ['frameUpdates', 'end'],
  ]);
});

test('다이얼로그를 여는 접근성 클릭은 입력이 끝나기 전에 프레임 갱신과 대화상자 감시를 해제한다', async () => {
  const { ax, page, calls, setNodes } = _fixture();
  setNodes([{ role: 'button', ref: 'e1', name: '열기' }]);
  await ax.get();

  let startInput!: () => void;
  let finishInput!: () => void;
  let inputCompleted = false;
  const inputStarted = new Promise<void>(resolve => { startInput = resolve; });
  const pendingInput = new Promise<void>(resolve => { finishInput = resolve; }).then(() => { inputCompleted = true; });
  Object.assign(page, {
    getByRef: () => ({
      count: async () => 1,
      click: async (options: unknown) => {
        calls.push(['click-start', 'e1', options]);
        startInput();
        await pendingInput;
        calls.push(['click-complete']);
      },
    }),
  });

  const click = ax.click(1);
  await inputStarted;
  assert.equal(page.listenerCount('dialog'), 1);
  page.emit('dialog', {});
  await click;

  assert.equal(inputCompleted, false);
  assert.equal(page.listenerCount('dialog'), 0);
  assert.deepEqual(calls.splice(0), [
    ['frameUpdates', 'start'],
    ['click-start', 'e1', { button: 'left', clickCount: 1, delay: 0, timeout: 5000 }],
    ['frameUpdates', 'end'],
  ]);

  finishInput();
  await pendingInput;
  assert.deepEqual(calls.splice(0), [['click-complete']]);
});

test('초와 밀리초 변환, 누르기 순서, 숫자 패드와 예외 시 키 해제', async () => {
  const { ax, surface, page, calls } = _fixture();
  await surface.click([10, 12], { key: 'super', durationMs: 500, mouseButton: 'r', clickCount: 2 });
  assert.deepEqual(calls.splice(0), [
    ['down', 'Meta'], ['click', 10, 12, { button: 'right', clickCount: 2, delay: 500 }], ['up', 'Meta'],
  ]);
  await ax.click([0, 0], { duration: 0.125 });
  assert.deepEqual(calls.pop(), ['click', 0, 0, { button: 'left', clickCount: 1, delay: 125 }]);
  await surface.pressKey(null, 'ctrl+Return', { durationMs: 1 });
  assert.deepEqual(calls.splice(0), [['down', 'Control'], ['down', 'Enter'], ['up', 'Enter'], ['up', 'Control']]);
  await ax.pressKey(null, 'KP_0');
  assert.equal(calls[0][0], 'Input.dispatchKeyEvent');
  assert.equal((calls[0][1] as { text: string }).text, '0');
  await assert.rejects(ax.click(33, { key: 'shift+a' }), /Invalid or expired accessibility element index/);
  assert.equal(calls.length, 2);
  page.mouse.click = async () => { throw new Error('클릭 실패'); };
  await assert.rejects(ax.click([10, 12], { key: 'shift+a' }), /클릭 실패/);
  assert.deepEqual(calls.slice(-2), [['up', 'a'], ['up', 'Shift']]);
  await assert.rejects(surface.click([0, 0], { durationMs: 0.5 }), RangeError);
  await assert.rejects(ax.pressKey(null, 'a', { duration: 30.01 }), RangeError);
  await assert.rejects(surface.pressKey(null, 'super+v', { durationMs: 100 }), /Clipboard shortcuts cannot be held/);
});

test('반복 텍스트 선택과 커서 이동, 입력란 값 교체 알림', async () => {
  const { ax, ctx, setNodes } = _fixture();
  setNodes([{ role: 'textbox', ref: 'e1' }]);
  await ax.get();
  const events: unknown[] = [];
  class Field {
    value = 'abc abc!';
    matches() { return false; }
    focus() { events.push('focus'); }
    setSelectionRange(start: number, end: number) { events.push([start, end]); }
    dispatchEvent(event: { type: string }) { events.push(event.type); }
  }
  const element = new Field();
  const locator = {
    count: async () => 1,
    focus: async () => element.focus(),
    fill: async (text: string) => { events.push(text); },
    evaluate: async (fn: Function, arg: unknown) => runInNewContext('(' + fn + ')(element, arg)', {
      HTMLInputElement: Field, HTMLSelectElement: class {}, KeyboardEvent: Event, element, arg,
    }),
  };
  Object.assign(ctx.page, { getByRef: () => locator });
  await ax.selectText(1, 'abc', { prefix: ' ', suffix: '!' });
  await ax.selectText(1, 'abc', { selectionType: 'cursor_before' });
  await ax.selectText(1, 'abc', { selectionType: 'cursor_after', suffix: '!' });
  assert.deepEqual(events.splice(0), ['focus', [4, 7], 'focus', [0, 0], 'focus', [7, 7]]);
  await assert.rejects(ax.selectText(1, '미일치'), /Text to select was not found/);
  await ax.setValue(1, '새 내용');
  assert.deepEqual(events, ['focus', 'keydown', '새 내용', 'keyup']);
});

test('마크다운 붙여넣기와 단축키는 동일한 세션 클립보드를 사용한다', async () => {
  const { ctx, ax } = _fixture();
  let items: B.TabClipboardItem[] = [];
  const pastes: B.TabClipboardItem[][] = [];
  Object.assign(ctx, { clipboard: {
    write: async (value: B.TabClipboardItem[]) => { items = value; },
    read: async () => items,
    writeText: async (text: string) => { items = [{ entries: [{ mimeType: 'text/plain', text }] }]; },
  } });
  Object.assign(ctx.page.mainFrame(), { evaluateHandle: async () => ({
    contentFrame: async () => null,
    evaluate: async (_fn: unknown, data: { items: B.TabClipboardItem[] }) => { pastes.push(data.items); },
    dispose: async () => {},
  }) });
  await ax.paste(null, '**굵게**', { format: 'md' });
  assert.equal(items[0].entries[0].text, '**굵게**');
  assert.match(items[0].entries[1].text!, /<strong>굵게<\/strong>/);
  await ax.pressKey(null, 'super+v');
  assert.deepEqual(pastes, [items, items]);
  await ax.paste(null, '일반');
  assert.deepEqual(pastes[2], [{ entries: [{ mimeType: 'text/plain', text: '일반' }] }]);
});
