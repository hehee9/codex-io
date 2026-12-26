/** @description 전용 Windows 테스트 창에서만 실제 입력 실행. 데스크톱을 비워 둔 뒤 node tests/live.mjs로 단독 실행 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/** @description 이번 실행에서 만든 앱만 종료하고 실행 파일 삭제 */
function _cleanup(exe) {
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    $name = [IO.Path]::GetFileNameWithoutExtension($env:FIXTURE_EXE)
    foreach ($app in [Diagnostics.Process]::GetProcessesByName($name)) {
      if ($app.MainModule.FileName -eq $env:FIXTURE_EXE -and
          $app.MainWindowTitle -ceq ('Computer IO Lab ' + $app.Id)) {
        $app.CloseMainWindow() | Out-Null
        if (!$app.WaitForExit(5000)) { throw '테스트 창 종료 시간 초과' }
      }
    }
  `], { env: { ...process.env, FIXTURE_EXE: exe }, windowsHide: true });
  rmSync(exe, { force: true });
}


/** @description 실행별로 격리된 Windows 테스트 앱과 MCP 세션 준비 */
async function _startFixture(t) {
  const exe = join(tmpdir(), `computer-io-${randomUUID()}.exe`);
  const compiler = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  execFileSync(compiler, ['/nologo', '/target:winexe', '/codepage:65001', `/out:${exe}`,
    fileURLToPath(new URL('./fixture.cs', import.meta.url))], { windowsHide: true });
  t.after(() => _cleanup(exe));
  const client = new Client({ name: 'computer-io-live', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/server.js', import.meta.url))],
  }));

  /** @description 오류와 정상 응답을 구분하고 결과가 불확실한 입력은 재시도 없이 중단 */
  async function _js(code, expectedError) {
    const { content, isError } = await client.callTool({ name: 'js', arguments: { code } });
    if (expectedError) {
      assert.ok(isError, `${expectedError} 예상: ${code}`);
      const failure = JSON.parse(content.at(-1).text);
      assert.equal(failure.code, expectedError, failure.message);
      assert.equal(failure.outcome, 'none');
      return;
    }
    if (isError) assert.fail(`${code}\n${content.at(-1).text}`);
    return content;
  }
  /** @description 한 번의 호출에서 출력한 JSON 결과 확인 */
  async function _read(code) {
    const content = await _js(code);
    assert.equal(content.length, 1);
    assert.equal(content[0].type, 'text');
    return JSON.parse(content[0].text);
  }
  /** @description 자동 출력된 PNG와 화면 메타데이터 대조 */
  async function _capture(label, expression) {
    const start = performance.now();
    const content = await _js(`frame = ${expression}; nodeRepl.write({ ...frame, url:undefined })`);
    const elapsed = performance.now() - start;
    assert.deepEqual(content.map(block => block.type), ['image', 'text']);
    assert.equal(content[0].mimeType, 'image/png');
    const png = Buffer.from(content[0].data, 'base64');
    const frame = JSON.parse(content[1].text);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    assert.equal(png.readUInt32BE(16), frame.width);
    assert.equal(png.readUInt32BE(20), frame.height);
    assert.equal(png.toString('ascii', png.length - 8, png.length - 4), 'IEND');
    t.diagnostic(`${label}: ${frame.width}×${frame.height}, ${png.length} B, ${elapsed.toFixed(1)} ms`);
    return { ...frame, png, elapsed };
  }

  const window = await _read(`
    let exe = ${JSON.stringify(exe)};
    let launchFixture = async excludedPid => {
      await sky.launch_app({ app: exe });
      const deadline = Date.now() + 10000;
      do {
        const found = (await sky.list_windows()).find(w => w.pid !== excludedPid &&
          w.app.toLowerCase() === exe.toLowerCase() && w.title === 'Computer IO Lab ' + w.pid);
        if (found) return found;
        await new Promise(resolve => setTimeout(resolve, 75));
      } while (Date.now() < deadline);
      return null;
    };
    let win = await launchFixture(), frame;
    nodeRepl.write(win)
  `);
  assert.ok(window, '테스트 창을 찾지 못했습니다.');
  assert.equal(window.app.toLowerCase(), exe.toLowerCase());
  assert.equal(window.title, `Computer IO Lab ${window.pid}`);
  return { exe, window, _js, _read, _capture };
}


test('press_key: ASCII 기호와 단축키의 실제 키 코드 및 보조키', async t => {
  const { _js, _read } = await _startFixture(t);
  const cases = [
    ['Ctrl+,', 'Ctrl+BC'], ['Ctrl+/', 'Ctrl+BF'], ['Ctrl++', 'Ctrl+Shift+BB'],
    ['Shift+/', 'Shift+BF'], ['Shift+?', 'Shift+BF'],
  ];
  for (const [plain, shifted, vk] of [
    ['`', '~', 'C0'], ['-', '_', 'BD'], ['=', '+', 'BB'], ['[', '{', 'DB'],
    [']', '}', 'DD'], ['\\', '|', 'DC'], [';', ':', 'BA'], ["'", '"', 'DE'],
    [',', '<', 'BC'], ['.', '>', 'BE'], ['/', '?', 'BF'],
  ]) {
    cases.push([plain, vk], [shifted, 'Shift+' + vk]);
  }
  for (const [digit, symbol] of [...')!@#$%^&*('].entries()) {
    cases.push([symbol, 'Shift+' + (0x30 + digit).toString(16)]);
  }

  await _js(`
    await sky.perform_secondary_action({window:win, target:{name:'Record keys'}, action:'Focus'});
    await sky.activate_window({window:win});
  `);
  await _js("await sky.press_key({window:win, key:'Ctrl+'})", 'INVALID_ARGUMENT');
  const received = await _read(`
    for (const key of ${JSON.stringify(cases.map(([key]) => key))}) {
      await sky.press_key({window:win, key});
    }
    await sky.wait_for({window:win, target:{name:'Keys ${cases.length}'}});
    nodeRepl.write(await sky.wait_for({window:win, target:{name:'Input'}}))
  `);
  assert.deepEqual(received.value.trim().split(' '), cases.map(([, expected]) => expected));
});


test('창 간 드래그: 만료된 도착 화면 거부, 실제 데이터 전달과 양쪽 입력 참조 만료', async t => {
  const { window, _js, _read } = await _startFixture(t);
  const peer = await _read('let peer = await launchFixture(win.pid); nodeRepl.write(peer)');
  assert.ok(peer && peer.pid !== window.pid);
  await _js(`
    await sky.click({window:peer, target:{name:'Drop target'}});
    await sky.click({window:win, target:{name:'Drag source'}});
    await sky.wait_for({window:peer, target:{name:'Waiting for drop'}});
    await sky.wait_for({window:win, target:{name:'Ready to drag'}});
    await sky.activate_window({window:win});
    let capture = async window => (await sky.get_window_state({window, emit:false})).screenshots[0];
    let oldDrop = await capture(peer), drop = await capture(peer), source = await capture(win);
    let drag = {
      window:win, screenshotId:source.id, from_x:Math.floor(source.width/2), from_y:Math.floor(source.height/2),
      to_window:peer, toScreenshotId:drop.id, to_x:Math.floor(drop.width/2), to_y:Math.floor(drop.height/2)
    };
  `);
  await _js('await sky.drag({...drag, toScreenshotId:oldDrop.id})', 'STALE');
  await _js('await sky.drag(drag)');
  const received = await _read(`
    nodeRepl.write(await sky.wait_for({window:peer, target:{name:'Received ' + win.pid}}))
  `);
  assert.equal(received.name, `Received ${window.pid}`);
  await _js('await sky.click({window:win, screenshotId:source.id, x:drag.from_x, y:drag.from_y})', 'STALE');
  await _js('await sky.click({window:peer, screenshotId:drop.id, x:drag.to_x, y:drag.to_y})', 'STALE');
});


test('전용 창의 UI 자동화, 실제 입력, 화면 변화와 참조 만료', async t => {
  const { exe, window, _js, _read, _capture } = await _startFixture(t);
  assert.deepEqual(await _read('nodeRepl.write(await sky.get_window({id:win.id, app:win.app}))'), window);
  assert.equal(await _read(`
    nodeRepl.write((await sky.list_apps()).some(app => app.id === win.app && app.isRunning &&
      app.windows.some(w => w.id === win.id && w.pid === win.pid)))
  `), true);
  await _js('await sky.get_window_state({window:{...win, pid:win.pid+1}, include_screenshot:false})', 'STALE');

  const input = await _read(`
    let input = { name: 'Input' };
    nodeRepl.write(await sky.wait_for({window:win, target:input, state:'enabled'}))
  `);
  assert.equal(input.enabled, true);
  const state = await _read(`
    nodeRepl.write(await sky.get_window_state({window:win, include_text:true, include_screenshot:false}))
  `);
  assert.deepEqual(state.screenshots, []);
  assert.ok(!JSON.stringify(state.accessibility).includes('Lab-Only-Password-42'));
  const elements = state.accessibility.elements;
  const password = elements.find(e => e.name === 'Password');
  assert.ok(password?.password);
  assert.ok(!Object.hasOwn(password, 'value'));
  const edit = elements.find(e => e.name === 'Input');
  assert.notEqual(edit.index, input.index);
  await _js(`await sky.set_value({window:win, element_index:${input.index}, value:'만료'})`, 'STALE');
  await _js(`await sky.set_value({window:win, element_index:${edit.index}, value:'기존 한글'})`);
  const edited = await _read('nodeRepl.write(await sky.wait_for({window:win, target:input, timeout_ms:0}))');
  assert.equal(edited.value, '기존 한글');
  await _js("await sky.wait_for({window:win, target:{name:'Twin'}, timeout_ms:0})", 'AMBIGUOUS');
  await _js("await sky.wait_for({window:win, target:{name:'Done 1'}, timeout_ms:100})", 'TIMEOUT');

  const start = performance.now();
  const done = await _read(`
    await sky.click({window:win, target:{name:'Run', role:'button'}});
    nodeRepl.write(await sky.wait_for({window:win, target:{name:'Done 1'}}))
  `);
  assert.equal(done.name, 'Done 1');
  t.diagnostic(`요소 클릭부터 완료 확인까지 ${Math.round(performance.now() - start)} ms`);

  const region = elements.find(e => e.name === 'Paint panel').bounds;
  const reference = elements.find(e => e.name === 'Reference panel').bounds;
  const points = [region, reference].map(rect => ({
    x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2),
  }));
  const original = [0x4682b4, 0x228b22];
  await _js(`
    let region = ${JSON.stringify(region)}, points = ${JSON.stringify(points)};
    await sky.get_window_state({window:win, emit:false});
    await sky.read_pixels({window:win, points})
  `);
  let full;
  let sampleMs = 0;
  let pngMs = 0;
  const rounds = 3;
  for (let i = 0; i < rounds; i++) {
    full = await _capture('전체', '(await sky.get_window_state({window:win})).screenshots[0]');
    pngMs += full.elapsed;
    const start = performance.now();
    const colors = await _read('nodeRepl.write(await sky.read_pixels({window:win, points}))');
    sampleMs += performance.now() - start;
    assert.deepEqual(colors, original);
  }
  t.diagnostic(`MCP 왕복 ${rounds}회 평균: 실시간 2픽셀 ${(sampleMs / rounds).toFixed(1)} ms, 전체 PNG ${(pngMs / rounds).toFixed(1)} ms`);
  assert.deepEqual([full.originX, full.originY, full.width, full.height], [0, 0, full.windowWidth, full.windowHeight]);
  const crop = await _capture('지정 영역', '(await sky.get_window_state({window:win, region})).screenshots[0]');
  assert.deepEqual([crop.originX, crop.originY, crop.width, crop.height, crop.windowWidth, crop.windowHeight],
    [region.x, region.y, region.width, region.height, full.width, full.height]);
  await _js(`await sky.read_pixels({window:win, points, screenshotId:${JSON.stringify(full.id)}})`, 'STALE');
  await _js('await sky.read_pixels({window:win, points:[{x:frame.windowWidth, y:0}]})', 'INVALID_ARGUMENT');
  await _js('await sky.wait_for_pixels({window:win, points, match:c=>c[0]===0xff4500, timeout_ms:0})', 'TIMEOUT');
  const changed = await _read(`
    await sky.click({window:win, target:{name:'Paint'}});
    nodeRepl.write(await sky.wait_for_pixels({window:win, points, match:c=>c[0]===0xff4500}))
  `);
  assert.deepEqual(changed, [0xff4500, 0x228b22]);
  assert.deepEqual(await _read('nodeRepl.write(await sky.read_pixels({window:win, points, screenshotId:frame.id}))'), original);
  const first = await _capture('대기 전 변화', 'await sky.wait_for_change({window:win, after_id:frame.id, region, timeout_ms:0})');
  await _js(`await sky.wait_for_change({window:win, after_id:${JSON.stringify(crop.id)}, region, timeout_ms:0})`, 'STALE');
  await _js("await sky.click({window:win, target:{name:'Paint'}})");
  const second = await _capture('연속 변화', 'await sky.wait_for_change({window:win, after_id:frame.id, region})');
  for (const crop of [first, second]) {
    assert.equal(crop.windowWidth, full.width);
    assert.equal(crop.windowHeight, full.height);
    assert.ok(crop.width > 0 && crop.height > 0);
    assert.ok(crop.originX >= region.x && crop.originX + crop.width <= region.x + region.width);
    assert.ok(crop.originY >= region.y && crop.originY + crop.height <= region.y + region.height);
  }
  assert.notEqual(first.id, second.id);
  assert.ok(!first.png.equals(second.png));
  await _js("await sky.click({window:win, target:{name:'Resize'}})");
  const resized = await _capture('크기 변경', 'await sky.wait_for_change({window:win, after_id:frame.id, region})');
  assert.ok(resized.width > full.width);
  assert.deepEqual([resized.originX, resized.originY, resized.width, resized.height],
    [0, 0, resized.windowWidth, resized.windowHeight]);

  await _js("await sky.perform_secondary_action({window:win, target:input, action:'Focus'})");
  const peer = await _read('let peer = await launchFixture(win.pid); nodeRepl.write(peer)');
  assert.ok(peer && peer.pid !== window.pid);
  /** @description 실행기 응답과 별개로 Windows가 보고하는 전면 창과 원래 창의 최소화 상태 확인 */
  function _checkWindow(front, minimized) {
    execFileSync(exe, ['--check-window', String(front.id), String(window.id), String(minimized)], { windowsHide: true });
  }
  await _js('await sky.activate_window({window:peer})');
  _checkWindow(peer, false);
  await _js('await sky.activate_window({window:win})');
  _checkWindow(window, false);
  const focused = await _read('nodeRepl.write(await sky.wait_for({window:win, target:input, timeout_ms:0}))');
  assert.equal(focused.focused, true);
  const typed = await _read(`
    await sky.press_key({window:win, key:'Ctrl+A'});
    await sky.type_text({window:win, text:'한글 입력 + Ctrl+A'});
    nodeRepl.write(await sky.wait_for({window:win, target:input}))
  `);
  assert.equal(typed.value, '한글 입력 + Ctrl+A');
  await _js(`
    await sky.click({window:win, target:{name:'Minimize lab'}});
    await sky.activate_window({window:peer})
  `);
  _checkWindow(peer, true);
  await _js('await sky.activate_window({window:win})');
  _checkWindow(window, false);
  const run = await _read("nodeRepl.write((await sky.wait_for({window:win, target:{name:'Run', role:'button'}})).bounds)");
  await _capture('좌표 입력 기준', '(await sky.get_window_state({window:win})).screenshots[0]');
  const clicked = await _read(`
    await sky.click({window:win, screenshotId:frame.id,
      x:${Math.floor(run.x + run.width / 2)}, y:${Math.floor(run.y + run.height / 2)}});
    nodeRepl.write(await sky.wait_for({window:win, target:{name:'Done 2'}}))
  `);
  assert.equal(clicked.name, 'Done 2');
  await _js(`await sky.click({window:win, screenshotId:frame.id, x:${region.x}, y:${region.y}})`, 'STALE');
});
