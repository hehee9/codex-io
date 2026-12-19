import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

/** @description 테스트 탭 전용 문서, 프레임, 파일을 제공하는 루프백 서버 */
export async function startFixture() {
  const filename = `chrome-io-${randomUUID()}.txt`;
  const stylesheet = 'button { min-width: 120px; height: 36px; }';
  const main = `<!doctype html>
    <meta charset="utf-8"><title>브라우저 검사</title>
    <link rel="stylesheet" href="/style.css">
    <button data-testid="counter" onclick="this.textContent='눌림'">누르기</button>
    <input aria-label="메모">
    <label><input type="checkbox">선택</label>
    <div><input type="file" multiple><a href="/${filename}" download>저장</a></div>
    <iframe title="내부 문서" src="/frame"></iframe>
    <a href="/next">다음</a>`;
  const pages = new Map([
    ['/', main],
    ['/next', '<title>다음 문서</title>'],
    ['/frame', '<button onclick="this.textContent=\'완료\'">프레임 버튼</button>'],
    ['/dialog', '<script>document.title = prompt("입력")</script>'],
  ]);
  const server = createServer((request, response) => {
    const path = request.url!;
    if (path === '/style.css') {
      response.writeHead(200, { 'Content-Type': 'text/css' }).end(stylesheet);
    } else if (path === `/${filename}`) {
      response.writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Disposition': `attachment; filename="${filename}"`,
      }).end(filename);
    } else if (pages.has(path)) {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages.get(path));
    } else {
      response.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('루프백 서버 포트가 없습니다.');
  return { server, url: `http://127.0.0.1:${address.port}/`, filename, stylesheet };
}
