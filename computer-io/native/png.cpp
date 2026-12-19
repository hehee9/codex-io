/** @description WIC 기반 PNG 데이터 URL 인코딩 */
#include "computer.hpp"
#include <wincrypt.h>
#include <winstring.h>
#include <wincodec.h>
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <memory>
#include <type_traits>

namespace cio {
namespace {
void _checkPngResult(HRESULT result) {
    if (FAILED(result)) throw Failure{L"CAPTURE_FAILED", L"Could not convert the screen to a PNG image."};
}

struct GlobalUnlocker {
    HGLOBAL handle;
    void operator()(void* value) const noexcept {
        if (value) GlobalUnlock(handle);
    }
};

}

/** @description WIC로 잘린 화면을 PNG 데이터 URL로 변환 */
hstring pngUrl(Frame const& frame, RECT crop) {
    UINT width = static_cast<UINT>(crop.right - crop.left);
    UINT height = static_cast<UINT>(crop.bottom - crop.top);
    std::size_t strideSize = static_cast<std::size_t>(frame.width) * 4;
    std::size_t rowBytes = static_cast<std::size_t>(width) * 4;
    std::size_t bufferSize = strideSize * (height - 1) + rowBytes;
    if (strideSize > std::numeric_limits<UINT>::max() ||
        bufferSize > std::numeric_limits<UINT>::max()) {
        throw Failure{L"CAPTURE_FAILED", L"The screen region exceeds the PNG encoder's size limit."};
    }

    winrt::com_ptr<IWICImagingFactory> factory;
    _checkPngResult(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(factory.put())));

    winrt::com_ptr<IStream> stream;
    _checkPngResult(CreateStreamOnHGlobal(nullptr, TRUE, stream.put()));

    winrt::com_ptr<IWICBitmapEncoder> encoder;
    _checkPngResult(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put()));
    _checkPngResult(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache));

    winrt::com_ptr<IWICBitmapFrameEncode> bitmapFrame;
    winrt::com_ptr<IPropertyBag2> options;
    _checkPngResult(encoder->CreateNewFrame(bitmapFrame.put(), options.put()));
    _checkPngResult(bitmapFrame->Initialize(options.get()));
    _checkPngResult(bitmapFrame->SetSize(width, height));

    WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat32bppBGRA;
    _checkPngResult(bitmapFrame->SetPixelFormat(&pixelFormat));
    if (!IsEqualGUID(pixelFormat, GUID_WICPixelFormat32bppBGRA)) {
        throw Failure{L"CAPTURE_FAILED", L"The PNG encoder does not support the BGRA pixel format."};
    }

    auto const* firstPixel = frame.pixels.data() +
        (static_cast<std::size_t>(crop.top) * frame.width + crop.left) * 4;
    _checkPngResult(bitmapFrame->WritePixels(height, static_cast<UINT>(strideSize),
        static_cast<UINT>(bufferSize), const_cast<BYTE*>(firstPixel)));
    _checkPngResult(bitmapFrame->Commit());
    _checkPngResult(encoder->Commit());

    STATSTG streamInfo{};
    _checkPngResult(stream->Stat(&streamInfo, STATFLAG_NONAME));
    if (streamInfo.cbSize.QuadPart > std::numeric_limits<std::size_t>::max()) {
        throw Failure{L"CAPTURE_FAILED", L"The PNG data is too large to process in memory."};
    }

    HGLOBAL memory = nullptr;
    _checkPngResult(GetHGlobalFromStream(stream.get(), &memory));
    std::unique_ptr<void, GlobalUnlocker> lockedMemory(GlobalLock(memory), GlobalUnlocker{memory});
    if (!lockedMemory) {
        throw Failure{L"CAPTURE_FAILED", L"Could not read the PNG data from memory."};
    }

    auto const* bytes = static_cast<std::uint8_t const*>(lockedMemory.get());
    std::size_t byteCount = static_cast<std::size_t>(streamInfo.cbSize.QuadPart);
    constexpr wchar_t prefix[] = L"data:image/png;base64,";
    constexpr std::size_t prefixLength = sizeof(prefix) / sizeof(prefix[0]) - 1;
    constexpr std::size_t maximumPngByteCount =
        ((std::numeric_limits<UINT32>::max() - prefixLength) / 4) * 3;
    if (byteCount > maximumPngByteCount) {
        throw Failure{L"CAPTURE_FAILED", L"The PNG data is too large to process in memory."};
    }
    std::size_t encodedLength = 4 * ((byteCount + 2) / 3);
    std::size_t urlLength = prefixLength + encodedLength;

    HSTRING_BUFFER urlBuffer = nullptr;
    wchar_t* urlCharacters = nullptr;
    HRESULT allocationResult = WindowsPreallocateStringBuffer(
        static_cast<UINT32>(urlLength), &urlCharacters, &urlBuffer);
    std::unique_ptr<std::remove_pointer_t<HSTRING_BUFFER>, decltype(&WindowsDeleteStringBuffer)>
        urlBufferOwner(urlBuffer, WindowsDeleteStringBuffer);
    _checkPngResult(allocationResult);

    std::copy_n(prefix, prefixLength, urlCharacters);
    DWORD encodedCapacity = static_cast<DWORD>(encodedLength + 1);
    DWORD encodedWritten = encodedCapacity;
    if (!CryptBinaryToStringW(bytes, static_cast<DWORD>(byteCount),
            CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF,
            urlCharacters + prefixLength, &encodedWritten)) {
        throw Failure{L"CAPTURE_FAILED", L"Could not encode the PNG data as Base64."};
    }
    if (encodedWritten != encodedLength) {
        throw Failure{L"CAPTURE_FAILED", L"Could not encode the PNG data as Base64."};
    }

    urlCharacters[urlLength] = L'\0';
    HSTRING promotedUrl = nullptr;
    HRESULT promotionResult = WindowsPromoteStringBuffer(urlBuffer, &promotedUrl);
    _checkPngResult(promotionResult);
    urlBufferOwner.release();
    return hstring(promotedUrl, winrt::take_ownership_from_abi);
}
}
