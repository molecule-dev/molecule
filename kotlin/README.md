# Molecule for Kotlin

The shared Compose UI and Ktor client live in `src/commonMain`. The Desktop host uses CIO, the Wasm host uses browser fetch, and the Android host uses OkHttp. The Android project shares the Kotlin and resource directories directly. The Gradle wrapper requires JDK 21.

## Run the app

- Run Desktop with `MOLECULE_API_URL=http://localhost:4000/api ./gradlew run`.
- Build the browser application with `./gradlew wasmJsBrowserDistribution`. Serve `build/dist/wasmJs/productionExecutable` at the origin root and forward `/api` to the Molecule API. Use a server that returns `application/wasm` for Wasm files. Open `/#/signup`.
- With the Android 35 platform and build tools installed, run `./gradlew -p android assembleDebug -PapiBase=https://example.com/api`. Replace the URL with a reachable HTTPS API.

The browser restores a session from the API's HTTP-only cookie when its non-secret presence cookie exists. Desktop keeps the bearer token in memory. Android with the preferences provider persists the token in a separate AES-GCM store backed by Android Keystore. It scopes tokens to the API base and revalidates the user on startup. The memory provider keeps Android sessions in memory. Logout removes the local token even when the network request fails. Desktop and Android preferences hold UI settings.

The Android host registers battery and power-saving updates, connectivity changes, and vibration patterns through `NativeServices`. Connectivity monitoring and haptic feedback use the normal Android network-state and vibration permissions.

## Browser account links

Serve the app shell at `/reset-password` and `/oauth/:provider` as well as `/`. Keep the `/api` proxy ahead of this fallback. The web host removes the query string with `history.replaceState` before rendering the form. Password recovery links populate the token field. Reset tokens and OAuth codes stay out of preferences.

For OAuth, configure the provider in the API, set `APP_ORIGIN` to the app origin, and register the matching callback URL with the provider. For example, GitHub uses `https://your-app.example/oauth/github`. List the enabled provider IDs in the web host's HTML head.

```html
<meta name="molecule-oauth-providers" content="github,google" />
```

With no provider list, the app offers password sign-in only. A two-factor login challenge keeps the credentials in the form while the user supplies the second factor.

## Providers

`Bonds.kt` holds the selections used by generated apps. The state providers use StateFlow or Compose snapshot state. The storage options use platform preferences or memory. Themes use the standard or liquid-glass token packs. Use a single typed `Key<T>` instance when registering and resolving a capability. Named providers coexist with the default binding.

The shared registry also provides tree views, timelines, color and date pickers, a gallery, steppers and notifications. The client factory installs Ktor WebSockets on all three platforms. Close the client when its host shuts down. Supply the UI coroutine scope and API callbacks when creating a notification feed, then call `destroy()` to cancel polling and realtime delivery.

## Search, shortcuts and files

Use `registry.getProvider(clientSearchKey).createIndex(documents, options)` to index typed records. Provide identifier and field extractors in `SearchOptions`. Queries accept quoted phrases, exclusions, comma-separated field filters and wildcard suffixes. For example, `"release notes" -draft team:app,api` restricts results to two teams.

Attach `Modifier.moleculeShortcuts(provider, scope)` to a parent of the focused control. Dispose each registration when its owner leaves composition. Set `editable` when the user is entering text so shortcuts leave the input alone. Release pressed keys when the host loses focus.

The Desktop, Android and Web hosts register `filePickerKey`. File selection returns metadata before reading the contents. Use `PickedFile.bytes(maxBytes)` to enforce the byte limit before uploading. The Android picker uses the system document chooser and skips documents without a reported size. Browser clipboard and playback operations can require a user gesture and permission.

## Verification

Run the following commands from this directory. The live test creates and changes a disposable account, so point it at a test API. The Gradle browser tests require Chrome or a Chromium executable selected through `CHROME_BIN`.

```sh
python3 -B -m unittest discover -s tests
node scripts/sync-theme.mjs --check
node scripts/sync-locales.mjs --check
MOLECULE_TEST_API=http://127.0.0.1:4124/api ./gradlew check wasmJsBrowserDistribution
python3 scripts/parity.py --check --reports build/test-results/jvmTest
```

With no test URL the live JVM contract test is skipped. CI generates the API from the published CLI with a dedicated SQLite database and supplies the URL. The separate mlcl workflow creates standalone and full-stack applications and runs Playwright.

## Updating the inventory

Run the sync scripts without `--check` to regenerate the locale and theme resources after merging upstream changes. `python3 scripts/parity.py` discovers app workspaces and fingerprints the source tree of each package. Format the resulting JSON with Prettier using the repository settings.

The default status is `unported`. A partial entry describes an implementation with remaining gaps. Only promote an entry after reviewing its upstream contract, recording the matching source digest and implementation files in `parity-evidence.json`, and running the associated tests. The evidence check rejects missing, skipped, failing and outdated claims. Locale tests compare packaged resources with the synced translations and exercise interpolation and fallback separately for each package.
