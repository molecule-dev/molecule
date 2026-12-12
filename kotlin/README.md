# Molecule for Kotlin

The shared Compose UI and Ktor client live in `src/commonMain`. The Desktop host uses CIO, the Wasm host uses browser fetch, and the Android host uses OkHttp. The Android project shares the Kotlin and resource directories directly. The Gradle wrapper requires JDK 21.

## Run the app

- Run Desktop with `MOLECULE_API_URL=http://localhost:4000/api ./gradlew run`.
- Build the browser application with `./gradlew wasmJsBrowserDistribution`. Serve `build/dist/wasmJs/productionExecutable` at the origin root and forward `/api` to the Molecule API. Use a server that returns `application/wasm` for Wasm files. Open `/#/signup`.
- With the Android 35 platform and build tools installed, run `./gradlew -p android assembleDebug -PapiBase=https://example.com/api`. Replace the URL with a reachable HTTPS API.

The browser restores a session from the API's HTTP-only cookie when its non-secret presence cookie exists. Native clients keep the bearer token in memory. Desktop and Android preferences hold UI settings. Hosts that need encrypted storage can supply a platform key to the JVM AES-GCM adapter.

## Providers

`Bonds.kt` holds the selections used by generated apps. The state providers use StateFlow or Compose snapshot state. The storage options use platform preferences or memory. Themes use the standard or liquid-glass token packs. Use a single typed `Key<T>` instance when registering and resolving a capability. Named providers coexist with the default binding.

## Verification

Run the following commands from this directory. The live test creates and changes a disposable account, so point it at a test API. The Gradle browser tests require Chrome or a Chromium executable selected through `CHROME_BIN`.

```sh
node scripts/sync-theme.mjs --check
node scripts/sync-locales.mjs --check
MOLECULE_TEST_API=http://127.0.0.1:4124/api ./gradlew check wasmJsBrowserDistribution
python3 scripts/parity.py --check --reports build/test-results/jvmTest
```

With no test URL the live JVM contract test is skipped. CI generates the API from the published CLI with a dedicated SQLite database and supplies the URL. The separate mlcl workflow creates standalone and full-stack applications and runs Playwright.

## Updating the inventory

Run the sync scripts without `--check` to regenerate the locale and theme resources after merging upstream changes. `python3 scripts/parity.py` discovers app workspaces and fingerprints the source tree of each package. Format the resulting JSON with Prettier using the repository settings.

The default status is `unported`. A partial entry describes an implementation with remaining gaps. Only promote an entry after reviewing its upstream contract, recording the matching source digest and implementation files in `parity-evidence.json`, and running the associated tests. The evidence check rejects missing, skipped, failing and outdated claims. Locale tests compare packaged resources with the synced translations and exercise interpolation and fallback separately for each package.
