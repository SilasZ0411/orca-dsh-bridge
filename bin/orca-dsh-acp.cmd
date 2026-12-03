@echo off
setlocal
node "%~dp0orca-dsh-acp.mjs" %*
exit /b %errorlevel%
