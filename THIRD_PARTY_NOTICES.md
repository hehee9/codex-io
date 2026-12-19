# Third-party notices

Codex IO is licensed under the [Apache License 2.0](LICENSE). The Windows x64 release includes the following third-party software under its own licenses.

## Chrome IO image processing

Chrome IO uses [sharp 0.35.6](https://github.com/lovell/sharp/tree/v0.35.6) (Copyright 2013 Lovell Fuller and others, Apache License 2.0). The Windows package includes libvips and other libraries covered by the [GNU Lesser General Public License v3](licenses/LGPL-3.0.txt) and the accompanying [GNU General Public License v3](licenses/GPL-3.0.txt).

For the full library list, license references and versions, see `README.md` and `versions.json` in `chrome-io/node_modules/@img/sharp-win32-x64/` in the release ZIP.

### Library sources

| Component | Source archive | License used by the Windows package |
| --- | --- | --- |
| libvips | [8.18.8](https://github.com/libvips/libvips/releases/download/v8.18.8/vips-8.18.8.tar.xz) | LGPLv3 |
| FriBidi | [1.0.18](https://github.com/fribidi/fribidi/releases/download/v1.0.18/fribidi-1.0.18.tar.xz) | LGPLv3 |
| GLib | [2.91.0](https://download.gnome.org/sources/glib/2.91/glib-2.91.0.tar.xz) | LGPLv3 |
| libexif | [0.6.26](https://github.com/libexif/libexif/releases/download/v0.6.26/libexif-0.6.26.tar.xz) | LGPLv3 |
| libheif | [1.23.7](https://github.com/strukturag/libheif/releases/download/v1.23.7/libheif-1.23.7.tar.gz) | LGPLv3 |
| librsvg | [2.63.4](https://download.gnome.org/sources/librsvg/2.63/librsvg-2.63.4.tar.xz) and [Cargo.lock](https://gitlab.gnome.org/GNOME/librsvg/-/raw/2.63.4/Cargo.lock) | LGPLv3 |
| Pango | [1.58.2](https://download.gnome.org/sources/pango/1.58/pango-1.58.2.tar.xz) | LGPLv3 |
| proxy-libintl | [0.5](https://github.com/frida-forks/proxy-libintl/archive/refs/tags/0.5.tar.gz) | LGPLv3 |
| Cairo | [1.18.6](https://cairographics.org/releases/cairo-1.18.6.tar.xz) | [MPL 1.1](https://www.mozilla.org/en-US/MPL/1.1/) |

### Windows build scripts and patches

The [libvips Windows build script](https://github.com/libvips/build-win64-mxe/blob/v8.18.8/build.sh) uses [MXE recipes](https://github.com/kleisauke/mxe/tree/ed10e008aa5926ab4aa9fb1226aee9e889f1aa1f) with [version overrides and patches](https://github.com/libvips/build-win64-mxe/tree/v8.18.8/build).

The [sharp-libvips packaging script](https://github.com/lovell/sharp-libvips/blob/v1.3.5/build/win.sh) takes `libvips-42.dll` from the Windows x64 web build. For `libvips-cpp-8.18.8.dll`, [sharp's build](https://github.com/lovell/sharp/blob/v0.35.6/src/binding.gyp#L16-L48) compiles the [libvips C++ sources](https://github.com/lovell/sharp-libvips/blob/v1.3.5/populate-npm-workspace.sh#L76-L89) with MSVC.

## Go executables

The IO launcher and Chrome IO native host include the [Go runtime and standard library](licenses/Go.txt). The Chrome IO host also includes [golang.org/x/sys v0.28.0](licenses/Go.txt) under the same BSD license and [go-winio v0.6.2](licenses/go-winio.txt) under the MIT license.
