@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0hub-ctl.ps1" foreground %*
