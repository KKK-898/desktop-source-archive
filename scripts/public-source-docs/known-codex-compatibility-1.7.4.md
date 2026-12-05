# Installed-Codex compatibility release authorization for 1.7.4

On 2026-12-05, in the request to publish 1.7.4, the owner explicitly directed:

> 跟上面的规则一样

For this release, that direction carries forward the previous rule that failures
of the three installed-Codex Fast, Ultra and API-mode compatibility checks may
remain nonblocking while their actual results are retained. This is conditional
authorization for the 1.7.4 attempt, not a statement that its checks have already
run or failed. It does not authorize product-code changes or establish that an
installed-Codex compatibility problem has been fixed.

The one-click release script requires the explicit
`-AcceptKnownCodexCompatibility174` switch with exactly `-Version 1.7.4` and
either `-ReleaseTag v1.7.4` or `-ReleaseTag v1.7.4-build.1`. The switch is off by
default. Other versions, case variants and unlisted build-revision tags are
rejected before configuration is read. Enabling both
the 1.7.3 and 1.7.4 switches is also rejected. The existing 1.7.3 switch, its
permitted tags and its historical records remain unchanged.

The original `v1.7.4` Linux build stopped because the upstream `continuous`
linuxdeploy AppImage plugin had been replaced and no longer matched the pinned
size and hash. The integrity check correctly rejected that changed download.
The `v1.7.4-build.1` revision updates the reviewed official tool pin and release
metadata, with the corresponding release guard, tests and documentation. Product
implementation and asset bytes are unchanged, the application version remains
1.7.4, and the original `v1.7.4` tag is retained. The new revision uses the same
version-bound compatibility authorization; it must run fresh installed checks
and does not inherit a claim of passing or failing from an earlier attempt.

The following commands still execute on every release attempt and resume:

- `npm run verify:codex-native-fast-installed`
- `npm run verify:codex-ultra-installed`
- `npm run verify:codex-api-mode-installed`

Each result remains `passed` or `failed`, with its command, original timestamps,
exception message/type and whether a failed check was explicitly accepted.
Successful checks are never recorded as accepted failures. A separate report is
saved under the ignored `release/published-1.7.4/` directory for each attempt,
and the final release report includes the same results and authorization.
Failure to save evidence still stops publication.

The `verify:local` chain includes `test:codex-api-mode`, whose eight installed
native files also run in `verify:codex-api-mode-installed`. Under this explicit
exception only, the script first requires all three fresh results and their
matching saved report. It then executes every declared `verify:local` step in
order, replacing only that duplicate API step with the existing four portable
unit-test files and the exact owner-key test
`unconfirmed scopes and malformed owner receipts never touch project data`.
The eight native files are not rerun; their actual results remain recorded by
the installed check. The reviewed API file list must still match exactly.
Missing or mismatched evidence, unknown command syntax and any other regression
failure remain fatal. Without an exception, `npm run verify:local` is unchanged.

All other release gates remain mandatory, including local regressions, build
success, private repository visibility, source privacy and completeness,
anonymous corresponding-source verification, identical public/build source
trees, signatures, remote staging, updater verification and rollback.
