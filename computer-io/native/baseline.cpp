/** @description XPRESS 압축 기준 화면 저장 및 조회 */
#include "computer.hpp"
#include <compressapi.h>
#include <cstddef>
#include <string>
#include <type_traits>
#include <utility>

namespace cio {
namespace {
Failure _compressionFailure(wchar_t const* operation, DWORD error) {
    std::wstring message(operation);
    message += L" Windows error ";
    message += std::to_wstring(error);
    return {L"CAPTURE_FAILED", winrt::hstring(message)};
}
}

Baseline::Baseline(Frame&& frame) : width(frame.width), height(frame.height) {
    size_t const rawSize = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
    auto compressed = std::make_unique_for_overwrite<uint8_t[]>(rawSize);

    SIZE_T compressedSize = 0;
    bool didCompress = false;
    {
        COMPRESSOR_HANDLE rawHandle{};
        if (!CreateCompressor(COMPRESS_ALGORITHM_XPRESS, nullptr, &rawHandle)) {
            throw _compressionFailure(L"Failed to start baseline compression.", GetLastError());
        }

        std::unique_ptr<std::remove_pointer_t<COMPRESSOR_HANDLE>, decltype(&CloseCompressor)> handle(
            rawHandle, CloseCompressor);
        if (!Compress(handle.get(), frame.pixels.data(), rawSize, compressed.get(), rawSize, &compressedSize)) {
            DWORD const error = GetLastError();
            if (error != ERROR_INSUFFICIENT_BUFFER) {
                throw _compressionFailure(L"Failed to compress the baseline image.", error);
            }
        } else {
            didCompress = true;
        }
    }

    if (didCompress && compressedSize < rawSize) {
        storage.assign(compressed.get(), compressed.get() + compressedSize);
    } else {
        storage = std::move(frame.pixels);
    }
}

PixelRows Baseline::view(std::unique_ptr<uint8_t[]>& decoded) const {
    size_t const rawSize = static_cast<size_t>(width) * static_cast<size_t>(height) * 4;
    size_t const pitch = static_cast<size_t>(width) * 4;
    if (storage.size() == rawSize) return {storage.data(), pitch};

    decoded = std::make_unique_for_overwrite<uint8_t[]>(rawSize);
    SIZE_T decodedSize = 0;
    {
        DECOMPRESSOR_HANDLE rawHandle{};
        if (!CreateDecompressor(COMPRESS_ALGORITHM_XPRESS, nullptr, &rawHandle)) {
            throw _compressionFailure(L"Failed to decompress the baseline image.", GetLastError());
        }

        std::unique_ptr<std::remove_pointer_t<DECOMPRESSOR_HANDLE>, decltype(&CloseDecompressor)> handle(
            rawHandle, CloseDecompressor);
        if (!Decompress(handle.get(), storage.data(), storage.size(), decoded.get(), rawSize, &decodedSize)) {
            DWORD const error = GetLastError();
            throw _compressionFailure(L"Failed to decompress the baseline image.", error);
        }
        if (decodedSize != rawSize) {
            throw Failure{L"CAPTURE_FAILED", L"The decompressed baseline image has an invalid size."};
        }
    }
    return {decoded.get(), pitch};
}
}
