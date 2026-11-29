# Known installed-Codex compatibility exception for 1.7.3

On 2026-11-29, after the installed-Codex Fast, Ultra and API-mode checks had
reported failures, the owner explicitly directed:

> 不阻断 继续发布更新版本1.7.3

This direction accepts those three failed compatibility checks for this release;
it does not describe them as passed or authorize changes to product code.
The tested application source and asset bytes remain unchanged.

The one-click release script requires the explicit
`-AcceptKnownCodexCompatibility173` switch together with exactly
`-Version 1.7.3` and either `-ReleaseTag v1.7.3` or
`-ReleaseTag v1.7.3-build.2`. Without that switch, failed installed-Codex
checks still stop publication. Other versions and build-revision tags cannot
use this exception.

The first cloud build of `v1.7.3` failed in release tooling: PowerShell JSON
timestamp conversion changed report strings on macOS/Linux, and Windows
PowerShell's archive module failed to extract the verified NSIS tools.
The interim public `v1.7.3-build.1` snapshot was not built or deployed because
its package source-link metadata still named the original tag. Both earlier
public tags remain unchanged. The `v1.7.3-build.2` revision corrects release
tooling, its tests and documentation, and sets `package.json`'s
`sourceReleaseTag` to the exact corresponding-source revision. It preserves the
tested product implementation and assets. This is the same 1.7.3 release direction and
accepted compatibility scope, not a new claim of installed compatibility.

The following commands still execute on every release attempt and resume:

- `npm run verify:codex-native-fast-installed`
- `npm run verify:codex-ultra-installed`
- `npm run verify:codex-api-mode-installed`

Each result remains `passed` or `failed`, with its command, timestamps, exception
message/type and whether the failed check was explicitly accepted. A separate
local report is written under the ignored `release/published-1.7.3/` directory
for each attempt, and the final release report includes the results and exception.
Failing to save that evidence still stops publication.

The `verify:local` chain includes `test:codex-api-mode`, whose eight installed
native files also run in `verify:codex-api-mode-installed`. Under this explicit
exception only, the release script first requires all three fresh installed-check
results and their matching saved report. It then executes every `verify:local`
step in the declared order, replacing only that duplicate API step with its four
portable unit-test files and the exact owner-key test
`unconfirmed scopes and malformed owner receipts never touch project data`.
The eight native files are not rerun: their actual results remain recorded by the
installed check. The API test command must still match the reviewed file list,
and unknown command syntax or any other test failure remains fatal. Without the
exception, the original `npm run verify:local` command executes unchanged.

These installed-package checks did not establish complete Fast, Ultra and
API-mode compatibility with the currently installed Codex package. In particular,
the release notes retain the observed Windows Codex 26.1120.50957 limitation:
API-key use of 6.2 Astra exposes Ultra reasoning but does not show the native
Fast button. This release does not claim that this limitation has been fixed.

All other release gates remain mandatory, including local regressions, build
success, private repository visibility, source privacy and completeness,
anonymous corresponding-source verification, identical public/build source
trees, signatures, remote staging, updater verification and rollback.
