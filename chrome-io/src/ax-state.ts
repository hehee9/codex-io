/** @description 프레임을 포함한 접근성 상태, 변경 내역과 요소 번호 관리 */
import type { Frame, Locator, Page } from 'playwright-core';

type SnapshotNode = {
  role: string;
  ref?: string;
  name?: string;
  text?: string;
  expanded?: boolean;
  disabled?: boolean;
  checked?: boolean | 'mixed';
  children?: (SnapshotNode | string)[];
  box?: { x: number; y: number; width: number; height: number };
  [prop: string]: unknown;
};
type Row = { line: string; parent: string; previous: string };
type AXTarget = { ref: string; actions: string[] };

const documentChanged = 'The document changed while reading the state. Please query again.';

/** @description 표시 중인 iframe과 frame만 따라가 접근성 상태에 참여할 문서 수집 */
async function _renderedFrames(main: Frame): Promise<Set<Frame>> {
  const frames = new Set([main]);
  async function _collect(frame: Frame): Promise<void> {
    const handles = await frame.locator('iframe:visible, frame:visible').elementHandles();
    await Promise.all(handles.map(async handle => {
      let child: Frame | null;
      try {
        child = await handle.contentFrame();
      } finally {
        await handle.dispose();
      }
      if (!child) throw new Error('Frame was detached. Please query again.');
      frames.add(child);
      await _collect(child);
    }));
  }
  await _collect(main);
  return frames;
}

/** @description 프레임 소유 관계, Playwright가 생략하는 접힘 상태와 비밀번호 입력란 확인 */
async function _controlStates(page: Page, nodes: SnapshotNode[], frameRefs: Map<string, Frame>, rendered?: Set<Frame>): Promise<void> {
  const frames = rendered ? [...rendered] : page.frames();
  const boxes = await Promise.all(frames.map(frame =>
    frame.locator('[aria-expanded], details').evaluateAll(elements => elements.map(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height].map(Math.round).join(',');
    }))));
  const expandable = new Set(boxes.flat());
  const pending: Promise<void>[] = [];
  const seenFrames = new Set<string>();
  function _visit(node: SnapshotNode | string) {
    if (typeof node === 'string') return;
    const { box, ref } = node;
    const prefix = ref?.match(/^f\d+e/)?.[0];
    const bindFrame = prefix && !frameRefs.has(prefix) && !seenFrames.has(prefix);
    const textField = node.role === 'textbox' && !!node.text;
    const disclosure = box && expandable.has([box.x, box.y, box.width, box.height].join(','));
    if (textField && !ref) delete node.text;
    if (ref && (bindFrame || textField || disclosure)) {
      if (bindFrame) seenFrames.add(prefix);
      // evaluateAll은 접근성 참조가 없는 페이지 컨텍스트에서 선택자를 해석하므로 핸들로 조회
      pending.push(page.getByRef(ref).elementHandles().then(async ([element]) => {
        if (!element) throw new Error('The accessibility element changed. Please query again.');
        try {
          if (bindFrame) {
            const frame = await element.ownerFrame();
            if (!frame) throw new Error('Frame was detached. Please query again.');
            if (rendered && (!rendered.has(frame) || frame.isDetached())) throw new Error(documentChanged);
            frameRefs.set(prefix, frame);
          }
          if (textField || disclosure) {
            const { password, expanded } = await element.evaluate(node => {
              const el = node as Element;
              return {
                password: el.matches('input[type=password]'),
                expanded: el instanceof HTMLDetailsElement ? el.open : el.getAttribute('aria-expanded'),
              };
            });
            if (password) delete node.text;
            if (expanded != null) node.expanded = expanded === true || expanded === 'true';
          }
        } finally {
          await element.dispose();
        }
      }));
    }
    node.children?.forEach(_visit);
  }
  nodes.forEach(_visit);
  await Promise.all(pending);
}

/** @description 상태에 실제로 노출할 보조 동작 목록 */
function _secondaryActions(node: SnapshotNode): string[] {
  if (node.disabled) return [];
  const actions: string[] = [];
  if (node.expanded !== undefined) actions.push(node.expanded ? 'Collapse' : 'Expand');
  if (['spinbutton', 'slider'].includes(node.role)) actions.push('Increment', 'Decrement');
  if (['checkbox', 'switch'].includes(node.role)) actions.push(node.checked === true ? 'Uncheck' : 'Check');
  if (['link', 'button', 'img'].includes(node.role)) actions.push('ShowContextMenu');
  return actions;
}

/** @description 삭제, 추가, 내용 변경과 순서 이동을 구분한 차이 표시 */
function _diff(before: Map<string, Row>, after: Map<string, Row>): string {
  const changes: string[] = [];
  for (const [id, row] of before) {
    if (!after.has(id)) changes.push(`- ${row.line}`);
  }
  for (const [id, row] of after) {
    const old = before.get(id);
    if (!old) changes.push(`+ ${row.line}`);
    else if (old.line !== row.line || old.parent !== row.parent) changes.push(`~ ${row.line}`);
    else if (old.previous !== row.previous && (!old.previous || after.has(old.previous)) && (!row.previous || before.has(row.previous))) {
      changes.push(`~ ${row.line} (${row.previous ? 'after ' + row.previous : 'first'})`);
    }
  }
  return changes.length ? changes.join('\n') : 'No accessibility tree changes.';
}

/** @description 탭별 접근성 스냅샷 및 최신 요소 참조 */
export class AXState {
  private nextIndex = 1;
  private revision = 0;
  private childRevision = 0;
  private lastChildChange = 0;
  private frameRevisions = new WeakMap<Frame, number>();
  private indices = new Map<string, number>();
  private targets = new Map<number, AXTarget>();
  private frameRefs = new Map<string, Frame>();
  private rows?: Map<string, Row>;

  constructor(private readonly page: Page) {
    const _invalidate = (frame: Frame) => {
      this.frameRevisions.set(frame, ++this.revision);
      if (frame === page.mainFrame()) {
        this.indices.clear();
        this.targets.clear();
        this.frameRefs.clear();
        this.rows = undefined;
      } else {
        this.childRevision++;
        this.lastChildChange = Date.now();
        // 하위 문서가 교체되면 같은 프레임에서 요소 참조가 다시 발급될 수 있음
        for (const [prefix, owner] of this.frameRefs) {
          if (owner !== frame) continue;
          this.frameRefs.delete(prefix);
          for (const [ref, index] of this.indices) {
            if (ref.startsWith(prefix)) {
              this.indices.delete(ref);
              this.targets.delete(index);
            }
          }
        }
      }
    };
    page.on('frameattached', _invalidate);
    page.on('framenavigated', _invalidate);
    page.on('framedetached', _invalidate);
  }

  async locator(index: number, action?: string): Promise<Locator> {
    const target = this.targets.get(index);
    if (!target) throw new Error(`Invalid or expired accessibility element index: ${index}`);
    if (action !== undefined && !target.actions.includes(action)) {
      throw new Error(`Action ${action} is not available for element ${index}.`);
    }
    const locator = this.page.getByRef(target.ref);
    if (await locator.count() !== 1 || this.targets.get(index) !== target) {
      throw new Error(`Accessibility element ${index} changed. Please query the state again.`);
    }
    return locator;
  }

  /** @description 읽기 시작 후 수집 대상 프레임의 문서 변경 확인 */
  private _renderedFrameChanged(frames: Set<Frame>, revision: number): boolean {
    for (const frame of frames) {
      if (frame.isDetached() || (this.frameRevisions.get(frame) ?? 0) > revision) return true;
    }
    return false;
  }

  async capture(full?: boolean, screenshot?: false): Promise<string>;
  async capture(full: boolean | undefined, screenshot: true): Promise<{ state: string; screenshot: Uint8Array }>;
  async capture(full = false, screenshot = false): Promise<string | { state: string; screenshot: Uint8Array }> {
    let retried = false;
    let scopeToRenderedFrames = false;
    let title: string;
    let nodes: SnapshotNode[];
    let frameRefs: Map<string, Frame>;
    let image: Uint8Array | undefined;
    while (true) {
      const revision = this.revision;
      const childRevision = this.childRevision;
      const rendered = scopeToRenderedFrames ? await _renderedFrames(this.page.mainFrame()) : undefined;
      const stateRead = (async () => {
        const [titleResult, snapshotResult] = await Promise.allSettled([
          this.page.title(),
          this.page.ariaSnapshotJSON({ mode: 'ai', boxes: true }),
        ]);
        if (titleResult.status === 'rejected') throw titleResult.reason;
        if (snapshotResult.status === 'rejected') throw snapshotResult.reason;
        const nextNodes = snapshotResult.value as SnapshotNode[];
        // 범위를 좁힌 재시도에서는 이전 상태의 프레임 소유 관계를 재사용하지 않음
        const nextFrameRefs = new Map(rendered ? undefined : this.frameRefs);
        await _controlStates(this.page, nextNodes, nextFrameRefs, rendered);
        return { nextTitle: titleResult.value, nextNodes, nextFrameRefs };
      })();
      const imageRead = screenshot ? this.page.screenshot({ type: 'jpeg' }) : Promise.resolve(undefined);
      const [stateResult, imageResult] = await Promise.allSettled([stateRead, imageRead]);
      if (revision !== this.revision) {
        if (!retried) {
          retried = true;
          scopeToRenderedFrames = childRevision !== this.childRevision;
          if (scopeToRenderedFrames) {
            const deadline = Date.now() + 1500;
            while (true) {
              const remaining = Math.min(this.lastChildChange + 250, deadline) - Date.now();
              if (remaining <= 0) break;
              await new Promise(resolve => setTimeout(resolve, remaining));
            }
          }
          continue;
        }
        if (!rendered || this._renderedFrameChanged(rendered, revision)) throw new Error(documentChanged);
      }
      if (stateResult.status === 'rejected') throw stateResult.reason;
      if (imageResult.status === 'rejected') throw imageResult.reason;
      if (rendered) {
        // 문서 변경 이벤트 없이도 기존 iframe의 표시 여부는 바뀔 수 있음
        const after = await _renderedFrames(this.page.mainFrame());
        if (after.size !== rendered.size || [...after].some(frame => !rendered.has(frame)) ||
            this._renderedFrameChanged(rendered, revision)) {
          throw new Error(documentChanged);
        }
      }
      title = stateResult.value.nextTitle;
      nodes = stateResult.value.nextNodes;
      frameRefs = stateResult.value.nextFrameRefs;
      image = imageResult.value;
      break;
    }

    const indices = new Map<string, number>();
    const targets = new Map<number, AXTarget>();
    const rows = new Map<string, Row>();
    const _visit = (children: (SnapshotNode | string)[], parent: string, indent: string) => {
      let previous = '';
      children.forEach((item, position) => {
        const node = typeof item === 'string' ? { role: 'text', text: item } : item;
        const { ref, role, name, text, box, children: nested, ...props } = node;
        const parts: string[] = [];
        let id = `${parent}/${position}`;
        if (ref) {
          const prefix = scopeToRenderedFrames ? ref.match(/^f\d+e/)?.[0] : undefined;
          const sameOwner = !prefix || frameRefs.get(prefix) === this.frameRefs.get(prefix);
          const index = (sameOwner ? this.indices.get(ref) : undefined) ?? this.nextIndex++;
          id = `[${index}]`;
          const actions = _secondaryActions(node);
          indices.set(ref, index);
          targets.set(index, { ref, actions });
          parts.push(id);
          if (actions.length) props.actions = actions.join(', ');
        }
        parts.push(role);
        if (name) parts.push(JSON.stringify(name));
        for (const [key, value] of Object.entries(props)) {
          parts.push(value === true ? `[${key}]` : `[${key}=${JSON.stringify(value)}]`);
        }
        if (text && text !== name) parts.push(JSON.stringify(text));
        rows.set(id, { line: indent + parts.join(' '), parent, previous });
        if (nested) _visit(nested, id, indent + '  ');
        previous = id;
      });
    };
    _visit(nodes, 'root', '');
    const body = !full && this.rows ? _diff(this.rows, rows) : [...rows.values()].map(row => row.line).join('\n');
    this.indices = indices;
    this.targets = targets;
    this.frameRefs = frameRefs;
    this.rows = rows;
    const state = `Title: ${title}\nURL: ${this.page.url()}\n${body}`;
    return screenshot ? { state, screenshot: image! } : state;
  }
}
