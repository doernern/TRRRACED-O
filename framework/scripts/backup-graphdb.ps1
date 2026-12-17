# Export all explicit RDF triples including named graphs.
# Run from the project directory.
# powershell -ExecutionPolicy Bypass -File .\scripts\backup-graphdb.ps1

param(
    [string]$Repository = 'trrraced',
    [string]$Url = 'http://127.0.0.1:7200',
    [string]$Destination = '.\backups'
)

$ErrorActionPreference = 'Stop'

New-Item -ItemType Directory -Force -Path $Destination |
    Out-Null

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

$exportFile = Join-Path `
    $Destination `
    "${Repository}-${stamp}.trig"

$tempFile = "${exportFile}.partial"

$uri = "$($Url.TrimEnd('/'))/repositories/$([uri]::EscapeDataString($Repository))/statements?infer=false"

try {
    Invoke-WebRequest `
        -Uri $uri `
        -Headers @{ Accept = 'application/x-trig' } `
        -OutFile $tempFile `
        -UseBasicParsing

    if ((Get-Item $tempFile).Length -lt 20) {
        throw 'Export appears empty. Verify the repository before accepting this backup.'
    }

    Move-Item -Force $tempFile $exportFile

    (Get-FileHash -Algorithm SHA256 -Path $exportFile).Hash |
        Set-Content -Encoding ASCII "${exportFile}.sha256"

    Write-Host "Backup: $exportFile"
    Write-Host "SHA-256: ${exportFile}.sha256"

} catch {
    Remove-Item `
        -ErrorAction SilentlyContinue `
        $tempFile

    throw
}