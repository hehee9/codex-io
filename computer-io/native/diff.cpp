/** @description 지정한 영역에서 달라진 픽셀을 모두 포함하는 최소 사각형 계산 */
#include "computer.hpp"
#include <cstring>

namespace cio {
bool changedBounds(PixelRows before, PixelRows after, RECT region, RECT& changed) {
    if (region.left >= region.right || region.top >= region.bottom) return false;

    LONG left = region.right;
    LONG top = region.bottom;
    LONG right = region.left;
    LONG bottom = region.top;
    size_t regionBytes = static_cast<size_t>(region.right - region.left) * 4;

    for (LONG y = region.top; y < region.bottom; ++y) {
        auto const* beforeRow = before.pixels + static_cast<size_t>(y) * before.pitch;
        auto const* afterRow = after.pixels + static_cast<size_t>(y) * after.pitch;
        auto const* beforeRegion = beforeRow + static_cast<size_t>(region.left) * 4;
        auto const* afterRegion = afterRow + static_cast<size_t>(region.left) * 4;
        if (std::memcmp(beforeRegion, afterRegion, regionBytes) == 0) continue;

        LONG first = region.left;
        while (std::memcmp(beforeRegion + static_cast<size_t>(first - region.left) * 4,
                           afterRegion + static_cast<size_t>(first - region.left) * 4, 4) == 0) {
            ++first;
        }

        LONG last = region.right - 1;
        while (last > first &&
               std::memcmp(beforeRegion + static_cast<size_t>(last - region.left) * 4,
                           afterRegion + static_cast<size_t>(last - region.left) * 4, 4) == 0) {
            --last;
        }

        if (first < left) left = first;
        if (last + 1 > right) right = last + 1;
        if (top == region.bottom) top = y;
        bottom = y + 1;
    }

    if (top == region.bottom) return false;

    changed = RECT{left, top, right, bottom};
    return true;
}
}
