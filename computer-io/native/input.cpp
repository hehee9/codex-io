/** @description 전면 창의 포커스와 좌표를 확인한 뒤 키보드 또는 마우스 입력 전송 */
#include "computer.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <cwctype>
#include <map>

namespace cio {
namespace {
INPUT _key(WORD key, DWORD flags = 0, WORD scan = 0) {
    INPUT input{};
    input.type = INPUT_KEYBOARD;
    input.ki.wVk = key;
    input.ki.wScan = scan;
    input.ki.dwFlags = flags;
    return input;
}

INPUT _mouse(DWORD flags, DWORD data = 0, LONG x = 0, LONG y = 0) {
    INPUT input{};
    input.type = INPUT_MOUSE;
    input.mi.dwFlags = flags;
    input.mi.mouseData = data;
    input.mi.dx = x;
    input.mi.dy = y;
    return input;
}

void _checkHeldInput(bool mouseAction) {
    constexpr int keys[] = {VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN};
    for (int key : keys) {
        if (GetAsyncKeyState(key) & 0x8000) {
            throw Failure{L"BLOCKED", L"The user is holding down a modifier key or mouse button."};
        }
    }
    if (mouseAction) {
        constexpr int buttons[] = {VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2};
        for (int button : buttons) {
            if (GetAsyncKeyState(button) & 0x8000)
                throw Failure{L"BLOCKED", L"The user is holding down a mouse button."};
        }
    }
}

void _checkFocus(HWND hwnd) {
    GUITHREADINFO info{sizeof(info)};
    DWORD thread = GetWindowThreadProcessId(hwnd, nullptr);
    if (!GetGUIThreadInfo(thread, &info) || !info.hwndFocus ||
        (info.hwndFocus != hwnd && !IsChild(hwnd, info.hwndFocus))) {
        throw Failure{L"BLOCKED", L"Could not verify keyboard focus in the target window."};
    }
}

void _checkPointTarget(HWND hwnd, POINT point) {
    if (!MonitorFromPoint(point, MONITOR_DEFAULTTONULL))
        throw Failure{L"BLOCKED", L"The coordinates are outside the screen."};
    HWND hit = WindowFromPoint(point);
    if (!hit || (hit != hwnd && !IsChild(hwnd, hit))) {
        throw Failure{L"BLOCKED", L"The coordinates are obscured by another window."};
    }
}

POINT _point(HWND hwnd, RECT bounds, int x, int y) {
    if (x < 0 || y < 0 || x >= bounds.right - bounds.left || y >= bounds.bottom - bounds.top) {
        throw Failure{L"BLOCKED", L"The coordinates are outside the window's visible area."};
    }
    POINT point{bounds.left + x, bounds.top + y};
    _checkPointTarget(hwnd, point);
    return point;
}

INPUT _move(POINT point) {
    int left = GetSystemMetrics(SM_XVIRTUALSCREEN);
    int top = GetSystemMetrics(SM_YVIRTUALSCREEN);
    int width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
    int height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
    if (width <= 1 || height <= 1 || point.x < left || point.y < top ||
        point.x >= left + width || point.y >= top + height) {
        throw Failure{L"BLOCKED", L"The coordinates are outside the screen."};
    }
    LONG x = static_cast<LONG>(std::lround((point.x - left) * 65535.0 / (width - 1)));
    LONG y = static_cast<LONG>(std::lround((point.y - top) * 65535.0 / (height - 1)));
    return _mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, 0, x, y);
}

struct PhysicalKey {
    wchar_t base;
    wchar_t shifted;
    WORD virtualKey;
};

struct KeyCode {
    WORD virtualKey;
    bool implicitShift;
};

constexpr std::array<PhysicalKey, 21> physicalKeys{{
    {L';', L':', VK_OEM_1}, {L'\'', L'"', VK_OEM_7}, {L',', L'<', VK_OEM_COMMA},
    {L'.', L'>', VK_OEM_PERIOD}, {L'/', L'?', VK_OEM_2}, {L'`', L'~', VK_OEM_3},
    {L'[', L'{', VK_OEM_4}, {L'\\', L'|', VK_OEM_5}, {L']', L'}', VK_OEM_6},
    {L'-', L'_', VK_OEM_MINUS}, {L'=', L'+', VK_OEM_PLUS},
    {L'0', L')', static_cast<WORD>(L'0')}, {L'1', L'!', static_cast<WORD>(L'1')},
    {L'2', L'@', static_cast<WORD>(L'2')}, {L'3', L'#', static_cast<WORD>(L'3')},
    {L'4', L'$', static_cast<WORD>(L'4')}, {L'5', L'%', static_cast<WORD>(L'5')},
    {L'6', L'^', static_cast<WORD>(L'6')}, {L'7', L'&', static_cast<WORD>(L'7')},
    {L'8', L'*', static_cast<WORD>(L'8')}, {L'9', L'(', static_cast<WORD>(L'9')}
}};

KeyCode _keyCode(std::wstring const& name) {
    if (name.size() == 1) {
        wchar_t character = name[0];
        auto found = std::find_if(physicalKeys.begin(), physicalKeys.end(), [character](PhysicalKey const& key) {
            return key.base == character || key.shifted == character;
        });
        if (found != physicalKeys.end()) return {found->virtualKey, found->shifted == character};
        if (character >= L'A' && character <= L'Z') return {static_cast<WORD>(character), false};
    }
    if (name.size() >= 2 && name[0] == L'F') {
        int number = 0;
        for (size_t i = 1; i < name.size(); ++i) {
            if (name[i] < L'0' || name[i] > L'9') return {};
            number = number * 10 + name[i] - L'0';
            if (number > 24) return {};
        }
        if (number >= 1) return {static_cast<WORD>(VK_F1 + number - 1), false};
    }
    static const std::map<std::wstring, WORD> keys{
        {L"ENTER", VK_RETURN}, {L"RETURN", VK_RETURN}, {L"TAB", VK_TAB},
        {L"SPACE", VK_SPACE}, {L"ESC", VK_ESCAPE}, {L"ESCAPE", VK_ESCAPE},
        {L"BACKSPACE", VK_BACK}, {L"DELETE", VK_DELETE}, {L"INSERT", VK_INSERT},
        {L"HOME", VK_HOME}, {L"END", VK_END}, {L"PAGEUP", VK_PRIOR},
        {L"PAGEDOWN", VK_NEXT}, {L"LEFT", VK_LEFT}, {L"RIGHT", VK_RIGHT},
        {L"UP", VK_UP}, {L"DOWN", VK_DOWN}
    };
    auto found = keys.find(name);
    return found == keys.end() ? KeyCode{} : KeyCode{found->second, false};
}

DWORD _keyFlags(WORD key) {
    switch (key) {
        case VK_INSERT: case VK_DELETE: case VK_HOME: case VK_END: case VK_PRIOR:
        case VK_NEXT: case VK_LEFT: case VK_RIGHT: case VK_UP: case VK_DOWN: case VK_LWIN:
            return KEYEVENTF_EXTENDEDKEY;
        default: return 0;
    }
}

void _send(std::vector<INPUT> const& inputs) {
    if (inputs.empty()) return;
    UINT sent = SendInput(static_cast<UINT>(inputs.size()), const_cast<INPUT*>(inputs.data()), sizeof(INPUT));
    if (sent == inputs.size()) return;

    std::vector<INPUT> held;
    for (UINT i = 0; i < sent; ++i) {
        INPUT const& input = inputs[i];
        if (input.type == INPUT_KEYBOARD) {
            auto same = [&](INPUT const& item) {
                return item.type == INPUT_KEYBOARD && item.ki.wVk == input.ki.wVk &&
                    item.ki.wScan == input.ki.wScan &&
                    (item.ki.dwFlags & KEYEVENTF_UNICODE) == (input.ki.dwFlags & KEYEVENTF_UNICODE);
            };
            if (input.ki.dwFlags & KEYEVENTF_KEYUP) {
                auto found = std::find_if(held.begin(), held.end(), same);
                if (found != held.end()) held.erase(found);
            } else {
                held.push_back(input);
            }
        } else if (input.type == INPUT_MOUSE) {
            constexpr DWORD downs[] = {MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_MIDDLEDOWN};
            constexpr DWORD ups[] = {MOUSEEVENTF_LEFTUP, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_MIDDLEUP};
            for (int button = 0; button < 3; ++button) {
                if (input.mi.dwFlags & downs[button]) held.push_back(_mouse(downs[button]));
                if (input.mi.dwFlags & ups[button]) {
                    auto found = std::find_if(held.begin(), held.end(), [&](INPUT const& item) {
                        return item.type == INPUT_MOUSE && item.mi.dwFlags == downs[button];
                    });
                    if (found != held.end()) held.erase(found);
                }
            }
        }
    }
    std::vector<INPUT> releases;
    for (auto it = held.rbegin(); it != held.rend(); ++it) {
        INPUT release = *it;
        if (release.type == INPUT_KEYBOARD) release.ki.dwFlags |= KEYEVENTF_KEYUP;
        else if (release.mi.dwFlags == MOUSEEVENTF_LEFTDOWN) release.mi.dwFlags = MOUSEEVENTF_LEFTUP;
        else if (release.mi.dwFlags == MOUSEEVENTF_RIGHTDOWN) release.mi.dwFlags = MOUSEEVENTF_RIGHTUP;
        else release.mi.dwFlags = MOUSEEVENTF_MIDDLEUP;
        releases.push_back(release);
    }
    if (!releases.empty()) SendInput(static_cast<UINT>(releases.size()), releases.data(), sizeof(INPUT));
    throw Failure{L"NATIVE_ERROR", L"Only part of the input was sent.", sent != 0};
}

}

void physicalInput(HWND hwnd, Operation op, Object const& args, HWND destination) {
    std::vector<INPUT> inputs;
    std::vector<POINT> hitTestPoints;
    POINT destinationPoint{};
    WORD mainKey = 0;
    if (op == L"type_text") {
        std::wstring text(args.GetNamedString(L"text"));
        for (wchar_t ch : text) {
            inputs.push_back(_key(0, KEYEVENTF_UNICODE, ch));
            inputs.push_back(_key(0, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, ch));
        }
    } else if (op == L"press_key") {
        std::wstring chord(args.GetNamedString(L"key"));
        std::transform(chord.begin(), chord.end(), chord.begin(), towupper);
        std::vector<WORD> modifiers;
        KeyCode keyCode{};
        size_t start = 0;
        while (true) {
            if (chord.size() - start == 1 && chord[start] == L'+') {
                keyCode = _keyCode(L"+");
                break;
            }
            size_t end = chord.find(L'+', start);
            std::wstring part = chord.substr(start, end == std::wstring::npos ? end : end - start);
            WORD modifier = part == L"CTRL" ? VK_CONTROL : part == L"SHIFT" ? VK_SHIFT :
                            part == L"ALT" ? VK_MENU : part == L"WIN" ? VK_LWIN : 0;
            if (end != std::wstring::npos) {
                if (!modifier || std::find(modifiers.begin(), modifiers.end(), modifier) != modifiers.end())
                    throw Failure{L"INVALID_ARGUMENT", L"Invalid key combination."};
                modifiers.push_back(modifier);
                start = end + 1;
            } else {
                keyCode = _keyCode(part);
                if (!keyCode.virtualKey) throw Failure{L"INVALID_ARGUMENT", L"Unsupported key."};
                break;
            }
        }
        if (keyCode.implicitShift &&
            std::find(modifiers.begin(), modifiers.end(), VK_SHIFT) == modifiers.end()) {
            modifiers.push_back(VK_SHIFT);
        }
        mainKey = keyCode.virtualKey;
        for (WORD key : modifiers) inputs.push_back(_key(key, _keyFlags(key)));
        inputs.push_back(_key(mainKey, _keyFlags(mainKey)));
        inputs.push_back(_key(mainKey, _keyFlags(mainKey) | KEYEVENTF_KEYUP));
        for (auto it = modifiers.rbegin(); it != modifiers.rend(); ++it)
            inputs.push_back(_key(*it, _keyFlags(*it) | KEYEVENTF_KEYUP));
    } else {
        RECT bounds = windowBounds(hwnd);
        if (op == L"drag") {
            int fromX = static_cast<int>(args.GetNamedNumber(L"from_x"));
            int fromY = static_cast<int>(args.GetNamedNumber(L"from_y"));
            int toX = static_cast<int>(args.GetNamedNumber(L"to_x"));
            int toY = static_cast<int>(args.GetNamedNumber(L"to_y"));
            POINT from = _point(hwnd, bounds, fromX, fromY);
            RECT destinationBounds = destination == hwnd ? bounds : windowBounds(destination);
            POINT to = _point(destination, destinationBounds, toX, toY);
            destinationPoint = to;
            hitTestPoints.push_back(from);
            inputs.push_back(_move(from));
            inputs.push_back(_mouse(MOUSEEVENTF_LEFTDOWN));
            int steps = std::max(1L, (std::max(std::abs(to.x - from.x), std::abs(to.y - from.y)) + 9) / 10);
            for (int i = 1; i <= steps; ++i) {
                POINT point{from.x + static_cast<LONG>(std::lround((to.x - from.x) * (double)i / steps)),
                            from.y + static_cast<LONG>(std::lround((to.y - from.y) * (double)i / steps))};
                if (destination == hwnd) {
                    _checkPointTarget(hwnd, point);
                    hitTestPoints.push_back(point);
                }
                inputs.push_back(_move(point));
            }
            inputs.push_back(_mouse(MOUSEEVENTF_LEFTUP));
        } else {
            POINT point = _point(hwnd, bounds, static_cast<int>(args.GetNamedNumber(L"x")),
                                 static_cast<int>(args.GetNamedNumber(L"y")));
            hitTestPoints.push_back(point);
            inputs.push_back(_move(point));
            if (op == L"click") {
                hstring button = args.GetNamedString(L"mouse_button");
                DWORD down = button == L"left" || button == L"l" ? MOUSEEVENTF_LEFTDOWN :
                             button == L"right" || button == L"r" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_MIDDLEDOWN;
                DWORD up = down == MOUSEEVENTF_LEFTDOWN ? MOUSEEVENTF_LEFTUP :
                           down == MOUSEEVENTF_RIGHTDOWN ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_MIDDLEUP;
                int count = static_cast<int>(args.GetNamedNumber(L"click_count"));
                for (int i = 0; i < count; ++i) {
                    inputs.push_back(_mouse(down));
                    inputs.push_back(_mouse(up));
                }
            } else if (op == L"scroll") {
                int x = static_cast<int>(args.GetNamedNumber(L"scrollX"));
                int y = static_cast<int>(args.GetNamedNumber(L"scrollY"));
                if (x) inputs.push_back(_mouse(MOUSEEVENTF_HWHEEL, static_cast<DWORD>(x)));
                if (y) inputs.push_back(_mouse(MOUSEEVENTF_WHEEL, static_cast<DWORD>(-static_cast<int64_t>(y))));
            }
        }
    }
    Object window = args.GetNamedObject(L"window");
    verifyWindow(window);
    if (op == L"drag" && args.HasKey(L"to_window")) verifyWindow(args.GetNamedObject(L"to_window"));
    for (POINT point : hitTestPoints) _checkPointTarget(hwnd, point);
    if (op == L"drag") _checkPointTarget(destination, destinationPoint);
    bool confirmedTaskbarInput = false;
    if (op == L"click" || op == L"drag") {
        if (auto kind = taskbarKind(hwnd)) {
            confirmedTaskbarInput = hstring(kind) == window.GetNamedString(L"taskbar", L"");
        }
    }
    if ((GetForegroundWindow() != hwnd && !confirmedTaskbarInput) || IsIconic(hwnd)) {
        throw Failure{L"BLOCKED", L"The target window is not in the foreground."};
    }
    if (op == L"type_text" || op == L"press_key") _checkFocus(hwnd);
    _checkHeldInput(op != L"type_text" && op != L"press_key");
    if (mainKey && (GetAsyncKeyState(mainKey) & 0x8000))
        throw Failure{L"BLOCKED", L"The user is holding down that key."};
    if (op == L"drag" && (destination != hwnd || confirmedTaskbarInput)) {
        for (INPUT& input : inputs) {
            if (input.type == INPUT_MOUSE && (input.mi.dwFlags & MOUSEEVENTF_MOVE))
                input.mi.dwFlags |= MOUSEEVENTF_MOVE_NOCOALESCE;
        }
    }
    _send(inputs);
}
}
