# Molecule for Swift

SwiftPM exposes four libraries on Swift 6, macOS 14 and iOS 17. Linux builds the same models, providers and HTTP client. On Linux, install the OpenSSL, SQLite and zlib development headers (`libssl-dev`, `libsqlite3-dev` and `zlib1g-dev` on Debian or Ubuntu).

- `MoleculeCore` provides typed provider keys, state and storage actors, themes, catalogs, validation, navigation, query caching and event sinks.
- `MoleculeAuth` implements the user resource client. Pass a URL ending in `/api` and an application-owned storage provider to `AuthViewModel`. The client isolates its cookies from shared browser state. For APIs with custom profiles and rotating refresh credentials, use `JWTClient<Profile>` with a stable identity function, secure storage and application-specific endpoint mappings.
- `MoleculeUI` includes the SwiftUI account flow and controls. Use the `moleculeTheme` environment value to override the system light and dark defaults.
- `MoleculeFeatures` includes data views, editors, media, upload and device services. Apple hosts must supply the relevant usage descriptions for microphone, calendar and Face ID access, and configure their audio session on iOS.

To change the app language, call `activate()` on the application’s `TranslationProvider` at startup and apply `.moleculeTranslations(provider)` to the SwiftUI root. Use `try await provider.select(code)` to load a registered language. Views reading `t()` observe the published catalog. Providers stay isolated until activated.

Store credentials in Keychain on Apple or wrap Linux storage in `SecureStorage` with an externally supplied random 32-byte key. Plain file and defaults providers are for preferences. Use HTTPS away from loopback.

## Verification

Run the following from this directory with Node 24, Python 3 and Swift 6.4.3 on Linux. For contract evidence, install the browser as described below, set `MOLECULE_TEST_BROWSER=1`, set `NODE_PATH` to the installed mlcl checkout’s absolute `node_modules` path and set `MOLECULE_TEST_MLCL` to an absolute path to the sibling mlcl checkout after running `npm ci` there. The Socket.IO test starts the published Molecule API bond on a temporary loopback port and verifies handshake authorization, room membership, presence and message delivery.

```sh
set -eo pipefail
swift format lint --strict --recursive Package.swift Sources Tests
swift build -Xswiftc -warnings-as-errors
swift test -Xswiftc -warnings-as-errors | tee .build/tests.log
python3 scripts/parity.py --check --reports .build/tests.log
node scripts/sync-locales.mjs --check
node scripts/sync-theme.mjs --check
node scripts/sync-icons.mjs --check
node scripts/sync-class-map.mjs --check
node scripts/sync-tailwind.mjs --check
node scripts/sync-conformance.mjs --check
python3 scripts/sync-fonts.py --check
```

For live verification, set `MOLECULE_API_URL` to a disposable development API ending in `/api` and run `swift test --filter AuthLiveTests`. The tests create two users. CI generates a standard Express API with PostgreSQL via the pinned mlcl runner and checks server response codes separately.

For the browser tests, run `npx playwright install chromium` from the installed mlcl checkout. Set `NODE_PATH` to its absolute `node_modules` path and run `MOLECULE_TEST_BROWSER=1 swift test --filter Browser` from the Swift package. The tests use the published preview hub and fixture runtime, including page navigation, request assertions and host ownership of inline styles.

To test replay capture on synthetic pages, also set `MOL_E2E_RRWEB=1` and `MOL_E2E_RRWEB_SCRIPT` to the absolute path of a local `rrweb@1.1.3/dist/rrweb-all.min.js` bundle. Replays can include page text. Only enable them for non-sensitive test data. CI checks the archive digest before loading the bundle and verifies a full DOM snapshot.

## Tracking coverage

`parity.json` inventories the app workspaces and hashes package metadata and source files. A verified entry names an implemented native contract and passing tests in `parity-evidence.json`. Framework variants can share one native implementation when they expose the same behavior. Partial entries identify narrower implementations. Unported entries have no recorded coverage. Apple-only UI compilation is a separate CI gate.

To update the catalogs and tokens, run all four Node scripts and `python3 scripts/sync-fonts.py` without `--check`. Review upstream changes before updating any source hash in the evidence file. Regenerate the inventory with `python3 scripts/parity.py --reports .build/tests.log` and format both manifests using Prettier.
