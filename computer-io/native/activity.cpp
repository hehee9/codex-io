/** @description 모니터별 제어 표시, 포인터 강조 및 물리 Esc 취소 */
#include "activity.hpp"
#include "computer.hpp"
#include <gdiplus.h>
#include <future>
#include <thread>

#pragma comment(lib, "gdiplus.lib")

namespace cio {
namespace {
using namespace Gdiplus;

constexpr SIZE noticeSize{298, 46};
constexpr SIZE haloSize{44, 44};
std::jthread activityThread;

void _roundedBox(Graphics& g, RectF box, float radius, Color fill, Color stroke) {
    float d = 2 * radius;
    GraphicsPath path;
    path.AddArc(box.X, box.Y, d, d, 180.f, 90.f);
    path.AddArc(box.GetRight() - d, box.Y, d, d, 270.f, 90.f);
    path.AddArc(box.GetRight() - d, box.GetBottom() - d, d, d, 0.f, 90.f);
    path.AddArc(box.X, box.GetBottom() - d, d, d, 90.f, 90.f);
    path.CloseFigure();
    SolidBrush background(fill);
    Pen outline(stroke);
    g.FillPath(&background, &path);
    g.DrawPath(&outline, &path);
}

void _drawNotice(Graphics& g) {
    _roundedBox(g, {0.5f, 0.5f, 297, 45}, 13, Color(252, 13, 48, 46), Color(85, 204, 182));
    Color foreground(245, 255, 253);
    SolidBrush white(foreground);
    SolidBrush mint(Color(120, 242, 212));
    SolidBrush secondary(Color(212, 235, 230));

    // 플러그인 아이콘의 창과 포인터
    Pen frame(foreground, 2.f);
    PointF window[]{{34, 22}, {34, 14}, {15, 14}, {15, 29}, {22, 29}};
    g.DrawLines(&frame, window, 5);
    g.DrawLine(&frame, 15, 18, 34, 18);
    PointF pointer[]{{22, 21}, {36, 25.5f}, {31, 27.5f}, {36, 32}, {33, 35}, {28.5f, 30}, {26.5f, 35}};
    g.FillPolygon(&mint, pointer, 7);

    StringFormat center;
    center.SetAlignment(StringAlignmentCenter);
    center.SetLineAlignment(StringAlignmentCenter);
    center.SetFormatFlags(StringFormatFlagsNoWrap);
    g.SetTextRenderingHint(TextRenderingHintAntiAliasGridFit);
    Font product(L"Segoe UI Semibold", 15.f, FontStyleRegular, UnitPixel);
    Font state(L"Segoe UI", 14.f, FontStyleBold, UnitPixel);
    Font key(L"Segoe UI Semibold", 12.f, FontStyleRegular, UnitPixel);
    Font stop(L"Segoe UI", 13.f, FontStyleRegular, UnitPixel);
    g.DrawString(L"Computer IO", -1, &product, RectF(42, 0, 96, 46), &center, &white);
    g.DrawString(L"Active", -1, &state, RectF(137, 0, 54, 46), &center, &mint);
    Pen divider(Color(75, 198, 229, 222));
    g.DrawLine(&divider, 203.f, 13.f, 203.f, 33.f);
    _roundedBox(g, {217.5f, 12.5f, 33, 21}, 4, Color(30, 218, 244, 240), Color(141, 180, 174));
    g.DrawString(L"Esc", -1, &key, RectF(217, 0, 34, 46), &center, &white);
    g.DrawString(L"Stop", -1, &stop, RectF(254, 0, 33, 46), &center, &secondary);
}

void _drawHalo(Graphics& g) {
    Pen contrast(Color(210, 5, 71, 63), 4.5f);
    Pen mint(Color(112, 244, 213), 2.5f);
    g.DrawEllipse(&contrast, 3, 3, 38, 38);
    g.DrawEllipse(&mint, 3, 3, 38, 38);
}

bool _paint(HWND hwnd, UINT dpi, SIZE size, void (*draw)(Graphics&)) {
    size.cx = MulDiv(size.cx, dpi, 96);
    size.cy = MulDiv(size.cy, dpi, 96);
    BITMAPINFO info{};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = size.cx;
    info.bmiHeader.biHeight = -size.cy;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    void* pixels = nullptr;
    HBITMAP bitmap = CreateDIBSection(nullptr, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!bitmap) return false;
    {
        Bitmap surface(size.cx, size.cy, 4 * size.cx, PixelFormat32bppPARGB, static_cast<BYTE*>(pixels));
        Graphics g(&surface);
        g.Clear(Color(0, 0, 0, 0));
        g.SetSmoothingMode(SmoothingModeAntiAlias);
        g.ScaleTransform(dpi / 96.f, dpi / 96.f);
        draw(g);
    }
    HDC dc = CreateCompatibleDC(nullptr);
    HGDIOBJ previous = SelectObject(dc, bitmap);
    POINT origin{};
    BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
    BOOL painted = UpdateLayeredWindow(hwnd, nullptr, nullptr, &size, dc, &origin, 0, &blend, ULW_ALPHA);
    SelectObject(dc, previous);
    DeleteDC(dc);
    DeleteObject(bitmap);
    return painted != FALSE;
}

HWND _overlay(POINT position) {
    // 소유자 없는 도구 창은 앱 열거에서, 비활성 창은 WindowFromPoint에서 제외된다.
    constexpr DWORD style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST;
    HWND hwnd = CreateWindowExW(style, L"STATIC", nullptr, WS_POPUP | WS_DISABLED,
        position.x, position.y, 1, 1, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (hwnd) SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
    return hwnd;
}

struct Notice {
    HWND hwnd;
    HMONITOR monitor;
    UINT dpi;
};

BOOL CALLBACK _showNotice(HMONITOR monitor, HDC, LPRECT, LPARAM data) {
    auto& notices = *reinterpret_cast<std::vector<Notice>*>(data);
    MONITORINFO info{sizeof(info)};
    if (!GetMonitorInfoW(monitor, &info)) return FALSE;
    auto work = info.rcWork;
    HWND hwnd = _overlay({work.left, work.top});
    if (!hwnd) return FALSE;
    UINT dpi = GetDpiForWindow(hwnd);
    if (!_paint(hwnd, dpi, noticeSize, _drawNotice)) {
        DestroyWindow(hwnd);
        return FALSE;
    }
    int x = (work.left + work.right - MulDiv(noticeSize.cx, dpi, 96)) / 2;
    int y = work.bottom - MulDiv(noticeSize.cy + 18, dpi, 96);
    SetWindowPos(hwnd, HWND_TOPMOST, x, y, 0, 0, SWP_NOACTIVATE | SWP_NOSIZE | SWP_SHOWWINDOW);
    notices.push_back({hwnd, monitor, dpi});
    return TRUE;
}

LRESULT CALLBACK _keyboard(int code, WPARAM message, LPARAM param) {
    if (code == HC_ACTION && (message == WM_KEYDOWN || message == WM_SYSKEYDOWN)) {
        auto const& key = *reinterpret_cast<KBDLLHOOKSTRUCT const*>(param);
        if (key.vkCode == VK_ESCAPE && !(key.flags & LLKHF_INJECTED)) {
            PostThreadMessageW(GetCurrentThreadId(), WM_APP, 0, 0);
            // 동시에 제어 중인 다른 실행기에도 취소를 전달하고, 전면 앱에는 보내지 않는다.
            CallNextHookEx(nullptr, code, message, param);
            return 1;
        }
    }
    return CallNextHookEx(nullptr, code, message, param);
}

void _runActivity(std::stop_token stop, std::promise<bool> ready) {
    GdiplusStartupInput input;
    ULONG_PTR token;
    if (GdiplusStartup(&token, &input, nullptr) != Ok) {
        ready.set_value(false);
        return;
    }
    std::vector<Notice> notices;
    HWND halo = _overlay({0, 0});
    HHOOK hook = SetWindowsHookExW(WH_KEYBOARD_LL, _keyboard, GetModuleHandleW(nullptr), 0);
    UINT_PTR timer = SetTimer(nullptr, 0, 24, nullptr);
    bool active = halo && hook && timer &&
        EnumDisplayMonitors(nullptr, nullptr, _showNotice, reinterpret_cast<LPARAM>(&notices)) &&
        !notices.empty();
    ready.set_value(active);
    if (active) {
        std::stop_callback quit(stop, [id = GetCurrentThreadId()] { PostThreadMessageW(id, WM_QUIT, 0, 0); });
        UINT haloDpi = 0;
        POINT last{LONG_MIN, LONG_MIN};
        MSG message;
        while (GetMessageW(&message, nullptr, 0, 0) > 0) {
            if (message.message == WM_APP) cancelActivity();
            if (message.message != WM_TIMER || message.wParam != timer) {
                DispatchMessageW(&message);
                continue;
            }
            POINT point;
            if (!GetCursorPos(&point) || (point.x == last.x && point.y == last.y)) continue;
            last = point;
            HMONITOR monitor = MonitorFromPoint(point, MONITOR_DEFAULTTONEAREST);
            for (auto const& notice : notices) {
                if (notice.monitor == monitor && notice.dpi != haloDpi) {
                    haloDpi = notice.dpi;
                    _paint(halo, haloDpi, haloSize, _drawHalo);
                }
            }
            int radius = MulDiv(haloSize.cx / 2, haloDpi, 96);
            SetWindowPos(halo, HWND_TOPMOST, point.x - radius, point.y - radius, 0, 0,
                SWP_NOACTIVATE | SWP_NOSIZE | SWP_SHOWWINDOW);
        }
    }
    if (timer) KillTimer(nullptr, timer);
    if (hook) UnhookWindowsHookEx(hook);
    if (halo) DestroyWindow(halo);
    for (auto const& notice : notices) DestroyWindow(notice.hwnd);
    GdiplusShutdown(token);
}
}

void showActivity() {
    if (activityThread.joinable()) return;
    std::promise<bool> ready;
    auto active = ready.get_future();
    activityThread = std::jthread(_runActivity, std::move(ready));
    if (!active.get()) {
        activityThread.join();
        throw Failure{L"NATIVE_ERROR", L"Failed to start the activity indicator or Esc stop feature."};
    }
}

void hideActivity() {
    if (!activityThread.joinable()) return;
    activityThread.request_stop();
    activityThread.join();
}
}
