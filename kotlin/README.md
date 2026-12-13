# Molecule for Kotlin

The shared Compose UI and Ktor client live in `src/commonMain`. The Desktop host uses CIO, the Wasm host uses browser fetch, and the Android host uses OkHttp. The Android project shares the Kotlin and resource directories directly. The Gradle wrapper requires JDK 21.

## Run the app

- Run Desktop with `MOLECULE_API_URL=http://localhost:4000/api ./gradlew run`.
- Build the browser application with `./gradlew wasmJsBrowserDistribution`. Serve `build/dist/wasmJs/productionExecutable` at the origin root and forward `/api` to the Molecule API. Use a server that returns `application/wasm` for Wasm files. Open `/#/signup`.
- With the Android 35 platform and build tools installed, run `./gradlew -p android assembleDebug -PapiBase=https://example.com/api`. Replace the URL with a reachable HTTPS API.

The browser restores a session from the API's HTTP-only cookie when its non-secret presence cookie exists. Desktop keeps the bearer token in memory. Android with the preferences provider persists the token in a separate AES-GCM store backed by Android Keystore. It scopes tokens to the API base and revalidates the user on startup. The memory provider keeps Android sessions in memory. Logout removes the local token even when the network request fails. Desktop and Android preferences hold UI settings.
Desktop registers SQLite for local records and blobs. The preferences provider keeps these under `~/.molecule/desktop/client.sqlite`. The memory provider uses an in-memory database. The default desktop secure store encrypts values with a per-process AES key and discards them on exit.

The Android host registers battery and power-saving updates, connectivity changes, and vibration patterns through `NativeServices`. Connectivity monitoring and haptic feedback use the normal Android network-state and vibration permissions.

## Session state

Observe `AuthClient.state` for loading, authenticated, unauthenticated and unavailable states. The session revision changes on a new login or a change of identity. Editing the same profile leaves the revision unchanged. Use `events` for transient login, registration, logout, refresh and error notifications. Late subscribers read the current snapshot from `state`.

The default API uses the existing cookie or bearer token for `refresh()`. It re-reads `/users/me` and accepts a rotated bearer token from the server. An unavailable server preserves the prior profile for display. Check `state.value.authenticated` before using protected features. A rejected session clears the profile. `logout()` attempts server revocation and clears local credentials even when the request fails. `destroy()` releases in-memory session state without revoking a remembered login.

Use `setSession` only with a trusted profile from a completed sign-in. Native clients require the bearer credential and cookie clients reject it. A cookie must already be set by the server.

## Lifecycle and sharing

Resolve `lifecycleKey` from the host registry. Desktop reports window activation and minimization. Android reports activity transitions, new intents and memory warnings. Web reports visibility, page and hash changes. The observer methods return disposal functions. Call them when leaving the screen. The host owns the lifecycle provider. Termination events are best effort because an operating system may kill the process without a callback.

The Web host registers `deviceKey` for screen, browser and feature detection. Screen dimensions are read on demand. Call `refresh()` after capabilities change. Avoid using the user agent for authorization. The Web badge provider exposes browser support and the last badge count it successfully wrote during this session.

Use `shareKey` on Web or Android from a user action. Call `canShareContent` first. The default total file limit is 32 MiB. Android grants the selected recipient temporary read access to copies in the app’s private share cache. It prunes copies older than a day on the next share. A successful Android result reports that the chooser opened. The recipient controls final delivery. In browsers, sharing requires a secure context and a supported user gesture. For social links, pass the host’s external URL opener to `MoleculeSocialShareButtons`.

## Browser account links

Serve the app shell at `/reset-password` and `/oauth/:provider` as well as `/`. Keep the `/api` proxy ahead of this fallback. The web host removes the query string with `history.replaceState` before rendering the form. Password recovery links populate the token field. Reset tokens and OAuth codes stay out of preferences.

For OAuth, configure the provider in the API, set `APP_ORIGIN` to the app origin, and register the matching callback URL with the provider. For example, GitHub uses `https://your-app.example/oauth/github`. List the enabled provider IDs in the web host's HTML head.

```html
<meta name="molecule-oauth-providers" content="github,google" />
```

With no provider list, the app offers password sign-in only. A two-factor login challenge keeps the credentials in the form while the user supplies the second factor.

To expose enrollment and removal in Web settings, add `<meta name="molecule-two-factor" content="enabled" />` to the app shell when the API supports the two-factor routes. Native hosts can pass `allowTwoFactorSettings = true` to `MoleculeApp`. The user enters the setup key in their authenticator and confirms a code. The key stays in the panel’s temporary state and clears when the panel closes.

## Providers

`Bonds.kt` holds the selections used by generated apps. The state providers use StateFlow or Compose snapshot state. The storage options use platform preferences or memory. Themes use the standard or liquid-glass token packs. Use a single typed `Key<T>` instance when registering and resolving a capability. Named providers coexist with the default binding.

Call `services.getProvider(Services.query).createClient(scope)` on the UI dispatcher. Use one result type per query key and include the viewer in keys for private data. The memory client shares requests, marks matching keys stale on invalidation and evicts unused entries. Call `clear()` when changing sessions. `QueryResource` accepts a host HTTP adapter and tracks four recent lists for mutation refreshes.

`JsonStorage` adds prefix isolation and per-key codecs to a storage provider. On the Web, `browserStorage(prefix = "my.app.", session = true)` targets session storage. Omit the session argument for local storage. Both use a memory fallback if the browser blocks storage. Use a distinct prefix for each application when sharing an origin.

The logger filters common credential fields and URL parameters before sending an entry to optional transports. Keep secrets out of messages. Remote logging requires an explicit endpoint. For opt-in analytics, bind `Services.analytics` to an `AnalyticsProvider`, pass a host event flow to `trackSignals`, and dispose its subscription when consent ends. The local adapter batches events until `flush()`.

The font registry includes bundled TrueType faces and their licenses. Call `services.getProvider(fontsKey).setFont("@molecule/app-fonts-inter")` to replace the sans family. The serif and monospaced roles can be selected independently. Call `resetFonts()` on the same provider to restore system defaults.

The shared registry also provides tree views, timelines, color and date pickers, a gallery, steppers and notifications. The client factory installs Ktor WebSockets on all three platforms. Close the client when its host shuts down. Supply the UI coroutine scope and API callbacks when creating a notification feed, then call `destroy()` to cancel polling and realtime delivery.

In an app generated by the Kotlin-aware CLI, adding a core validates its existing selection. Adding a provider with `--inject` changes the selection. For example, the linear stepper requires completion of earlier required steps before advancing. The compact notification feed requests five items at a time instead of twenty.

```sh
mlcl add @molecule/app-stepper --inject
mlcl swap @molecule/app-stepper-linear --replace @molecule/app-stepper-default
mlcl add @molecule/app-notification-center-compact --inject
mlcl check
```

`ScaffoldTest` resolves the selected services through the application registry. It checks navigation, the actual notification request limit, storage isolation, the theme selection and state implementation.

## Native views and resources

Use `registry.getProvider(mapKey).createMap(viewport)` to create an interactive vector map. Add `MapPin` markers and `MapShape` layers, then display `MoleculeMap(controller)`. Fit bounds after layout when the controller has a nonzero size. West longitudes greater than east longitudes select the short interval across the antimeridian. Call `destroy()` when the controller leaves use.

`MoleculeAudioPlayer` accepts a host audio player. It pauses on disposal. The caller retains ownership and must close the player when finished. Parse a caption track with `parseWebVtt` or load a track through `HttpClient.loadWebVtt`. Overlapping cues appear together.

`MoleculeMarkdown` renders headings, lists, quotations, links, emphasis and fenced code in Compose. `ComposeMarkdown.render` also returns a table of contents and escaped HTML. Treat custom element attributes as trusted configuration. The renderer implements a subset of Markdown.

Load the default vector collection once with `registry.setIconSet(moleculeIcons())`. Retrieve a named icon with `registry.getIconSet().getIcon("arrow-left")` and pass it to `MoleculeIcon`. Use `SymbolFace.Material.load()`, `SymbolFace.MaterialFilled.load()` or `SymbolFace.Ionicons.load()` to select the font glyphs used by `MoleculeGlyph`. Each set carries its original license or attribution under `files/glyphs`.

## Route history

The account shell uses its own restricted sign-in routes. For additional screens, obtain a `Navigation` instance with `registry.getProvider(navigationKey)`. Register named routes, subscribe to push, replace and pop events, or observe `location` in composition. A guard may allow, block or redirect navigation. A later navigation supersedes a pending guard. Install authorization guards explicitly when using route metadata, and enforce permissions in the API.

## Forms and account views

Use `MoleculeAuthShell` for a dedicated account page or `MoleculeAuthModal` for a sign-in prompt inside a private route. Pass your AuthClient and handle successful authentication in the host. Keep `FormController` scoped to the form. It tracks validation in progress and discards results from older edits. Use `update` with `keepDirty` when refreshing a record during editing. Call `destroy()` when leaving the form.

## Messages and notifications

Use `MoleculeInboxRow` to keep selection, starring and opening a conversation independent. `MoleculeNotificationCenter` accepts a caller-owned list and renders it during retry. For a paginated feed, pass `NotificationsApi` to `MoleculeNotificationsPage`. Its default paths are relative to the transport’s API base. Your backend must provide the list and mark-all-read endpoints. Validate each notification destination in the host navigation callback.

## Tables and schedules

Use `MoleculeDataTableCard` for keyed rows with a title, optional actions, loading and empty states. Use `dataTableKey` for a typed table model with sorting, filtering, selection and pagination. Selection uses source indices so it survives sorting and page changes.

`MoleculeMiniCalendar` accepts a controlled month or manages the visible month internally. `MoleculeClassSchedule` uses Sunday as weekday zero and minute offsets from midnight. Overlapping classes share a column in separate lanes. `MoleculeDayTimeline` accepts fractional hours such as `9.5` for 09:30.

Use `MoleculeAgenda` with an `Agenda` controller for month, week, day and agenda views. Event ends are exclusive. Use the calendar’s time zone when translating local dates into instants across daylight saving transitions.

## Search, shortcuts and files

Use `registry.getProvider(clientSearchKey).createIndex(documents, options)` to index typed records. Provide identifier and field extractors in `SearchOptions`. Queries accept quoted phrases, exclusions, comma-separated field filters and wildcard suffixes. For example, `"release notes" -draft team:app,api` restricts results to two teams.

Attach `Modifier.moleculeShortcuts(provider, scope)` to a parent of the focused control. Dispose each registration when its owner leaves composition. Set `editable` when the user is entering text so shortcuts leave the input alone. Release pressed keys when the host loses focus.

The Desktop, Android and Web hosts register `filePickerKey`. File selection returns metadata before reading the contents. Use `PickedFile.bytes(maxBytes)` to enforce the byte limit before uploading. The Android picker uses the system document chooser and skips documents without a reported size. Browser clipboard and playback operations can require a user gesture and permission.

Pass `webFileDrops(element)` to the `drops` parameter of `MoleculeFileDropzone` on Web. Use the dedicated viewport element for that drop target. The flow removes both drag listeners when collection stops.

For multipart uploads, configure `UploadDestination` with your server’s endpoint and set `FileValidation.maxSize` to a per-file byte limit. The Ktor transport reads files into memory. Pass accepted files to `UploadQueue.add`, call `upload()` for manual uploads and render progress with `MoleculeUploadQueue`. Call `destroy()` to cancel remaining work.

## Status, device events and local files

On Android, use `geolocationKey` for foreground location. Call `requestPermission()` only from a user action. A watch never opens a permission prompt. Approximate location uses the network provider and precise location can use GPS. Watches stop when the activity stops. Dispose each watch when its consumer closes.

Resolve `statusDashboardKey` from the application registry. The HTTP provider reads `/status`, `/status/incidents` and `/status/uptime` relative to the configured base. Supply the URL of a service implementing those endpoints. Each call to `startPolling` returns its own cancellation function. Use `stopPolling()` when closing the dashboard.

Web and Android register `orientationKey`. Read `position`, `dimensions` and `capabilities` before requesting a lock. A browser can reject a supported lock, for example outside fullscreen mode. Dispose the change listener when its screen closes. Android observations follow the current activity. A rotation can recreate the activity.

Desktop and Android expose `filesystemKey` for app-private data, cache, documents and temporary files. Paths are relative to the selected root. The provider rejects traversal segments and symbolic links. Keep the roots private to the application. Reads load the whole file into memory. For user-selected files, use `filePickerKey`.

## Interactive lists and scheduling

Pass stable item identifiers to `MoleculeReorderableList` and update your list in `onReorder`. Rows can be moved by dragging the handle or by activating the move buttons. Use `MoleculeDetailList` to keep a `MoleculeDetailHeader` visible while scrolling. When using `detailHeader` inside your own lazy list, give the list a stable width so short rows cannot clip the pinned header. `MoleculeTimeSlotPicker` uses one column for a list and two to four for a grid. The host owns the selected identifier.

## Search and account views

`MoleculeSearchAutocomplete` accepts either a controlled list or a suspending search function. It debounces requests and discards results that arrive after the query changes. Arrow keys move the active suggestion, Enter selects and Escape closes the list. Selection leaves the query under host control.

`MoleculeFilterBar` reports a complete map keyed by field identifier. A change to one end of a date range preserves the other. `MoleculeAdminTable` uses stable row keys. Pass both `selectedIds` and `onSelectedIdsChange` for controlled selection. Row menu actions and checkboxes operate independently of the row opener. `MoleculeTransactionsTable` accepts timestamps in milliseconds and signed amounts. Supply an unsigned display string from a custom amount formatter. The table applies the sign using the income flag or the original amount.

Use `MoleculePricingTable` to compare plans by identifier. Your navigation callback owns link destinations. `MoleculePlanUpdated` waits for session initialization and the host’s suspending payment verification callback before displaying a receipt link. Return true only after verification succeeds on the server. The component tests simulate the callback. They do not execute payments.

## Verification

Run the following commands from this directory. The live test creates and changes a disposable account, so point it at a test API. The Gradle browser tests require Chrome or a Chromium executable selected through `CHROME_BIN`.

```sh
python3 -B -m unittest discover -s tests
node scripts/sync-theme.mjs --check
node scripts/sync-fonts.mjs --check
node scripts/sync-oauth.mjs --check
node scripts/sync-icons.mjs --check
node scripts/sync-glyphs.mjs --check
node scripts/sync-locales.mjs --check
MOLECULE_TEST_API=http://127.0.0.1:4124/api ./gradlew check wasmJsBrowserDistribution
node scripts/check-wasm.mjs --check
python3 scripts/parity.py --check --reports build/test-results/jvmTest --web-reports build/test-results/wasmJsBrowserTest
```

With no test URL the live JVM contract test is skipped. CI generates the API from the published CLI with a dedicated SQLite database and supplies the URL. The separate mlcl workflow creates standalone and full-stack applications and runs Playwright.

## Updating the inventory

The parity gate runs every resource sync check. Passing explicit JVM reports also checks the production Wasm distribution for local build paths. Browser-specific claims require Chromium reports from the same build.

Run the sync scripts without `--check` to regenerate the locale, font, glyph, icon, OAuth and theme resources after merging upstream changes. `python3 scripts/parity.py` discovers app workspaces and fingerprints the source tree of each package. Format the resulting JSON with Prettier using the repository settings.

The default status is `unported`. A partial entry describes an implementation with remaining gaps. Only promote an entry after reviewing its upstream contract, recording the matching source digest and implementation files in `parity-evidence.json`, and running the associated tests. The evidence check rejects missing, skipped, failing and outdated claims. Locale tests compare packaged resources with the synced translations and exercise interpolation and fallback separately for each package.

### Browser files and account isolation

The Web host registers `localBlobProviderKey`. Call `registry.getProvider(localBlobProviderKey).open(accountName)` with a stable account identifier. Opening the same name again on that provider closes the previous handle. Close the store on sign-out. Call `destroy` only when removing that account’s local blobs.

The browser probes the origin-private file system first and IndexedDB second. Use `store.info` to see which backend accepted writes. Call `put` with a byte array or a flow of byte arrays. Use `stream` for chunked reads. IndexedDB buffers an entire upload before committing the data and its size together. Browser data remains subject to eviction. The Web host uses asynchronous browser APIs and does not coordinate writers across tabs.

### Editors and metadata

`MoleculeLayerPanel` accepts topmost-first layers and reports reordered lists. Locked layers can still be selected. The EXIF panel consumes parsed metadata and accepts `showGps = false` to omit the location and map link. Pass an explicit clipboard to `MoleculePasswordGenerator`. Automatic copying is off by default. Generated values stay in Compose state until the host chooses to use them.
