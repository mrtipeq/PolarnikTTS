@echo off
rem PolarnikTTS one-step installer for Windows 10/11: double-click this file.
rem It downloads and runs install-windows.ps1 from GitHub (no administrator rights needed).
title PolarnikTTS installer
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; irm https://raw.githubusercontent.com/mrtipeq/PolarnikTTS/main/install-windows.ps1 | iex"
