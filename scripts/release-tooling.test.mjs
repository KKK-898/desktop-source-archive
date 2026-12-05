import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildMirrorManifest,
  canonicalServerDirectory,
  compareVersions,
  validateReleaseConfig,
} from './release-tooling.mjs'

const testPowerShell = process.env.GAOGE_RELEASE_TEST_POWERSHELL
  || (process.platform === 'win32' ? 'powershell.exe' : 'pwsh')

const baseConfig = {
  bootstrapConfigUrls: ['https://oss-one.example/config.json', 'https://oss-two.example/config.json'],
  buildRepo: 'owner/build',
  buildBranch: 'master',
  sourceBranch: 'main',
  sshHosts: {
    primary: {
      host: '203.0.113.10',
      port: 22,
      user: 'root',
      identityFile: '%USERPROFILE%/.ssh/release.pem',
    },
  },
  updateMirrors: [{
    id: 'primary',
    sshHost: 'primary',
    publicBaseUrl: 'https://api.example.com/gaogeaii/updates/',
    remoteRoot: '/var/www/updates/',
  }],
}

test('validates multi-OSS config and normalizes trailing slashes', () => {
  const result = validateReleaseConfig(baseConfig)
  assert.equal(result.bootstrapConfigUrls.length, 2)
  assert.equal(result.updateMirrors[0].publicBaseUrl, 'https://api.example.com/gaogeaii/updates')
  assert.equal(result.updateMirrors[0].remoteRoot, '/var/www/updates')
  assert.equal(result.sshHosts.primary.identityFile, '%USERPROFILE%/.ssh/release.pem')
})

test('rejects secrets and unknown SSH hosts', () => {
  assert.throws(() => validateReleaseConfig({ ...baseConfig, serverPassword: 'bad' }), /must not contain/i)
  assert.throws(() => validateReleaseConfig({
    ...baseConfig,
    updateMirrors: [{ ...baseConfig.updateMirrors[0], sshHost: 'missing' }],
  }), /Unknown sshHost/)
  assert.throws(() => validateReleaseConfig({
    ...baseConfig,
    sshHosts: {
      primary: { ...baseConfig.sshHosts.primary, identityFile: "bad\npath" },
    },
  }), /invalid characters/)
})

test('canonical directory ignores timestamps and server ordering', () => {
  const first = {
    version: 3,
    updatedAt: 'one',
    defaultServerId: 'a',
    servers: [
      { id: 'b', name: 'B', rootDomain: 'b.example', overrides: { updateBaseUrl: 'https://b.example/u' } },
      { id: 'a', name: 'A', rootDomain: 'a.example' },
    ],
  }
  const second = { ...first, updatedAt: 'two', servers: [...first.servers].reverse() }
  assert.equal(canonicalServerDirectory(first), canonicalServerDirectory(second))
})

test('builds same-host mirror manifests without changing signatures', () => {
  const result = buildMirrorManifest({
    version: '1.4.2',
    minimumVersion: '0.0.0',
    notes: 'test',
    platforms: {
      'windows-x86_64': {
        signature: 'signed',
        url: 'https://old.example/win/Gaoge-Free-latest-windows-x64-setup.exe',
      },
    },
  }, 'https://updates.example.invalid/gaogeaii/updates', '1.4.2')
  assert.equal(result.minimumVersion, '1.4.2')
  assert.equal(result.platforms['windows-x86_64'].signature, 'signed')
  assert.equal(
    result.platforms['windows-x86_64'].url,
    'https://updates.example.invalid/gaogeaii/updates/win/Gaoge-Free-latest-windows-x64-setup.exe',
  )
})

test('rejects a minimum version newer than the release', () => {
  assert.equal(compareVersions('1.4.2', '1.4.1') > 0, true)
  assert.throws(() => buildMirrorManifest({
    version: '1.4.2',
    platforms: { 'linux-x86_64': { signature: 's', url: 'https://old/linux/app.AppImage' } },
  }, 'https://api.example/updates', '1.4.3'), /cannot be newer/)
})


// Execute only the real visibility functions and parameter block, extracted by
// PowerShell's parser. Never dot-source the release entry point: all gh calls
// below are local stubs and no repository, workflow or server can be changed.
function releaseVisibilityScenario(scenario) {
  const productionScript = fileURLToPath(new URL('./one-click-release.ps1', import.meta.url))
  const harness = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:GAOGE_RELEASE_SCRIPT_UNDER_TEST, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Release script must parse without errors.' }
$names = @('Get-BuildRepoVisibility', 'Set-BuildRepoVisibility', 'Initialize-BuildRepoVisibility', 'Restore-BuildRepoPrivacy')
$definitions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | Where-Object { $names -contains $_.Name })
if ($definitions.Count -ne $names.Count) { throw 'Missing production visibility guard.' }
foreach ($definition in $definitions) { . ([scriptblock]::Create($definition.Extent.Text)) }
$script:BuildRepo = 'synthetic/no-network'
$script:BuildRepoTouched = $false
$script:KeepBuildPrivate = $true
$script:remoteVisibility = 'PRIVATE'
$script:ignoreEdit = $false
$script:readFailure = $false
$script:editFailure = $false
$script:edits = [System.Collections.Generic.List[string]]::new()
$script:messages = [System.Collections.Generic.List[string]]::new()
$script:queries = 0
function Write-Info([string]$message) { $script:messages.Add($message) }
function Invoke-Captured {
  param([string]$FilePath, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)
  if ($FilePath -ne 'gh' -or $Arguments[0] -ne 'repo' -or $Arguments[1] -ne 'view') { throw 'Unexpected external command.' }
  $script:queries += 1
  if ($script:readFailure) { throw 'Synthetic GitHub status unavailable.' }
  return $script:remoteVisibility
}
function Invoke-Checked {
  param([string]$FilePath, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)
  if ($FilePath -ne 'gh' -or $Arguments[0] -ne 'repo' -or $Arguments[1] -ne 'edit') { throw 'Unexpected external mutation.' }
  $index = [Array]::IndexOf($Arguments, '--visibility')
  if ($index -lt 0) { throw 'Missing visibility argument.' }
  $next = $Arguments[$index + 1]
  $script:edits.Add($next)
  if ($script:editFailure) { throw 'Synthetic GitHub visibility edit denied.' }
  if (-not $script:ignoreEdit) { $script:remoteVisibility = $next.ToUpperInvariant() }
}
` + scenario
  const shell = testPowerShell
  const result = spawnSync(shell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-EncodedCommand', Buffer.from(harness, 'utf16le').toString('base64'),
  ], {
    encoding: 'utf8', windowsHide: true, timeout: 60000,
    env: {
      ...process.env, GAOGE_RELEASE_SCRIPT_UNDER_TEST: productionScript,
      POWERSHELL_UPDATECHECK: 'Off', POWERSHELL_TELEMETRY_OPTOUT: '1',
    },
  })
  assert.equal(result.error, undefined, `PowerShell visibility test could not run: ${result.error?.message}`)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout.trim())
}

test('release parameter binding preserves defaults and accepts private builds with an existing minimum version', () => {
  const result = releaseVisibilityScenario(String.raw`
$probe = [scriptblock]::Create($ast.ParamBlock.Extent.Text + [Environment]::NewLine + '[pscustomobject]@{version=$Version;minimum=$MinimumVersion;privateBuild=[bool]$KeepBuildPrivate}')
$default = & $probe -Version '1.7.0'
$private = & $probe -Version '1.7.0' -MinimumVersion '1.6.3' -KeepBuildPrivate
@{default=$default;private=$private} | ConvertTo-Json -Compress
`)
  assert.deepEqual(result.default, { version: '1.7.0', minimum: '0.0.0', privateBuild: true })
  assert.deepEqual(result.private, { version: '1.7.0', minimum: '1.6.3', privateBuild: true })
})

test('private build and final cleanup confirm an already-private repository without visibility edits', () => {
  const result = releaseVisibilityScenario(String.raw`
$script:KeepBuildPrivate = $true
Initialize-BuildRepoVisibility
Restore-BuildRepoPrivacy
@{visibility=$script:remoteVisibility;edits=@($script:edits);queries=$script:queries;messages=@($script:messages)} | ConvertTo-Json -Compress
`)
  assert.equal(result.visibility, 'PRIVATE')
  assert.deepEqual(result.edits, [])
  assert.ok(result.queries >= 2, 'both preparation and cleanup must observe GitHub visibility')
  assert.equal(result.messages.length, 2)
  assert.ok(result.messages.every(message => message.includes('private')))
})

test('private mode closes an existing public repository and rejects every public fallback before mutation', () => {
  const result = releaseVisibilityScenario(String.raw`
$script:KeepBuildPrivate = $true
$script:remoteVisibility = 'PUBLIC'
Initialize-BuildRepoVisibility
$failure = ''
try { Set-BuildRepoVisibility 'public' } catch { $failure = $_.Exception.Message }
Restore-BuildRepoPrivacy
@{visibility=$script:remoteVisibility;edits=@($script:edits);queries=$script:queries;failure=$failure} | ConvertTo-Json -Compress
`)
  assert.equal(result.visibility, 'PRIVATE')
  assert.deepEqual(result.edits, ['private'])
  assert.ok(result.queries >= 3, 'the private edit and final cleanup must be read back')
  assert.match(result.failure, /KeepBuildPrivate.*forbids.*public/i)
})

test('default release remains private and disabling privacy fails before mutation', () => {
  const result = releaseVisibilityScenario(String.raw`
Initialize-BuildRepoVisibility
$defaultVisibility = $script:remoteVisibility
$script:KeepBuildPrivate = $false
$failure = ''; $publicFailure = ''
try { Initialize-BuildRepoVisibility } catch { $failure = $_.Exception.Message }
try { Set-BuildRepoVisibility 'public' } catch { $publicFailure = $_.Exception.Message }
Restore-BuildRepoPrivacy
@{defaultVisibility=$defaultVisibility;finalVisibility=$script:remoteVisibility;edits=@($script:edits);failure=$failure;publicFailure=$publicFailure} | ConvertTo-Json -Compress
`)
  assert.equal(result.defaultVisibility, 'PRIVATE')
  assert.equal(result.finalVisibility, 'PRIVATE')
  assert.deepEqual(result.edits, [])
  assert.match(result.failure, /KeepBuildPrivate cannot be disabled/i)
  assert.match(result.publicFailure, /forbids making.*public/i)
})

test('an acknowledged edit without a private readback cannot authorize a build or report cleanup success', () => {
  const result = releaseVisibilityScenario(String.raw`
$script:KeepBuildPrivate = $true
$script:remoteVisibility = 'PUBLIC'
$script:ignoreEdit = $true
$prepareFailure = ''; $cleanupFailure = ''
try { Initialize-BuildRepoVisibility } catch { $prepareFailure = $_.Exception.Message }
try { Restore-BuildRepoPrivacy } catch { $cleanupFailure = $_.Exception.Message }
@{visibility=$script:remoteVisibility;edits=@($script:edits);messages=@($script:messages);prepareFailure=$prepareFailure;cleanupFailure=$cleanupFailure} | ConvertTo-Json -Compress
`)
  assert.equal(result.visibility, 'PUBLIC')
  assert.deepEqual(result.edits, ['private', 'private'])
  assert.deepEqual(result.messages, [])
  assert.match(result.prepareFailure, /not confirmed as private/i)
  assert.match(result.cleanupFailure, /not confirmed as private/i)
})

test('unavailable visibility or a denied privacy change is an error instead of successful cleanup', () => {
  const result = releaseVisibilityScenario(String.raw`
$script:KeepBuildPrivate = $true
$script:BuildRepoTouched = $true
$script:readFailure = $true
$readErrorMessage = ''; $editErrorMessage = ''
try { Restore-BuildRepoPrivacy } catch { $readErrorMessage = $_.Exception.Message }
$script:readFailure = $false
$script:remoteVisibility = 'PUBLIC'
$script:editFailure = $true
try { Restore-BuildRepoPrivacy } catch { $editErrorMessage = $_.Exception.Message }
@{messages=@($script:messages);edits=@($script:edits);readFailure=$readErrorMessage;editFailure=$editErrorMessage} | ConvertTo-Json -Compress
`)
  assert.deepEqual(result.messages, [])
  assert.deepEqual(result.edits, ['private'])
  assert.match(result.readFailure, /status unavailable/i)
  assert.match(result.editFailure, /edit denied/i)
})

test('the real failure trap preserves the release error and surfaces unconfirmed privacy while cleaning staging', () => {
  const result = releaseVisibilityScenario(String.raw`
$script:KeepBuildPrivate = $true
$script:BuildRepoTouched = $true
$script:readFailure = $true
$script:PromotedGroups = @()
$script:cleaned = $false
function Cleanup-RemoteGroups { $script:cleaned = $true }
$traps = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.TrapStatementAst] }, $false))
if ($traps.Count -ne 1) { throw 'Expected the production release failure trap.' }
$failedRelease = [scriptblock]::Create($traps[0].Extent.Text + [Environment]::NewLine + "throw 'Synthetic workflow failed.'")
$failure = ''
try { & $failedRelease } catch { $failure = $_.Exception.Message }
@{failure=$failure;cleaned=$script:cleaned;edits=@($script:edits)} | ConvertTo-Json -Compress
`)
  assert.equal(result.cleaned, true)
  assert.deepEqual(result.edits, [])
  assert.match(result.failure, /Synthetic workflow failed/)
  assert.match(result.failure, /privacy could not be confirmed.*status unavailable/i)
})

// Run the real workflow verifier in isolated fixtures; never edit the checkout.
function checkExactCheckoutFixture(change) {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gaoge-workflow-byte-test-'))
  try {
    fs.mkdirSync(path.join(fixture, 'scripts'), { recursive: true })
    fs.cpSync(path.join(root, '.github'), path.join(fixture, '.github'), { recursive: true })
    fs.copyFileSync(path.join(root, '.gitattributes'), path.join(fixture, '.gitattributes'))
    fs.copyFileSync(path.join(root, 'scripts/verify-workflows.mjs'), path.join(fixture, 'scripts/verify-workflows.mjs'))
    change?.(fixture)
    return spawnSync(process.execPath, [path.join(fixture, 'scripts/verify-workflows.mjs')], { encoding: 'utf8', timeout: 30000, windowsHide: true })
  } finally { fs.rmSync(fixture, { recursive: true, force: true }) }
}

test('release workflows preserve exact source bytes before every checkout', () => {
  const result = checkExactCheckoutFixture()
  assert.equal(result.status, 0, result.stderr)
})

for (const workflow of ['release-build.yml', 'platform-check.yml']) {
  test(`rejects ${workflow} when checkout byte protection is missing`, () => {
    const result = checkExactCheckoutFixture((fixture) => {
      const file = path.join(fixture, '.github/workflows', workflow)
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/      - name: Preserve exact Git blob bytes\r?\n        run: git config --global core.autocrlf false\r?\n\r?\n/, ''))
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /must disable Git newline conversion before every checkout/)
  })
}

for (const attrs of ['* text eol=lf\n', '# no byte policy\n']) {
  test(`rejects attributes without exact byte preservation: ${attrs.trim()}`, () => {
    const result = checkExactCheckoutFixture((fixture) => fs.writeFileSync(path.join(fixture, '.gitattributes'), attrs))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /preserve exact LF\/CRLF blob bytes/)
  })
}

// Only load the compatibility guard/report functions, with npm intercepted.
// Real report persistence runs under a newly allocated disposable directory.
function installedCompatibilityScenario(scenario) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'gaoge-installed-release-test-'))
  const productionScript = fileURLToPath(new URL('./one-click-release.ps1', import.meta.url))
  const sourceScripts = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts
  fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ scripts: {
    'verify:local': sourceScripts['verify:local'], 'test:codex-api-mode': sourceScripts['test:codex-api-mode'],
  } }))
  const harness = String.raw`
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$tokens = $null; $parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:GAOGE_RELEASE_SCRIPT_UNDER_TEST, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count) { throw 'Release script must parse without errors.' }
$names = @('Assert-KnownCodexCompatibility', 'Get-InstalledCodexCompatibilityReport', 'Save-InstalledCodexCompatibilityReport', 'Invoke-InstalledCodexReleaseCheck', 'Invoke-LocalReleaseVerification')
$definitions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | Where-Object { $names -contains $_.Name })
if ($definitions.Count -ne $names.Count) { throw 'Missing production compatibility guard.' }
foreach ($definition in $definitions) { . ([scriptblock]::Create($definition.Extent.Text)) }
$script:Root = $env:GAOGE_RELEASE_TEST_ROOT
$script:Version = '1.7.3'
$script:ReleaseTag = 'v1.7.3'
$script:AcceptKnownCodexCompatibility173 = $false
$script:AcceptKnownCodexCompatibility174 = $false
$script:InstalledCodexChecks = @()
$script:InstalledCodexReportPath = ''
$script:Calls = @()
$script:CommandCalls = @()
$script:Warnings = @()
$script:FailChecks = @()
$script:FailExecutable = ''
function Invoke-Checked {
  param([string]$FilePath, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Arguments)
  $script:CommandCalls += [ordered]@{file=$FilePath;arguments=@($Arguments)}
  if ($FilePath -ceq 'npm' -and $Arguments.Count -eq 2 -and $Arguments[0] -ceq 'run') {
    $script:Calls += $Arguments[1]
    if ($script:FailChecks -contains $Arguments[1]) { throw "Synthetic compatibility failure: $($Arguments[1])" }
  } elseif ($FilePath -cnotin @('node', 'cargo')) { throw 'Unexpected external command.' }
  if ($script:FailExecutable -ceq $FilePath) { throw "Synthetic executable failure: $FilePath" }
}
function Write-Warning([string]$Message) { $script:Warnings += $Message }
function Write-Info([string]$Message) {}
function Run-AllInstalledChecks {
  Invoke-InstalledCodexReleaseCheck verify:codex-native-fast-installed
  Invoke-InstalledCodexReleaseCheck verify:codex-ultra-installed
  Invoke-InstalledCodexReleaseCheck verify:codex-api-mode-installed
}
$failure = ''
try {
` + scenario + String.raw`
} catch { $failure = $_.Exception.Message }
$persisted = if ($script:InstalledCodexReportPath -and (Test-Path -LiteralPath $script:InstalledCodexReportPath)) {
  $jsonParameters = @{}
  if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')) { $jsonParameters.DateKind = 'String' }
  Get-Content -Raw -LiteralPath $script:InstalledCodexReportPath | ConvertFrom-Json @jsonParameters
} else { $null }
@{failure=$failure;calls=@($script:Calls);commands=@($script:CommandCalls);warnings=@($script:Warnings);report=(Get-InstalledCodexCompatibilityReport);persisted=$persisted} | ConvertTo-Json -Compress -Depth 12
`
  try {
    const result = spawnSync(testPowerShell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', Buffer.from(harness, 'utf16le').toString('base64'),
    ], {
      encoding: 'utf8', windowsHide: true, timeout: 60000,
      env: { ...process.env, GAOGE_RELEASE_SCRIPT_UNDER_TEST: productionScript,
        GAOGE_RELEASE_TEST_ROOT: fixture, POWERSHELL_UPDATECHECK: 'Off', POWERSHELL_TELEMETRY_OPTOUT: '1' },
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return JSON.parse(result.stdout.trim())
  } finally {
    assert.ok(path.resolve(fixture).startsWith(path.resolve(os.tmpdir()) + path.sep))
    fs.rmSync(fixture, { recursive: true, force: true })
  }
}

const installedCheckNames = [
  'verify:codex-native-fast-installed', 'verify:codex-ultra-installed', 'verify:codex-api-mode-installed',
]

const compatibilityVersions = [
  { version: '1.7.3', tag: 'v1.7.3', flag: 'AcceptKnownCodexCompatibility173' },
  { version: '1.7.4', tag: 'v1.7.4', flag: 'AcceptKnownCodexCompatibility174' },
  { version: '1.7.4', tag: 'v1.7.4-build.1', flag: 'AcceptKnownCodexCompatibility174' },
]
const selectCompatibilityRelease = ({ version, tag }) => `
$script:Version = '${version}'
$script:ReleaseTag = '${tag}'
`
const enableCompatibilityRelease = release => selectCompatibilityRelease(release) + `
$script:${release.flag} = $true
`

for (const release of compatibilityVersions) {
test(`${release.tag} installed compatibility remains strict by default and persists the genuine first failure`, () => {
  const result = installedCompatibilityScenario(selectCompatibilityRelease(release) + `
$script:FailChecks = @('verify:codex-native-fast-installed')
Run-AllInstalledChecks
`)
  assert.match(result.failure, /Synthetic compatibility failure/)
  assert.deepEqual(result.calls, installedCheckNames.slice(0, 1))
  assert.equal(result.report.exceptionEnabled, false)
  assert.equal(result.report.checks[0].status, 'failed')
  assert.equal(result.report.checks[0].exceptionAccepted, false)
  assert.match(result.report.checks[0].error, /native-fast-installed/)
  assert.ok(result.report.checks[0].exceptionType)
  assert.deepEqual(result.persisted, result.report)
  assert.deepEqual(result.warnings, [])
})

test(`${release.tag} strict successful installed checks all execute and persist passed results`, () => {
  const result = installedCompatibilityScenario(selectCompatibilityRelease(release) + 'Run-AllInstalledChecks')
  assert.equal(result.failure, '')
  assert.deepEqual(result.calls, installedCheckNames)
  assert.ok(result.report.checks.every(check => check.status === 'passed'
    && check.exceptionAccepted === false && check.error === null && check.exceptionType === null))
  assert.deepEqual(result.persisted, result.report)
})

test(`explicit ${release.tag} exception executes all three failed checks and preserves failure evidence`, () => {
  const result = installedCompatibilityScenario(enableCompatibilityRelease(release) + `
$script:FailChecks = @('verify:codex-native-fast-installed', 'verify:codex-ultra-installed', 'verify:codex-api-mode-installed')
Run-AllInstalledChecks
`)
  assert.equal(result.failure, '')
  assert.deepEqual(result.calls, installedCheckNames)
  assert.equal(result.warnings.length, 3)
  assert.equal(result.report.exceptionEnabled, true)
  assert.equal(result.report.version, release.version)
  assert.equal(result.report.tag, release.tag)
  assert.equal(result.report.authorization, `scripts/public-source-docs/known-codex-compatibility-${release.version}.md`)
  assert.deepEqual(result.report.checks.map(check => check.check), installedCheckNames)
  for (const check of result.report.checks) {
    assert.equal(check.status, 'failed')
    assert.equal(check.exceptionAccepted, true)
    assert.match(check.error, /Synthetic compatibility failure/)
    assert.ok(check.exceptionType)
    assert.equal(check.command, `npm run ${check.check}`)
    assert.ok(Number.isFinite(Date.parse(check.startedAt)) && Number.isFinite(Date.parse(check.completedAt)))
  }
  assert.deepEqual(result.persisted, result.report)
  assert.ok(result.report.reportPath.replaceAll('\\', '/').includes(`/release/published-${release.version}/`))
  assert.match(path.basename(result.report.reportPath), /^installed-codex-compatibility-[a-f0-9]{32}\.json$/)
})

test(`explicit ${release.tag} exception does not relabel successful checks as accepted failures`, () => {
  const result = installedCompatibilityScenario(enableCompatibilityRelease(release) + `
$script:FailChecks = @('verify:codex-ultra-installed')
Run-AllInstalledChecks
`)
  assert.equal(result.failure, '')
  assert.deepEqual(result.calls, installedCheckNames)
  assert.deepEqual(result.report.checks.map(check => [check.status, check.exceptionAccepted]),
    [['passed', false], ['failed', true], ['passed', false]])
})
}

test('explicit 1.7.3-build.2 exception keeps the immutable revision and genuine failed results', () => {
  const result = installedCompatibilityScenario(`
$script:AcceptKnownCodexCompatibility173 = $true
$script:ReleaseTag = 'v1.7.3-build.2'
$script:FailChecks = @('verify:codex-native-fast-installed', 'verify:codex-ultra-installed', 'verify:codex-api-mode-installed')
Run-AllInstalledChecks
`)
  assert.equal(result.failure, '')
  assert.deepEqual(result.calls, installedCheckNames)
  assert.equal(result.report.version, '1.7.3')
  assert.equal(result.report.tag, 'v1.7.3-build.2')
  assert.equal(result.report.exceptionEnabled, true)
  assert.equal(result.warnings.length, 3)
  assert.ok(result.report.checks.every(check => check.status === 'failed'
    && check.exceptionAccepted === true && /Synthetic compatibility failure/.test(check.error)))
  assert.deepEqual(result.persisted, result.report)
})

for (const [version, tag] of [['1.7.2', 'v1.7.2'], ['1.7.4', 'v1.7.4'], ['1.7.3', 'v1.7.3-build.3'], ['1.7.3', 'V1.7.3']]) {
  test(`compatibility exception refuses ${version}/${tag} before executing checks or recording acceptance`, () => {
    const result = installedCompatibilityScenario(`
$script:AcceptKnownCodexCompatibility173 = $true
$script:Version = '${version}'
$script:ReleaseTag = '${tag}'
Run-AllInstalledChecks
`)
    assert.match(result.failure, /applies only to Version 1\.7\.3 and ReleaseTag v1\.7\.3/)
    assert.deepEqual(result.calls, [])
    assert.deepEqual(result.report.checks, [])
    assert.equal(result.persisted, null)
  })
}

for (const [version, tag] of [
  ['1.7.3', 'v1.7.3'], ['1.7.5', 'v1.7.5'], ['1.7.4', 'v1.7.4-build.2'],
  ['1.7.4', 'v1.7.4-build.01'], ['1.7.4', 'v1.7.4-BUILD.1'], ['1.7.4', 'V1.7.4'],
  ['1.7.4', 'v1.7.3'], ['1.7.5', 'v1.7.4-build.1'],
]) {
  test(`1.7.4 compatibility exception refuses ${version}/${tag} before executing checks or recording acceptance`, () => {
    const result = installedCompatibilityScenario(enableCompatibilityRelease({
      version, tag, flag: 'AcceptKnownCodexCompatibility174',
    }) + 'Run-AllInstalledChecks')
    assert.match(result.failure, /applies only to Version 1\.7\.4 and ReleaseTag v1\.7\.4/)
    assert.deepEqual(result.calls, [])
    assert.deepEqual(result.report.checks, [])
    assert.equal(result.persisted, null)
  })
}

for (const release of compatibilityVersions) {
test(`${release.tag} refuses simultaneous version-specific exceptions`, () => {
  const result = installedCompatibilityScenario(selectCompatibilityRelease(release) + `
$script:AcceptKnownCodexCompatibility173 = $true
$script:AcceptKnownCodexCompatibility174 = $true
Run-AllInstalledChecks
`)
  assert.match(result.failure, /Only one version-specific/)
  assert.deepEqual(result.calls, [])
  assert.deepEqual(result.report.checks, [])
  assert.equal(result.persisted, null)
})

test(`the ${release.tag} compatibility exception cannot accept an unrelated command`, () => {
  const result = installedCompatibilityScenario(enableCompatibilityRelease(release) + `
Invoke-InstalledCodexReleaseCheck verify:local
`)
  assert.notEqual(result.failure, '')
  assert.deepEqual(result.calls, [])
  assert.equal(result.persisted, null)
})

test(`${release.tag} accepted compatibility failure still stops when durable evidence cannot be saved`, () => {
  const result = installedCompatibilityScenario(enableCompatibilityRelease(release) + `
$script:FailChecks = @('verify:codex-native-fast-installed')
function Save-InstalledCodexCompatibilityReport { throw 'Synthetic evidence write failure.' }
Run-AllInstalledChecks
`)
  assert.match(result.failure, /evidence write failure/)
  assert.deepEqual(result.calls, installedCheckNames.slice(0, 1))
  assert.deepEqual(result.warnings, [])
})
}

test('compatibility opt-in is validated before config and final report includes its truthful results', () => {
  const source = fs.readFileSync(fileURLToPath(new URL('./one-click-release.ps1', import.meta.url)), 'utf8')
  assert.match(source, /\[switch\]\s+\$AcceptKnownCodexCompatibility173\s*,/)
  assert.match(source, /\[switch\]\s+\$AcceptKnownCodexCompatibility174\s*\)/)
  assert.match(source, /Set-Location \$script:Root\s+Assert-KnownCodexCompatibility\s+Assert-VersionOrder/)
  assert.match(source, /installedCodexCompatibility = Get-InstalledCodexCompatibilityReport/)
  for (const name of installedCheckNames) {
    assert.equal(source.split(`Invoke-InstalledCodexReleaseCheck ${name}`).length - 1, 1)
  }
})

for (const release of compatibilityVersions) {
test(`${release.tag} default local release verification keeps the original npm command`, () => {
  const result = installedCompatibilityScenario(selectCompatibilityRelease(release) + 'Invoke-LocalReleaseVerification')
  assert.equal(result.failure, '')
  assert.deepEqual(result.commands, [{ file: 'npm', arguments: ['run', 'verify:local'] }])
})

const prepareInstalledCompatibility = enableCompatibilityRelease(release) + `
$script:FailChecks = @('verify:codex-native-fast-installed', 'verify:codex-ultra-installed', 'verify:codex-api-mode-installed')
Run-AllInstalledChecks
$script:Calls = @()
$script:CommandCalls = @()
$script:FailChecks = @()
`
const apiPortableFiles = ['scripts/codex-api-mode-runtime.test.cjs', 'scripts/codex-api-mode-bindings.test.cjs',
  'scripts/codex-api-mode-feedback.test.mjs', 'scripts/codex-login-lifecycle.test.mjs']
const ownerKeyPortableArguments = ['--test',
  '--test-name-pattern=^unconfirmed scopes and malformed owner receipts never touch project data$',
  'scripts/codex-api-project-owner-key.test.cjs']

test(`${release.tag} local verification preserves every declared step and replaces only duplicate installed API checks`, () => {
  const result = installedCompatibilityScenario(prepareInstalledCompatibility + 'Invoke-LocalReleaseVerification')
  assert.equal(result.failure, '')
  const chain = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts['verify:local']
  const expected = chain.split(/\s*&&\s*/).flatMap(command => {
    if (command === 'npm run test:codex-api-mode') return [
      { file: 'node', arguments: ['--test', ...apiPortableFiles] },
      { file: 'node', arguments: ownerKeyPortableArguments },
    ]
    if (command === 'cargo check --manifest-path src-tauri/Cargo.toml') return [
      { file: 'cargo', arguments: ['check', '--manifest-path', 'src-tauri/Cargo.toml'] },
    ]
    assert.match(command, /^npm run [A-Za-z0-9][A-Za-z0-9:_-]*$/)
    return [{ file: 'npm', arguments: ['run', command.slice('npm run '.length)] }]
  })
  assert.deepEqual(result.commands, expected)
  assert.ok(result.report.checks.every(check => check.status === 'failed' && check.exceptionAccepted))
  assert.deepEqual(result.persisted, result.report)
})

test(`${release.tag} saved compatibility evidence preserves exact timestamp offsets and fractional trailing zeros`, () => {
  const startedAt = '2026-11-29T09:15:02.1234000+00:00'
  const completedAt = '2026-11-29T17:15:03.0000000+08:00'
  const result = installedCompatibilityScenario(prepareInstalledCompatibility + `
$script:ReleaseTag = '${release.version === '1.7.3' ? 'v1.7.3-build.2' : release.tag}'
foreach ($check in $script:InstalledCodexChecks) {
  $check.startedAt = '${startedAt}'
  $check.completedAt = '${completedAt}'
}
Save-InstalledCodexCompatibilityReport
Invoke-LocalReleaseVerification
`)
  assert.equal(result.failure, '')
  assert.ok(result.commands.length > 0)
  assert.equal(result.report.tag, release.version === '1.7.3' ? 'v1.7.3-build.2' : release.tag)
  for (const check of result.report.checks) {
    assert.equal(check.startedAt, startedAt)
    assert.equal(check.completedAt, completedAt)
    assert.equal(check.status, 'failed')
    assert.equal(check.exceptionAccepted, true)
  }
  assert.deepEqual(result.persisted, result.report)
})

for (const [name, change] of [
  ['missing checks', '$script:InstalledCodexChecks = @()'],
  ['missing saved evidence', '$script:InstalledCodexReportPath = ""'],
  ['different current result', '$script:InstalledCodexChecks[0].error = "substituted"'],
  ['unaccepted failed check', '$script:InstalledCodexChecks[0].exceptionAccepted = $false'],
  ['duplicate check', '$script:InstalledCodexChecks[1].check = $script:InstalledCodexChecks[0].check'],
]) {
  test(`${release.tag} duplicate API exception rejects ${name} before local verification`, () => {
    const result = installedCompatibilityScenario(prepareInstalledCompatibility + change + '\nInvoke-LocalReleaseVerification')
    assert.notEqual(result.failure, '')
    assert.deepEqual(result.commands, [])
  })
}

for (const [name, change] of [
  ['unknown shell command', '$package.scripts."verify:local" += " && echo bypass"'],
  ['npm command injection', '$package.scripts."verify:local" = $package.scripts."verify:local".Replace("npm run build", "npm run build; echo bypass")'],
  ['recursive local verification', '$package.scripts."verify:local" = $package.scripts."verify:local".Replace("npm run build", "npm run verify:local")'],
  ['missing API step', '$package.scripts."verify:local" = $package.scripts."verify:local".Replace("npm run test:codex-api-mode && ", "")'],
  ['duplicate API step', '$package.scripts."verify:local" = $package.scripts."verify:local".Replace("npm run test:codex-api-mode", "npm run test:codex-api-mode && npm run test:codex-api-mode")'],
  ['missing final Cargo step', '$package.scripts."verify:local" = $package.scripts."verify:local".Replace(" && cargo check --manifest-path src-tauri/Cargo.toml", "")'],
  ['changed API coverage', '$package.scripts."test:codex-api-mode" += " scripts/new-api-regression.test.cjs"'],
]) {
  test(`${release.tag} duplicate API exception rejects ${name} before executing any local step`, () => {
    const result = installedCompatibilityScenario(prepareInstalledCompatibility + `
$packagePath = Join-Path $script:Root 'package.json'
$package = Get-Content -LiteralPath $packagePath -Raw | ConvertFrom-Json
${change}
$package | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $packagePath -Encoding UTF8
Invoke-LocalReleaseVerification
`)
    assert.notEqual(result.failure, '')
    assert.deepEqual(result.commands, [])
  })
}

for (const failure of ['test:aggregate-login', 'test:codex-paste', 'node', 'cargo']) {
  test(`${release.tag} compatibility acceptance never swallows local ${failure} failure`, () => {
    const change = ['node', 'cargo'].includes(failure)
      ? `$script:FailExecutable = '${failure}'` : `$script:FailChecks = @('${failure}')`
    const result = installedCompatibilityScenario(prepareInstalledCompatibility + change + '\nInvoke-LocalReleaseVerification')
    assert.match(result.failure, /Synthetic .*failure/)
    assert.ok(result.commands.length > 0)
    const final = result.commands.at(-1)
    if (['node', 'cargo'].includes(failure)) assert.equal(final.file, failure)
    else assert.deepEqual(final, { file: 'npm', arguments: ['run', failure] })
  })
}
}
