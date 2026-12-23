# Changelog

## Unreleased

### Docs

- Note that Cursor is also called Grok Build in the README, website, and marketplace metadata. Extension id, command ids, settings keys, and local Cursor data paths are unchanged

### Changes

- User-facing copy (status bar, output channel, settings, and sign-in hints) mentions Grok Build next to Cursor where the IDE is named

## 1.0.0

### Changes

- CI verifies on Windows as well as Ubuntu. Ubuntu keeps the required check name. The WAL sidecar test reads a token from a database sqlite3 wrote and left only in the sidecar, and it now waits until that process exits before deleting the temp directory, so Windows no longer fails the cleanup with EPERM (#121)
- SQLite page fixtures used by that reader commit in one transaction, so the interior-page and unindexed tests finish within the Windows time limit (#123)
- `docs/` is left out of the VSIX. The package is the extension, not the website (#121)
- The debug-only Probe Daily Usage command is removed. `GetAggregatedUsageEvents` can match spend for a single window, but each response is one model aggregate in cents, not a 14-day series of auto/api percents, so it cannot fill the history chart (#123)

### Accessibility

- Usage meters expose a progress bar name, value, min, and max, and the projection ghost stays decorative. Back is named for where it returns, and the session-token actions sit in a named group. Loading and errors update one polite live region only when the text changes. Focus uses the theme ring, and transitions stop when reduced motion is requested. The sidebar looks the same (#122)

### Docs

- README rewritten in English from the current source: install, features, settings, commands, how the session token is read, and troubleshooting. Stale 0.3.x notes are removed. The last-hour row is an outdated sample when sampling paused, and a leftover `sessionToken` setting is copied into SecretStorage only when no override is already stored (#125)
- Marketplace description and keywords cover the status bar, on-demand spend, and git-aware windows (#125)
- From 1.0.0, commands and `cursorPlanUsage.*` settings are the stable surface. A breaking change is deprecated in this changelog and kept until the next minor release. Internals, webview markup, and logs are not covered (#125)

### Known limitations

- History starts recording at installation. Days before that are not backfilled (#123)

## 0.9.0

### Features

- Included plan spend under the plan title when both amounts are present (`$3.40 / $20.00 included`). Percent bars stay the primary readout, and the line is omitted when either amount is missing (#106)

### Fixes

- Clear Session Token shows a SecretStorage delete failure on the settings page instead of treating the token as cleared (#107)
- The error screen's Refresh button is enabled again when a refresh settles, including when the same error is returned (#108)
- Last refreshed and the status bar countdown advance on a poll whose usage percentages did not change (#109)
- A stalled usage fetch is aborted after 15 seconds, so later refreshes are not blocked (#110)
- `pollIntervalSeconds` above 2147483 seconds is rejected on save, and the poll delay is clamped so `setTimeout` cannot overflow and fire immediately (#111)
- A configured idle poll is used down to the 12 second gap between usage requests, instead of being raised to 30 seconds (#112)
- A negative `pollIntervalSeconds` is treated as adaptive (`0`), matching the value the settings page shows (#113)
- Local setting edits no longer force a usage fetch. Only `apiBaseUrl` does. Alert and budget edits are rechecked from the snapshot already in memory (#114)
- A failed settings save is posted again when that field is blurred without another edit (#115)
- An unresolved default branch stays unknown and is not cached as `main`. A classic HEAD name does not stick once refs can be read (#105)
- GetPlanInfo is cached by membership for one hour, and fetched again when the membership or access token changes, so a usage refresh does not wait on it every time (#116)
- Startup performs one usage fetch when a git repo is open. A second fetch runs only when the in-flight snapshot was recorded before a branch or commit key existed (#117)
- The session token is sent only to `https://api2.cursor.sh`. `apiBaseUrl` is application-scoped and restricted, so a workspace cannot choose the host (#118)
- WAL `state.vscdb` auth keys are read in place. A full copy is only a fallback for a file of 32 MiB or smaller that could not be parsed (#119)

### Docs

- README and the landing page state that the API host is locked to `https://api2.cursor.sh`, and the README notes that `state.vscdb` is read in place (#118, #119)

## 0.8.0

### Features

- Settings page in the Plan Usage sidebar, opened from the gear in the sidebar, the gear on the view title, or **Plan Usage: Open Settings** (#83, #85)

### Fixes

- Git context watcher stops after dispose and catches activation failures (#87)

### Changes

- License changed to GPL-3.0 (#84)

### Docs

- Landing page covers the settings page (#86)

## 0.7.0

### Features

- On-demand meter between Other Models and the usage windows: spend against the per-user cap set in Cursor (`$3.40 / $20.00`, percent of limit, and what is left). Shows `Off` when on-demand is disabled and spend only when the cap is unlimited. Read from `spendLimitUsage` in Cursor's usage response (#80)
- Threshold alerts (`cursorPlanUsage.alertThresholds`) cover the on-demand cap too, once per threshold per billing cycle (#80)

## 0.6.0

### Features

- `Plan Usage: Export Usage (CSV)` saves the daily history (up to 35 days) with peak Cursor Models and Other Models percents. No tokens or account data (#54)
- `Plan Usage: Copy Diagnostics` copies versions, platform, token origin and expiry (never the value), the last error kind, and recent debug lines when debug is on. Every line is redacted, including email addresses (#55)

### Internal

- The `state.vscdb` path is resolved by a pure function, so macOS and Linux paths are covered by tests on any host. Real-machine checks on those OSes are still manual (#56)

## 0.5.0

### Features

- Optional monthly budget: `cursorPlanUsage.monthlyBudgetPercent` warns once per cycle, per meter, when the end-of-cycle projection passes it. Off by default. Projections start after 5% of the cycle (#51)
- Warning 24h before the session token expires, once per token. Follows `cursorPlanUsage.alerts` (#52)
- Collapsed "History" block below the footer: daily gain for Cursor Models and Other Models over the last 14 days. Days without a previous recorded day show as gaps. The top of the panel is unchanged (#53)

## 0.4.1

### Fixes

- A usage response with an empty `planUsage` and a billing cycle end now shows 0% instead of an error. Unknown fields still show an error (#49)

### Pipeline

- CI and release run on `ubuntu-24.04` instead of `ubuntu-latest` (#50)

## 0.4.0

### Features

- Burn-rate estimate under each meter: the rate from the last hour and the time to 100%, or a note that the cycle resets first. It is an estimate: the rate is extrapolated from one hour and can change quickly. Not shown when the last-hour window is outdated (#29)

## 0.3.7

### Features

- Warnings when Cursor Models or Other Models usage crosses a threshold (default 80% and 95%). Each threshold fires once per meter per billing cycle. Set `cursorPlanUsage.alerts` to `false` to turn them off, or `cursorPlanUsage.alertThresholds` to change the percentages (#22)
- Time until the billing cycle resets, shown in the panel (ticks every 30s) and in the status bar tooltip (#23)

## 0.3.6

### Features

- The footer shows where the session token came from (Cursor local DB or Session Token override), whether it was decrypted, and how long until it expires (#19)
- Failures show a title, detail, and hint per kind: missing token, expired token, rejected token, decrypt failure, unexpected response, API error (#20)
- `cursorPlanUsage.debug` (off by default) writes refresh, API status, and token-source lines to the "Cursor Plan Usage" output channel. Secrets are redacted (#21)

## 0.3.5

### Fixes

- The cached session token is re-read when Cursor writes `state.vscdb`, at most once a minute, so a rotated token is picked up (#17)
- Windows: failures that come from PowerShell (blocked by AppLocker or WDAC, timed out, or exited) name the cause and point to Set Session Token (#26)

### Dependencies

- `npm audit` reports 0 vulnerabilities. Dev tooling moved to `@vscode/vsce` 4 and `esbuild` 0.28, with a `minimatch` override (#18)

## 0.3.4

### Fixes

- A usage response with no percent fields (schema change) now shows an error instead of 0% (#27)
- Expired session tokens are rejected before any request, with a specific message instead of a 401 (#28)

### Pipeline

- CI packages the extension on pull requests, so packaging failures show before a tag is pushed (#24)
- Release: the GitHub Release is created before publishing to Open VSX. If Open VSX fails, re-run only that job (#25)

## 0.3.3

### Fixes

- Fixed `401 ERROR_NOT_LOGGED_IN` on 0.3.2. When `cursor.storage.authTokenEncryptionAtRest` is on, Cursor stores `cursorAuth/accessToken` as `cursor-safe-storage:v1:` + base64 (Electron safeStorage). 0.3.2 sent that ciphertext as the Bearer token. The token is now decrypted in memory right after it is read from `state.vscdb` and before any request. Windows uses DPAPI for the key plus AES-256-GCM. macOS uses the `Cursor Safe Storage` keychain password plus AES-128-CBC. Linux uses the Secret Service password (or `peanuts`) plus AES-128-CBC. Plain JWTs still pass through unchanged. The `SecretStorage` session-token override is unsealed the same way.
- Decrypted tokens are never written to disk or logged. The Windows key and keychain/keyring passwords are cached per process.
- App-bound (`v20`) tokens and decrypt failures (wrong key, bad GCM tag) now show an explicit error instead of a generic 401.

## 0.3.2

### Fixes

- Cursor keeps `state.vscdb` in WAL mode. The WASM SQLite driver cannot open WAL files, so 0.3.1 failed with `Could not read Cursor session from local DB: unable to open database file`. Copy the DB to a temp file, strip the WAL flag on that copy, then query. The live Cursor database is never written. Non-WAL files still open in place, so multi-GiB state DBs are not copied.
- Decode `ItemTable` BLOB values as UTF-8 so blob-stored access tokens still authenticate.

## 0.3.1

### Fixes

- Read Cursor's local state database through a filesystem-backed SQLite driver instead of copying and loading the entire file into memory. This fixes authentication when `state.vscdb` is larger than 2 GiB ([#12](https://github.com/CodyKoInABox/cursor-plan-usage/issues/12))

## 0.3.0

### Features

- Added **Since last commit** usage window: plan % burned while the working tree is dirty, re-anchored on every HEAD move (automatic; no manual reset). Hidden when the tree is clean or the workspace is not a git repo
- Added **This branch** usage window: plan % while a feature branch is checked out, with active-time pause/resume so spend on other branches does not inflate the counter (hidden on the default branch)
- Optional status bar modes `sinceLastCommit` and `thisBranch`
- **Last hour** usage now persists across IDE reloads when sampling continued in the prior hour

### UI

- Timestamps use 24-hour format
- Git-aware windows wait for the built-in git API before rendering (no flicker / stale placeholders on startup)

### Docs

- Landing page and README updated for the git-aware windows

## 0.2.0

### Features

- Added persistent, resettable **Usage so far** tracking for custom time periods
- Added an optional status bar mode showing usage since the last reset
- Automatically resets local tracking when the billing cycle changes
- Added relative **Last refreshed** time with the exact timestamp on hover
- Marks last-hour data as an outdated sample after long sampling gaps

### UI

- Renamed **Windows** to **Recent usage**
- Simplified the usage and footer layout
- Removed the included-spend display

## 0.1.0

Initial public release.

### Features

- Plan Usage sidebar + status bar chip for Cursor Models / Other Models usage
- Reads access token from Cursor local `state.vscdb` (read-only copy; never writes token to disk)
- Optional session-token override via SecretStorage (`Plan Usage: Set/Clear Session Token`)
- Adaptive polling, AI-activity refresh, billing-cycle progress / projection, session windows
- Shows included spend/limit in the footer when the API provides it

### Publish hardening

- Removed plaintext `cursorPlanUsage.sessionToken` setting; one-time migrate into SecretStorage
- `"extensionKind": ["ui"]` for local DB access (Remote-SSH / WSL)
- Workspace trust / virtual workspace capabilities declared
- Marketplace `icon` metadata (`resources/icon.png` — add before publishing)
- Webview `localResourceRoots` limited to `out/media`
- Error UI no longer resurrected as stale success on panel replay
