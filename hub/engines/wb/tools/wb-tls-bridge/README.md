# wb-tls-bridge

Minimal Go/uTLS local `CONNECT` bridge matching the wire protocol in `hub/engines/wb/wb_upstream_pool.py`.

## Build on Windows (amd64)

```powershell
# 1. Install Go 1.22+ into D:\dev\go (if not already installed)
# 2. Build (use local proxy if direct module fetch fails):
Set-Location D:\workbuddy-qoder-trae-hub\hub\engines\wb\tools\wb-tls-bridge
$env:HTTP_PROXY = "http://127.0.0.1:7890"
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
go mod tidy
New-Item -ItemType Directory -Force -Path D:\workbuddy-qoder-trae-hub\hub\engines\wb\bin | Out-Null
go build -trimpath -ldflags "-s -w" -o D:\workbuddy-qoder-trae-hub\hub\engines\wb\bin\wb-tls-bridge-windows-amd64.exe .
```

## Verify after restart

Restart `D:\workbuddy-qoder-trae-hub` and check `logs\hub.stderr.log` for:
```
TLS: Go/uTLS bridge ready (generation 1)
```
instead of `TLS: bridge unavailable (binary_missing)`.
