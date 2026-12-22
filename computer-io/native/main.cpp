/** @description Windows 실행기의 줄 단위 JSON 요청 처리 */
#include "computer.hpp"
#include "activity.hpp"
#include <fcntl.h>
#include <io.h>
#include <exception>
#include <cstdlib>
#include <iostream>
#include <memory>
#include <string>
#include <thread>

namespace {
using namespace cio;

class InputLock {
public:
    InputLock() : mutex_(CreateMutexW(nullptr, FALSE, L"Local\\ComputerIO.Input"), CloseHandle) {
        if (!mutex_) throw Failure{L"NATIVE_ERROR", L"Failed to create the input lock."};
        DWORD result = WaitForSingleObject(mutex_.get(), INFINITE);
        if (result != WAIT_OBJECT_0 && result != WAIT_ABANDONED) {
            throw Failure{L"NATIVE_ERROR", L"Failed to acquire the input lock."};
        }
    }
    ~InputLock() { ReleaseMutex(mutex_.get()); }
    InputLock(InputLock const&) = delete;
    InputLock& operator=(InputLock const&) = delete;

private:
    std::unique_ptr<void, decltype(&CloseHandle)> mutex_;
};

Value _dispatch(hstring const& op, Object const& args) {
    if (op == L"list_windows") return listWindows(args.GetNamedBoolean(L"include_taskbar", false));
    if (op == L"list_apps") return listApps();
    if (op == L"launch_app") {
        launchApp(args.GetNamedString(L"app"));
        return JsonValue::CreateNullValue();
    }
    if (op == L"get_window") {
        HWND hwnd = reinterpret_cast<HWND>(static_cast<uintptr_t>(args.GetNamedNumber(L"id")));
        Object window = describeWindow(hwnd);
        if (args.HasKey(L"app") && args.GetNamedString(L"app") != window.GetNamedString(L"app")) {
            throw Failure{L"NOT_FOUND", L"Could not find a window for the specified app."};
        }
        return window;
    }

    bool activation = op == L"activate_window";
    bool element = op == L"set_value" || op == L"perform_secondary_action" ||
        (op == L"click" && (args.HasKey(L"target") || args.HasKey(L"element_index")));
    bool physical = op == L"type_text" || op == L"press_key" || op == L"scroll" ||
        op == L"drag" || (op == L"click" && !element);
    if (activation || element || physical) {
        InputLock lock;
        HWND hwnd = verifyWindow(args.GetNamedObject(L"window"));
        releaseCapture(hwnd);
        HWND destination = hwnd;
        if (op == L"drag" && args.HasKey(L"to_window")) {
            destination = verifyWindow(args.GetNamedObject(L"to_window"));
        }
        if (physical && args.HasKey(L"screenshotId")) {
            verifyScreenshot(hwnd, args.GetNamedString(L"screenshotId"));
        }
        if (op == L"drag" && args.HasKey(L"toScreenshotId")) {
            verifyScreenshot(destination, args.GetNamedString(L"toScreenshotId"));
        }
        auto invalidateInputState = [&] {
            forgetElements(hwnd);
            invalidateScreenshot(hwnd);
            if (destination != hwnd) {
                forgetElements(destination);
                invalidateScreenshot(destination);
            }
        };
        try {
            if (activation) activateWindow(hwnd);
            else if (element) elementInput(hwnd, op, args);
            else physicalInput(hwnd, op, args, destination);
        } catch (Failure const& failure) {
            if (failure.unknown) invalidateInputState();
            throw;
        } catch (...) {
            invalidateInputState();
            throw Failure{L"NATIVE_ERROR", L"An error occurred while processing input.", true};
        }
        invalidateInputState();
        return JsonValue::CreateNullValue();
    }

    HWND hwnd = verifyWindow(args.GetNamedObject(L"window"));
    releaseCapture(hwnd);
    if (op == L"get_window_state") {
        Object state;
        state.Insert(L"window", describeWindow(hwnd));
        state.Insert(L"accessibility", args.GetNamedBoolean(L"include_text")
            ? accessibility(hwnd).as<Value>() : JsonValue::CreateNullValue());
        JsonArray screenshots;
        if (args.GetNamedBoolean(L"include_screenshot")) screenshots.Append(screenshot(hwnd, args));
        state.Insert(L"screenshots", screenshots);
        return state;
    }
    if (op == L"read_pixels") return readPixels(hwnd, args);
    if (op == L"wait_for") return waitFor(hwnd, args);
    if (op == L"wait_for_change") return waitForChange(hwnd, args);
    if (op == L"watch_frame") return watchFrame(hwnd, args);
    throw Failure{L"INVALID_ARGUMENT", L"Unsupported operation."};
}

Object _reply(Object const& request, bool active) {
    hstring op;
    Object reply;
    try {
        op = request.GetNamedString(L"op");
        if (active) showActivity();
        pruneObservations();
        forgetElements(nullptr);
        Value value = _dispatch(op, request.GetNamedObject(L"args"));
        if (!active) releaseCapture();
        reply.Insert(L"ok", JsonValue::CreateBooleanValue(true));
        reply.Insert(L"value", value);
    } catch (Failure const& failure) {
        if (!active || op != L"wait_for_change" || failure.code != L"TIMEOUT") releaseCapture();
        Object error;
        error.Insert(L"code", JsonValue::CreateStringValue(failure.code));
        error.Insert(L"message", JsonValue::CreateStringValue(failure.message));
        error.Insert(L"operation", JsonValue::CreateStringValue(op));
        error.Insert(L"outcome", JsonValue::CreateStringValue(failure.unknown ? L"unknown" : L"none"));
        reply.Insert(L"ok", JsonValue::CreateBooleanValue(false));
        reply.Insert(L"error", error);
    } catch (winrt::hresult_error const& failure) {
        releaseCapture();
        Object error;
        error.Insert(L"code", JsonValue::CreateStringValue(L"NATIVE_ERROR"));
        error.Insert(L"message", JsonValue::CreateStringValue(failure.message()));
        error.Insert(L"operation", JsonValue::CreateStringValue(op));
        error.Insert(L"outcome", JsonValue::CreateStringValue(L"none"));
        reply.Insert(L"ok", JsonValue::CreateBooleanValue(false));
        reply.Insert(L"error", error);
    } catch (std::exception const&) {
        releaseCapture();
        Object error;
        error.Insert(L"code", JsonValue::CreateStringValue(L"NATIVE_ERROR"));
        error.Insert(L"message", JsonValue::CreateStringValue(L"An error occurred while processing the Windows runner."));
        error.Insert(L"operation", JsonValue::CreateStringValue(op));
        error.Insert(L"outcome", JsonValue::CreateStringValue(L"none"));
        reply.Insert(L"ok", JsonValue::CreateBooleanValue(false));
        reply.Insert(L"error", error);
    }
    return reply;
}
}

/** @description Esc 입력 시 실행 중인 Windows 작업까지 즉시 종료. 세션에서 종료 코드로 사용자 중단을 구분한다. */
void cio::cancelActivity() {
    TerminateProcess(GetCurrentProcess(), 27);
}

int main() {
    wchar_t parentText[32]{};
    DWORD parentLength = GetEnvironmentVariableW(L"COMPUTER_IO_PARENT_PID", parentText, 32);
    if (parentLength) {
        if (parentLength >= 32) return 1;
        wchar_t* end = nullptr;
        unsigned long parentPid = std::wcstoul(parentText, &end, 10);
        if (!parentPid || *end) return 1;
        HANDLE parent = OpenProcess(SYNCHRONIZE, FALSE, parentPid);
        if (!parent) return 1;
        std::thread([parent] {
            WaitForSingleObject(parent, INFINITE);
            CloseHandle(parent);
            ExitProcess(1);
        }).detach();
    }
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    std::string line;
    bool active = false;
    while (std::getline(std::cin, line)) {
        Object request = Object::Parse(winrt::to_hstring(line));
        if (request.HasKey(L"activity")) {
            active = request.GetNamedBoolean(L"activity");
            if (!active) {
                releaseCapture();
                hideActivity();
            }
            continue;
        }
        // 큰 화면 응답은 UTF-8로 변환하기 전에 원본 JSON 객체를 해제한다.
        auto serialized = _reply(request, active).Stringify();
        std::cout << winrt::to_string(serialized) << '\n' << std::flush;
    }
    releaseCapture();
}
