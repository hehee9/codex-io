@echo off
rem @description Computer IO x64 Windows build
setlocal

for %%I in ("%~dp0..") do set "PROJECT_DIR=%%~fI"
set "NATIVE_DIR=%PROJECT_DIR%\native"
set "DIST_DIR=%PROJECT_DIR%\dist"
set "VS_INSTALLER=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer"
set "VSWHERE=%VS_INSTALLER%\vswhere.exe"
set "PATH=%VS_INSTALLER%;%PATH%"
set "BUILD_EXIT=0"
set "VS_INSTALLATION="

pushd "%PROJECT_DIR%" >nul
if errorlevel 1 goto :directory_failed
if not exist "%VSWHERE%" goto :vswhere_missing
for /f "usebackq tokens=* delims=" %%I in (`"%VSWHERE%" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS_INSTALLATION=%%I"
if not defined VS_INSTALLATION goto :vs_missing
set "VCVARS64=%VS_INSTALLATION%\VC\Auxiliary\Build\vcvars64.bat"
if not exist "%VCVARS64%" goto :vcvars_missing
call "%VCVARS64%"
if errorlevel 1 goto :failed
if not exist "%NATIVE_DIR%\*.cpp" goto :sources_missing
if not exist "%DIST_DIR%" mkdir "%DIST_DIR%"
if errorlevel 1 goto :failed

set "SOURCES="
for %%F in ("%NATIVE_DIR%\*.cpp") do call :append_source "native\%%~nxF"

cl /nologo /std:c++20 /EHsc /utf-8 /permissive- /O2 /DUNICODE /D_UNICODE /MP /Fo"%DIST_DIR%\\" /Fe"%DIST_DIR%\computer-io.exe" %SOURCES% /link windowsapp.lib user32.lib gdi32.lib d3d11.lib dxgi.lib dwmapi.lib ole32.lib oleaut32.lib Uiautomationcore.lib windowscodecs.lib crypt32.lib shell32.lib shlwapi.lib propsys.lib uuid.lib runtimeobject.lib bcrypt.lib advapi32.lib cabinet.lib
set "BUILD_EXIT=%ERRORLEVEL%"
goto :finish

:append_source
set "SOURCES=%SOURCES% "%~1""
exit /b

:directory_failed
echo ERROR: Could not enter the project directory.
set "BUILD_EXIT=1"
goto :finish_without_popd

:vcvars_missing
echo ERROR: vcvars64.bat was not found under the selected Visual Studio installation "%VS_INSTALLATION%".
set "BUILD_EXIT=1"
goto :finish

:vswhere_missing
echo ERROR: vswhere.exe was not found under "%VS_INSTALLER%".
set "BUILD_EXIT=1"
goto :finish

:vs_missing
echo ERROR: No Visual Studio installation with the VC x86/x64 tools was found. Install Visual Studio or its C++ build tools.
set "BUILD_EXIT=1"
goto :finish

:sources_missing
echo ERROR: No C++ source files were found under native.
set "BUILD_EXIT=1"
goto :finish

:failed
set "BUILD_EXIT=%ERRORLEVEL%"

:finish
popd
:finish_without_popd
endlocal & exit /b %BUILD_EXIT%
