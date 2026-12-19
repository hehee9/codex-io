/** @description 창 단위 캡처, 픽셀 변화 대기와 대화별 기준 화면 관리 */
#include "computer.hpp"
#include <d3d11.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstring>
#include <exception>
#include <memory>
#include <mutex>
#include <optional>
#include <unordered_map>
#include <utility>

namespace cio {
namespace {
using namespace winrt::Windows::Graphics::Capture;
using winrt::Windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
using ::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess;
using Clock = std::chrono::steady_clock;
using Milliseconds = std::chrono::milliseconds;
using Size = winrt::Windows::Graphics::SizeInt32;
constexpr auto format = winrt::Windows::Graphics::DirectX::DirectXPixelFormat::B8G8R8A8UIntNormalized;
// 최신 프레임과 읽는 중인 프레임을 보유하더라도 새 프레임이 도착할 슬롯 확보.
constexpr int bufferCount = 3;
constexpr int pointsPerRow = 4096;
constexpr auto targetCheckInterval = Milliseconds(250);

struct CaptureTarget {
    GraphicsCaptureItem item{nullptr};
    std::shared_ptr<winrt::handle> closed;
    GraphicsCaptureItem::Closed_revoker onClosed;

    explicit CaptureTarget(HWND hwnd) {
        auto interop = winrt::get_activation_factory<GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
        winrt::check_hresult(interop->CreateForWindow(hwnd, winrt::guid_of<GraphicsCaptureItem>(), winrt::put_abi(item)));
        closed = std::make_shared<winrt::handle>(winrt::check_pointer(CreateEventW(nullptr, TRUE, FALSE, nullptr)));
        onClosed = item.Closed(winrt::auto_revoke, [event = closed](auto const&, auto const&) {
            SetEvent(event->get());
        });
    }
};

struct Observation {
    DWORD pid;
    hstring id;
    Baseline frame;
    bool acceptsInput;
    std::shared_ptr<CaptureTarget> target;
};

// 실행기 요청 스레드에서만 접근하는 공개 기준 화면.
std::unordered_map<HWND, Observation> observations;

struct CloseOnExit {
    winrt::com_ptr<ABI::Windows::Foundation::IClosable> resource;
    ~CloseOnExit() { resource->Close(); }
};

DWORD _pid(HWND hwnd) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    return pid;
}

Observation& _baseline(HWND hwnd, hstring const& id) {
    auto it = observations.find(hwnd);
    if (it == observations.end() || it->second.id != id || it->second.pid != _pid(hwnd)) {
        throw Failure{L"STALE", L"This is not the latest screenshot ID for this window."};
    }
    return it->second;
}

RECT _region(Object const& args, int frameWidth, int frameHeight) {
    if (!args.HasKey(L"region")) return {0, 0, frameWidth, frameHeight};
    auto region = args.GetNamedObject(L"region");
    double x = region.GetNamedNumber(L"x");
    double y = region.GetNamedNumber(L"y");
    double width = region.GetNamedNumber(L"width");
    double height = region.GetNamedNumber(L"height");
    if (x < 0 || y < 0 || width <= 0 || height <= 0 ||
        width > frameWidth - x || height > frameHeight - y) {
        throw Failure{L"INVALID_ARGUMENT", L"The region must fit within the screenshot."};
    }
    return {static_cast<LONG>(x), static_cast<LONG>(y),
            static_cast<LONG>(x + width), static_cast<LONG>(y + height)};
}

POINT _point(IJsonValue const& value, Size size) {
    auto point = value.GetObject();
    double x = point.GetNamedNumber(L"x");
    double y = point.GetNamedNumber(L"y");
    if (!std::isfinite(x) || !std::isfinite(y) || x < 0 || y < 0 ||
        x >= size.Width || y >= size.Height || std::floor(x) != x || std::floor(y) != y) {
        throw Failure{L"INVALID_ARGUMENT", L"Pixel coordinates must be integers within the screenshot."};
    }
    return {static_cast<LONG>(x), static_cast<LONG>(y)};
}

JsonValue _color(uint8_t const* pixel) {
    return JsonValue::CreateNumberValue((static_cast<uint32_t>(pixel[2]) << 16) |
                                       (static_cast<uint32_t>(pixel[1]) << 8) | pixel[0]);
}

PixelRows _subRows(PixelRows rows, RECT area) {
    return {rows.pixels + static_cast<size_t>(area.top) * rows.pitch + static_cast<size_t>(area.left) * 4, rows.pitch};
}

bool _equalPixels(PixelRows before, PixelRows after, int width, int height) {
    size_t rowBytes = static_cast<size_t>(width) * 4;
    for (int y = 0; y < height; ++y) {
        if (std::memcmp(before.pixels + static_cast<size_t>(y) * before.pitch,
                        after.pixels + static_cast<size_t>(y) * after.pitch, rowBytes) != 0) return false;
    }
    return true;
}

Frame _copyRows(PixelRows rows, int width, int height) {
    Frame frame{width, height};
    size_t rowBytes = static_cast<size_t>(width) * 4;
    frame.pixels.reserve(rowBytes * height);
    for (int y = 0; y < height; ++y) {
        auto const* row = rows.pixels + static_cast<size_t>(y) * rows.pitch;
        frame.pixels.insert(frame.pixels.end(), row, row + rowBytes);
    }
    return frame;
}

void _checkOpen(CaptureTarget const& target) {
    if (WaitForSingleObject(target.closed->get(), 0) == WAIT_OBJECT_0) {
        throw Failure{L"NO_WINDOW", L"The window closed during capture."};
    }
}

winrt::Windows::Foundation::TimeSpan _captureClock() {
    LARGE_INTEGER counter{}, frequency{};
    QueryPerformanceCounter(&counter);
    QueryPerformanceFrequency(&frequency);
    using TimeSpan = winrt::Windows::Foundation::TimeSpan;
    auto seconds = std::chrono::seconds(counter.QuadPart / frequency.QuadPart);
    return seconds + TimeSpan((counter.QuadPart % frequency.QuadPart) * TimeSpan::period::den / frequency.QuadPart);
}

struct Snapshot {
    uint64_t serial = 0;
    Direct3D11CaptureFrame frame{nullptr};
};

std::atomic<uint64_t> frameSerial{0};

struct FrameMailbox {
    winrt::handle ready{winrt::check_pointer(CreateEventW(nullptr, FALSE, FALSE, nullptr))};
    std::mutex mutex;
    Snapshot latest;
    std::exception_ptr error;
    bool accepting = true;

    /** @description 오래된 풀 프레임을 비우고 최신 한 장만 게시. 프레임 참조 해제 시 슬롯 반환. */
    void _drain(Direct3D11CaptureFramePool const& pool) {
        while (auto frame = pool.TryGetNextFrame()) {
            latest = {++frameSerial, std::move(frame)};
        }
    }

    void onFrame(Direct3D11CaptureFramePool const& pool) {
        std::lock_guard lock(mutex);
        if (!accepting || error) return;
        try {
            _drain(pool);
        } catch (winrt::hresult_error const&) {
            error = std::current_exception();
        }
        SetEvent(ready.get());
    }

    Snapshot current(Direct3D11CaptureFramePool const& pool) {
        std::lock_guard lock(mutex);
        if (error) std::rethrow_exception(error);
        // 이미 도착했지만 콜백이 아직 실행되지 않은 프레임도 반영.
        _drain(pool);
        return latest;
    }
};

struct CaptureStream {
    Size size;
    std::shared_ptr<FrameMailbox> mailbox = std::make_shared<FrameMailbox>();
    Direct3D11CaptureFramePool pool;
    CloseOnExit closePool;
    GraphicsCaptureSession session;
    CloseOnExit closeSession;
    Direct3D11CaptureFramePool::FrameArrived_revoker onFrame;

    CaptureStream(IDirect3DDevice const& device, CaptureTarget const& target, Size content)
        : size(content),
          pool(Direct3D11CaptureFramePool::CreateFreeThreaded(device, format, bufferCount, size)),
          closePool{pool.as<ABI::Windows::Foundation::IClosable>()},
          session(pool.CreateCaptureSession(target.item)),
          closeSession{session.as<ABI::Windows::Foundation::IClosable>()} {
        session.IsCursorCaptureEnabled(false);
        onFrame = pool.FrameArrived(winrt::auto_revoke, [mailbox = mailbox](auto const& sender, auto const&) {
            mailbox->onFrame(sender);
        });
        session.StartCapture();
    }

    ~CaptureStream() {
        onFrame.revoke();
        std::lock_guard lock(mailbox->mutex);
        mailbox->accepting = false;
        mailbox->latest = {};
    }
};

using Texture = winrt::com_ptr<ID3D11Texture2D>;

Texture _texture(Direct3D11CaptureFrame const& frame) {
    Texture texture;
    auto access = frame.Surface().as<IDirect3DDxgiInterfaceAccess>();
    winrt::check_hresult(access->GetInterface(__uuidof(ID3D11Texture2D), texture.put_void()));
    return texture;
}

struct Readback {
    struct Staging {
        Texture texture;
        int width = 0;
        int height = 0;
    };

    winrt::com_ptr<ID3D11Device> device;
    winrt::com_ptr<ID3D11DeviceContext> context;
    IDirect3DDevice captureDevice{nullptr};
    Staging full, region, points;

    Readback() {
        winrt::check_hresult(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION,
            device.put(), nullptr, context.put()));
        winrt::com_ptr<::IInspectable> wrapped;
        winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(device.as<IDXGIDevice>().get(), wrapped.put()));
        captureDevice = wrapped.as<IDirect3DDevice>();
    }

    void _prepare(Staging& stage, int width, int height) {
        if (stage.width >= width && stage.height >= height) return;
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = width;
        desc.Height = height;
        desc.MipLevels = desc.ArraySize = desc.SampleDesc.Count = 1;
        desc.Format = DXGI_FORMAT_B8G8R8A8_UNORM;
        desc.Usage = D3D11_USAGE_STAGING;
        desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        stage.texture = nullptr;
        winrt::check_hresult(device->CreateTexture2D(&desc, nullptr, stage.texture.put()));
        stage.width = width;
        stage.height = height;
    }

    void _copy(Staging const& stage, Texture const& source, RECT area, UINT x = 0) {
        D3D11_BOX box{static_cast<UINT>(area.left), static_cast<UINT>(area.top), 0,
                      static_cast<UINT>(area.right), static_cast<UINT>(area.bottom), 1};
        context->CopySubresourceRegion(stage.texture.get(), 0, x, 0, 0, source.get(), 0, &box);
    }

    template<class Read>
    auto _map(Staging const& stage, Read&& read) {
        D3D11_MAPPED_SUBRESOURCE mapped{};
        winrt::check_hresult(context->Map(stage.texture.get(), 0, D3D11_MAP_READ, 0, &mapped));
        struct UnmapOnExit {
            ID3D11DeviceContext* context;
            ID3D11Texture2D* texture;
            ~UnmapOnExit() { context->Unmap(texture, 0); }
        } unmap{context.get(), stage.texture.get()};
        return read(PixelRows{static_cast<uint8_t const*>(mapped.pData), mapped.RowPitch});
    }

    template<class Read>
    auto area(Texture const& source, Size size, RECT windowArea, Read&& read) {
        int width = windowArea.right - windowArea.left;
        int height = windowArea.bottom - windowArea.top;
        auto& stage = width == size.Width && height == size.Height ? full : region;
        _prepare(stage, width, height);
        _copy(stage, source, windowArea);
        return _map(stage, std::forward<Read>(read));
    }

    JsonArray sample(Direct3D11CaptureFrame const& frame, JsonArray const& requested) {
        auto size = frame.ContentSize();
        std::vector<POINT> coordinates;
        coordinates.reserve(requested.Size());
        for (auto const& value : requested) coordinates.push_back(_point(value, size));

        auto source = _texture(frame);
        JsonArray colors;
        for (size_t offset = 0; offset < coordinates.size(); offset += pointsPerRow) {
            int count = static_cast<int>((std::min)(coordinates.size() - offset, static_cast<size_t>(pointsPerRow)));
            _prepare(points, count, 1);
            for (int i = 0; i < count; ++i) {
                auto [x, y] = coordinates[offset + i];
                _copy(points, source, {x, y, x + 1, y + 1}, i);
            }
            _map(points, [&](PixelRows rows) {
                for (int i = 0; i < count; ++i) colors.Append(_color(rows.pixels + i * 4));
            });
        }
        return colors;
    }
};

struct CaptureState {
    HWND hwnd;
    DWORD pid;
    std::shared_ptr<CaptureTarget> target;
    Readback readback;
    std::unique_ptr<CaptureStream> stream;
    Size itemSize{};
    winrt::Windows::Foundation::TimeSpan inputTime{};
    uint64_t lastLivePixel = 0;
    Frame watchBefore{};
    Size watchSize{};
    uint64_t watchSerial = 0;

    CaptureState(HWND window, DWORD process, std::shared_ptr<CaptureTarget> captureTarget)
        : hwnd(window), pid(process), target(std::move(captureTarget)), itemSize(target->item.Size()) {
        _start(itemSize);
    }

    void _start(Size size) {
        if (size.Width <= 0 || size.Height <= 0) {
            throw Failure{L"NOT_READY", L"The window has no visible area to capture."};
        }
        stream.reset();
        _checkOpen(*target);
        stream = std::make_unique<CaptureStream>(readback.captureDevice, *target, size);
    }

    void refresh() {
        auto size = target->item.Size();
        bool resized = size != itemSize;
        if (!resized && !inputTime.count()) return;
        auto snapshot = stream->mailbox->current(stream->pool);
        bool fresh = snapshot.frame && (!inputTime.count() || snapshot.frame.SystemRelativeTime() >= inputTime);
        bool resizePending = resized && (!snapshot.frame || snapshot.frame.ContentSize() == stream->size);
        snapshot.frame = nullptr;
        // 이전 크기 또는 입력 전 프레임만 남았다면 새 세션의 첫 프레임 요청.
        if (!fresh || resizePending) _start(size);
        itemSize = size;
        inputTime = {};
    }

    void verifyTarget() const {
        _checkOpen(*target);
        DWORD owner = _pid(hwnd);
        if (!owner) throw Failure{L"NO_WINDOW", L"The window closed during capture."};
        if (owner != pid) throw Failure{L"STALE", L"The target window changed during capture."};
    }

    Snapshot next(uint64_t after, Clock::time_point deadline = Clock::time_point::max()) {
        while (true) {
            _checkOpen(*target);
            if (deadline != Clock::time_point::max() && Clock::now() >= deadline) return {};
            auto snapshot = stream->mailbox->current(stream->pool);
            if (snapshot.serial > after) {
                auto content = snapshot.frame.ContentSize();
                if (content == stream->size) return snapshot;
                // 이전 크기 텍스처의 잘린 픽셀이나 빈 여백은 읽지 않는다.
                snapshot.frame = nullptr;
                _start(content);
                itemSize = target->item.Size();
                continue;
            }

            auto remaining = targetCheckInterval;
            if (deadline != Clock::time_point::max()) {
                auto left = std::chrono::ceil<Milliseconds>(deadline - Clock::now());
                if (left.count() <= 0) return {};
                remaining = std::min(remaining, left);
            }
            HANDLE events[] = {target->closed->get(), stream->mailbox->ready.get()};
            DWORD result = WaitForMultipleObjects(2, events, FALSE, static_cast<DWORD>(remaining.count()));
            // 프레임과 닫힘 알림이 모두 없는 경우에도 대상 창 소멸 확인.
            if (result == WAIT_TIMEOUT) verifyTarget();
            if (result == WAIT_FAILED) winrt::throw_last_error();
        }
    }
};

// 세션 종료 및 그래픽 장치 접근은 요청 스레드에서만 처리.
std::unique_ptr<CaptureState> activeCapture;

CaptureState& _getCapture(HWND hwnd) {
    DWORD pid = _pid(hwnd);
    if (!pid) throw Failure{L"NO_WINDOW", L"Could not find the window."};
    if (IsIconic(hwnd) || !IsWindowVisible(hwnd)) {
        throw Failure{L"NOT_READY", L"Cannot capture a minimized or hidden window."};
    }

    if (activeCapture) {
        _checkOpen(*activeCapture->target);
        if (activeCapture->pid != pid) throw Failure{L"STALE", L"The target window changed during capture."};
        activeCapture->refresh();
        return *activeCapture;
    }

    auto it = observations.find(hwnd);
    auto target = it != observations.end() && it->second.pid == pid
        ? it->second.target : std::make_shared<CaptureTarget>(hwnd);
    activeCapture = std::make_unique<CaptureState>(hwnd, pid, std::move(target));
    return *activeCapture;
}

/** @description 변화 대기 시 관심 영역만 비교하고 변화가 있으면 같은 프레임의 전체 기준을 저장 */
std::optional<Frame> _readObservation(CaptureState& state, Snapshot const& snapshot, Baseline const* before,
                                      PixelRows previous, RECT region, RECT& crop) {
    auto size = snapshot.frame.ContentSize();
    RECT full{0, 0, size.Width, size.Height};
    auto texture = _texture(snapshot.frame);
    if (before && before->width == size.Width && before->height == size.Height) {
        bool all = EqualRect(&region, &full) != FALSE;
        std::optional<Frame> result;
        bool changed = state.readback.area(texture, size, region, [&](PixelRows rows) {
            RECT local{0, 0, region.right - region.left, region.bottom - region.top};
            if (!changedBounds(_subRows(previous, region), rows, local, crop)) return false;
            OffsetRect(&crop, region.left, region.top);
            if (all) result = _copyRows(rows, size.Width, size.Height);
            return true;
        });
        if (!changed) return std::nullopt;
        if (all) return result;
    } else {
        crop = full;
    }

    return state.readback.area(texture, size, full, [&](PixelRows rows) {
        return _copyRows(rows, size.Width, size.Height);
    });
}

Failure _captureError(winrt::hresult_error const& error) {
    return {L"CAPTURE_FAILED", L"Failed to capture the window. " + error.message()};
}

Object _observe(HWND hwnd, Baseline const* before, RECT region, DWORD timeout, Object const* args = nullptr) try {
    auto deadline = timeout > 0 ? Clock::now() + Milliseconds(timeout) : Clock::time_point::max();
    auto& state = _getCapture(hwnd);
    std::unique_ptr<uint8_t[]> decoded;
    PixelRows previous{};
    if (before) previous = before->view(decoded);
    uint64_t after = 0;
    RECT crop{};
    std::optional<Frame> frame;
    while (true) {
        auto snapshot = state.next(after, deadline);
        if (!snapshot.frame) break;
        frame = _readObservation(state, snapshot, before, previous, region, crop);
        if (frame || !timeout) break;
        after = snapshot.serial;
    }
    if (!frame) throw Failure{L"TIMEOUT", L"No screen changes occurred before the timeout."};
    state.verifyTarget();
    if (args) crop = _region(*args, frame->width, frame->height);

    GUID guid{};
    winrt::check_hresult(CoCreateGuid(&guid));
    auto id = winrt::to_hstring(winrt::guid{guid});
    Object result;
    result.Insert(L"id", JsonValue::CreateStringValue(id));
    result.Insert(L"url", JsonValue::CreateStringValue(pngUrl(*frame, crop)));
    result.Insert(L"zIndex", JsonValue::CreateNumberValue(0));
    result.Insert(L"width", JsonValue::CreateNumberValue(crop.right - crop.left));
    result.Insert(L"height", JsonValue::CreateNumberValue(crop.bottom - crop.top));
    result.Insert(L"originX", JsonValue::CreateNumberValue(crop.left));
    result.Insert(L"originY", JsonValue::CreateNumberValue(crop.top));
    result.Insert(L"windowWidth", JsonValue::CreateNumberValue(frame->width));
    result.Insert(L"windowHeight", JsonValue::CreateNumberValue(frame->height));
    // PNG 변환에 성공한 뒤에만 기준을 바꾸고, 잘라낸 영역 밖의 픽셀도 보존한다.
    Baseline baseline(std::move(*frame));
    _checkOpen(*state.target);
    observations.insert_or_assign(hwnd, Observation{state.pid, id, std::move(baseline), true, state.target});
    return result;
} catch (winrt::hresult_error const& error) {
    throw _captureError(error);
}
}

Object screenshot(HWND hwnd, Object const& args) {
    return _observe(hwnd, nullptr, {}, 0, &args);
}

JsonArray readPixels(HWND hwnd, Object const& args) try {
    auto points = args.GetNamedArray(L"points");
    if (args.HasKey(L"screenshotId")) {
        auto const& frame = _baseline(hwnd, args.GetNamedString(L"screenshotId")).frame;
        std::unique_ptr<uint8_t[]> decoded;
        auto rows = frame.view(decoded);
        JsonArray colors;
        for (auto const& value : points) {
            auto [x, y] = _point(value, {frame.width, frame.height});
            colors.Append(_color(rows.pixels + static_cast<size_t>(y) * rows.pitch + static_cast<size_t>(x) * 4));
        }
        return colors;
    }

    auto& state = _getCapture(hwnd);
    Snapshot snapshot;
    DWORD wait = static_cast<DWORD>(args.GetNamedNumber(L"wait_ms", 0));
    if (wait && state.lastLivePixel) {
        snapshot = state.next(state.lastLivePixel, Clock::now() + Milliseconds(wait));
    }
    if (!snapshot.frame) snapshot = state.next(0);
    auto colors = state.readback.sample(snapshot.frame, points);
    state.verifyTarget();
    state.lastLivePixel = snapshot.serial;
    return colors;
} catch (winrt::hresult_error const& error) {
    throw _captureError(error);
}

Object waitForChange(HWND hwnd, Object const& args) {
    auto const& before = _baseline(hwnd, args.GetNamedString(L"after_id")).frame;
    return _observe(hwnd, &before, _region(args, before.width, before.height), static_cast<DWORD>(args.GetNamedNumber(L"timeout_ms")));
}

Value watchFrame(HWND hwnd, Object const& args) try {
    auto& state = _getCapture(hwnd);
    // 다른 픽셀을 읽거나 새로 캡처하지 않고 변경을 확인한 프레임의 요청 영역을 인코딩.
    while (true) {
        auto snapshot = state.next(state.watchSerial);
        state.watchSerial = snapshot.serial;
        auto size = snapshot.frame.ContentSize();
        RECT area = _region(args, size.Width, size.Height);
        int width = area.right - area.left;
        int height = area.bottom - area.top;
        auto const& before = state.watchBefore;
        auto candidate = state.readback.area(_texture(snapshot.frame), size, area, [&](PixelRows rows) -> std::optional<Frame> {
            if (state.watchSize == size && before.width == width && before.height == height &&
                _equalPixels({before.pixels.data(), static_cast<size_t>(width) * 4}, rows, width, height)) {
                return std::nullopt;
            }
            return _copyRows(rows, width, height);
        });
        if (!candidate) continue;
        auto url = pngUrl(*candidate, {0, 0, width, height});
        state.verifyTarget();
        state.watchBefore = std::move(*candidate);
        state.watchSize = size;
        return JsonValue::CreateStringValue(url);
    }
} catch (winrt::hresult_error const& error) {
    throw _captureError(error);
}

void verifyScreenshot(HWND hwnd, hstring const& id) {
    auto& observation = _baseline(hwnd, id);
    auto bounds = windowBounds(hwnd);
    if (!observation.acceptsInput || bounds.right - bounds.left != observation.frame.width ||
        bounds.bottom - bounds.top != observation.frame.height) {
        observation.acceptsInput = false;
        throw Failure{L"STALE", L"A new screenshot is required after input or a window resize."};
    }
}

void invalidateScreenshot(HWND hwnd) {
    auto it = observations.find(hwnd);
    if (it != observations.end()) it->second.acceptsInput = false;
    if (activeCapture && activeCapture->hwnd == hwnd) {
        activeCapture->inputTime = _captureClock();
    }
}

void releaseCapture(HWND keep) {
    if (activeCapture && (!keep || activeCapture->hwnd != keep || activeCapture->pid != _pid(keep))) {
        activeCapture.reset();
    }
}

void pruneObservations() {
    if (activeCapture && WaitForSingleObject(activeCapture->target->closed->get(), 0) == WAIT_OBJECT_0) {
        activeCapture.reset();
    }
    std::erase_if(observations, [](auto const& entry) {
        return _pid(entry.first) != entry.second.pid ||
            WaitForSingleObject(entry.second.target->closed->get(), 0) == WAIT_OBJECT_0;
    });
}
}
