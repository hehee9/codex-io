/** @description 한 대화의 Windows 실행기에서 공유하는 창, 조작, 캡처 경계 */
#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Data.Json.h>
#include <cstdint>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace cio {
using winrt::hstring;
using namespace winrt::Windows::Data::Json;
using Object = JsonObject;
using Value = IJsonValue;
using Operation = std::wstring_view;

struct Failure {
    hstring code;
    hstring message;
    bool unknown = false;
};

// op와 args의 형식 및 기본값은 JS에서 검증한다. Windows 상태에 따른 판단은 실행기에서 한다.
Object describeWindow(HWND hwnd);
wchar_t const* taskbarKind(HWND hwnd);
HWND verifyWindow(Object const& ref);
RECT windowBounds(HWND hwnd);
JsonArray listWindows(bool includeTaskbar = false);
void activateWindow(HWND hwnd);
HRESULT focusWindowRoot(HWND hwnd);
JsonArray listApps();
void launchApp(hstring const& app);

Object accessibility(HWND hwnd);
Value waitFor(HWND hwnd, Object const& args);
void elementInput(HWND hwnd, Operation op, Object const& args);
void forgetElements(HWND hwnd);
void physicalInput(HWND hwnd, Operation op, Object const& args, HWND destination);

// 픽셀은 위에서 아래 순서로, 행 사이 패딩 없이 BGRA 4바이트씩 저장한다.
struct Frame {
    int width;
    int height;
    std::vector<uint8_t> pixels;
};

// 그래픽 장치가 반환한 행 사이의 패딩은 픽셀 변화에 포함되지 않는다.
struct PixelRows {
    uint8_t const* pixels;
    size_t pitch;
};

class Baseline {
public:
    explicit Baseline(Frame&& frame);
    PixelRows view(std::unique_ptr<uint8_t[]>& decoded) const;
    int width;
    int height;

private:
    std::vector<uint8_t> storage;
};

bool changedBounds(PixelRows before, PixelRows after, RECT region, RECT& changed);
hstring pngUrl(Frame const& frame, RECT crop);
Object screenshot(HWND hwnd, Object const& args);
JsonArray readPixels(HWND hwnd, Object const& args);
Object waitForChange(HWND hwnd, Object const& args);
Value watchFrame(HWND hwnd, Object const& args);
void releaseCapture(HWND keep = nullptr);
void verifyScreenshot(HWND hwnd, hstring const& id);
void invalidateScreenshot(HWND hwnd);
void pruneObservations();
}
