import path from 'node:path';
import type { FrameLocator, Locator, Page } from 'playwright-core';
import type { BrowserDesktop as B } from './chrome-api.js';
import type { TabContext } from './contracts.js';
import { elementInfo, elementScreenshot } from './elements.js';
import { _runDialogAction } from './dialog.js';

function _withTimeout<T>(promise: Promise<T>, timeout?: number): Promise<T> {
  if (timeout === undefined || timeout === 0) return promise;
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out after ${timeout} ms.`)), timeout);
    }),
  ]).finally(() => clearTimeout(timer));
}

function _filters(options?: B.LocatorFilterOptions): Parameters<Locator['filter']>[0] {
  if (!options) return {};
  const { has, hasNot, ...rest } = options;
  return { ...rest, has: has && (has as LocatorAdapter).locatorValue, hasNot: hasNot && (hasNot as LocatorAdapter).locatorValue };
}

class LocatorAdapter implements B.PlaywrightLocator {
  constructor(readonly ctx: TabContext, readonly locatorValue: Locator) {}
  private wrap(locator: Locator): LocatorAdapter { return new LocatorAdapter(this.ctx, locator); }
  private _pointerAction(options: { force?: boolean } | undefined, action: () => Promise<void>): Promise<void> {
    const run = () => _runDialogAction(this.ctx.page, action);
    return options?.force ? run() : this.ctx.withFrameUpdates(run);
  }
  async all(): Promise<B.PlaywrightLocator[]> { return (await this.locatorValue.all()).map(locator => this.wrap(locator)); }
  allTextContents(_options?: { timeout?: number }): Promise<string[]> { return _withTimeout(this.locatorValue.allTextContents(), _options?.timeout); }
  and(locator: B.PlaywrightLocator): B.PlaywrightLocator { return this.wrap(this.locatorValue.and((locator as LocatorAdapter).locatorValue)); }
  check(options?: B.LocatorCheckOptions): Promise<void> { return this._pointerAction(options, () => this.locatorValue.check(options)); }
  click(options?: B.LocatorClickOptions): Promise<void> { return this._pointerAction(options, () => this.locatorValue.click(options)); }
  count(): Promise<number> { return this.locatorValue.count(); }
  dblclick(options?: B.LocatorClickOptions): Promise<void> { return this._pointerAction(options, () => this.locatorValue.dblclick(options)); }
  downloadMedia(options?: B.LocatorDownloadMediaOptions): Promise<string> { return this.ctx.download(this.locatorValue, options?.timeout); }
  evaluate<TResult, TArg>(fn: B.LocatorEvaluateFunction<TArg, TResult>, arg?: TArg, options?: B.PlaywrightEvaluateOptions): Promise<TResult> {
    return this.locatorValue.evaluate(fn as any, arg, options) as Promise<TResult>;
  }
  evaluateAll<TResult, TArg>(fn: B.LocatorEvaluateAllFunction<TArg, TResult>, arg?: TArg, options?: B.PlaywrightEvaluateOptions): Promise<TResult> {
    return _withTimeout(this.locatorValue.evaluateAll(fn as any, arg) as Promise<TResult>, options?.timeout);
  }
  fill(value: string, options?: { timeout?: number }): Promise<void> { return _runDialogAction(this.ctx.page, () => this.locatorValue.fill(value, options)); }
  filter(options?: B.LocatorFilterOptions): B.PlaywrightLocator { return this.wrap(this.locatorValue.filter(_filters(options))); }
  first(): B.PlaywrightLocator { return this.wrap(this.locatorValue.first()); }
  getAttribute(name: string, options?: { timeout?: number }): Promise<string | null> { return this.locatorValue.first().getAttribute(name, options); }
  getByLabel(text: B.TextMatcher, options?: { exact?: boolean }): B.PlaywrightLocator { return this.wrap(this.locatorValue.getByLabel(text, options)); }
  getByPlaceholder(text: B.TextMatcher, options?: { exact?: boolean }): B.PlaywrightLocator { return this.wrap(this.locatorValue.getByPlaceholder(text, options)); }
  getByRole(role: string, options?: { exact?: boolean; name?: B.TextMatcher }): B.PlaywrightLocator { return this.wrap(this.locatorValue.getByRole(role as Parameters<Page['getByRole']>[0], options)); }
  getByTestId(testId: B.TextMatcher): B.PlaywrightLocator { return this.wrap(this.locatorValue.getByTestId(testId)); }
  getByText(text: B.TextMatcher, options?: { exact?: boolean }): B.PlaywrightLocator { return this.wrap(this.locatorValue.getByText(text, options)); }
  innerText(options?: { timeout?: number }): Promise<string> { return this.locatorValue.first().innerText(options); }
  isEnabled(): Promise<boolean> { return this.locatorValue.first().isEnabled(); }
  isVisible(): Promise<boolean> { return this.locatorValue.first().isVisible(); }
  last(): B.PlaywrightLocator { return this.wrap(this.locatorValue.last()); }
  locator(selector: string, options?: B.LocatorLocatorOptions): B.PlaywrightLocator { return this.wrap(this.locatorValue.locator(selector, _filters(options))); }
  nth(index: number): B.PlaywrightLocator { return this.wrap(this.locatorValue.nth(index)); }
  or(locator: B.PlaywrightLocator): B.PlaywrightLocator { return this.wrap(this.locatorValue.or((locator as LocatorAdapter).locatorValue)); }
  press(value: string, options?: { timeout?: number }): Promise<void> { return _runDialogAction(this.ctx.page, () => this.locatorValue.press(value, options)); }
  pressSequentially(value: string, options?: B.LocatorPressSequentiallyOptions): Promise<void> { return _runDialogAction(this.ctx.page, () => this.locatorValue.pressSequentially(value, options)); }
  selectOption(value: B.SelectOptionInput | B.SelectOptionInput[], options?: { timeout?: number }): Promise<void> { return _runDialogAction(this.ctx.page, () => this.locatorValue.selectOption(value as Parameters<Locator['selectOption']>[0], options)); }
  setChecked(checked: boolean, options?: B.LocatorCheckOptions): Promise<void> { return this._pointerAction(options, () => this.locatorValue.setChecked(checked, options)); }
  textContent(options?: { timeout?: number }): Promise<string | null> { return this.locatorValue.first().textContent(options); }
  type(value: string, options?: { timeout?: number }): Promise<void> { return _runDialogAction(this.ctx.page, () => this.locatorValue.pressSequentially(value, options)); }
  uncheck(options?: B.LocatorCheckOptions): Promise<void> { return this._pointerAction(options, () => this.locatorValue.uncheck(options)); }
  waitFor(options?: B.LocatorWaitForOptions): Promise<void> { return this.locatorValue.waitFor(options); }
}

class FrameAdapter implements B.PlaywrightFrameLocator {
  constructor(private readonly ctx: TabContext, private readonly frame: FrameLocator) {}
  private wrap(locator: Locator): B.PlaywrightLocator { return new LocatorAdapter(this.ctx, locator); }
  frameLocator(selector: string): B.PlaywrightFrameLocator { return new FrameAdapter(this.ctx, this.frame.frameLocator(selector)); }
  getByLabel(text: B.TextMatcher, options?: { exact?: boolean }): B.PlaywrightLocator { return this.wrap(this.frame.getByLabel(text, options)); }
  getByPlaceholder(text: B.TextMatcher, options?: { exact?: boolean }): B.PlaywrightLocator { return this.wrap(this.frame.getByPlaceholder(text, options)); }
  getByRole(role: string, options?: { exact?: boolean; name?: B.TextMatcher }): B.PlaywrightLocator { return this.wrap(this.frame.getByRole(role as Parameters<Page['getByRole']>[0], options)); }
  getByTestId(testId: B.TextMatcher): B.PlaywrightLocator { return this.wrap(this.frame.getByTestId(testId)); }
  getByText(text: B.TextMatcher, options?: { exact?: boolean }): B.PlaywrightLocator { return this.wrap(this.frame.getByText(text, options)); }
  locator(selector: string): B.PlaywrightLocator { return this.wrap(this.frame.locator(selector)); }
}

export function createPlaywright(ctx: TabContext): B.PlaywrightAPI {
  const page: Page = ctx.page;
  const wrap = (locator: Locator): B.PlaywrightLocator => new LocatorAdapter(ctx, locator);
  return {
    domSnapshot: () => page.ariaSnapshot({ mode: 'ai' }),
    elementInfo: options => elementInfo(ctx, options),
    elementScreenshot: options => elementScreenshot(ctx, options),
    evaluate: (fn, arg, options) => _withTimeout(page.evaluate(fn as any, arg) as Promise<any>, options?.timeout),
    async expectNavigation(action, options) {
      const navigation = page.waitForNavigation(options);
      const [result] = await Promise.all([Promise.resolve().then(action), navigation]);
      return result;
    },
    frameLocator: selector => new FrameAdapter(ctx, page.frameLocator(selector)),
    getByLabel: (text, options) => wrap(page.getByLabel(text, options)),
    getByPlaceholder: (text, options) => wrap(page.getByPlaceholder(text, options)),
    getByRole: (role, options) => wrap(page.getByRole(role as Parameters<Page['getByRole']>[0], options)),
    getByTestId: testId => wrap(page.getByTestId(testId)),
    getByText: (text, options) => wrap(page.getByText(text, options)),
    locator: selector => wrap(page.locator(selector)),
    async waitForEvent(event: 'download' | 'filechooser', options?: B.WaitForEventOptions): Promise<any> {
      if (event === 'download') return ctx.waitDownload(options?.timeout);
      const chooser = await page.waitForEvent('filechooser', options);
      return {
        isMultiple: () => chooser.isMultiple(),
        async setFiles(files: B.FileChooserFiles, setOptions?: { timeout?: number }) {
          for (const file of typeof files === 'string' ? [files] : files) {
            if (!path.isAbsolute(file)) throw new Error(`File path must be absolute: ${file}`);
          }
          await chooser.setFiles(files, setOptions);
        },
      };
    },
    waitForLoadState: options => page.waitForLoadState(options?.state, { timeout: options?.timeout }),
    waitForTimeout: timeoutMs => page.waitForTimeout(timeoutMs),
    waitForURL: (url, options) => page.waitForURL(url, options),
  };
}
