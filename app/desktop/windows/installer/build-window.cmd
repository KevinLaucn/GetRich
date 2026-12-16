@echo off
setlocal
call "%~1" x86 >nul
if errorlevel 1 exit /b 1
pushd "%~dp0.generated"
cl.exe /nologo /utf-8 /std:c++17 /O2 /MT /EHsc /LD /I. /Fe:BrandWindow.dll ..\brand-window.cpp user32.lib gdi32.lib comctl32.lib /link /EXPORT:Attach /DYNAMICBASE /NXCOMPAT
if errorlevel 1 exit /b 1
dumpbin.exe /nologo /exports BrandWindow.dll | findstr.exe /R /C:" Attach"
set "result=%errorlevel%"
popd
exit /b %result%
