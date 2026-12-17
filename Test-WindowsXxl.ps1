# Generates a short local speech sample without touching Subtitle Edit's files.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Engine,
    [Parameter(Mandatory)][string]$ModelDir,
    [string]$Python = 'python.exe'
)
$ErrorActionPreference = 'Stop'
$Engine = (Resolve-Path -LiteralPath $Engine).Path
$ModelDir = (Resolve-Path -LiteralPath $ModelDir).Path
$modelNames = @('large-v3','faster-whisper-large-v3')
$installedModel = Get-ChildItem -LiteralPath $ModelDir -Filter model.bin -Recurse -File |
    Where-Object { $p = $_.FullName; $modelNames | Where-Object { $p -match [regex]::Escape($_) } } |
    Select-Object -First 1
if (-not $installedModel) { throw 'Supply the models directory already holding a large-v3 model.' }
$root = Join-Path ([IO.Path]::GetTempPath()) ('titan-xxl-check-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
try {
    $gpu = Get-Command nvidia-smi.exe -ErrorAction Stop
    & $gpu.Source --query-gpu=name,driver_version --format=csv,noheader
    if ($LASTEXITCODE) { throw 'NVIDIA driver check failed.' }
    $wav = Join-Path $root 'check.wav'
    Add-Type -AssemblyName System.Speech
    $speech = [System.Speech.Synthesis.SpeechSynthesizer]::new()
    try {
        $speech.SetOutputToWaveFile($wav)
        $speech.Speak('This is a short subtitle transcription check. The worker runs directly on Windows.')
    } finally { $speech.Dispose() }
    & $Python (Join-Path $PSScriptRoot 'worker.py') --engine $Engine --model-dir $ModelDir --spool $root --smoke $wav
    if ($LASTEXITCODE) { throw 'Native XXL CUDA smoke test failed.' }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force
}
