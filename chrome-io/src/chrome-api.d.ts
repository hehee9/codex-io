/**
 * @description Type declarations for compatibility with the built-in @Chrome tool.
 * Chrome IO uses these signatures to match the arguments and return values expected by existing scripts.
 * Compatibility reference: @Chrome (plugin://browser@openai-bundled?browserFamily=chrome)
 * Versions: Codex 26.1209.2770.0 / chrome plugin 26.1209.22210 / @oai/browser-desktop 0.1.1 / @oai/cua 0.2.9
 * Generated from bundled docs/api.json, docs/capabilities/ markdown specs, and @oai/cua .d.ts files.
 */

// ============================================================================
// Layer 1: MCP Tool Boundary (mcp__cua_repl.js / mcp__cua_repl.js_reset)
// ============================================================================
export namespace McpCuaRepl {
  export interface JsToolInput {
    /** JavaScript to execute using the initialized cua_repl runtime. */
    code: string;
    /** Optional execution timeout in milliseconds. Defaults to 30000 when omitted. */
    timeout_ms?: number;
    /** Short user-facing description in present-progressive form. */
    title?: string;
  }
  export type JsResetToolInput = Record<string, never>;
  export interface TextContent { type: "text"; text: string; }
  export interface ImageContent { type: "image"; data: string; mimeType: string; }
  export interface AudioContent { type: "audio"; data: string; mimeType: string; }
  export type ContentBlock = TextContent | ImageContent | AudioContent;
  export interface CallToolResult { content: ContentBlock[]; isError?: boolean; }
  export interface NodeReplHelper {
    env?: Record<string, string | undefined>;
    requestMeta?: Record<string, unknown>;
    write(value: unknown, itemId?: string): Promise<void> | void;
    emitImage(image: string | Uint8Array | { bytes: Uint8Array; mimeType: string }): Promise<void> | void;
    emitAudio(audioDataUrl: string): Promise<void> | void;
  }
}

// ============================================================================
// Layer 2: cua Top-level Browser API (@oai/cua tinysky_alt / TinySkyBrowser)
// ============================================================================
export namespace CuaWrapper {
  export interface ObservationOptions { emit?: boolean; }
  export interface StateOptions extends ObservationOptions { disableDiffing?: boolean; }
  export type Point = BrowserDesktop.AXPoint;
  export type Direction = BrowserDesktop.AXDirection;
  export type MouseButton = BrowserDesktop.AXMouseButton;
  export type SelectionType = BrowserDesktop.AXSelectionType;
  /** Note: durationMs is an integer 0..30000 (ms), divided by 1000 into BrowserDesktop.AXAPI seconds (0..30). */
  export interface ClickOptions { mouseButton?: MouseButton; clickCount?: number; key?: string; durationMs?: number; }
  /** Note: durationMs is an integer 0..30000 (ms), divided by 1000 into BrowserDesktop.AXAPI seconds (0..30). */
  export interface PressKeyOptions { durationMs?: number; }
  export interface SelectTextOptions { prefix?: string; suffix?: string; selectionType?: SelectionType; }
  export interface PasteOptions { format?: "text" | "md" | "html"; }
  export interface BrowserOptions { browser?: string; }
  export type TabReference = string | { mention: string } | { url: string };
  export interface GetBrowserOptions { id?: string; extensionInstanceId?: string; url?: string; }
  export interface FindOnSiteOptions { site: string; query: string; sessionName: string; browser?: string; keep?: boolean; }
  /** Validated by @oai/cua create_browser_api.js: existing windowId or newWindow with trimmed windowName (1..80 chars). */
  export type BrowserWindowSelection = { windowId: string } | { newWindow: true; windowName: string };
  export interface CreateBrowserTabOptions { visible?: boolean; sessionName?: string; window?: BrowserWindowSelection; }
  export interface BrowserInfo { id: string; name?: string; family?: string; type?: "iab" | "extension" | "cdp" | "mcpapps"; profileName?: string; metadata?: { extensionInstanceId?: string; codexSessionId?: string; }; }
  export type TabInfo = BrowserDesktop.TabInfo & { browserId: string };
  export interface StateAndScreenshot { state: string; screenshot?: Uint8Array; }
  export interface BrowserInventoryEntry extends BrowserInfo { tabs: BrowserDesktop.TabInfo[]; }
  export interface State { apps: Array<{ id: string; displayName?: string; isRunning?: boolean; windows?: Array<{ id: number; app: string; title?: string }> }>; browsers: BrowserInventoryEntry[]; errors?: string[]; }
  export interface TabTargetSurface {
    getAXState(options?: StateOptions): Promise<string>;
    getScreenshot(options?: ObservationOptions): Promise<Uint8Array>;
    getAXStateAndScreenshot(options?: StateOptions): Promise<StateAndScreenshot>;
    click(target: number | Point, options?: ClickOptions): Promise<void>;
    move(target: number | Point): Promise<void>;
    drag(from: Point, to: Point): Promise<void>;
    scroll(target: number | Point, direction: Direction, pages?: number): Promise<void>;
    selectText(elementIndex: number, text: string, options?: SelectTextOptions): Promise<void>;
    setValue(elementIndex: number, value: string): Promise<void>;
    performSecondaryAction(elementIndex: number, action: string): Promise<void>;
    paste(elementIndex: number | null, text: string, options?: PasteOptions): Promise<void>;
    pressKey(elementIndex: number | null, key: string, options?: PressKeyOptions): Promise<void>;
    typeText(elementIndex: number | null, text: string): Promise<void>;
  }
  export type BoundTab = BrowserDesktop.Tab & TabTargetSurface;
  export interface CuaBrowserApi {
    getState(options?: ObservationOptions): Promise<State>;
    rewriteDocumentation(): Promise<void>;
    browsers: BrowserDesktop.Browsers;
    getBrowser(options?: GetBrowserOptions): Promise<BrowserDesktop.Browser>;
    createBrowserTab(browserId: string, url?: string, options?: CreateBrowserTabOptions): Promise<BoundTab>;
    findOnSite(options: FindOnSiteOptions): Promise<BoundTab>;
    getTab(reference: TabReference, options?: BrowserOptions): Promise<BoundTab>;
    listBrowsers(options?: ObservationOptions): Promise<BrowserInfo[]>;
    listTabs(options?: BrowserOptions & ObservationOptions): Promise<TabInfo[]>;
  }
}

// ============================================================================
// Layer 3: BrowserDesktop API (23 interfaces, 78 types from docs/api.json)
// ============================================================================
export namespace BrowserDesktop {
  export interface Agent {
    browsers: Browsers; // API for finding and selecting browsers.
    // unsupportedByDefaultIn: [mcpapps]
    documentation: Documentation; // API for reading packaged browser-use documentation by name.
  }

  export interface Browsers {
    get(id: string): Promise<Browser>; // Get a browser by id or client type.
    // unsupportedByDefaultIn: [mcpapps] | documented: false
    getDefault(): Promise<Browser>; // Get the default browser from those currently available.
    // unsupportedByDefaultIn: [mcpapps] | documented: false
    getForUrl(url: string): Promise<Browser>; // Get the browser best suited to interact with the provided URL.
    list(): Promise<Array<{ family?: string; id: string; metadata?: { codexSessionId?: string; extensionInstanceId?: string }; name: string; profileName?: string; type: "iab" | "extension" | "cdp" | "mcpapps" }>>; // List available browsers.
  }

  export interface Browser {
    // unsupportedByDefaultIn: [mcpapps]
    browserId: string; // Browser id selected by `agent.browsers.get()`.
    // unsupportedByDefaultIn: [mcpapps]
    capabilities: BrowserCapabilityCollection; // Browser-scoped optional capabilities advertised by the connected backend; discover IDs with `await browser.capabilities.list()`, then call `nodeRepl.write(await (await browser.capabilities.get(id)).documentation())` for method details.
    tabs: Tabs; // API for interacting with browser tabs.
    // unsupportedByDefaultIn: [iab, cdp, mcpapps]
    user: BrowserUser; // Context for user-owned browser tabs.
    documentation(): Promise<string>; // Read browser guidance and the core API reference.
    // unsupportedByDefaultIn: [iab, cdp, mcpapps]
    history(options?: BrowserHistoryOptions): Promise<Array<BrowserHistoryEntry>>; // List recent browsing history ordered by `dateVisited` descending.
    // unsupportedByDefaultIn: [iab, extension, cdp, mcpapps]
    listWindows(): Promise<Array<BrowserWindowInfo>>; // Find a continuing task's window when its ID is missing or stale, or call `tabs.new({ newWindow: true, windowName: "Chicago flight comparison" })` directly for a new task.
    // unsupportedByDefaultIn: [mcpapps]
    nameSession(name: string): Promise<void>; // Name the current browser automation session.
  }

  export interface BrowserUser {
    // unsupportedByDefaultIn: [mcpapps]
    claimTab(tab: string | BrowserUserTabInfo): Promise<Tab>; // Claim a user tab returned by `openTabs()` and return it as a controllable agent tab.
    // unsupportedByDefaultIn: [extension, iab, cdp, mcpapps] | documented: false
    getTabContext(tab?: string | BrowserUserTabInfo): Promise<BrowserUserTabContext>; // Read page context from an open user tab without claiming it.
    // unsupportedByDefaultIn: [mcpapps]
    openTabs(): Promise<Array<BrowserUserTabInfo>>; // List open top-level tabs across the user's browser windows ordered by `lastOpened` descending.
  }

  export interface Tabs {
    // unsupportedByDefaultIn: [iab, extension, cdp, mcpapps]
    content(options: TabsContentOptions): Promise<Array<TabsContentResult>>; // Load one or more URLs in temporary background tabs and extract their content without changing the selected tab.
    get(id: string): Promise<Tab>; // Get a tab by id.
    list(): Promise<Array<TabInfo>>; // List open tabs in the browser.
    // unsupportedByDefaultIn: [mcpapps]
    // Note: raw-api.json declares "new"() with 0 args, while create_browser_api.js and Browser.listWindows() pass BrowserWindowSelection.
    "new"(options?: CuaWrapper.BrowserWindowSelection): Promise<Tab>; // Create and return a new tab in the browser.
    // unsupportedByDefaultIn: [mcpapps]
    selected(): Promise<undefined | Tab>; // Return the currently selected tab, if any.
  }

  export interface Tab {
    // unsupportedByDefaultIn: [iab, extension, cdp, mcpapps]
    ax: AXAPI; // API for interacting with accessibility state and accessibility elements.
    capabilities: TabCapabilityCollection; // Tab-scoped optional capabilities advertised by the connected backend; discover IDs with `await tab.capabilities.list()`, then call `nodeRepl.write(await (await tab.capabilities.get(id)).documentation())` for method details.
    // unsupportedByDefaultIn: [mcpapps]
    clipboard: TabClipboardAPI; // API for interacting with the browser session's clipboard.
    // unsupportedByDefaultIn: [mcpapps]
    content: ContentAPI; // API for exporting tab content.
    // unsupportedByDefaultIn: [mcpapps]
    cua: CUAAPI; // API for interacting with the tab via the cua api
    // unsupportedByDefaultIn: [mcpapps]
    dev: TabDevAPI; // API for developer-oriented tab inspection.
    // unsupportedByDefaultIn: [mcpapps]
    dom_cua: DomCUAAPI; // API for interacting with the tab via the dom based cua api
    id: string; // A tab's unique identifier
    playwright: PlaywrightAPI; // API for interacting with the tab via the playwright api
    // unsupportedByDefaultIn: [iab, extension, cdp, mcpapps]
    windowId?: string; // Opaque handle for the window where this tab was created.
    // unsupportedByDefaultIn: [mcpapps]
    back(): Promise<void>; // Navigate this tab back in history.
    // unsupportedByDefaultIn: [mcpapps]
    close(): Promise<void>; // Close this tab.
    // unsupportedByDefaultIn: [mcpapps]
    forward(): Promise<void>; // Navigate this tab forward in history.
    // unsupportedByDefaultIn: [mcpapps]
    getJsDialog(): Promise<undefined | Dialog>; // Get the active JavaScript dialog for this tab, if one is currently open.
    // unsupportedByDefaultIn: [mcpapps]
    goto(url: string, options?: { waitUntil?: "commit" | "domcontentloaded" | "load" }): Promise<void>; // Open a URL in this tab.
    // unsupportedByDefaultIn: [cdp, mcpapps]
    markDeliverable(): Promise<void>; // Keep this tab as a deliverable after the turn completes.
    // unsupportedByDefaultIn: [cdp, mcpapps]
    markHandoff(): Promise<void>; // Keep this tab available for a later turn after the current turn completes.
    // unsupportedByDefaultIn: [mcpapps]
    reload(): Promise<void>; // Reload this tab.
    // unsupportedByDefaultIn: [extension, iab, cdp, mcpapps]
    requestUserTakeover(reason?: "authentication" | "captcha" | "user_requested" | "other"): Promise<void>; // Request manual user control of this tab, explain the next step to the user, and end the turn.
    screenshot(options?: ScreenshotOptions): Promise<Uint8Array>; // Capture a screenshot of this tab.
    title(): Promise<undefined | string>; // Get the current title for this tab.
    url(): Promise<undefined | string>; // Get the current URL for this tab.
  }

  export interface AXAPI {
    // unsupportedByDefaultIn: [mcpapps]
    click(target: number | AXPoint, options?: AXClickOptions): Promise<void>; // Click an accessibility element or viewport coordinate.
    // unsupportedByDefaultIn: [mcpapps]
    drag(from: AXPoint, to: AXPoint): Promise<void>; // Drag between two viewport coordinates.
    // unsupportedByDefaultIn: [mcpapps]
    get(mode?: "state", options?: AXStateOptions): Promise<string>; // Return accessibility state without displaying it; prefer write() for model-visible observation.
    get(mode: "screenshot"): Promise<Uint8Array>; // Return screenshot bytes without displaying an image or advancing accessibility state.
    get(mode: "both", options?: AXStateOptions): Promise<{ screenshot?: Uint8Array; state: string }>; // Return accessibility state and screenshot bytes when available.
    // unsupportedByDefaultIn: [mcpapps]
    move(target: number | AXPoint): Promise<void>; // Move the pointer over an accessibility element or viewport coordinate.
    // unsupportedByDefaultIn: [mcpapps]
    paste(elementIndex: null | number, text: string, options?: AXPasteOptions): Promise<void>; // Paste through the browser session's virtual clipboard; null uses current focus.
    // unsupportedByDefaultIn: [mcpapps]
    performSecondaryAction(elementIndex: number, action: string): Promise<void>; // Invoke an additional action exposed by an accessibility element.
    // unsupportedByDefaultIn: [mcpapps]
    pressKey(elementIndex: null | number, key: string, options?: AXPressKeyOptions): Promise<void>; // If elementIndex is specified, attempt to focus the element prior to key entry.
    // unsupportedByDefaultIn: [mcpapps]
    scroll(target: number | AXPoint, direction: AXDirection, pages?: number): Promise<void>; // Scroll an accessibility element or a viewport coordinate.
    // unsupportedByDefaultIn: [mcpapps]
    selectText(elementIndex: number, text: string, options?: AXSelectTextOptions): Promise<void>; // Select text or position the cursor within an editable element.
    // unsupportedByDefaultIn: [mcpapps]
    setValue(elementIndex: number, value: string): Promise<void>; // Set the value of an accessibility element.
    // unsupportedByDefaultIn: [mcpapps]
    typeText(elementIndex: null | number, text: string): Promise<void>; // If elementIndex is specified, attempt to focus the element prior to text entry.
    // unsupportedByDefaultIn: [mcpapps]
    write(mode?: "state", options?: AXStateOptions): Promise<void>; // Prefer this method to display current accessibility state to the model.
    write(mode: "screenshot"): Promise<void>; // Display a screenshot without advancing accessibility state.
    write(mode: "both", options?: AXStateOptions): Promise<void>; // Display accessibility state followed by its corresponding screenshot.
  }

  export interface ContentAPI {
    // unsupportedByDefaultIn: [mcpapps]
    export(): Promise<string>; // When a file opens as the document in a tab (including a blob: URL), call this directly on that tab without inspecting the viewer to save the file and return its path (supported types: PDF).
    // unsupportedByDefaultIn: [mcpapps]
    exportGsuite(type: "pdf" | "md" | "xlsx" | "csv" | "docx" | "pptx"): Promise<string>; // Export a Google Workspace tab using an explicit GSuite export type.
    // unsupportedByDefaultIn: [mcpapps]
    exportYouTubeTranscript(): Promise<string | { status: "ad_playing" } | { message: string; status: "login_required" }>; // Export an HTTPS youtube.com or www.youtube.com /watch transcript to a UTF-8 .txt file.
  }

  export interface CUAAPI {
    // unsupportedByDefaultIn: [mcpapps]
    click(options: ClickOptions): Promise<void>; // Click at a coordinate in the current viewport.
    // unsupportedByDefaultIn: [mcpapps]
    double_click(options: DoubleClickOptions): Promise<void>; // Double click at a coordinate in the current viewport.
    // unsupportedByDefaultIn: [iab, mcpapps] | documented: false
    downloadMedia(options: CuaDownloadMediaOptions): Promise<void>; // Trigger a media download at a viewport coordinate.
    // unsupportedByDefaultIn: [mcpapps]
    drag(options: DragOptions): Promise<void>; // Drag from a point to a point by the provided path.
    // unsupportedByDefaultIn: [mcpapps]
    keypress(options: KeypressOptions): Promise<void>; // Press the keys together in the focused element.
    // unsupportedByDefaultIn: [mcpapps]
    move(options: MoveOptions): Promise<void>; // Move the mouse to a point by the provided x and y coordinates.
    // unsupportedByDefaultIn: [mcpapps]
    scroll(options: ScrollOptions): Promise<void>; // Scroll by a delta from a specific viewport coordinate.
    // unsupportedByDefaultIn: [mcpapps]
    type(options: TypeOptions): Promise<void>; // Type text at the current focus.
  }

  export interface DomCUAAPI {
    // unsupportedByDefaultIn: [mcpapps]
    click(options: DomClickOptions): Promise<void>; // Click a DOM node by its id from the visible DOM snapshot.
    // unsupportedByDefaultIn: [mcpapps]
    double_click(options: DomClickOptions): Promise<void>; // Double-click a DOM node by its id.
    // unsupportedByDefaultIn: [iab, mcpapps] | documented: false
    downloadMedia(options: DomDownloadMediaOptions): Promise<void>; // Trigger a media download for a DOM node.
    // unsupportedByDefaultIn: [mcpapps]
    get_visible_dom(): Promise<unknown>; // Return a filtered DOM with node ids for interactable elements.
    // unsupportedByDefaultIn: [mcpapps]
    keypress(options: DomKeypressOptions): Promise<void>; // Press control characters at the currently focused element (focus it first via click/dblclick).
    // unsupportedByDefaultIn: [mcpapps]
    scroll(options: DomScrollOptions): Promise<void>; // Scroll either the page or a specific node (if node_id provided) by deltas.
    // unsupportedByDefaultIn: [mcpapps]
    type(options: DomTypeOptions): Promise<void>; // Type text into the currently focused element (focus via click first).
  }

  export interface PlaywrightAPI {
    domSnapshot(): Promise<string>; // Return a snapshot of the current DOM as a string, including expanded iframe body content when available.
    // unsupportedByDefaultIn: [mcpapps] | documented: false
    elementInfo(options: ElementInfoOptions): Promise<Array<ElementInfo>>; // Return locator-oriented metadata for elements at a screenshot coordinate.
    // unsupportedByDefaultIn: [mcpapps] | documented: false
    elementScreenshot(options: ElementScreenshotOptions): Promise<Uint8Array>; // Capture a screenshot of the current viewport annotated with matching element bounds and the probed point.
    evaluate<TResult, TArg>(pageFunction: PlaywrightEvaluateFunction<TArg, TResult>, arg?: TArg, options?: PlaywrightEvaluateOptions): Promise<TResult>; // Evaluate JavaScript in a read-only page scope.
    // unsupportedByDefaultIn: [mcpapps]
    expectNavigation<T>(action: () => Promise<T>, options?: { timeout?: number; url?: string; waitUntil?: LoadState }): Promise<T>; // Expect a navigation triggered by an action.
    frameLocator(frameSelector: string): PlaywrightFrameLocator; // Create a frame-scoped locator builder.
    getByLabel(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by label text within the page.
    getByPlaceholder(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by placeholder text within the page.
    getByRole(role: string, options?: { exact?: boolean; name?: TextMatcher }): PlaywrightLocator; // Find elements by ARIA role within the page.
    getByTestId(testId: TextMatcher): PlaywrightLocator; // Find elements by test id within the page.
    getByText(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by text within the page.
    locator(selector: string): PlaywrightLocator; // Create a locator scoped to this tab.
    // unsupportedByDefaultIn: [mcpapps]
    waitForEvent(event: "download", options?: WaitForEventOptions): Promise<PlaywrightDownload>; // Wait for the next download to complete; call before clicking its download control.
    waitForEvent(event: "filechooser", options?: WaitForEventOptions): Promise<PlaywrightFileChooser>; // Wait for a file chooser.
    // unsupportedByDefaultIn: [mcpapps]
    waitForLoadState(options?: PageWaitForLoadStateOptions): Promise<void>; // Wait for the page to reach a specific load state.
    // unsupportedByDefaultIn: [mcpapps]
    waitForTimeout(timeoutMs: number): Promise<void>; // Wait for a fixed duration.
    // unsupportedByDefaultIn: [mcpapps]
    waitForURL(url: string, options?: PageWaitForURLOptions): Promise<void>; // Wait for the page URL to match the provided value.
  }

  export interface PlaywrightFrameLocator {
    frameLocator(frameSelector: string): PlaywrightFrameLocator; // Create a locator scoped to a nested frame.
    getByLabel(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by label within this frame.
    getByPlaceholder(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by placeholder within this frame.
    getByRole(role: string, options?: { exact?: boolean; name?: TextMatcher }): PlaywrightLocator; // Find elements by ARIA role within this frame.
    getByTestId(testId: TextMatcher): PlaywrightLocator; // Find elements by test id within this frame.
    getByText(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by text within this frame.
    locator(selector: string): PlaywrightLocator; // Create a locator scoped to this frame.
  }

  export interface PlaywrightLocator {
    all(): Promise<Array<PlaywrightLocator>>; // Resolve to a list of locators for each matched element.
    allTextContents(options?: { timeout?: number }): Promise<Array<string>>; // Return `textContent` for *all* elements matched by this locator.
    and(locator: PlaywrightLocator): PlaywrightLocator; // Return a locator matching elements that satisfy both this locator and `locator`.
    check(options?: LocatorCheckOptions): Promise<void>; // Check a checkbox or switch-like control.
    click(options?: LocatorClickOptions): Promise<void>; // Click the element matched by this locator.
    count(): Promise<number>; // Number of elements matching this locator.
    // unsupportedByDefaultIn: [mcpapps]
    dblclick(options?: LocatorClickOptions): Promise<void>; // Double-click the element matched by this locator.
    // unsupportedByDefaultIn: [mcpapps]
    downloadMedia(options?: LocatorDownloadMediaOptions): Promise<string>; // Download the matched media or file link and return its saved file path.
    evaluate<TResult, TArg>(pageFunction: LocatorEvaluateFunction<TArg, TResult>, arg?: TArg, options?: PlaywrightEvaluateOptions): Promise<TResult>; // Evaluate JavaScript in a read-only scope; the locator must resolve unambiguously to one element.
    evaluateAll<TResult, TArg>(pageFunction: LocatorEvaluateAllFunction<TArg, TResult>, arg?: TArg, options?: PlaywrightEvaluateOptions): Promise<TResult>; // Evaluate read-only JavaScript against all elements matched by this locator.
    fill(value: string, options?: { timeout?: number }): Promise<void>; // Replace the element's value with the provided text.
    filter(options?: LocatorFilterOptions): PlaywrightLocator; // Narrow this locator by additional constraints.
    first(): PlaywrightLocator; // Return a locator pointing at the first matched element.
    getAttribute(name: string, options?: { timeout?: number }): Promise<null | string>; // Return an attribute value from the first matched element.
    getByLabel(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by label text, scoped to this locator.
    getByPlaceholder(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by placeholder text, scoped to this locator.
    getByRole(role: string, options?: { exact?: boolean; name?: TextMatcher }): PlaywrightLocator; // Find elements by ARIA role, scoped to this locator.
    getByTestId(testId: TextMatcher): PlaywrightLocator; // Find elements by test id, scoped to this locator.
    getByText(text: TextMatcher, options?: { exact?: boolean }): PlaywrightLocator; // Find elements by text content, scoped to this locator.
    innerText(options?: { timeout?: number }): Promise<string>; // Return the rendered (visible) text of the first matched element.
    isEnabled(): Promise<boolean>; // Whether the first matched element is currently enabled.
    isVisible(): Promise<boolean>; // Whether the first matched element is currently visible.
    last(): PlaywrightLocator; // Return a locator pointing at the last matched element.
    locator(selector: string, options?: LocatorLocatorOptions): PlaywrightLocator; // Create a descendant locator scoped to this locator.
    nth(index: number): PlaywrightLocator; // Return a locator pointing at the Nth matched element.
    or(locator: PlaywrightLocator): PlaywrightLocator; // Return a locator matching elements that satisfy either this locator or `locator`.
    // unsupportedByDefaultIn: [mcpapps]
    press(value: string, options?: { timeout?: number }): Promise<void>; // Press a keyboard key while this locator is focused.
    // unsupportedByDefaultIn: [mcpapps]
    pressSequentially(value: string, options?: LocatorPressSequentiallyOptions): Promise<void>; // Focus the element and press each character in the text sequentially without clearing its existing value.
    selectOption(value: SelectOptionInput | Array<SelectOptionInput>, options?: { timeout?: number }): Promise<void>; // Select one or more options on a native `<select>` element.
    setChecked(checked: boolean, options?: LocatorCheckOptions): Promise<void>; // Set a checkbox or switch-like control to a checked/unchecked state.
    textContent(options?: { timeout?: number }): Promise<null | string>; // Return the raw textContent of the first matched element (or null if missing).
    type(value: string, options?: { timeout?: number }): Promise<void>; // Type text into the element without clearing existing content.
    uncheck(options?: LocatorCheckOptions): Promise<void>; // Uncheck a checkbox or switch-like control.
    waitFor(options?: LocatorWaitForOptions): Promise<void>; // Wait for the element to become visible or reach the specified state.
  }

  export interface PlaywrightDownload {
    // unsupportedByDefaultIn: [mcpapps]
    path(options?: { timeout?: number }): Promise<null | string>; // Return the local path to the downloaded file, if available.
  }

  export interface PlaywrightFileChooser {
    // unsupportedByDefaultIn: [mcpapps]
    isMultiple(): boolean; // Whether the input allows selecting multiple files.
    // unsupportedByDefaultIn: [mcpapps]
    setFiles(files: FileChooserFiles, options?: { timeout?: number }): Promise<void>; // Set the files for this chooser using absolute paths visible to the browser.
  }

  export interface TabClipboardAPI {
    // unsupportedByDefaultIn: [mcpapps]
    read(): Promise<Array<TabClipboardItem>>; // Read clipboard items, including text and binary payloads.
    // unsupportedByDefaultIn: [mcpapps]
    readText(): Promise<string>; // Read plain text from the browser clipboard.
    // unsupportedByDefaultIn: [mcpapps]
    write(items: Array<TabClipboardItem>): Promise<void>; // Write clipboard items.
    // unsupportedByDefaultIn: [mcpapps]
    writeText(text: string): Promise<void>; // Write plain text to the browser clipboard.
  }

  export interface TabDevAPI {
    // unsupportedByDefaultIn: [mcpapps]
    logs(options?: TabDevLogsOptions): Promise<Array<TabDevLogEntry>>; // Read console log messages captured for this tab.
  }

  export interface AlertDialog {
    // unsupportedByDefaultIn: [mcpapps]
    type: "alert";
    // unsupportedByDefaultIn: [mcpapps]
    dismiss(): Promise<void>;
  }

  export interface BeforeUnloadDialog {
    // unsupportedByDefaultIn: [mcpapps]
    type: "beforeunload";
    // unsupportedByDefaultIn: [mcpapps]
    dismiss(): Promise<void>;
  }

  export interface BrowserAuthTabCapability {
    // unsupportedByDefaultIn: [mcpapps]
    info: CapabilityInfo;
    // unsupportedByDefaultIn: [mcpapps]
    id: string;
    // unsupportedByDefaultIn: [mcpapps]
    documentation(): Promise<string>; // Read usage documentation for this optional tab capability.
    // unsupportedByDefaultIn: [extension, iab, cdp, mcpapps]
    fillCredentials(options: { fields: Array<{ element_index: number; label: "other" | "password" | "email" | "phone" | "username" | "otp" }>; handle: string; resume?: undefined; submit?: { element_index: number } } | { fields: Array<{ element_index: number; label: "other" | "password" | "email" | "phone" | "username" | "otp" }>; handle?: undefined; resume: true; submit?: { element_index: number } }): Promise<{ credential_handle?: string; handle?: string; locator_error?: { field_id: string; reason: "not_user_visible" }; reason?: "user_took_over"; selected_option?: string; status: "unknown" | "unavailable" | "page_changed" | "submitted" | "origin_changed" | "submission_failed" | "locator_invalid" | "declined" | "cancelled" | "expired" | "submission_timed_out" | "filled"; submission_diagnostics?: { attempt_events?: Array<{ field_index?: number; kind: "prompt_completed" | "field_fill_started" | "field_fill_completed" | "field_fill_uncertain" | "url_changed" | "document_changed" | "frame_changed" | "reinspection_started" | "reinspection_succeeded" | "reinspection_failed" | "site_request" | "site_navigation" | "site_submission_verified" | "submit_started" | "attempt_completed"; method?: "other" | "get" | "post"; origin_relation?: "other" | "same" | "cross"; outcome?: "unavailable" | "page_changed" | "submitted" | "origin_changed" | "submission_failed" | "locator_invalid" | "prompt_changed"; phase: "prompt" | "settled" | "filling" | "before_submit" | "submitting"; reinspection?: number; request_class?: "main_document" | "background"; sequence: number }>; dropped_attempt_events?: number; first_rejection?: { outcome: "origin_changed" | "submission_failed"; reason: "other" | "request_url_invalid" | "request_scheme" | "request_origin" | "paused_iframe" | "iframe_origin" | "child_frame_origin"; request_class: "other" | "main_document" | "background"; submission_phase: "pending" | "settled" | "not_applicable" }; request_id: string; schema_version: 1; submission_mode: "ordinary" | "private"; terminal_rejection?: { outcome: "origin_changed" | "submission_failed"; reason: "other" | "request_url_invalid" | "request_scheme" | "request_origin" | "paused_iframe" | "iframe_origin" | "child_frame_origin"; request_class: "other" | "main_document" | "background"; submission_phase: "pending" | "settled" | "not_applicable" } } }>; // Fill current AX elements using a credential handle, or resume an approved interrupted login.
    // unsupportedByDefaultIn: [mcpapps]
    request(options: BrowserAuthRequestOptions): Promise<{ credential_handle?: string; locator_error?: { field_id: string; reason: "not_user_visible" }; reason?: "user_took_over"; selected_option?: string; status: "unknown" | "unavailable" | "page_changed" | "submitted" | "origin_changed" | "submission_failed" | "locator_invalid" | "declined" | "cancelled" | "expired"; submission_diagnostics?: { attempt_events?: Array<{ field_index?: number; kind: "prompt_completed" | "field_fill_started" | "field_fill_completed" | "field_fill_uncertain" | "url_changed" | "document_changed" | "frame_changed" | "reinspection_started" | "reinspection_succeeded" | "reinspection_failed" | "site_request" | "site_navigation" | "site_submission_verified" | "submit_started" | "attempt_completed"; method?: "other" | "get" | "post"; origin_relation?: "other" | "same" | "cross"; outcome?: "unavailable" | "page_changed" | "submitted" | "origin_changed" | "submission_failed" | "locator_invalid" | "prompt_changed"; phase: "prompt" | "settled" | "filling" | "before_submit" | "submitting"; reinspection?: number; request_class?: "main_document" | "background"; sequence: number }>; dropped_attempt_events?: number; first_rejection?: { outcome: "origin_changed" | "submission_failed"; reason: "other" | "request_url_invalid" | "request_scheme" | "request_origin" | "paused_iframe" | "iframe_origin" | "child_frame_origin"; request_class: "other" | "main_document" | "background"; submission_phase: "pending" | "settled" | "not_applicable" }; request_id: string; schema_version: 1; submission_mode: "ordinary" | "private"; terminal_rejection?: { outcome: "origin_changed" | "submission_failed"; reason: "other" | "request_url_invalid" | "request_scheme" | "request_origin" | "paused_iframe" | "iframe_origin" | "child_frame_origin"; request_class: "other" | "main_document" | "background"; submission_phase: "pending" | "settled" | "not_applicable" } } }>; // Request credentials for a validated login form.
    // unsupportedByDefaultIn: [extension, iab, cdp, mcpapps]
    requestCredentials(request: { element_index: number; type: "username_password"; usernameType: "email" | "phone" | "username" } | { element_index: number; type: "password"; username?: string } | { otpHandle: string; type: "otp" }): Promise<{ handle: string; status: "ready" } | { status: "unavailable" | "page_changed" | "origin_changed" | "locator_invalid" | "declined" | "cancelled" | "expired" }>; // Request credentials without filling.
  }

  export interface ConfirmDialog {
    // unsupportedByDefaultIn: [mcpapps]
    type: "confirm";
    // unsupportedByDefaultIn: [mcpapps]
    accept(): Promise<void>;
    // unsupportedByDefaultIn: [mcpapps]
    dismiss(): Promise<void>;
  }

  export interface Documentation {
    // unsupportedByDefaultIn: [mcpapps]
    get(name: string): Promise<string>; // Read packaged documentation by its extensionless relative path.
  }

  export interface PromptDialog {
    // unsupportedByDefaultIn: [mcpapps]
    type: "prompt";
    // unsupportedByDefaultIn: [mcpapps]
    accept(text: string): Promise<void>;
    // unsupportedByDefaultIn: [mcpapps]
    dismiss(): Promise<void>;
  }

  export interface BrowserCapabilityCollection {
    get(id: "management"): Promise<Capabilities.Browser_Management.ManagementBrowserCapability>;
    get(id: "viewport"): Promise<Capabilities.Browser_Viewport.ViewportBrowserCapability>;
    get(id: "visibility"): Promise<Capabilities.Browser_Visibility.VisibilityBrowserCapability>;
    get(id: string): Promise<unknown>;
    list(): Promise<Array<{ id: string; description: string }>>;
  }

  export interface BrowserHistoryOptions {
    from?: string | Date; // Lower bound for visit timestamps.
    limit?: number; // Maximum number of history entries to return.
    queries?: Array<string>; // Optional terms to filter browser history with.
    to?: string | Date; // Upper bound for visit timestamps.
  }

  export interface BrowserHistoryEntry {
    dateVisited: string; // ISO 8601 timestamp for the visit.
    title?: string; // Page title captured for the visit.
    url: string; // Visited URL.
  }

  export interface BrowserWindowInfo {
    id: string; // Opaque handle for a window in the current browser.
    name?: string; // Task label supplied when the window was created.
    tabs: Array<Partial<Pick<TabInfo, "id" | "url" | "title">> & { active: boolean; claimStatus?: "unclaimed" | "thisSession" | "otherSession" }>; // Lists all tabs, including other tasks' tabs, with claim status when a tab has a usable ID.
  }

  export interface BrowserUserTabInfo {
    id: string; // Opaque identifier for this browser tab.
    lastOpened?: string; // ISO 8601 timestamp for the last time the tab was opened or focused.
    providerTabId?: string; // Provider-owned identity for correlating an explicit reference with this fresh listing.
    tabGroup?: string; // User-visible tab group name when the tab belongs to one.
    title?: string; // User-visible tab title.
    url?: string; // Current tab URL.
  }

  export type BrowserUserTabContext = { fileId: string; fileName: string; kind: "library_file"; libraryFileId: string; mimeType: string; title: string; url: string } | { kind: "text"; text: string; title: string; truncated: boolean; url: string } | { data: Uint8Array; fileName: string; kind: "document"; mimeType: string; title: string; url: string };

  export interface TabsContentOptions {
    contentType: TabsContentType; // Content representation to extract from each page.
    timeoutMs?: number; // Maximum time to wait for each page load, in milliseconds.
    urls: Array<string>; // URLs to load in temporary background tabs.
  }

  export interface TabsContentResult {
    content: null | string; // Extracted page content or null if the page failed to load or extract.
    title: null | string; // The resolved page title when available.
    url: string; // The resolved page URL when available, otherwise the requested URL.
  }

  export interface TabInfo {
    id: string; // Metadata describing an open tab.
    providerTabId?: string; // Provider-owned identifier for matching an explicitly mentioned tab.
    title?: string;
    url?: string;
  }

  export interface TabCapabilityCollection {
    get(id: "cdp"): Promise<Capabilities.Tab_Cdp.CdpTabCapability>;
    get(id: "pageAssets"): Promise<Capabilities.Tab_PageAssets.PageAssetsTabCapability>;
    get(id: "browserAuth"): Promise<BrowserAuthTabCapability>;
    get(id: "browsingIssue"): Promise<Capabilities.Tab_BrowsingIssue.BrowsingIssueTabCapability>;
    get(id: "checkout"): Promise<Capabilities.Tab_Checkout.CheckoutTabCapability>;
    get(id: "siwc"): Promise<Capabilities.Tab_Siwc.SiwcTabCapability>;
    get(id: "webmcp"): Promise<Capabilities.Tab_Webmcp.TabWebMcpCapability>;
    get(id: string): Promise<unknown>;
    list(): Promise<Array<{ id: string; description: string }>>;
  }

  export type Dialog = AlertDialog | BeforeUnloadDialog | ConfirmDialog | PromptDialog;

  export type ScreenshotOptions = {
    clip?: ClipRect; // Crop in CSS pixels measured from the top-left of the document.
    fullPage?: boolean; // Capture the full page instead of the viewport.
  };

  export type AXPoint = [unknown, unknown];

  export type AXClickOptions = {
    clickCount?: number;
    duration?: number; // Seconds to hold each mouse press, from 0 through 30.
    key?: string; // Hold one key combination throughout the click sequence, for example "super" or "shift+a".
    mouseButton?: AXMouseButton;
  };

  export type AXStateOptions = {
    disableDiffing?: boolean;
  };

  export type AXPasteOptions = {
    format?: "text" | "md" | "html";
  };

  export type AXPressKeyOptions = {
    duration?: number; // Seconds to hold the key combination before releasing it, from 0 through 30.
  };

  export type AXDirection = "up" | "down" | "left" | "right" | "u" | "d" | "l" | "r";

  export type AXSelectTextOptions = {
    prefix?: string;
    selectionType?: AXSelectionType;
    suffix?: string;
  };

  export type ClickOptions = {
    button?: number; // Mouse button (1-left, 2-middle/wheel, 3-right, 4-back, 5-forward).
    keypress?: Array<string>; // Modifier keys held during the click.
    x: number;
    y: number;
  };

  export type DoubleClickOptions = {
    keypress?: Array<string>; // Modifier keys held during the double click.
    x: number;
    y: number;
  };

  export type CuaDownloadMediaOptions = {
    timeoutMs?: number;
    x: number;
    y: number;
  };

  export type DragOptions = {
    keys?: Array<string>; // Optional modifier keys held during the drag.
    path: Array<{ x: number; y: number }>; // Drag path as a list of points.
  };

  export type KeypressOptions = {
    duration?: number; // Seconds to hold the keys before releasing them, from 0 through 30.
    keys: Array<string>; // Key combination to press.
  };

  export type MoveOptions = {
    keys?: Array<string>; // Optional modifier keys held while moving.
    x: number;
    y: number;
  };

  export type ScrollOptions = {
    keypress?: Array<string>; // Modifier keys held during scroll.
    scrollX: number;
    scrollY: number;
    x: number;
    y: number;
  };

  export type TypeOptions = {
    text: string;
  };

  export type DomClickOptions = {
    node_id: string; // Node id from `get_visible_dom()`.
  };

  export type DomDownloadMediaOptions = {
    node_id: string; // Node id from `get_visible_dom()`.
    timeoutMs?: number;
  };

  export type DomKeypressOptions = {
    keys: Array<string>; // Key combination to press.
  };

  export type DomScrollOptions = {
    node_id?: string; // Optional node id to scroll within.
    x: number; // Horizontal scroll delta.
    y: number; // Vertical scroll delta.
  };

  export type DomTypeOptions = {
    text: string; // Text to type into the currently focused element.
  };

  export type ElementInfoOptions = {
    includeNonInteractable?: boolean; // When true, include non-interactable elements in addition to interactable targets.
    x: number;
    y: number;
  };

  export type ElementInfo = {
    ariaName?: string | null; // Accessible name if available.
    boundingBox?: ElementInfoRect | null; // Element bounds in screenshot coordinates.
    nodeId?: number | null; // Backend node id that can be passed to DOM-inspection APIs when available.
    preview: string; // Compact human-readable node preview.
    role?: string | null; // Computed ARIA role if available.
    selector: ElementInfoSelector; // Suggested selector data for this element.
    tagName: string; // Lowercased HTML tag name.
    testId?: string | null; // Configured test id attribute if present.
    visibleText?: string | null; // Rendered visible text, selected option text, or visible form value when available.
  };

  export type ElementScreenshotOptions = {
    includeNonInteractable?: boolean; // When true, highlight non-interactable elements in addition to interactable targets.
    x: number;
    y: number;
  };

  export type PlaywrightEvaluateFunction<TArg, TResult> = string | ((arg: TArg) => TResult | Promise<TResult>);

  export type PlaywrightEvaluateOptions = {
    timeout?: number; // Maximum time to spend setting up the read-only DOM scope and running the script.
  };

  export type LoadState = "load" | "domcontentloaded" | "networkidle";

  export type TextMatcher = string | RegExp;

  export type WaitForEventOptions = {
    timeout?: number;
  };

  export type PageWaitForLoadStateOptions = {
    state?: LoadState;
    timeout?: number;
  };

  export type PageWaitForURLOptions = {
    timeout?: number;
    waitUntil?: WaitUntil;
  };

  export type LocatorCheckOptions = {
    force?: boolean;
    timeout?: number;
  };

  export type LocatorClickOptions = {
    button?: MouseButton;
    force?: boolean;
    modifiers?: Array<KeyboardModifier>;
    timeout?: number;
  };

  export type LocatorDownloadMediaOptions = {
    timeout?: number; // Download timeout in milliseconds; defaults to 120000, excluding permission prompts.
  };

  export type LocatorEvaluateFunction<TArg, TResult> = string | ((element: Element, arg: TArg) => TResult | Promise<TResult>);

  export type LocatorEvaluateAllFunction<TArg, TResult> = string | ((elements: Array<Element>, arg: TArg) => TResult | Promise<TResult>);

  export type LocatorFilterOptions = {
    has?: PlaywrightLocator;
    hasNot?: PlaywrightLocator;
    hasNotText?: TextMatcher;
    hasText?: TextMatcher;
    visible?: boolean;
  };

  export type LocatorLocatorOptions = {
    has?: PlaywrightLocator;
    hasNot?: PlaywrightLocator;
    hasNotText?: TextMatcher;
    hasText?: TextMatcher;
  };

  export type LocatorPressSequentiallyOptions = {
    timeout?: number;
  };

  export type SelectOptionInput = string | SelectOptionDescriptor;

  export type LocatorWaitForOptions = {
    state?: WaitForState;
    timeout?: number;
  };

  export type FileChooserFiles = string | Array<string>;

  export type TabClipboardItem = {
    entries: Array<TabClipboardEntry>;
    presentationStyle?: "unspecified" | "inline" | "attachment";
  };

  export interface TabDevLogsOptions {
    filter?: string; // Optional substring filter applied to the rendered log message.
    levels?: Array<"error" | "debug" | "info" | "log" | "warn" | "warning">; // Optional levels to include.
    limit?: number; // Maximum number of logs to return.
  }

  export interface TabDevLogEntry {
    level: "error" | "debug" | "info" | "log" | "warn"; // Console log level.
    message: string; // Rendered log message text.
    timestamp: string; // ISO 8601 timestamp for when the runtime captured the log.
    url?: string; // Source URL reported by the browser runtime, when available.
  }

  export interface CapabilityInfo {
    description: string;
    id: string;
  }

  export type BrowserAuthRequestOptions = Omit<BrowserAuthHandoffOptions, "fields" | "options" | "submit"> & { fields: Array<BrowserAuthRequestField>; options?: Array<BrowserAuthRequestOption>; submit?: BrowserAuthRequestSubmit };

  export type TabsContentType = "html" | "text" | "domSnapshot";

  export type ClipRect = {
    height: number;
    width: number;
    x: number;
    y: number;
  };

  export type AXMouseButton = "left" | "right" | "middle" | "l" | "r" | "m";

  export type AXSelectionType = "text" | "cursor_before" | "cursor_after";

  export type ElementInfoRect = {
    height: number;
    width: number;
    x: number;
    y: number;
  };

  export type ElementInfoSelector = {
    candidates: Array<string>; // Ranked selector candidates for the element.
    frameSelectors?: Array<string>; // Frame selectors to enter before using the element selector.
    primary?: string | null; // The preferred selector for the element when available.
  };

  export type WaitUntil = LoadState | "commit";

  export type MouseButton = "left" | "right" | "middle";

  export type KeyboardModifier = "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift";

  export type SelectOptionDescriptor = {
    index?: number;
    label?: string;
    value?: string;
  };

  export type WaitForState = "attached" | "detached" | "visible" | "hidden";

  export type TabClipboardEntry = {
    base64?: string;
    mimeType: string;
    text?: string;
  };

  // Original raw-api.json uses unresolved Zod type: z.infer<typeof BrowserAuthHandoffOptionsSchema>
  export type BrowserAuthHandoffOptions = Record<string, unknown> & {
    account_identifier?: string;
    fields?: Array<BrowserAuthField>;
    options?: Array<BrowserAuthOption>;
    submit?: BrowserAuthSubmit;
  };

  export type BrowserAuthRequestField = Omit<BrowserAuthField, "selector"> & { selector: BrowserAuthSelector };

  export type BrowserAuthRequestOption = Omit<BrowserAuthOption, "selector"> & { selector?: BrowserAuthSelector };

  export type BrowserAuthRequestSubmit = Omit<BrowserAuthSubmit, "selector"> & { selector: BrowserAuthSelector };

  // Original raw-api.json uses unresolved Zod type: z.infer<typeof BrowserAuthFieldSchema>
  export type BrowserAuthField = Record<string, unknown> & { selector: string };

  export type BrowserAuthSelector = string | PlaywrightLocator;

  // Original raw-api.json uses unresolved Zod type: z.infer<typeof BrowserAuthOptionSchema>
  export type BrowserAuthOption = Record<string, unknown> & { selector?: string };

  // Original raw-api.json uses unresolved Zod type: z.infer<typeof BrowserAuthSubmitSchema>
  export type BrowserAuthSubmit = Record<string, unknown> & { selector: string };

  // --------------------------------------------------------------------------
  // Dynamic Capabilities (docs/capabilities/ markdown specs)
  // --------------------------------------------------------------------------
  export namespace Capabilities {
    // Source: docs/capabilities/browser/management.md
    export namespace Browser_Management {
      export type BrowserManagementNamespace = Record<string, (...args: Array<unknown>) => Promise<unknown>>;

      export interface ManagementBrowserCapability {
        bookmarks: BrowserManagementNamespace; // Safe bookmark listing, searching, creating, moving, and removing methods.
        tabGroups: BrowserManagementNamespace; // Safe tab-group listing, presentation, and organization methods.
        tabs: BrowserManagementNamespace; // Tab listing, grouping, moving, pinning, and closing methods.
        windows: BrowserManagementNamespace; // Inspect windows, create blank windows or move a tab, and update window layout.
        getAuditTrail(): Promise<{ changes: Array<{ args: Array<unknown>; before: { bookmarks?: Array<{ id: string; index?: number; parentId?: string; title: string; url?: string }>; tabLayout?: { groups: Array<{ collapsed: boolean; color: string; id: number; title?: string; windowId: number }>; tabs: Array<{ autoDiscardable: boolean; groupId: number; id: number; index: number; pinned: boolean; url?: string; windowId: number }> }; windows?: Array<{ focused: boolean; height?: number; id: number; left?: number; state?: string; top?: number; width?: number }> }; createdAt: number; method: string; namespace: string; result?: number | { id: string } }> }>; // Read recent browser-wide changes and their previous state.
      }
    }

    // Source: docs/capabilities/browser/viewport.md
    export namespace Browser_Viewport {
      export interface ViewportSize {
        height: number;
        width: number;
      }

      export interface ViewportBrowserCapability {
        reset(): Promise<void>; // Clear the explicit viewport override and return to default browser sizing.
        set(options: ViewportSize): Promise<void>; // Apply an explicit browser viewport override.
      }
    }

    // Source: docs/capabilities/browser/visibility.md
    export namespace Browser_Visibility {
      export interface VisibilityBrowserCapability {
        get(): Promise<boolean>; // Read whether the browser is visually presented to the user.
        set(visible: boolean): Promise<void>; // Set whether the browser is visually presented to the user.
      }
    }

    // Source: docs/capabilities/tab/browserAuth.md (v1 request) and docs/capabilities/tab/v2/browserAuth.md (v2 requestCredentials/fillCredentials)
    export namespace Tab_BrowserAuth {
      /** Full capability combining v1 (`request`) and v2 (`requestCredentials`, `fillCredentials`). */
      export type BrowserAuthTabCapability = BrowserDesktop.BrowserAuthTabCapability;
      export type BrowserAuthRequestOptions = BrowserDesktop.BrowserAuthRequestOptions;
      export type BrowserAuthHandoffOptions = BrowserDesktop.BrowserAuthHandoffOptions;
      export type BrowserAuthRequestField = BrowserDesktop.BrowserAuthRequestField;
      export type BrowserAuthRequestOption = BrowserDesktop.BrowserAuthRequestOption;
      export type BrowserAuthRequestSubmit = BrowserDesktop.BrowserAuthRequestSubmit;
      export type BrowserAuthField = BrowserDesktop.BrowserAuthField;
      export type BrowserAuthSelector = BrowserDesktop.BrowserAuthSelector;
      export type BrowserAuthOption = BrowserDesktop.BrowserAuthOption;
      export type BrowserAuthSubmit = BrowserDesktop.BrowserAuthSubmit;
    }

    // Source: docs/capabilities/tab/browsingIssue.md
    export namespace Tab_BrowsingIssue {
      export interface BrowsingIssueTabCapability {
        report(options: { action: "search" | "navigate" | "sign_in" | "sign_up" | "add_to_cart" | "checkout" | "purchase"; error_excerpt?: string; issue_id?: string; observations: { ad_screen_percent?: number; biometric_or_photo_video_required?: boolean; captcha_failed_or_retried?: boolean; captcha_seen?: boolean; captcha_solved?: boolean; captcha_unsolved_after_retries?: boolean; content_obscured?: boolean; email_verification_required?: boolean; hard_block?: boolean; human_intervention_needed?: boolean; kyc_document_required?: boolean; mobile_app_name?: string; mobile_app_required?: boolean; password_rejected?: boolean; password_unavailable?: boolean; site_broken?: boolean; sms_or_phone_required?: boolean; sso_required?: boolean; support_contact_required?: boolean }; reason?: "other" | "captcha_failed" | "bot_access_denied" | "challenge_loop" | "unexpected_bot_error" | "access_denied" | "site_error" | "browser_error" | "data_error" }): Promise<{ evidence?: { document_http_status?: number; error_excerpt?: string; observed_failed_requests: Array<{ age_ms: number; http_status: number; request_url: string }> }; hostname: null | string; issue_id?: string; status: "reported" }>; // Report before retrying, changing paths, requesting help or leaving this tab.
      }
    }

    // Source: docs/capabilities/tab/cdp.md
    export namespace Tab_Cdp {
      export type CdpEventsOptions = {
        afterSequence?: number; // Return events after this cursor; omit to start at the current position.
        limit?: number; // Maximum number of events to return, from 1 to 1000.
        methods?: Array<string>; // Return only these CDP event methods; must not be empty.
        target?: CdpTarget; // Filter by child target, including buffered events after it detaches.
        timeoutMs?: number; // Wait up to this many milliseconds for the first match.
      };

      export type CdpCommandParams = Record<string, unknown>;

      export type CdpSendOptions = {
        target?: CdpTarget; // An attached child target; omit to send the command to the tab itself.
        timeoutMs?: number; // Maximum command wait in milliseconds.
      };

      export type CdpTarget = { sessionId: string; targetId?: never } | { sessionId?: never; targetId: string };

      export interface CdpTabCapability {
        readEvents(options?: CdpEventsOptions): Promise<{ cursor: number; events: Array<{ method: string; params?: Record<string, unknown>; sequence: number; source: { extensionId?: string; sessionId?: string; tabId?: number; targetId?: string } }>; hasMore: boolean; truncated: boolean }>; // Read buffered CDP events, optionally waiting for the first match.
        send(method: string, params?: CdpCommandParams, options?: CdpSendOptions): Promise<unknown>; // Send a permitted CDP command to this tab or an attached child target.
      }
    }

    // Source: docs/capabilities/tab/checkout.md
    export namespace Tab_Checkout {
      export interface CheckoutAttempt {
        end(options: { merchant_account_state?: "unknown" | "guest" | "signed_in"; observed_total?: { amount: string; currency: string; kind?: "total" | "subtotal" | "estimate" }; order_reference?: string; outcome: "confirmed"; payment_source?: "unknown" | "other" | "openai_wallet" | "merchant_saved"; required_human_intervention?: "unknown" | "yes" | "no"; saw_captcha?: "unknown" | "yes" | "no"; submission: "submitted" } | { merchant_account_state?: "unknown" | "guest" | "signed_in"; observed_total?: { amount: string; currency: string; kind?: "total" | "subtotal" | "estimate" }; outcome: "unknown" | "failed"; payment_source?: "unknown" | "other" | "openai_wallet" | "merchant_saved"; reason?: "payment_declined" | "payment_error" | "verification_required" | "session_expired" | "bot_blocked" | "fraud_blocked"; required_human_intervention?: "unknown" | "yes" | "no"; saw_captcha?: "unknown" | "yes" | "no"; submission: "unknown" | "submitted" | "stopped_before_submit" } | { merchant_account_state?: "unknown" | "guest" | "signed_in"; observed_total?: { amount: string; currency: string; kind?: "total" | "subtotal" | "estimate" }; outcome: "unknown"; payment_source?: "unknown" | "other" | "openai_wallet" | "merchant_saved"; reason: "user_handoff"; required_human_intervention?: "unknown" | "yes" | "no"; saw_captcha?: "unknown" | "yes" | "no"; submission: "unknown" | "submitted" | "stopped_before_submit" } | { outcome: "simulated" }): Promise<{ attempt_id: string; status: "reported" }>; // Report the outcome of this checkout attempt.
      }

      export interface CheckoutTabCapability {
        begin(): Promise<CheckoutAttempt>; // Record reaching checkout and return the attempt used to report its outcome.
      }
    }

    // Source: docs/capabilities/tab/pageAssets.md
    export namespace Tab_PageAssets {
      export interface PageAssetsTabCapability {
        bundle(options: { assetIds?: Array<string>; inventoryId: string; kinds?: Array<"pdf" | "font" | "image" | "stylesheet" | "video"> }): Promise<{ assets: Array<{ contentType: null | string; id: string; kind: "pdf" | "font" | "image" | "stylesheet" | "video"; name: string; path: string; url: string }>; directoryPath: string; failures: Array<{ contentType: null | string; id: string; name: string; reason: string; url: string }>; manifestPath: string; summary: { downloadedCount: number; elapsedMs: number; failedCount: number; requestedCount: number } }>; // Export file assets from a prior inventory into a local artifact directory.
        list(): Promise<{ assets: Array<{ id: string; kind: "other" | "pdf" | "script" | "font" | "image" | "stylesheet" | "video"; name: string; sources: Array<{ kind: "attribute" | "computedStyle" | "resource"; nodeId?: number; property?: string }>; url: string }>; id: string; inlineSvgs: Array<{ id: string; markup: string; name: string }>; pageUrl: null | string; summary: { byKind: Partial<Record<"other" | "pdf" | "script" | "font" | "image" | "stylesheet" | "video", number>>; inlineSvgCount: number; totalCount: number } }>; // Inventory file assets and inline SVGs observed in the current page state.
      }
    }

    // Source: docs/capabilities/tab/siwc.md
    export namespace Tab_Siwc {
      export interface SiwcTabCapability {
        authenticate(options?: { target?: { elementIndex: number; kind: "ax"; snapshotId: string } | { kind: "dom"; ref: string; snapshotId: string } }): Promise<{ authOrigin: string; status: "initiated" } | { message: string; request_id?: string; status: "reauthentication_required" } | { status: "page_changed" | "unsupported" | "no_actionable_button" | "target_unavailable" | "account_unavailable" | "account_changed" | "approval_declined" | "approval_cancelled" | "approval_failed" | "cookie_failed" | "click_failed" } | { error?: { code?: string; message: string; recovery: "retry" | "restart_sign_in" | "stop"; request_id?: string; retryAtMs?: number }; status: "grant_failed" } | { candidates: [{ evidence: "siwc_marker_detected" | "chatgpt_button_detected"; label?: string; target: { elementIndex: number; kind: "ax"; snapshotId: string } | { kind: "dom"; ref: string; snapshotId: string }; visibility: "rendered" | "hidden" }, { evidence: "siwc_marker_detected" | "chatgpt_button_detected"; label?: string; target: { elementIndex: number; kind: "ax"; snapshotId: string } | { kind: "dom"; ref: string; snapshotId: string }; visibility: "rendered" | "hidden" }, unknown]; status: "multiple_actionable_buttons" }>; // Read documentation first. Uses native approval and clicks the selected control once.
        detect(): Promise<{ candidates: [{ evidence: "siwc_marker_detected" | "chatgpt_button_detected"; label?: string; target: { elementIndex: number; kind: "ax"; snapshotId: string } | { kind: "dom"; ref: string; snapshotId: string }; visibility: "rendered" | "hidden" }, unknown]; status: "possible_matches" } | { candidates: []; status: "no_deterministic_matches" } | { reason: "page_changed" | "observation_unavailable"; status: "unavailable" }>; // Detect candidate controls without requesting approval or signing in.
        inspectOutcome(): Promise<{ status: "unknown" | "pending" } | { status: "auth_page_ready"; tabId: string } | { action: "handoff" | "restart_sign_in" | "stop" | "reauthenticate"; httpStatus: number; message?: string; request_id?: string; retryAtMs?: number; status: "auth_error"; tabId: string }>; // Read the current authorize outcome for the most recent click on this tab.
      }
    }

    // Source: docs/capabilities/tab/webmcp.md
    export namespace Tab_Webmcp {
      export interface WebMcpTools {
        call(name: string, input?: unknown, options?: WebMcpCallOptions): Promise<unknown>;
        description(): string;
      }

      export interface WebMcpCallOptions {
        timeoutMs?: number;
      }

      export interface TabWebMcpCapability {
        fetchTools(): Promise<WebMcpTools>; // Fetch tools registered in the tab's current document. The returned object remains bound to those exact registrations.
      }
    }

  }
}
