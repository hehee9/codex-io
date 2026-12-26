/** @description 창 범위의 UI Automation 관찰, 상태 대기 및 요소 조작 */
#include "computer.hpp"
#include <UIAutomation.h>
#include <algorithm>
#include <chrono>
#include <random>
#include <unordered_map>

namespace cio {
namespace {
using winrt::com_ptr;
using Element = com_ptr<IUIAutomationElement>;
using References = std::unordered_map<uint64_t, Element>;
using namespace std::chrono;

constexpr unsigned maxElements = 2000;
constexpr unsigned maxDepth = 64;
std::unordered_map<HWND, References> observations;

uint64_t _nextIndex() {
    static std::random_device random;
    static auto index = std::uniform_int_distribution<uint64_t>(1, (1ULL << 48) - 1)(random);
    return index++;
}

void _checkWaitDeadline(steady_clock::time_point const* deadline) {
    if (deadline && steady_clock::now() >= *deadline) {
        throw Failure{L"TIMEOUT", L"The element state did not change in time."};
    }
}

struct Bstr {
    BSTR data = nullptr;
    ~Bstr() { SysFreeString(data); }
    hstring text() const { return hstring(data, SysStringLen(data)); }
};

/** @description 입력을 전달한 뒤 결과가 불확실한 실패와 실행 전 거절 구분 */
void _check(HRESULT hr, bool sent = false) {
    if (SUCCEEDED(hr)) return;
    switch (static_cast<ULONG>(hr)) {
    case UIA_E_ELEMENTNOTAVAILABLE:
        throw Failure{L"STALE", L"The element disappeared or was replaced.", sent};
    case UIA_E_ELEMENTNOTENABLED:
        throw Failure{L"NOT_READY", L"The element is not currently available."};
    case UIA_E_INVALIDOPERATION:
    case UIA_E_NOTSUPPORTED:
        throw Failure{L"UNSUPPORTED", L"This element does not support the requested action."};
    case static_cast<ULONG>(E_ACCESSDENIED):
        throw Failure{L"BLOCKED", L"You do not have permission to access this element."};
    case UIA_E_TIMEOUT:
        throw Failure{L"TIMEOUT", L"The element did not respond before the timeout.", sent};
    default:
        throw Failure{L"NATIVE_ERROR", hstring(L"UI Automation error: " + std::to_wstring(hr)), sent};
    }
}

template<typename T>
com_ptr<T> _pattern(Element const& element, PATTERNID id) {
    com_ptr<T> pattern;
    HRESULT hr = element->GetCurrentPatternAs(id, IID_PPV_ARGS(pattern.put()));
    if (hr == E_NOINTERFACE || hr == static_cast<HRESULT>(UIA_E_NOTSUPPORTED)) return nullptr;
    _check(hr);
    return pattern;
}

bool _cachedFlag(Element const& element, PROPERTYID id) {
    VARIANT value{};
    _check(element->GetCachedPropertyValue(id, &value));
    bool set = value.vt == VT_BOOL && value.boolVal == VARIANT_TRUE;
    VariantClear(&value);
    return set;
}

hstring _role(CONTROLTYPEID type) {
    static constexpr wchar_t const* names[]{
        L"button", L"calendar", L"checkbox", L"combobox", L"edit", L"hyperlink", L"image",
        L"listitem", L"list", L"menu", L"menubar", L"menuitem", L"progressbar", L"radiobutton",
        L"scrollbar", L"slider", L"spinner", L"statusbar", L"tab", L"tabitem", L"text",
        L"toolbar", L"tooltip", L"tree", L"treeitem", L"custom", L"group", L"thumb", L"datagrid",
        L"dataitem", L"document", L"splitbutton", L"window", L"pane", L"header", L"headeritem",
        L"table", L"titlebar", L"separator", L"semanticzoom", L"appbar"
    };
    static_assert(std::size(names) == UIA_AppBarControlTypeId - UIA_ButtonControlTypeId + 1);
    if (type < UIA_ButtonControlTypeId || type > UIA_AppBarControlTypeId) return L"custom";
    return names[type - UIA_ButtonControlTypeId];
}

struct Node {
    Element element;
    unsigned depth;
    hstring name, role, automationId;
    BOOL enabled, focused, password, offscreen;
    RECT rect;
    HWND native;

    Node(Element const& ref, unsigned level, bool protectedParent = false) : element(ref), depth(level) {
        Bstr label, id;
        CONTROLTYPEID type;
        UIA_HWND handle;
        _check(ref->get_CachedName(&label.data));
        _check(ref->get_CachedAutomationId(&id.data));
        _check(ref->get_CachedControlType(&type));
        _check(ref->get_CachedNativeWindowHandle(&handle));
        _check(ref->get_CachedIsEnabled(&enabled));
        _check(ref->get_CachedHasKeyboardFocus(&focused));
        _check(ref->get_CachedIsPassword(&password));
        _check(ref->get_CachedIsOffscreen(&offscreen));
        _check(ref->get_CachedBoundingRectangle(&rect));
        name = label.text();
        automationId = id.text();
        role = _role(type);
        native = static_cast<HWND>(handle);
        if (protectedParent) password = TRUE;
    }

    Object info(uint64_t index, RECT const& window) const {
        Object bounds;
        bounds.Insert(L"x", JsonValue::CreateNumberValue(rect.left - window.left));
        bounds.Insert(L"y", JsonValue::CreateNumberValue(rect.top - window.top));
        bounds.Insert(L"width", JsonValue::CreateNumberValue(rect.right - rect.left));
        bounds.Insert(L"height", JsonValue::CreateNumberValue(rect.bottom - rect.top));
        Object result;
        result.Insert(L"index", JsonValue::CreateNumberValue(static_cast<double>(index)));
        result.Insert(L"role", JsonValue::CreateStringValue(role));
        result.Insert(L"name", JsonValue::CreateStringValue(name));
        result.Insert(L"automationId", JsonValue::CreateStringValue(automationId));
        result.Insert(L"enabled", JsonValue::CreateBooleanValue(enabled != FALSE));
        result.Insert(L"focused", JsonValue::CreateBooleanValue(focused != FALSE));
        result.Insert(L"password", JsonValue::CreateBooleanValue(password != FALSE));
        result.Insert(L"bounds", bounds);
        if (!password && _cachedFlag(element, UIA_IsValuePatternAvailablePropertyId)) {
            if (auto value = _pattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId)) {
                Bstr text;
                _check(value->get_CurrentValue(&text.data));
                result.Insert(L"value", JsonValue::CreateStringValue(text.text()));
            }
        }
        return result;
    }
};

struct Selector {
    hstring name, role, automationId;

    explicit Selector(Object const& target)
        : name(target.GetNamedString(L"name", L"")), role(target.GetNamedString(L"role", L"")),
          automationId(target.GetNamedString(L"automationId", L"")) {}

    bool matches(Node const& node, RECT const& window) const {
        RECT overlap;
        return !node.offscreen && IntersectRect(&overlap, &node.rect, &window) &&
            (name.empty() || node.name == name) && (role.empty() || node.role == role) &&
            (automationId.empty() || node.automationId == automationId);
    }
};

struct Scan {
    RECT window;
    std::vector<Node> nodes;
    unsigned visited = 0;
    bool truncated = false;
};

struct View {
    HWND hwnd;
    com_ptr<IUIAutomation> api;
    com_ptr<IUIAutomationTreeWalker> walker;
    com_ptr<IUIAutomationCacheRequest> cache;

    explicit View(HWND window) : hwnd(window) {
        _check(CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(api.put())));
        _check(api->get_ControlViewWalker(walker.put()));
        _check(api->CreateCacheRequest(cache.put()));
        // 암호 여부를 확인하기 전에 값이나 선택 텍스트를 일괄 조회하지 않는다.
        for (auto id : { UIA_NamePropertyId, UIA_AutomationIdPropertyId, UIA_ControlTypePropertyId,
                UIA_NativeWindowHandlePropertyId, UIA_IsEnabledPropertyId, UIA_HasKeyboardFocusPropertyId,
                UIA_IsPasswordPropertyId, UIA_IsOffscreenPropertyId, UIA_BoundingRectanglePropertyId,
                UIA_IsValuePatternAvailablePropertyId, UIA_IsTextPatternAvailablePropertyId,
                UIA_SelectionItemIsSelectedPropertyId }) {
            _check(cache->AddProperty(id));
        }
    }

    /** @description 창별 컨트롤 뷰의 깊이 우선 탐색. 부재 확인 시 첫 일치에서 중단 */
    Scan scan(Selector const* target = nullptr, bool gone = false,
              steady_clock::time_point const* deadline = nullptr) const {
        Scan result{windowBounds(hwnd)};
        Element root;
        _checkWaitDeadline(deadline);
        _check(api->ElementFromHandleBuildCache(hwnd, cache.get(), root.put()));
        auto visit = [&](auto& self, Element const& element, unsigned depth, bool protectedParent) -> bool {
            _checkWaitDeadline(deadline);
            Node node(element, depth, protectedParent);
            _checkWaitDeadline(deadline);
            if (node.native && GetAncestor(node.native, GA_ROOT) != hwnd) {
                if (depth == 0 || !IsWindow(node.native)) {
                    throw Failure{L"STALE", L"The element's window has changed."};
                }
                return true;
            }
            if (result.visited == maxElements || depth > maxDepth) {
                result.truncated = true;
                return result.visited < maxElements;
            }
            ++result.visited;
            bool password = node.password != FALSE;
            if (!target || target->matches(node, result.window)) {
                if (target && !result.nodes.empty()) {
                    throw Failure{L"AMBIGUOUS", L"More than one element matches the specified criteria."};
                }
                result.nodes.push_back(std::move(node));
                if (gone) return false;
            }
            Element child;
            _checkWaitDeadline(deadline);
            _check(walker->GetFirstChildElementBuildCache(element.get(), cache.get(), child.put()));
            while (child) {
                if (!self(self, child, depth + 1, password)) return false;
                if (depth == maxDepth && result.truncated) break;
                Element next;
                _checkWaitDeadline(deadline);
                _check(walker->GetNextSiblingElementBuildCache(child.get(), cache.get(), next.put()));
                child = std::move(next);
            }
            return true;
        };
        visit(visit, root, 0, false);
        if (target && result.truncated && !(gone && !result.nodes.empty())) {
            throw Failure{L"NOT_READY", L"The element search limit was reached before the result could be confirmed."};
        }
        return result;
    }

    /** @description 저장한 참조의 현재 정체성과 가장 가까운 네이티브 창 재확인 */
    Node current(Element const& previous) const {
        Element updated;
        _check(previous->BuildUpdatedCache(cache.get(), updated.put()));
        BOOL same;
        _check(api->CompareElements(previous.get(), updated.get(), &same));
        if (!same) throw Failure{L"STALE", L"The specified element was replaced."};
        Node node(updated, 0);
        HWND owner = node.native;
        Element ancestor = updated;
        for (unsigned depth = 0; !owner && depth < maxDepth; ++depth) {
            Element parent;
            _check(walker->GetParentElement(ancestor.get(), parent.put()));
            if (!parent) break;
            UIA_HWND handle;
            _check(parent->get_CurrentNativeWindowHandle(&handle));
            owner = static_cast<HWND>(handle);
            ancestor = std::move(parent);
        }
        if (!owner || GetAncestor(owner, GA_ROOT) != hwnd) {
            throw Failure{L"STALE", L"Could not revalidate the element in the specified window."};
        }
        return node;
    }
};

void _appendRange(std::wstring& output, IUIAutomationTextRange* range) {
    Bstr text;
    _check(range->GetText(-1, &text.data));
    if (!SysStringLen(text.data)) return;
    if (!output.empty()) output += L'\n';
    output.append(text.data, SysStringLen(text.data));
}

void _readText(Node const& node, std::wstring& document, std::wstring& selection) {
    if (node.password || !_cachedFlag(node.element, UIA_IsTextPatternAvailablePropertyId)) return;
    auto pattern = _pattern<IUIAutomationTextPattern>(node.element, UIA_TextPatternId);
    if (!pattern) return;
    if (node.role == L"document") {
        com_ptr<IUIAutomationTextRange> range;
        _check(pattern->get_DocumentRange(range.put()));
        _appendRange(document, range.get());
    }
    SupportedTextSelection supported;
    _check(pattern->get_SupportedTextSelection(&supported));
    if (supported == SupportedTextSelection_None) return;
    com_ptr<IUIAutomationTextRangeArray> ranges;
    _check(pattern->GetSelection(ranges.put()));
    if (!ranges) return;
    int count;
    _check(ranges->get_Length(&count));
    for (int i = 0; i < count; ++i) {
        com_ptr<IUIAutomationTextRange> range;
        _check(ranges->GetElement(i, range.put()));
        _appendRange(selection, range.get());
    }
}

/** @description UIA 콜백에서는 대기 중인 스레드에 변경 사실만 전달 */
struct ChangeSignal : winrt::implements<ChangeSignal, IUIAutomationPropertyChangedEventHandler,
        IUIAutomationStructureChangedEventHandler> {
    winrt::handle event{winrt::check_pointer(CreateEventW(nullptr, FALSE, FALSE, nullptr))};

    HRESULT STDMETHODCALLTYPE HandlePropertyChangedEvent(IUIAutomationElement*, PROPERTYID, VARIANT) noexcept override {
        SetEvent(event.get());
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE HandleStructureChangedEvent(IUIAutomationElement*, StructureChangeType, SAFEARRAY*) noexcept override {
        SetEvent(event.get());
        return S_OK;
    }
};

struct Subscription {
    View const& view;
    Element root;
    com_ptr<ChangeSignal> signal;
    bool properties = false;
    bool structure = false;

    void start() {
        signal = winrt::make_self<ChangeSignal>();
        _check(view.api->ElementFromHandle(view.hwnd, root.put()));
        PROPERTYID ids[]{ UIA_NamePropertyId, UIA_AutomationIdPropertyId, UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId, UIA_IsOffscreenPropertyId, UIA_BoundingRectanglePropertyId };
        _check(view.api->AddPropertyChangedEventHandlerNativeArray(root.get(), TreeScope_Subtree,
            nullptr, signal.get(), ids, static_cast<int>(std::size(ids))));
        properties = true;
        _check(view.api->AddStructureChangedEventHandler(root.get(), TreeScope_Subtree, nullptr, signal.get()));
        structure = true;
    }

    ~Subscription() {
        if (structure) view.api->RemoveStructureChangedEventHandler(root.get(), signal.get());
        if (properties) view.api->RemovePropertyChangedEventHandler(root.get(), signal.get());
    }
};
}

HRESULT focusWindowRoot(HWND hwnd) {
    com_ptr<IUIAutomation> api;
    HRESULT hr = CoCreateInstance(__uuidof(CUIAutomation8), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(api.put()));
    if (FAILED(hr)) return hr;

    Element root;
    hr = api->ElementFromHandle(hwnd, root.put());
    if (FAILED(hr)) return hr;
    return root->SetFocus();
}

void forgetElements(HWND hwnd) {
    if (hwnd) {
        observations.erase(hwnd);
        return;
    }
    std::erase_if(observations, [](auto const& entry) {
        return !IsWindow(entry.first);
    });
}

Object accessibility(HWND hwnd) {
    forgetElements(hwnd);
    auto scan = View(hwnd).scan();
    Object result;
    JsonArray elements, selected;
    References references;
    std::wstring tree, document, selection;
    for (auto const& node : scan.nodes) {
        uint64_t index = _nextIndex();
        elements.Append(node.info(index, scan.window));
        references.emplace(index, node.element);
        if (!tree.empty()) tree += L'\n';
        tree.append(node.depth * 2, L' ');
        tree += L"[" + std::to_wstring(index) + L"] ";
        tree += node.role;
        if (!node.name.empty()) {
            tree += L' ';
            tree += JsonValue::CreateStringValue(node.name).Stringify();
        }
        if (!node.automationId.empty()) {
            tree += L" id=";
            tree += JsonValue::CreateStringValue(node.automationId).Stringify();
        }
        if (!node.enabled) tree += L" disabled";
        if (node.password) tree += L" password";
        if (node.focused) {
            tree += L" focused";
            result.Insert(L"focused_element", JsonValue::CreateStringValue(node.name));
        }
        if (!node.password && _cachedFlag(node.element, UIA_SelectionItemIsSelectedPropertyId)) {
            selected.Append(JsonValue::CreateStringValue(node.name));
        }
        _readText(node, document, selection);
    }
    result.Insert(L"tree", JsonValue::CreateStringValue(hstring(tree)));
    result.Insert(L"elements", elements);
    result.Insert(L"truncated", JsonValue::CreateBooleanValue(scan.truncated));
    if (selected.Size()) result.Insert(L"selected_elements", selected);
    if (!document.empty()) result.Insert(L"document_text", JsonValue::CreateStringValue(hstring(document)));
    if (!selection.empty()) result.Insert(L"selected_text", JsonValue::CreateStringValue(hstring(selection)));
    observations.emplace(hwnd, std::move(references));
    return result;
}

Value waitFor(HWND hwnd, Object const& args) {
    forgetElements(hwnd);
    auto limit = milliseconds(static_cast<int>(args.GetNamedNumber(L"timeout_ms")));
    auto deadline = steady_clock::now() + limit;
    auto const* deadlineToEnforce = limit.count() ? &deadline : nullptr;
    Selector target(args.GetNamedObject(L"target"));
    auto state = args.GetNamedString(L"state");
    bool gone = state == L"gone";
    View view(hwnd);
    Subscription events{view};
    if (limit.count()) events.start();
    for (;;) {
        _checkWaitDeadline(deadlineToEnforce);
        verifyWindow(args.GetNamedObject(L"window"));
        try {
            auto scan = view.scan(&target, gone, deadlineToEnforce);
            _checkWaitDeadline(deadlineToEnforce);
            if (gone && scan.nodes.empty()) return JsonValue::CreateNullValue();
            if (!gone && !scan.nodes.empty()) {
                auto const& node = scan.nodes.front();
                if (state == L"visible" || node.enabled) {
                    auto index = _nextIndex();
                    auto info = node.info(index, scan.window);
                    _checkWaitDeadline(deadlineToEnforce);
                    observations[hwnd].emplace(index, node.element);
                    return info;
                }
            }
        } catch (Failure const& failure) {
            // 트리가 바뀌어 탐색 중 요소가 사라진 경우는 부재로 판정하지 않는다.
            if (failure.code != L"STALE") throw;
        }
        auto remaining = ceil<milliseconds>(deadline - steady_clock::now());
        if (remaining.count() <= 0) throw Failure{L"TIMEOUT", L"The element state did not change in time."};
        auto interval = static_cast<DWORD>(std::min(remaining, 100ms).count());
        if (WaitForSingleObject(events.signal->event.get(), interval) == WAIT_FAILED) winrt::throw_last_error();
    }
}

void elementInput(HWND hwnd, Operation op, Object const& args) {
    View view(hwnd);
    Element ref;
    if (args.HasKey(L"element_index")) {
        auto index = static_cast<uint64_t>(args.GetNamedNumber(L"element_index"));
        auto window = observations.find(hwnd);
        if (window == observations.end() || !window->second.contains(index)) {
            throw Failure{L"STALE", L"The element index is not valid for this window."};
        }
        ref = window->second.at(index);
    } else {
        Selector target(args.GetNamedObject(L"target"));
        auto scan = view.scan(&target);
        if (scan.nodes.empty()) throw Failure{L"NOT_FOUND", L"No element matches the specified criteria."};
        ref = scan.nodes.front().element;
    }
    auto current = view.current(ref);
    if (args.HasKey(L"target") && !Selector(args.GetNamedObject(L"target")).matches(current, windowBounds(hwnd))) {
        throw Failure{L"STALE", L"The element state changed before input."};
    }
    if (!current.enabled) throw Failure{L"NOT_READY", L"The element is not currently available."};
    verifyWindow(args.GetNamedObject(L"window"));
    auto const& element = current.element;
    auto action = args.GetNamedString(L"action", L"");
    if (op == L"set_value") {
        if (auto pattern = _pattern<IUIAutomationValuePattern>(element, UIA_ValuePatternId)) {
            BOOL readOnly;
            _check(pattern->get_CurrentIsReadOnly(&readOnly));
            if (readOnly) throw Failure{L"UNSUPPORTED", L"The element is read-only."};
            auto value = args.GetNamedString(L"value");
            Bstr text{SysAllocStringLen(value.c_str(), value.size())};
            winrt::check_pointer(text.data);
            return _check(pattern->SetValue(text.data), true);
        }
    } else if (action == L"Focus") {
        return _check(element->SetFocus(), true);
    } else if (action == L"Expand" || action == L"Collapse") {
        if (auto pattern = _pattern<IUIAutomationExpandCollapsePattern>(element, UIA_ExpandCollapsePatternId)) {
            return _check(action == L"Expand" ? pattern->Expand() : pattern->Collapse(), true);
        }
    } else if (action == L"ScrollIntoView") {
        if (auto pattern = _pattern<IUIAutomationScrollItemPattern>(element, UIA_ScrollItemPatternId)) {
            return _check(pattern->ScrollIntoView(), true);
        }
    } else {
        if (op == L"click") {
            if (auto pattern = _pattern<IUIAutomationInvokePattern>(element, UIA_InvokePatternId)) {
                return _check(pattern->Invoke(), true);
            }
        }
        if (op == L"click" || action == L"Toggle") {
            if (auto pattern = _pattern<IUIAutomationTogglePattern>(element, UIA_TogglePatternId)) {
                return _check(pattern->Toggle(), true);
            }
        }
        if (op == L"click" || action == L"Select") {
            if (auto pattern = _pattern<IUIAutomationSelectionItemPattern>(element, UIA_SelectionItemPatternId)) {
                return _check(pattern->Select(), true);
            }
        }
    }
    throw Failure{L"UNSUPPORTED", L"This element does not support the requested action."};
}
}
