/** @description Computer IO 1.2의 공개 호출 규격. 모든 시간은 밀리초, 모든 좌표는 물리 픽셀이다. */
import type { DocumentResult } from '../../io-live/document-match.mjs';
import type { WatchOptions, WatchStatus } from '../../io-live/watch.mjs';
export type { WatchStatus };
export type JsInput = { code: string; timeout_ms?: number; title?: string };
export type JsResetInput = Record<string, never>;
export type Block = { type: "text"; text: string } | { type: "image"; mimeType: "image/png"; data: string };
export type ToolResult = { content: Block[]; isError?: boolean };
export type ErrorCode = "INVALID_ARGUMENT" | "NO_WINDOW" | "AMBIGUOUS" | "NOT_FOUND"
  | "STALE" | "NOT_READY" | "BLOCKED" | "UNSUPPORTED" | "TIMEOUT" | "INTERRUPTED"
  | "CAPTURE_FAILED" | "NATIVE_ERROR" | "JS_ERROR";
export type Failure = { code: ErrorCode; message: string; operation: string; outcome: "none" | "unknown" };
export type WindowRef = { id: number; app: string; pid: number; title: string; taskbar?: "primary" | "secondary" | "overflow" };
export type SiteSearchInput = { site: string; query: string; window?: WindowRef; include_screenshot?: boolean };
export type SiteSearchResult = DocumentResult & { window: WindowRef };
export type App = { id: string; displayName: string; isRunning: boolean; windows: WindowRef[] };
export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };
export type Selector = { name?: string; role?: string; automationId?: string } &
  ({ name: string } | { role: string } | { automationId: string });
export type ElementInfo = {
  index: number; role: string; name: string; automationId: string; enabled: boolean;
  focused: boolean; password: boolean; bounds: Rect; value?: string;
};
export type Accessibility = {
  tree: string; elements: ElementInfo[]; truncated: boolean; focused_element?: string;
  document_text?: string; selected_text?: string; selected_elements?: string[];
};
export type Screenshot = {
  id: string; url: string; zIndex: 0; width: number; height: number;
  originX: number; originY: number; windowWidth: number; windowHeight: number;
};
export type WindowState = { window: WindowRef; accessibility: Accessibility | null; screenshots: Screenshot[] };
export type InWindow = { window: WindowRef };
export type WatchInput = InWindow & WatchOptions & { region?: Rect };
export type ElementTarget = { element_index: number; target?: never } | { target: Selector; element_index?: never };
export type MouseButton = "left" | "right" | "middle" | "l" | "r" | "m";
export type Click = InWindow & (
  | (ElementTarget & { x?: never; y?: never; screenshotId?: never; mouse_button?: never; click_count?: never })
  | (Point & { screenshotId?: string; mouse_button?: MouseButton; click_count?: 1 | 2; target?: never; element_index?: never })
);
export type SecondaryAction = "Expand" | "Collapse" | "Toggle" | "Select" | "Focus" | "ScrollIntoView";
export interface ComputerIO {
  readonly target: "windows";
  list_windows(): Promise<WindowRef[]>;
  list_windows(input: { include_taskbar: boolean }): Promise<WindowRef[]>;
  get_window(input: { id: number; app?: string }): Promise<WindowRef>;
  list_apps(): Promise<App[]>;
  launch_app(input: { app: string }): Promise<void>;
  activate_window(input: InWindow): Promise<void>;
  get_window_state(input: InWindow & { include_text?: boolean; include_screenshot?: boolean; region?: Rect; emit?: boolean }): Promise<WindowState>;
  read_pixels(input: InWindow & { points: Point[]; screenshotId?: string }): Promise<number[]>;
  wait_for_pixels(input: InWindow & {
    points: Point[]; match: (colors: number[]) => boolean; timeout_ms?: number;
  }): Promise<number[]>;
  find_on_site(input: SiteSearchInput): Promise<SiteSearchResult>;
  wait_for(input: InWindow & { target: Selector; state?: "visible" | "enabled" | "gone"; timeout_ms?: number }): Promise<ElementInfo | null>;
  wait_for_change(input: InWindow & { after_id: string; region?: Rect; timeout_ms?: number; emit?: boolean }): Promise<Screenshot>;
  click(input: Click): Promise<void>;
  set_value(input: InWindow & ElementTarget & { value: string }): Promise<void>;
  perform_secondary_action(input: InWindow & ElementTarget & { action: SecondaryAction }): Promise<void>;
  type_text(input: InWindow & { text: string }): Promise<void>;
  press_key(input: InWindow & { key: string }): Promise<void>;
  scroll(input: InWindow & Point & { scrollX: number; scrollY: number; screenshotId?: string }): Promise<void>;
  drag(input: InWindow & { from_x: number; from_y: number; to_x: number; to_y: number; screenshotId?: string } & (
    | { to_window?: never; toScreenshotId?: never }
    | { to_window: WindowRef; toScreenshotId?: string }
  )): Promise<void>;
}
export interface ComputerGlobals {
  sky: ComputerIO;
  nodeRepl: {
    write(value: unknown): void;
    emitImage(pngDataUrl: string): Promise<void>;
    watch(input: WatchInput): Promise<WatchStatus>;
    watchStatus(): Promise<WatchStatus>;
    waitForWatch(): Promise<WatchStatus>;
    stopWatch(): Promise<WatchStatus>;
  };
}
