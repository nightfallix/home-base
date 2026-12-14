@echo off
rem Lets your phone open Home Base through Tailscale (only your own devices can reach it).
set "TS=tailscale"
where tailscale >nul 2>nul || set "TS=%ProgramFiles%\Tailscale\tailscale.exe"
if not exist "%TS%" if not "%TS%"=="tailscale" (echo Tailscale isn't installed. Get it from https://tailscale.com/download , sign in, then run this again. & pause & exit /b 1)
"%TS%" serve --bg http://127.0.0.1:4321
if errorlevel 1 (echo. & echo If it asked you to enable HTTPS, click the link it showed, turn it on, and run this file again. & pause & exit /b 1)
echo.
echo Done! Open the https address shown above on your phone (with Tailscale turned on there).
"%TS%" serve status
pause
