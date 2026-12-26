/** @description 최상위 앱 창 열거, 대상 확인과 전면 전환 */
#include "computer.hpp"
#include <dwmapi.h>
#include <exception>
#include <memory>
#include <optional>
#include <UIAutomation.h>

namespace cio {
namespace {
using ProcessHandle = std::unique_ptr<void, decltype(&CloseHandle)>;

hstring _appId(DWORD pid) {
    ProcessHandle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid), CloseHandle);
    if (process) {
        std::wstring path(32768, L'\0');
        DWORD length = static_cast<DWORD>(path.size());
        if (QueryFullProcessImageNameW(process.get(), 0, path.data(), &length)) {
            path.resize(length);
            return hstring(path);
        }
    }
    return hstring(L"pid:" + std::to_wstring(pid));
}

DWORD _windowPid(HWND hwnd) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    return pid;
}

wchar_t const* _taskbarKindFromClass(wchar_t const* className) {
    if (wcscmp(className, L"Shell_TrayWnd") == 0) return L"primary";
    if (wcscmp(className, L"Shell_SecondaryTrayWnd") == 0) return L"secondary";
    if (wcscmp(className, L"TopLevelWindowForOverflowXamlIsland") == 0 ||
        wcscmp(className, L"NotifyIconOverflowWindow") == 0) return L"overflow";
    return nullptr;
}

bool _usableWindow(HWND hwnd, bool includeTaskbar) {
    if (!IsWindowVisible(hwnd) || hwnd == GetShellWindow()) return false;
    DWORD cloaked = 0;
    if (SUCCEEDED(DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, &cloaked, sizeof(cloaked))) && cloaked) return false;

    wchar_t className[256]{};
    GetClassNameW(hwnd, className, static_cast<int>(std::size(className)));
    if (wcscmp(className, L"Progman") == 0 || wcscmp(className, L"WorkerW") == 0) return false;
    if (_taskbarKindFromClass(className)) return includeTaskbar && _windowPid(hwnd) != 0;

    auto style = static_cast<DWORD_PTR>(GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
    if ((style & WS_EX_TOOLWINDOW) && !(style & WS_EX_APPWINDOW) && !GetWindow(hwnd, GW_OWNER)) return false;
    return _windowPid(hwnd) != 0;
}
}

wchar_t const* taskbarKind(HWND hwnd) {
    wchar_t className[256]{};
    GetClassNameW(hwnd, className, static_cast<int>(std::size(className)));
    return _taskbarKindFromClass(className);
}

Object describeWindow(HWND hwnd) {
    DWORD pid = _windowPid(hwnd);
    if (!IsWindow(hwnd) || !pid) throw Failure{L"NO_WINDOW", L"Could not find the window."};

    int length = GetWindowTextLengthW(hwnd);
    std::wstring title(static_cast<size_t>(length) + 1, L'\0');
    int copied = GetWindowTextW(hwnd, title.data(), static_cast<int>(title.size()));
    title.resize(static_cast<size_t>(copied));

    Object result;
    result.Insert(L"id", JsonValue::CreateNumberValue(static_cast<double>(reinterpret_cast<uintptr_t>(hwnd))));
    result.Insert(L"pid", JsonValue::CreateNumberValue(pid));
    result.Insert(L"app", JsonValue::CreateStringValue(_appId(pid)));
    result.Insert(L"title", JsonValue::CreateStringValue(hstring(title)));
    if (auto kind = taskbarKind(hwnd)) result.Insert(L"taskbar", JsonValue::CreateStringValue(kind));
    return result;
}

HWND verifyWindow(Object const& ref) {
    HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(ref.GetNamedNumber(L"id")));
    if (!IsWindow(hwnd)) throw Failure{L"NO_WINDOW", L"Could not find the window."};
    DWORD pid = _windowPid(hwnd);
    if (!pid || pid != static_cast<DWORD>(ref.GetNamedNumber(L"pid")) ||
        _appId(pid) != ref.GetNamedString(L"app")) {
        throw Failure{L"STALE", L"The window's process or app has changed."};
    }
    return hwnd;
}

RECT windowBounds(HWND hwnd) {
    RECT bounds{};
    if (FAILED(DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &bounds, sizeof(bounds)))) {
        throw Failure{L"NOT_READY", L"Could not determine the window's visible area."};
    }
    if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) {
        throw Failure{L"NOT_READY", L"The window's visible area is empty."};
    }
    return bounds;
}

JsonArray listWindows(bool includeTaskbar) {
    JsonArray windows;
    struct Enumeration {
        JsonArray& windows;
        bool includeTaskbar;
        std::exception_ptr error;
    } enumeration{windows, includeTaskbar, {}};
    BOOL completed = EnumWindows([](HWND hwnd, LPARAM param) -> BOOL {
        auto& state = *reinterpret_cast<Enumeration*>(param);
        try {
            if (_usableWindow(hwnd, state.includeTaskbar)) state.windows.Append(describeWindow(hwnd));
        } catch (Failure const& failure) {
            if (failure.code != L"NO_WINDOW") {
                state.error = std::current_exception();
                return FALSE;
            }
        } catch (...) {
            state.error = std::current_exception();
            return FALSE;
        }
        return TRUE;
    }, reinterpret_cast<LPARAM>(&enumeration));
    if (enumeration.error) std::rethrow_exception(enumeration.error);
    if (!completed) throw Failure{L"NATIVE_ERROR", L"Could not retrieve the window list."};
    return windows;
}

void activateWindow(HWND hwnd) {
    HWND foregroundBefore = GetForegroundWindow();
    bool restored = IsIconic(hwnd) != FALSE;
    if (restored) ShowWindow(hwnd, SW_RESTORE);
    std::optional<BOOL> setForegroundWindow1Result;
    std::optional<HRESULT> uiAutomationFocusResult;
    std::optional<BOOL> attachThreadInputResult;
    std::optional<BOOL> setForegroundWindow2Result;
    DWORD attachThreadInputError = 0;
    if (GetForegroundWindow() != hwnd) {
        setForegroundWindow1Result = SetForegroundWindow(hwnd);
    }
    if (setForegroundWindow1Result && *setForegroundWindow1Result == FALSE &&
        GetForegroundWindow() != hwnd) {
        uiAutomationFocusResult = focusWindowRoot(hwnd);
        if (uiAutomationFocusResult && SUCCEEDED(*uiAutomationFocusResult) &&
            GetForegroundWindow() != hwnd) {
            // UI Automation 성공 후에도 실제 전면 전환 반영이 잠시 늦을 수 있다.
            ULONGLONG focusWaitStarted = GetTickCount64();
            while (GetTickCount64() - focusWaitStarted < 250) {
                if (GetForegroundWindow() == hwnd) break;
                Sleep(10);
            }
        }
    }
    HWND foreground = GetForegroundWindow();
    bool firstSetForegroundAccepted = setForegroundWindow1Result && *setForegroundWindow1Result != FALSE;
    if (!firstSetForegroundAccepted && foreground != hwnd) {
        DWORD executorThread = GetCurrentThreadId();
        DWORD foregroundThread = foreground ? GetWindowThreadProcessId(foreground, nullptr) : 0;
        if (foregroundThread && foregroundThread != executorThread) {
            attachThreadInputResult = AttachThreadInput(executorThread, foregroundThread, TRUE);
            if (*attachThreadInputResult == FALSE) attachThreadInputError = GetLastError();
            if (*attachThreadInputResult != FALSE) {
                setForegroundWindow2Result = SetForegroundWindow(hwnd);
                AttachThreadInput(executorThread, foregroundThread, FALSE);
            }
        }
    }
    bool accepted = firstSetForegroundAccepted ||
        (setForegroundWindow2Result && *setForegroundWindow2Result != FALSE);
    if (accepted) {
        // 다른 프로세스의 창이 전면 전환 알림을 처리한 뒤 실제 포커스를 확인한다.
        DWORD_PTR result = 0;
        SendMessageTimeoutW(hwnd, WM_NULL, 0, 0, 0, 5000, &result);
    }
    HWND foregroundAfter = GetForegroundWindow();
    if (foregroundAfter != hwnd) {
        std::wstring message = L"Failed to bring the window to the foreground.";
        auto resultText = [](auto result) {
            return result ? std::to_wstring(static_cast<LONG>(*result)) : std::wstring(L"skipped");
        };
        message += L" target=" + std::to_wstring(reinterpret_cast<uintptr_t>(hwnd)) +
            L" foregroundBefore=" + std::to_wstring(reinterpret_cast<uintptr_t>(foregroundBefore)) +
            L" foregroundAfter=" + std::to_wstring(reinterpret_cast<uintptr_t>(foregroundAfter)) +
            L" SetForegroundWindow1=" + resultText(setForegroundWindow1Result) +
            L" UIAutomationFocus=" + resultText(uiAutomationFocusResult) +
            L" AttachThreadInput=" + resultText(attachThreadInputResult);
        if (attachThreadInputResult && *attachThreadInputResult == FALSE) {
            message += L" AttachThreadInputError=" + std::to_wstring(attachThreadInputError);
        }
        message += L" SetForegroundWindow2=" + resultText(setForegroundWindow2Result);
        bool uiAutomationFocusMayHaveChanged = uiAutomationFocusResult &&
            (SUCCEEDED(*uiAutomationFocusResult) ||
                *uiAutomationFocusResult == static_cast<HRESULT>(UIA_E_TIMEOUT));
        throw Failure{L"BLOCKED", hstring(message), accepted || restored || uiAutomationFocusMayHaveChanged};
    }
}
}
