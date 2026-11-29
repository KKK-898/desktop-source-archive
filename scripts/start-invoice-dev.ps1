$ErrorActionPreference = 'Stop'
$invoiceDir = Join-Path $env:LOCALAPPDATA 'GaogeFree\invoice-dev'
$invoiceExe = Join-Path $invoiceDir 'invoice-dev.exe'
$invoiceKey = Join-Path $invoiceDir 'key'
$invoiceData = Join-Path $invoiceDir 'data'
$popplerBin = Join-Path $invoiceDir 'poppler\Library\bin'

function Test-InvoiceHelper {
    try {
        $health = Invoke-WebRequest -Uri 'http://127.0.0.1:4188/health' -UseBasicParsing -TimeoutSec 1 -MaximumRedirection 0
        return $health.StatusCode -eq 204
    } catch {
        return $false
    }
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\GaogeFreeInvoiceDevStart')
$locked = $false
try {
    try { $locked = $mutex.WaitOne(10000) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Timed out waiting for another invoice helper startup.' }
    if (Test-InvoiceHelper) {
        Write-Output 'The local invoice development helper is ready.'
        return
    }
    if (-not (Test-Path -LiteralPath $invoiceExe -PathType Leaf)) { throw 'The local invoice-dev.exe is missing.' }
    if (-not (Test-Path -LiteralPath $invoiceData -PathType Container)) { throw 'The private invoice data directory is missing.' }

    $priorKey = $env:INVOICE_DEV_KEY
    $priorData = $env:DATA_DIR
    $priorPath = $env:PATH
    try {
        if (-not $env:INVOICE_DEV_KEY) { $env:INVOICE_DEV_KEY = [IO.File]::ReadAllText($invoiceKey).Trim() }
        if (-not $env:INVOICE_DEV_KEY) { throw 'The local invoice development key is empty.' }
        $env:DATA_DIR = $invoiceData
        if (Test-Path -LiteralPath $popplerBin -PathType Container) { $env:PATH = "$popplerBin;$priorPath" }
        $helper = Start-Process -FilePath $invoiceExe -WorkingDirectory $invoiceDir -WindowStyle Hidden -PassThru
    } finally {
        $env:INVOICE_DEV_KEY = $priorKey
        $env:DATA_DIR = $priorData
        $env:PATH = $priorPath
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(8)
    do {
        if (Test-InvoiceHelper) {
            Write-Output 'The local invoice development helper is ready.'
            return
        }
        if ($helper.HasExited) { break }
        Start-Sleep -Milliseconds 150
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'The local invoice development helper did not start on 127.0.0.1:4188.'
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
