/** @description Codex 멘션 목록에 Chrome IO 탭 연결 */
export async function installChromeMentions(tabsBinding, filterMentionTabs, tabMentionUri) {
    if (window !== window.top) return;
    if (document.readyState === 'loading') {
        await new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }));
    }
    const entry = document.querySelector('body > script[type="module"][src^="/assets/"]:last-of-type');
    if (!entry) return;
    const { __webpack_require__: load } = await import(entry.src);
    window.__codexChromeIOMentions?.stop();

    const exports = Object.values(load.c).map((module) => module.exports);
    const _dataProperty = (object, name) => Object.getOwnPropertyDescriptor(object, name)?.value;
    const runtime = exports.find((value) => value && _dataProperty(value, 'jsx') && _dataProperty(value, 'jsxs') && _dataProperty(value, 'Fragment'));
    const React = exports.find((value) => value && _dataProperty(value, 'createContext') && _dataProperty(value, 'useState') && _dataProperty(value, 'useEffect') && _dataProperty(value, 'createElement'));
    const { jsx } = runtime;
    const menuContext = React.createContext(false);

    /** @description Chrome 탭을 기본 멘션 항목으로 변환 */
    const _tabItem = (tab) => {
        const { browserId, tabId, title, url } = tab;
        const label = title || url;
        const displayName = `Chrome IO: ${label}`;
        return {
            type: 'mention',
            key: `chrome-io:${browserId}:${tabId}`,
            label,
            detail: url,
            iconElement: jsx('svg', {
                className: 'icon-xs shrink-0',
                viewBox: '0 0 24 24',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.5,
                'aria-hidden': true,
                children: jsx('path', { d: 'M4 5.5h16a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Zm-1 4h18' }),
            }),
            detailSuffix: jsx('span', { className: 'text-default', children: 'Chrome IO' }),
            ariaLabel: `${displayName} ${url}`,
            allowLabelAndDetailToShrink: true,
            searchTerms: [title, url],
            insertMention({ composerController, mentionState }) {
                composerController.insertMention({
                    kind: 'plugin',
                    name: displayName,
                    displayName,
                    path: tabMentionUri(tab),
                    description: url,
                    iconSmall: '',
                }, mentionState);
            },
        };
    };

    /** @description 일반 멘션 목록에 현재 Chrome 탭 표시 */
    const _ChromeIOList = ({ listType, ...props }) => {
        const [tabs, setTabs] = React.useState(null);
        React.useEffect(() => {
            if (typeof window[tabsBinding] !== 'function') {
                setTabs([]);
                return;
            }
            const requestId = crypto.randomUUID();
            const _receive = ({ detail }) => {
                if (detail.requestId === requestId) {
                    setTabs(detail.tabs);
                }
            };
            window.addEventListener(tabsBinding, _receive);
            window[tabsBinding](requestId);
            return () => window.removeEventListener(tabsBinding, _receive);
        }, []);

        const isBlank = props.query.trim().length === 0;
        const items = tabs === null ? [] : filterMentionTabs(tabs, props.query).map(_tabItem);
        const sections = [...props.sections];
        if (items.length || tabs === null) {
            const section = {
                id: 'chrome-io-tabs',
                title: 'Chrome IO',
                emptyState: null,
                items,
                isLoading: tabs === null,
            };
            let insertionIndex = sections.length;
            if (isBlank) {
                const agentsIndex = sections.findIndex(({ id }) => id === 'agents');
                if (agentsIndex !== -1) {
                    insertionIndex = agentsIndex;
                } else {
                    const appsIndex = sections.findIndex(({ id }) => id === 'apps');
                    if (appsIndex !== -1) insertionIndex = appsIndex + 1;
                }
            }
            sections.splice(insertionIndex, 0, section);
        }
        return jsx(listType, { ...props, sections });
    };

    /** @description 일반 목록과 하위 메뉴 구분 */
    const _MentionList = ({ listType, ...props }) => {
        const inMenu = React.useContext(menuContext);
        const showTabs = inMenu && props.isActive !== false
            && (props.header == null || props.header.props.selectedKey === 'all');
        return jsx(showTabs ? _ChromeIOList : listType, showTabs ? { ...props, listType } : props);
    };

    /** @description 멘션 목록 및 일반 메뉴 렌더링 연결 */
    const _render = (type, props, key) => {
        if (props?.autocomplete && props.contextSections && props.pluginSections && props.mentionablePlugins
            && props.autocomplete.ui.source == null) {
            return jsx(menuContext.Provider, { value: true, children: jsx(type, props) }, key);
        }
        if (props?.onUpdateSelectedMention && typeof type === 'function') {
            const source = Function.prototype.toString.call(type);
            if (source.includes('composer.atMentionList.noResults') && props.sections && props.onAddContext) {
                return jsx(_MentionList, { ...props, listType: type }, key);
            }
            if (props.source == null && (props.typedSitesMentionRef || (
                source.includes('.source') && source.includes('.onUpdateSelectedMention')
                && source.includes('.onAddContext') && source.includes('.closeOnNoResults')
                && source.includes('.fixedSectionHeaders')
            ))) {
                return jsx(menuContext.Provider, { value: true, children: jsx(type, props) }, key);
            }
        }
        return jsx(type, props, key);
    };
    runtime.jsx = _render;
    window.__codexChromeIOMentions = {
        stop() {
            if (runtime.jsx === _render) runtime.jsx = jsx;
        },
    };
}
