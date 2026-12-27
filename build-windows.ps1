# Windows PowerShell 5.1 / PowerShell 7. Run from any working directory.
[CmdletBinding()]
param([switch]$NoOpen)

$ErrorActionPreference = 'Stop'
$originalPath = $env:Path
$originalTargetDir = $env:CARGO_TARGET_DIR
$target = 'x86_64-pc-windows-msvc'
$desktop = '@deeix/desktop'
$tauri = Join-Path $PSScriptRoot 'apps\desktop\src-tauri'
$release = Join-Path $tauri "target\$target\release"
$output = Join-Path $tauri 'target\release\bundle\portable'

function Invoke-ProjectPnpm {
    & pnpm.cmd @args
    if ($LASTEXITCODE -ne 0) {
        throw "pnpm $args failed (exit $LASTEXITCODE). See the error above."
    }
}

# Restore only known generated changes, never concurrent source edits.
function Restore-GeneratedText([string]$File, [string]$Before, [string]$Expected) {
    if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { return }
    $after = [IO.File]::ReadAllText($File)
    if ($after -cne $Before -and $after.Replace("`r`n", "`n") -ceq $Expected.Replace("`r`n", "`n")) {
        [IO.File]::WriteAllText($File, $Before, [Text.UTF8Encoding]::new($false))
    }
}

Push-Location -LiteralPath $PSScriptRoot
try {
    Write-Host '[1/5] Checking Windows x64 build tools...'
    $cargoBin = if ($env:CARGO_HOME) { Join-Path $env:CARGO_HOME 'bin' } else { Join-Path $HOME '.cargo\bin' }
    if (Test-Path -LiteralPath "$cargoBin\rustc.exe") {
        $env:Path = "$cargoBin;$env:Path"
    }
    foreach ($tool in 'node.exe', 'pnpm.cmd', 'go.exe', 'gcc.exe', 'rustc.exe', 'cargo.exe') {
        if (-not (Get-Command $tool -CommandType Application -ErrorAction SilentlyContinue)) {
            throw "Missing $tool. Install the required tool or add it to PATH and retry."
        }
    }
    $rustInfo = & rustc.exe -vV
    if ($LASTEXITCODE -ne 0 -or $rustInfo -notcontains "host: $target") {
        throw "Expected Rust host $target. Check rustup show and the Visual Studio C++ build tools."
    }
    Write-Host $rustInfo[0]
    $env:CARGO_TARGET_DIR = Join-Path $tauri 'target'

    Write-Host '[2/5] Installing locked workspace dependencies...'
    Invoke-ProjectPnpm install --frozen-lockfile
    Invoke-ProjectPnpm --filter $desktop check:version

    Write-Host '[3/5] Building the Go server...'
    # The sidecar injects its own version and commit. Avoid Go invoking git.cmd.
    $originalGoFlags = $env:GOFLAGS
    try {
        $env:GOFLAGS = "$originalGoFlags -buildvcs=false".Trim()
        & node.exe apps/desktop/scripts/build-sidecar.mjs --target $target
        if ($LASTEXITCODE -ne 0) { throw "Go server build failed (exit $LASTEXITCODE)." }
    } finally {
        $env:GOFLAGS = $originalGoFlags
    }

    Write-Host '[4/5] Building the web frontend and desktop executable...'
    $manifest = Join-Path $tauri 'Cargo.toml'
    $nextEnv = Join-Path $PSScriptRoot 'apps\web\next-env.d.ts'
    $manifestText = [IO.File]::ReadAllText($manifest)
    $nextText = [IO.File]::ReadAllText($nextEnv)
    try {
        Invoke-ProjectPnpm --filter $desktop exec tauri build --no-bundle --target $target '--' --locked
    } finally {
        Restore-GeneratedText $manifest $manifestText $manifestText
        Restore-GeneratedText $nextEnv $nextText ($nextText.Replace('./.next/dev/types/', './.next/types/'))
    }

    Write-Host '[5/5] Packaging and checking the portable ZIP...'
    $exe = Join-Path $release 'deeix-chat-desktop.exe'
    $server = Join-Path $tauri "binaries\deeix-chat-server-$target.exe"
    $version = (Get-Content -LiteralPath 'VERSION' -Raw -Encoding UTF8).Trim()
    $zip = Join-Path $output "DEEIX-Chat-$version-windows-x64-portable.zip"
    Invoke-ProjectPnpm --filter $desktop package:portable --target $target --exe $exe --sidecar $server --out-dir $output

    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($file in 'DEEIX Chat.exe', 'deeix-chat-server.exe', 'portable', 'README.txt') {
            $entry = $archive.GetEntry("DEEIX Chat/$file")
            if (-not $entry -or $entry.Length -eq 0) { throw "Missing or empty ZIP entry: $file" }
        }
    } finally {
        $archive.Dispose()
    }
    Write-Host "Build complete: $zip" -ForegroundColor Green
    if (-not $NoOpen) { & explorer.exe $output }
} catch {
    Write-Host "Build failed: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
} finally {
    $env:Path = $originalPath
    $env:CARGO_TARGET_DIR = $originalTargetDir
    Pop-Location
}
