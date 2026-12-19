/**
 * @file src/elements.ts
 * @description Coordinate-based element metadata and annotated viewport screenshots
 */
import type { Frame } from 'playwright-core';
import type { BrowserDesktop as B } from './chrome-api.js';
import type { TabContext } from './contracts.js';

type ProbeOptions = B.ElementInfoOptions | B.ElementScreenshotOptions;

type ProbeResult = {
  info: Omit<B.ElementInfo, 'boundingBox'> & { boundingBox: B.ElementInfoRect };
  interactable: boolean;
};

type FrameTransform = {
  originX: number;
  originY: number;
  scaleX: number;
  scaleY: number;
};

type LocalProbeResult = {
  interactable: boolean;
  info: Omit<B.ElementInfo, 'boundingBox' | 'selector'> & {
    boundingBox: B.ElementInfoRect;
    selector: B.ElementInfoSelector;
  };
};

/** @description Return locator-oriented metadata for elements at a viewport point */
export async function elementInfo(ctx: TabContext, options: B.ElementInfoOptions): Promise<B.ElementInfo[]> {
  const elements = await _probe(ctx, options);
  return elements.map(({ info }) => info);
}

/** @description Capture a JPEG viewport annotated with matched elements and the probe point */
export async function elementScreenshot(ctx: TabContext, options: B.ElementScreenshotOptions): Promise<Uint8Array> {
  const [{ default: sharp }, elements] = await Promise.all([
    import('sharp'),
    _probe(ctx, options),
  ]);
  const screenshot = await ctx.page.screenshot({ type: 'jpeg', quality: 85, scale: 'css' });
  const image = sharp(screenshot);
  const { width, height } = await image.metadata();
  const annotations = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width!}" height="${height!}" viewBox="0 0 ${width!} ${height!}">`,
    ...elements.map(({ info, interactable }) => {
      const box = info.boundingBox;
      const color = interactable ? '#00d8ff' : '#ffb020';
      return `<rect x="${box.x}" y="${box.y}" width="${Math.max(1, box.width)}" height="${Math.max(1, box.height)}" fill="none" stroke="${color}" stroke-width="2"/>`;
    }),
    `<circle cx="${options.x}" cy="${options.y}" r="8" fill="none" stroke="#ff3355" stroke-width="3"/>`,
    `<path d="M ${options.x - 12} ${options.y} H ${options.x + 12} M ${options.x} ${options.y - 12} V ${options.y + 12}" stroke="#ff3355" stroke-width="2"/>`,
    '</svg>',
  ].join('');

  return image.composite([{ input: Buffer.from(annotations), top: 0, left: 0 }])
    .jpeg({ quality: 85 })
    .toBuffer();
}

/** @description Probe the viewport point in the main document and each child frame */
async function _probe(ctx: TabContext, options: ProbeOptions): Promise<ProbeResult[]> {
  const elements: ProbeResult[] = [];
  const includeNonInteractable = options.includeNonInteractable ?? false;

  for (const frame of ctx.page.frames()) {
    const transform = await _frameTransform(frame);
    if (!transform) continue;

    const x = (options.x - transform.originX) / transform.scaleX;
    const y = (options.y - transform.originY) / transform.scaleY;
    const localElements = await frame.evaluate(_inspectAtPoint, { x, y, includeNonInteractable });
    if (localElements.length === 0) continue;

    const frameSelectors = await _frameSelectors(frame);
    for (const local of localElements) {
      const box = local.info.boundingBox;
      elements.push({
        interactable: local.interactable,
        info: {
          ...local.info,
          boundingBox: {
            x: transform.originX + box.x * transform.scaleX,
            y: transform.originY + box.y * transform.scaleY,
            width: box.width * transform.scaleX,
            height: box.height * transform.scaleY,
          },
          selector: {
            ...local.info.selector,
            ...(frameSelectors.length > 0 ? { frameSelectors } : {}),
          },
        },
      });
    }
  }

  return elements;
}

/** @description Map a frame's viewport coordinates into the top-level viewport */
async function _frameTransform(frame: Frame): Promise<FrameTransform | null> {
  if (frame.parentFrame() === null) {
    return { originX: 0, originY: 0, scaleX: 1, scaleY: 1 };
  }

  const frameElement = await frame.frameElement();
  const [box, elementMetrics, viewport] = await Promise.all([
    frameElement.boundingBox(),
    frameElement.evaluate(element => {
      const iframe = element as HTMLIFrameElement;
      return {
        borderLeft: iframe.clientLeft,
        borderTop: iframe.clientTop,
        clientWidth: iframe.clientWidth,
        clientHeight: iframe.clientHeight,
        offsetWidth: iframe.offsetWidth,
        offsetHeight: iframe.offsetHeight,
      };
    }),
    frame.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })),
  ]);
  await frameElement.dispose();
  if (!box || elementMetrics.offsetWidth === 0 || elementMetrics.offsetHeight === 0
    || elementMetrics.clientWidth === 0 || elementMetrics.clientHeight === 0
    || viewport.width === 0 || viewport.height === 0) return null;

  const contentWidth = box.width * elementMetrics.clientWidth / elementMetrics.offsetWidth;
  const contentHeight = box.height * elementMetrics.clientHeight / elementMetrics.offsetHeight;
  return {
    originX: box.x + box.width * elementMetrics.borderLeft / elementMetrics.offsetWidth,
    originY: box.y + box.height * elementMetrics.borderTop / elementMetrics.offsetHeight,
    scaleX: contentWidth / viewport.width,
    scaleY: contentHeight / viewport.height,
  };
}

/** @description Build the frame selector chain for a matched child-frame element */
async function _frameSelectors(frame: Frame): Promise<string[]> {
  const selectors: string[] = [];
  let current: Frame | null = frame;
  while (current.parentFrame() !== null) {
    const frameElement = await current.frameElement();
    selectors.unshift(await frameElement.evaluate(_selectorForFrame));
    await frameElement.dispose();
    current = current.parentFrame()!;
  }
  return selectors;
}

/** @description Return a unique CSS selector for a frame element */
function _selectorForFrame(element: Element): string {
  const quote = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ')}"`;
  const testId = element.getAttribute('data-testid');
  if (testId) {
    const selector = `[data-testid=${quote(testId)}]`;
    if (element.ownerDocument.querySelectorAll(selector).length === 1) return selector;
  }
  if (element.id) {
    const selector = `#${CSS.escape(element.id)}`;
    if (element.ownerDocument.querySelectorAll(selector).length === 1) return selector;
  }

  const segments: string[] = [];
  let current: Element | null = element;
  while (current) {
    const node: Element = current;
    let segment = node.localName;
    const parent: Element | null = node.parentElement;
    if (parent) {
      const sameTag = Array.from(parent.children).filter((child: Element) => child.localName === node.localName);
      if (sameTag.length > 1) segment += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
    }
    segments.unshift(segment);
    const selector = segments.join(' > ');
    if (element.ownerDocument.querySelectorAll(selector).length === 1) return selector;
    current = parent;
  }
  return segments.join(' > ');
}

/** @description Read actionable or requested non-interactable elements at a frame point */
function _inspectAtPoint({ x, y, includeNonInteractable }: { x: number; y: number; includeNonInteractable: boolean }): LocalProbeResult[] {
  const actionableRoles = new Set([
    'button', 'checkbox', 'combobox', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'listbox', 'option', 'radio', 'scrollbar', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab',
    'textbox', 'treeitem',
  ]);
  const contentNameRoles = new Set(['button', 'link', 'menuitem', 'option', 'tab', 'treeitem']);
  const seen = new Set<Element>();
  const results: LocalProbeResult[] = [];

  const normalize = (value: string | null | undefined) => value?.replace(/\s+/g, ' ').trim() ?? '';
  const quoted = (value: string) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ')}"`;
  const uniqueSelector = (selector: string) => document.querySelectorAll(selector).length === 1;
  const testIdAttribute = (element: Element) => {
    const testId = element.getAttribute('data-testid');
    return testId ? `[data-testid=${quoted(testId)}]` : '';
  };

  const roleFor = (element: Element) => {
    const explicitRole = element.getAttribute('role');
    if (explicitRole) return explicitRole.split(/\s+/)[0];
    const tag = element.localName;
    if (tag === 'button') return 'button';
    if (tag === 'select') {
      const select = element as HTMLSelectElement;
      return select.multiple || select.size > 1 ? 'listbox' : 'combobox';
    }
    if (tag === 'textarea') return 'textbox';
    if ((tag === 'a' || tag === 'area') && element.hasAttribute('href')) return 'link';
    if (tag === 'option') return 'option';
    if (tag === 'summary') return 'button';
    if (tag === 'input') {
      const type = (element.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') return type;
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'search') return 'searchbox';
      if (type === 'number') return 'spinbutton';
      if (type === 'range') return 'slider';
      if (['text', 'email', 'tel', 'url', 'password'].includes(type)) return 'textbox';
    }
    return null;
  };

  const isInteractable = (element: Element, role: string | null) => {
    const htmlElement = element as HTMLElement;
    const disabled = htmlElement.matches(':disabled')
      || element.closest('[aria-disabled="true"]') !== null
      || element.closest('[inert]') !== null;
    if (disabled) return false;
    const nativeControl = element.matches('button, input:not([type="hidden"]), select, textarea, a[href], area[href], summary')
      || (element.localName === 'label' && (element as HTMLLabelElement).control !== null);
    return nativeControl
      || (role !== null && actionableRoles.has(role))
      || htmlElement.isContentEditable
      || htmlElement.tabIndex >= 0
      || element.hasAttribute('onclick');
  };

  const selectorData = (element: Element) => {
    const candidates: string[] = [];
    const add = (selector: string) => {
      if (!candidates.includes(selector) && uniqueSelector(selector)) candidates.push(selector);
    };
    const testId = element.getAttribute('data-testid');
    if (testId) add(`[data-testid=${quoted(testId)}]`);
    if (element.id) add(`#${CSS.escape(element.id)}`);
    const label = element.getAttribute('aria-label');
    if (label) add(`${element.localName}[aria-label=${quoted(label)}]`);
    const name = element.getAttribute('name');
    if (name) add(`${element.localName}[name=${quoted(name)}]`);
    const placeholder = element.getAttribute('placeholder');
    if (placeholder) add(`${element.localName}[placeholder=${quoted(placeholder)}]`);

    const segments: string[] = [];
    let current: Element | null = element;
    while (current) {
      const node: Element = current;
      let segment = node.localName;
      const parent: Element | null = node.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((child: Element) => child.localName === node.localName);
        if (sameTag.length > 1) segment += `:nth-of-type(${sameTag.indexOf(node) + 1})`;
      }
      segments.unshift(segment);
      const selector = segments.join(' > ');
      if (uniqueSelector(selector)) {
        add(selector);
        break;
      }
      current = parent;
    }

    return { candidates, primary: candidates[0] ?? null };
  };

  const addElement = (element: Element) => {
    if (seen.has(element)) return;
    const role = roleFor(element);
    const interactable = isInteractable(element, role);
    if (!includeNonInteractable && !interactable) return;
    seen.add(element);

    const htmlElement = element as HTMLElement;
    const tagName = element.localName.toLowerCase();
    const input = element as HTMLInputElement;
    let visibleText: string | null = null;
    if (tagName === 'input' && input.type.toLowerCase() !== 'password' && input.type.toLowerCase() !== 'hidden') {
      visibleText = normalize(input.value) || null;
    } else if (tagName === 'textarea') {
      visibleText = normalize((element as HTMLTextAreaElement).value) || null;
    } else if (tagName === 'select') {
      visibleText = normalize(Array.from((element as HTMLSelectElement).selectedOptions).map(option => option.textContent || '').join(' ')) || null;
    } else {
      visibleText = normalize(htmlElement.innerText) || null;
    }

    const labelledBy = element.getAttribute('aria-labelledby');
    const labelledText = labelledBy
      ? labelledBy.split(/\s+/).map(id => normalize(document.getElementById(id)?.textContent)).filter(Boolean).join(' ')
      : '';
    const labels = 'labels' in element
      ? Array.from((element as HTMLInputElement).labels || []).map(labelElement => normalize(labelElement.innerText)).filter(Boolean).join(' ')
      : '';
    const ariaName = labelledText
      || normalize(element.getAttribute('aria-label'))
      || labels
      || normalize(element.getAttribute('alt'))
      || (role !== null && contentNameRoles.has(role) ? visibleText : null)
      || normalize(element.getAttribute('title'))
      || null;
    const box = element.getBoundingClientRect();
    const selector = selectorData(element);
    const summary = visibleText?.slice(0, 100) ?? '';
    const attributes = [
      element.id ? `#${element.id}` : '',
      testIdAttribute(element),
      ariaName ? ` "${ariaName.slice(0, 80)}"` : '',
    ].filter(Boolean).join('');

    results.push({
      interactable,
      info: {
        ariaName,
        boundingBox: { x: box.x, y: box.y, width: box.width, height: box.height },
        preview: `<${tagName}${attributes}>${summary}</${tagName}>`,
        role,
        selector,
        tagName,
        testId: element.getAttribute('data-testid'),
        visibleText,
      },
    });
  };

  for (const hit of document.elementsFromPoint(x, y)) {
    let element: Element | null = hit;
    while (element && element !== document.body && element !== document.documentElement) {
      addElement(element);
      const role = roleFor(element);
      if (isInteractable(element, role)) break;
      element = element.parentElement;
    }
  }

  return results;
}
