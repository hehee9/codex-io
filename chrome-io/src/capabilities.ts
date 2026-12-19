import type { BrowserDesktop as B } from './chrome-api.js';
import type { Wire } from './contracts.js';

type ViewportCapability = B.Capabilities.Browser_Viewport.ViewportBrowserCapability & {
  documentation(): Promise<string>;
};
type VisibilityCapability = B.Capabilities.Browser_Visibility.VisibilityBrowserCapability & {
  documentation(): Promise<string>;
};
type ManagementCapability = B.Capabilities.Browser_Management.ManagementBrowserCapability & {
  documentation(): Promise<string>;
};

const managementMethods = {
  bookmarks: ['get', 'getChildren', 'getRecent', 'getSubTree', 'getTree', 'search', 'create', 'update', 'move', 'remove', 'removeTree'],
  tabGroups: ['get', 'query', 'update', 'move'],
  tabs: ['get', 'query', 'update', 'move', 'group', 'ungroup', 'remove'],
  windows: ['get', 'getAll', 'getCurrent', 'getLastFocused', 'create', 'update'],
} as const;

function _managementNamespace(wire: Wire, namespace: keyof typeof managementMethods): B.Capabilities.Browser_Management.BrowserManagementNamespace {
  return Object.fromEntries(managementMethods[namespace].map(method => [
    method,
    (...args: unknown[]) => wire.call<unknown>('management', { namespace, method, args }, 0),
  ])) as B.Capabilities.Browser_Management.BrowserManagementNamespace;
}

export function createCapabilities(wire: Wire, tabIds: () => number[]): {
  capabilities: B.BrowserCapabilityCollection;
  applyViewport(tabId: number): Promise<void>;
} {
  let viewport: B.Capabilities.Browser_Viewport.ViewportSize | undefined;

  const applyViewport = async (tabId: number): Promise<void> => {
    const size = viewport;
    if (!size) return;
    await wire.call('cdp.send', {
      tabId,
      method: 'Emulation.setDeviceMetricsOverride',
      params: { ...size, deviceScaleFactor: 1, mobile: false },
    });
  };

  const viewportCapability: ViewportCapability = {
    async set(options) {
      viewport = { width: options.width, height: options.height };
      await Promise.all(tabIds().map(applyViewport));
    },
    async reset() {
      viewport = undefined;
      await Promise.all(tabIds().map(tabId => wire.call('cdp.send', {
        tabId,
        method: 'Emulation.clearDeviceMetricsOverride',
        params: {},
      })));
    },
    async documentation() {
      return [
        'Viewport capability',
        'set({ width, height }) sets the viewport size, in pixels, for tabs currently owned by this session.',
        'The session automatically applies the saved size to newly attached tabs.',
        'reset() clears the viewport override on currently owned tabs and restores the default browser size.',
      ].join('\n');
    },
  };

  const visibilityCapability: VisibilityCapability = {
    get: () => wire.call<boolean>('visibility.get'),
    set: visible => wire.call<void>('visibility.set', { visible }),
    async documentation() {
      return [
        'Visibility capability',
        'get() returns whether the browser is visible on the user’s screen.',
        'set(visible) changes the browser’s visibility.',
      ].join('\n');
    },
  };

  const managementCapability: ManagementCapability = {
    bookmarks: _managementNamespace(wire, 'bookmarks'),
    tabGroups: _managementNamespace(wire, 'tabGroups'),
    tabs: _managementNamespace(wire, 'tabs'),
    windows: _managementNamespace(wire, 'windows'),
    getAuditTrail: () => wire.call('management.audit', {}),
    async documentation() {
      return [
        'Browser management capability',
        'bookmarks, tabGroups, tabs, and windows call the permitted methods using the same argument order as Chrome’s management APIs.',
        'Read methods only retrieve data. Deleting bookmarks or tabs requires user confirmation in the extension, and the pre-change state is recorded in the audit trail.',
        'Supported methods: bookmarks.get/getChildren/getRecent/getSubTree/getTree/search/create/update/move/remove/removeTree, tabGroups.get/query/update/move, tabs.get/query/update/move/group/ungroup/remove, windows.get/getAll/getCurrent/getLastFocused/create/update.',
        'getAuditTrail() returns the change history for browser management operations.',
      ].join('\n');
    },
  };

  async function get(id: 'management'): Promise<ManagementCapability>;
  async function get(id: 'viewport'): Promise<ViewportCapability>;
  async function get(id: 'visibility'): Promise<VisibilityCapability>;
  async function get(id: string): Promise<unknown>;
  async function get(id: string): Promise<unknown> {
    switch (id) {
      case 'management': return managementCapability;
      case 'viewport': return viewportCapability;
      case 'visibility': return visibilityCapability;
      default: throw new Error(`Unsupported browser capability: ${id}`);
    }
  }

  const capabilities: B.BrowserCapabilityCollection = {
    get,
    async list() {
      return [
        { id: 'management', description: 'Manage tabs, tab groups, bookmarks, and windows, and view change history.' },
        { id: 'viewport', description: 'Set the viewport size of owned tabs or restore the default size.' },
        { id: 'visibility', description: 'Check and change whether the browser is visible on screen.' },
      ];
    },
  };

  return { capabilities, applyViewport };
}
