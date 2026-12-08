# Windows: runs the RangeReduce demo in Docker at http://localhost:8765.
# (In WSL you can use ./start.sh instead, with the Linux binaries.)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Write-Error "Docker is needed: https://docs.docker.com/get-docker/  (or use WSL and ./start.sh)"
}
docker build --platform linux/amd64 -t rrdemo .
Start-Process "http://localhost:8765"
docker run --rm --platform linux/amd64 -p 8765:8765 rrdemo
