/** @description 설치된 앱과 실행 중인 창 목록 및 앱 실행 */
#include "computer.hpp"
#include <appmodel.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <propkey.h>
#include <filesystem>
#include <memory>
#include <vector>

namespace cio {
namespace {
struct CoTaskMemory {
    void operator()(void* value) const { CoTaskMemFree(value); }
};
using ShellString = std::unique_ptr<wchar_t, CoTaskMemory>;
using ShellId = std::unique_ptr<std::remove_pointer_t<PIDLIST_ABSOLUTE>, CoTaskMemory>;
using ProcessHandle = std::unique_ptr<void, decltype(&CloseHandle)>;

struct AppEntry {
    hstring id;
    hstring name;
    hstring target;
    hstring appUserModelId;
    winrt::com_ptr<IShellItem2> item;
    JsonArray windows;
};

bool _sameText(std::wstring_view left, std::wstring_view right) {
    return CompareStringOrdinal(left.data(), static_cast<int>(left.size()),
        right.data(), static_cast<int>(right.size()), TRUE) == CSTR_EQUAL;
}

std::vector<AppEntry> _catalogue() {
    winrt::com_ptr<IShellItem> folder;
    winrt::check_hresult(SHGetKnownFolderItem(FOLDERID_AppsFolder, KF_FLAG_DEFAULT, nullptr,
        IID_PPV_ARGS(folder.put())));
    winrt::com_ptr<IEnumShellItems> items;
    winrt::check_hresult(folder->BindToHandler(nullptr, BHID_EnumItems,
        IID_PPV_ARGS(items.put())));

    std::vector<AppEntry> apps;
    for (;;) {
        winrt::com_ptr<IShellItem> item;
        ULONG fetched = 0;
        HRESULT result = items->Next(1, item.put(), &fetched);
        if (result == S_FALSE) break;
        winrt::check_hresult(result);

        PWSTR rawId = nullptr;
        winrt::check_hresult(item->GetDisplayName(SIGDN_DESKTOPABSOLUTEPARSING, &rawId));
        ShellString id(rawId);
        PWSTR rawName = nullptr;
        winrt::check_hresult(item->GetDisplayName(SIGDN_NORMALDISPLAY, &rawName));
        ShellString name(rawName);
        auto item2 = item.as<IShellItem2>();
        PWSTR rawTarget = nullptr;
        HRESULT targetResult = item2->GetString(PKEY_Link_TargetParsingPath, &rawTarget);
        ShellString target(rawTarget);
        PWSTR rawAppUserModelId = nullptr;
        HRESULT appUserModelIdResult = item2->GetString(PKEY_AppUserModel_ID, &rawAppUserModelId);
        ShellString appUserModelId(rawAppUserModelId);
        apps.push_back({hstring(id.get()), hstring(name.get()),
            SUCCEEDED(targetResult) && target ? hstring(target.get()) : hstring(),
            SUCCEEDED(appUserModelIdResult) && appUserModelId ? hstring(appUserModelId.get()) : hstring(),
            std::move(item2), JsonArray()});
    }
    return apps;
}

void _execute(SHELLEXECUTEINFOW& info) {
    info.cbSize = sizeof(info);
    info.fMask |= SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI;
    info.nShow = SW_SHOWNORMAL;
    if (!ShellExecuteExW(&info)) {
        throw Failure{L"NATIVE_ERROR", L"Failed to launch the app."};
    }
}
}

JsonArray listApps() {
    auto apps = _catalogue();
    for (auto const& value : listWindows()) {
        auto window = value.GetObject();
        hstring app = window.GetNamedString(L"app");
        DWORD pid = static_cast<DWORD>(window.GetNamedNumber(L"pid"));
        ProcessHandle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid), CloseHandle);
        hstring processAppUserModelId;
        if (process) {
            UINT32 length = 0;
            if (GetApplicationUserModelId(process.get(), &length, nullptr) == ERROR_INSUFFICIENT_BUFFER) {
                std::wstring appUserModelIdText(length, L'\0');
                if (GetApplicationUserModelId(process.get(), &length, appUserModelIdText.data()) == ERROR_SUCCESS) {
                    appUserModelIdText.resize(length - 1);
                    processAppUserModelId = hstring(appUserModelIdText);
                }
            }
        }
        auto found = apps.end();
        for (auto it = apps.begin(); it != apps.end(); ++it) {
            if (_sameText(it->id, app) || (!it->target.empty() && _sameText(it->target, app)) ||
                (!processAppUserModelId.empty() && _sameText(it->appUserModelId, processAppUserModelId))) {
                found = it;
                break;
            }
        }
        if (found == apps.end()) {
            std::filesystem::path path{app.c_str()};
            hstring name = path.filename().empty() ? app : hstring(path.filename().wstring());
            apps.push_back({app, name, hstring(), hstring(), nullptr, JsonArray()});
            found = apps.end() - 1;
        }
        found->windows.Append(value);
    }

    JsonArray result;
    for (auto const& app : apps) {
        Object entry;
        entry.SetNamedValue(L"id", JsonValue::CreateStringValue(app.id));
        entry.SetNamedValue(L"displayName", JsonValue::CreateStringValue(app.name));
        entry.SetNamedValue(L"isRunning", JsonValue::CreateBooleanValue(app.windows.Size() != 0));
        entry.SetNamedValue(L"windows", app.windows);
        result.Append(entry);
    }
    return result;
}

void launchApp(hstring const& app) {
    std::filesystem::path path{app.c_str()};
    auto const& nativePath = path.native();
    auto isPathSeparator = [](wchar_t value) { return value == L'\\' || value == L'/'; };
    const bool startsWithDoubleSeparator = nativePath.size() >= 2 &&
        isPathSeparator(nativePath[0]) && isPathSeparator(nativePath[1]);
    const bool extendedNamespace = startsWithDoubleSeparator && nativePath.size() >= 4 &&
        nativePath[2] == L'?' && isPathSeparator(nativePath[3]);
    const bool extendedUncPath = extendedNamespace && nativePath.size() >= 8 &&
        _sameText(std::wstring_view(nativePath).substr(4, 3), L"UNC") &&
        isPathSeparator(nativePath[7]);
    const bool networkPath = startsWithDoubleSeparator && (!extendedNamespace || extendedUncPath);
    if (path.is_absolute() && _sameText(path.extension().wstring(), L".exe") &&
        !networkPath && GetDriveTypeW(path.root_path().c_str()) != DRIVE_REMOTE) {
        SHELLEXECUTEINFOW info{};
        info.lpFile = app.c_str();
        _execute(info);
        return;
    }

    for (auto const& entry : _catalogue()) {
        if (_sameText(entry.id, app)) {
            PIDLIST_ABSOLUTE rawId = nullptr;
            winrt::check_hresult(SHGetIDListFromObject(entry.item.get(), &rawId));
            ShellId id(rawId);
            SHELLEXECUTEINFOW info{};
            info.fMask = SEE_MASK_INVOKEIDLIST;
            info.lpIDList = id.get();
            _execute(info);
            return;
        }
    }
    throw Failure{L"INVALID_ARGUMENT", L"Specify an installed app ID or an absolute path to an executable."};
}
}
