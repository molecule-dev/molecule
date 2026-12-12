# Molecule Flutter

Use Flutter 3.50.3 and Node 24.22.3 (ICU 78.3). Run `flutter pub get` here to resolve the pub
workspace. The app supplies implementations through typed singleton or named
bonds. Import `package:molecule_core/molecule_core.dart` for the registry, theme
and translation loader. Call `await setLocale(tag)` after initializing Flutter
bindings. A regional locale falls back to its base language and missing strings
fall back to English. Supply the package name as `module` to disambiguate keys.

Run the same gates as CI from this directory.

```sh
set -eo pipefail
dart format --output=none --set-exit-if-changed .
flutter analyze --fatal-infos --no-pub
node scripts/sync-theme.mjs --check
node scripts/sync-icons.mjs --check
node scripts/sync-oauth.mjs --check
node scripts/sync-badges.mjs --check
node scripts/sync-effects.mjs --check
node scripts/sync-margin-notes.mjs --check
node scripts/sync-e2e.mjs --check
node scripts/sync-showcase.mjs --check
node scripts/sync-bindings.mjs --check
node scripts/sync-controls.mjs --check
node scripts/sync-fonts.mjs --check
node scripts/sync-locales.mjs --check
node scripts/sync-formats.mjs --check
reports="$(mktemp -d)"
for package in packages/*; do
  (cd "$package" && flutter test --no-pub --reporter json) |
    tee "$reports/${package##*/}.jsonl"
done
python3 scripts/parity.py --check --reports "$reports"
browser_reports="$(mktemp -d)"
(cd packages/molecule_auth && flutter test --no-pub --file-reporter="json:$browser_reports/auth.jsonl" --platform chrome)
(cd packages/molecule_ui && flutter test --no-pub --file-reporter="json:$browser_reports/ui.jsonl" --platform chrome test/margin_chrome.dart)
(
  cd packages/molecule_providers
  flutter test --no-pub --file-reporter="json:$browser_reports/providers.jsonl" --platform chrome test/blob_portable_test.dart test/web_push_chrome.dart test/version_chrome.dart test/local_storage_chrome.dart test/voice_chrome.dart test/style_chrome.dart test/overlay_chrome.dart test/pointer_chrome.dart
  tmp=$(mktemp -d)
  version=$(node -p "require('../../../packages/app/bonds/client-search/minisearch/package.json').dependencies.minisearch")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "minisearch@$version"
  node test/minisearch.mjs "$tmp/node_modules" "$browser_reports/minisearch.jsonl"
  npm install --prefix "$tmp" --ignore-scripts --legacy-peer-deps --no-audit --no-fund @react-native-async-storage/async-storage@2.2.0 esbuild@0.27.4
  node test/async_storage.mjs "$tmp/node_modules" "$browser_reports/async-storage.jsonl"
  query=$(node -p "require('../../../packages/app/bonds/query/tanstack/package.json').dependencies['@tanstack/query-core']")
  npm install --prefix "$tmp" --ignore-scripts --legacy-peer-deps --no-audit --no-fund "@tanstack/query-core@$query" esbuild@0.27.4
  node test/tanstack_query.mjs "$tmp/node_modules" "$browser_reports/tanstack-query.jsonl"
  flutter test --no-pub --file-reporter="json:$browser_reports/worker.jsonl" test/service_worker_chromium.dart
  flutter build web --no-pub --no-web-resources-cdn --no-wasm-dry-run --target test/live_preview_chrome.dart
  flutter test --no-pub --file-reporter="json:$browser_reports/preview.jsonl" test/live_preview_chromium.dart
)
(cd packages/molecule_device && flutter test --no-pub --file-reporter="json:$browser_reports/device.jsonl" --platform chrome test/clipboard_chrome.dart test/device_profile_chrome.dart test/capacitor_chrome.dart test/lifecycle_chrome.dart)
(
  cd packages/molecule_features
  version=$(node -p "require('../../../packages/app/bonds/video/hls/package.json').dependencies['hls.js']")
  i18next=$(node -p "require('../../../packages/app/bonds/i18n/i18next/package.json').dependencies['i18next']")
  detector=$(node -p "require('../../../packages/app/bonds/i18n/i18next/package.json').dependencies['i18next-browser-languagedetector']")
  charts=$(node -p "require('../../../packages/app/bonds/charts/chartjs/package.json').dependencies['chart.js']")
  howler=$(node -p "require('../../../packages/app/bonds/audio/howler/package.json').dependencies.howler")
  tmp=$(mktemp -d)
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "hls.js@$version" "howler@$howler" "chart.js@$charts" "i18next@$i18next" "i18next-browser-languagedetector@$detector"
  MEDIA_REPORT="$browser_reports/media.jsonl" node test/media.mjs "$tmp/node_modules/hls.js" "$tmp/node_modules/howler" "$tmp/node_modules/chart.js" "$tmp/node_modules/i18next" "$tmp/node_modules/i18next-browser-languagedetector"
  marked=$(node -p "require('../../../packages/app/bonds/markdown/marked/package.json').dependencies.marked")
  footnote=$(node -p "require('../../../packages/app/bonds/markdown/marked/package.json').dependencies['marked-footnote']")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "marked@$marked" "marked-footnote@$footnote"
  node test/marked.mjs "$tmp/node_modules" "$browser_reports/marked.jsonl"
  table=$(node -p "require('../../../packages/app/bonds/data-table/tanstack/package.json').dependencies['@tanstack/table-core']")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "@tanstack/table-core@$table"
  node test/tanstack.mjs "$tmp/node_modules" "$browser_reports/tanstack.jsonl"
  photo=$(node -p "require('../../../packages/app/bonds/gallery/photoswipe/package.json').dependencies['photoswipe']")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "photoswipe@$photo"
  node test/photoswipe.mjs "$tmp/node_modules" "$browser_reports/photoswipe.jsonl"
  crop=$(node -p "require('../../../packages/app/bonds/image-crop/cropperjs/package.json').dependencies['cropperjs']")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "cropperjs@$crop"
  node test/cropper.mjs "$tmp/node_modules" "$browser_reports/cropper.jsonl"
  leaflet=$(node -p "require('../../../packages/app/bonds/maps/leaflet/package.json').dependencies.leaflet")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "leaflet@$leaflet"
  node test/leaflet.mjs "$tmp/node_modules" "$browser_reports/leaflet.jsonl"
)
(
  cd packages/molecule_providers
  tmp=$(mktemp -d)
  ws=$(node -p "require('../../../packages/app/bonds/e2e/preview/package.json').dependencies.ws")
  version=$(node -p "require('../../../packages/app/bonds/e2e/playwright/package.json').devDependencies['@playwright/test']")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "playwright@$version" "ws@$ws"
  "$tmp/node_modules/.bin/playwright" install chromium --only-shell
  NODE_PATH="$tmp/node_modules" flutter test --no-pub --file-reporter="json:$browser_reports/playwright.jsonl" test/playwright_chromium.dart test/fixtures_chromium.dart test/preview_driver_chromium.dart
)
(
  cd packages/molecule_http
  tmp=$(mktemp -d)
  version=$(node -p "require('../../../packages/app/bonds/http/axios/package.json').devDependencies.axios")
  npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "axios@$version"
  node test/axios.mjs "$tmp/node_modules/axios" "$browser_reports/axios.jsonl"
)
python3 scripts/parity.py --check --browser-reports "$browser_reports"
```

## Updating the inventory

Run the sync scripts without `--check` to regenerate assets. Compare the
changed package source with its Dart implementation and tests before updating
a source fingerprint in `parity-evidence.json`. A partial implementation stays
partial even when its existing tests pass. Each verified entry must name a
passing test case including group names and the test path relative to this
directory. Regenerate with `python3 scripts/parity.py --reports "$reports"`
and format the two manifests using Prettier with `--ignore-path /dev/null`.
CI compares their parsed content and fails on stale or missing evidence.

## Native equivalents

Several app features expose the same behavior through Angular, React, Solid,
Svelte and Vue. A shared Flutter widget implements that behavior once. The
inventory retains separate source hashes and connects each corresponding
entry to the same named widget test where the contracts match. Styling hooks
use the Flutter theme, slot content uses widgets and accessible names use the
semantics tree. A verified native equivalent covers the public behavior in
Flutter. It does not expose a JavaScript framework adapter or an HTML DOM.

For the TanStack Query web client, expose the matching `@tanstack/query-core`
module as `globalThis.QueryCore` in your web bundle. Bind `TanStackQueries()`
from `package:molecule_providers/web_tanstack_query.dart` to `queryBond`.
Call `createClient()` for an independent observable cache and `clear()` when
the owning session ends.

For TanStack sorting and filtering on the web, load the TableCore UMD
bundle from the version used above before binding `TanStackTables()` from
`package:molecule_features/web_tanstack.dart` to `dataTable`. Use scalar cell
accessors. Dart keeps the original row objects, selection and pagination.
Set `naturalSort: true` for names containing numbers in small string datasets.

For the PhotoSwipe web gallery, load the matching `photoswipe.umd.min.js`
and `photoswipe.css` files in the host page. Bind `PhotoSwipeGallery` from
`package:molecule_features/web_photoswipe.dart` to `galleryBond`. Public
network URLs and PNG memory images work directly. Pass a `resolve` callback
for protected resources or other image formats.

For a DOM crop editor, load the Cropper.js 1.x script and stylesheet,
bind `CropperJs()` to `browserCropBond` from
`package:molecule_features/web_cropper.dart` and await `createCropper`
with a mounted host element and image URL. Call `destroy()` on disposal.
The native `imageCropBond` accepts a Flutter image and needs no JavaScript.

The optional features library accepts caller-owned chart data, editor and
video controllers, map tile sources and a bounded multipart upload client.
Configure the relevant platform permissions before using the camera or
location provider. Platform channel tests cover the Dart boundary. They do
not establish camera or GPS behavior on a physical device.

## Bundling fonts

From this directory, copy the selected native faces and their license files into
the consuming app. For example, run
`node scripts/sync-fonts.mjs --bundle /path/to/app/assets/fonts inter material-symbols`.
Include `assets/fonts/` in the app's Flutter assets. After Flutter initialization,
load and register each selected family.

```dart
final inter = fontCatalog['inter']!;
await inter.load();
setFont(inter);
final title = getFontConfig().sans.apply(Theme.of(context).textTheme.titleLarge!);
```

The catalog stores metadata and file digests. The app chooses which fonts to
ship. The system provider needs no files. The icon providers expose named
codepoints through `codepoint(name)`. Use `filled: true` with `apply` for the
filled Material Symbols face.

Ionicons ships upstream as WOFF2. To regenerate its native copy after a source
change, install FontTools with Brotli support and run the following from this
directory. Review the license and source digest in the sync script, then
regenerate the catalog and run the font tests.

```python
from fontTools.ttLib import TTFont

font = TTFont("../packages/app/bonds/fonts/ionicons/fonts/ionicons.woff2",
              recalcTimestamp=False)
font.flavor = None
font.save("fonts/ionicons/ionicons.ttf")
```

## System overlays

Create `NativeKeyboard(View.of(context))` and `NativeStatusBar(View.of(context))`
once per view and dispose them when that view detaches. Use `KeyboardAware`
with `Scaffold.resizeToAvoidBottomInset` disabled so that only one widget moves
the content. Its builder supplies keyboard appearance and scroll padding for
fields. The accessory is a Flutter widget owned by the app. Check provider
capabilities before requesting changes to the platform keyboard.

`StatusBarLayout` reserves top padding and paints behind system icons when
the OS enforces edge-to-edge layout. Set `overlay` to let content extend into
that area. `SplashOverlay` manages the in-app loading phase after the first
Flutter frame. The platform launch screen remains part of the host app.

## Display widgets

`RelativeTime` accepts a date, an ISO string or milliseconds since the epoch.
Disable periodic refresh with `Duration.zero`. Short and narrow translations
come from the same ICU release as the long forms. The compact style uses
the upstream abbreviations. `sync-badges.mjs` reads tier colors, dimensions
and muscle highlights from the upstream feature sources. Run it when those
components change, then rerun the UI tests before recording parity.

## Cookie sessions

The web auth client checks the session hint before restoring the account.
For an API without a readable hint, use `CookieRestore.always`. An optional
`shouldRestoreUser` callback can decline the restored profile. On logout,
the client clears its local account before requesting server revocation.
A signed-out marker prevents an old cookie from restoring that account
after a failed revocation. A fresh login clears the marker. Give separate
apps sharing an origin distinct `storagePrefix` values.

## Charts, calendars and maps

Use `FlutterCalendarProvider` to create the instance shared by `EventCalendar`
and application commands. Supply event drop and resize callbacks to persist
edits. The default minimum resize duration is 30 minutes. Use `ClassSchedule`
for weekly hour slots and `DayTimeline` for fractional start and end times.

`FlutterCharts.supportedTypes` lists the eight available renderers. For map
tiles, provide a style with attribution and your app package name. Omit
the style to draw vector overlays without network requests. Mount
`MoleculeMap` before projecting coordinates or capturing a PNG. Dispose
controllers when their owner goes away. The map and chart providers have
partial upstream coverage. Check the manifest before choosing an integration.

## Editing and inspection

Keep the document in application state when using `SpreadsheetGrid`,
`RuleBuilder` or `WhiteboardCanvas`. Pass the current selection and document
back after each callback. Give each editor a bounded viewport. The spreadsheet
uses zero-based indices for ranges and A1 addresses for cell changes. Enter or
F2 opens the selected cell. Escape cancels the draft. Copy and paste use TSV.

Whiteboard coordinates are in world units. `CanvasViewport.toWorld` converts
a local pointer position and `zoomAt` keeps the indicated point under the
cursor. Use the select tool to pan. A read-only whiteboard allows navigation
while suppressing edits. To compact the stroke history, pass its strokes to
`applyEraserStrokes` after saving an undo snapshot.

`LogViewer`, `TraceWaterfall`, `HttpInspector` and `WebhookInspector` render
caller-supplied data. Filter sensitive fields before displaying payloads.
The HTTP inspector delegates sending to the app through `onSend`. Set
`sending` until the request finishes. Webhook retry is a separate action on
failed deliveries.

## Application shell

Use `ShellHeader` as a scaffold app bar or set `asSliver` in a custom scroll
view. `HomePage` listens to the bonded auth session. Place `RootErrorBoundary`
inside a Material app around the route tree. Descendant build errors go to
the bonded logger and Flutter's existing reporting pipeline.

`AppFooter` and `LegalContentPage` use the same legal modules. Supply an
application-specific loader and confirm the wording before release. The
footer delegates internal paths and external URLs to the host's navigation
callback. Set `legalRoutes` to open pages instead of dialogs.

## Canvas editors

Use `CanvasSurface` with a `CanvasViewportController` to pan and zoom a stack
of `CanvasNode` and `CanvasEdge` widgets. Node drag events report world-space
deltas. The final event has a zero delta and `end` set to true. Use
`FlowCanvas` to connect ports and remove selected nodes and their edges.
`MindMapCanvas` supports radial and horizontal or vertical tree layouts.
Double-tap a label to edit it, then use Enter to save or Escape to cancel.

`CanvasEngineController` edits a vector document. A drag records a single
undo entry. Grouping keeps children in document coordinates and moves them
together. Use a `GlobalKey<ImageCanvasState>` to export the rendered image
canvas with its current pan, zoom and filters. PNG and WebP preserve alpha.
JPEG flattens transparent areas onto black.

## Account settings and push

Pass `email` and `onProfile` to `SettingsPanel` for email and display-name
editing. Its `sections` accept `TwoFactorSection`, `DevicesSection`,
`ThisDeviceSection`, `AccountPreferences`, `TiersUpgradeSection` and
`LogOutDeleteSection`. Supply the authenticated HTTP client rooted at
`/api/` to `DeviceSessions`. Map the rows from `list()` with
`SessionDevice.fromJson` and pass `revoke` to the device section.

On web, import `package:molecule_providers/web_push.dart` and bind a
`WebPush` instance to `pushBond`. Register the application's service worker
in the current scope before enabling notifications. Call `setPush` on
`DeviceSessions` from a user gesture. Web registration reads the server's
VAPID key. Native applications must supply a `PushProvider` for their
platform. Local web notification timers last only while the page is open.
Dispose the web provider when replacing it.

## Native stores and devices

Import `native_calendar.dart`, `native_bluetooth.dart` or `native_health.dart`
from `molecule_device` in the mobile entry point. Register `NativeCalendar`
with `deviceCalendarBond` and `NativeBluetooth` with `bluetoothBond`.
Configure each plugin's Android permissions and iOS usage descriptions.
Request only the data types the feature uses. Stop scan and notification
subscriptions when leaving the screen and dispose the radio provider when
replacing it. A calendar occurrence has its own instance ID. Use that ID to
edit a single occurrence.

The contact, NFC, health, calendar, Bluetooth and RevenueCat tests exercise
simulated stores or streams. Check permissions on hardware and sandbox
transactions with the intended store account before shipping.

## Web updates

Generate `service-worker.js` using `buildServiceWorker` from
`molecule_providers`. Pass a fresh revision for each build and an explicit
list of public, scope-relative asset paths. The worker precaches the
navigation fallback, which defaults to `index.html`. It bypasses API routes
and authenticated headers. Mark public images cacheable with
`Cache-Control: public`. Never list personal content in the precache.

In the web entry point import `package:molecule_providers/web_version.dart`.
Create a `WebUpdateWorker` and pass it to `VersionChecker` with a reload
callback. Register the worker on the deployed origin and show `UpdateBanner`
with the checker as its provider. Supply the running build time to
`VersionInfo` for release summaries. Dispose the checker and worker on
teardown. To remove an installed worker, explicitly call `unregister()`.

The integration test needs a local Chrome or Chromium executable. Set
`CHROME_EXECUTABLE` if it is outside the default Chrome path.

```sh
cd packages/molecule_providers
flutter test --no-pub test/service_worker_chromium.dart
flutter test --no-pub --platform chrome test/version_chrome.dart
```

## Application startup

Call `setupAllDefaultBonds()` after registering any app-specific choices. To
share a session with the HTTP client, create a `DefaultSession` with an
absolute API base and call `install()` before initializing the auth client.
Release it with `dispose()` on teardown. The HTTP client reads the current
credential on each request. Web builds send the session cookie.

Use `setupI18nDefault` with the primary UI dictionary, a lazy loader and an
optional set of offered locales. Without that set, startup checks application
dictionaries in groups of up to six. App translations take priority over
package translations. A failed companion loader is reported to `onError`.

## Publishing margin notes

Use `MarginNotes` for native widget layouts. For a static web page, call
`renderMarginNotes` with `HtmlBlock` and `HtmlNote` values. Include
`marginNotesStyleTag` once in the document head, place `switchesHtml` and
`html` in the body and include `marginNotesScriptTag` after the last block.
Assign each layout a unique ID. `NoteContent` escapes plain text. Use
`NoteContent.trusted` only with HTML the publisher has already sanitized.

## Adaptive video

In a web entry point, import `package:molecule_features/web_hls.dart` and
create an `HlsPlayer` with `BrowserVideoSurface(videoElement)`. Load the
upstream version of `hls.js` before the player on browsers without native HLS.
Call `load` with a playlist and optional fallback sources. After the manifest
loads, use `qualityLevels` to choose a level and `setQuality(-1)` to return
to automatic selection. Dispose the player before removing the video element.

Pass `preferAdaptive: true` to `BrowserVideoSurface` to prefer hls.js on
browsers with both playback options. For browser audio, load Howler and bind
`HowlerProvider` from `web_howler.dart` to `audioBond`. Bind
`BrowserRecordingProvider` from `web_recording.dart` to `recordingBond` for
MediaRecorder. Request recording from an explicit user action.

The browser suite plays silent PCM, decodes a two-second video fixture and
records an oscillator using a test-only autoplay flag. It never requests
microphone access. Run it with the upstream dependency versions.

```sh
cd packages/molecule_features
version=$(node -p "require('../../../packages/app/bonds/video/hls/package.json').dependencies['hls.js']")
i18next=$(node -p "require('../../../packages/app/bonds/i18n/i18next/package.json').dependencies['i18next']")
detector=$(node -p "require('../../../packages/app/bonds/i18n/i18next/package.json').dependencies['i18next-browser-languagedetector']")
charts=$(node -p "require('../../../packages/app/bonds/charts/chartjs/package.json').dependencies['chart.js']")
howler=$(node -p "require('../../../packages/app/bonds/audio/howler/package.json').dependencies.howler")
tmp=$(mktemp -d)
npm install --prefix "$tmp" --ignore-scripts --no-audit --no-fund "hls.js@$version" "howler@$howler" "chart.js@$charts" "i18next@$i18next" "i18next-browser-languagedetector@$detector"
node test/media.mjs "$tmp/node_modules/hls.js" "$tmp/node_modules/howler" "$tmp/node_modules/chart.js" "$tmp/node_modules/i18next" "$tmp/node_modules/i18next-browser-languagedetector"
```

### Chart.js on Flutter Web

Import `package:molecule_features/web_charts.dart` on web and load the
Chart.js UMD bundle in the host. Bind `ChartJsProvider(container)` to
`chartBond` for a dedicated HTML element or canvas. The provider reuses an
existing canvas and removes only canvases it created. Dispose the chart when
the view unmounts. The Chrome suite checks pixel output, all nine plot types,
updates, PNG export and disposal. Native `FlutterCharts` renders polar plots
with equal angles and a value-dependent radius.

### Capacitor hosts

For a web view with Capacitor plugins installed, import
`package:molecule_device/web_capacitor.dart`. The `browserHaptics()` and
`browserBadge()` factories prefer registered plugins and fall back to browser
vibration and badging APIs. Pass `BrowserCapacitorPlugin(proxy)` to
`CapacitorStatusBar` or `CapacitorSplash` for explicitly imported plugins.
Supply the platform and initial status bar state, then call `refresh()` to
read the host's current appearance. The tests cover the Dart contracts and
JavaScript proxy behavior in Chrome. Physical devices require separate testing.

### Dart browser tests

Import `package:molecule_providers/e2e.dart` only from VM tests. Provide
`PlaywrightProvider` with the path to `tool/playwright.mjs`, and install the
matching Playwright version in the test project. The helper uses the project's
Node module resolution. Its browser context closes with the page. The
`E2ERunner` defaults prefer a single preview worker in a sandbox without
Chromium and support explicit provider, server URL and port overrides.
The direct Playwright test exercises the transport on a loopback fixture.
The companion CLI runs its own full account journey against the generated API.

### Capacitor services

Pass the Preferences proxy's `call` method to `CapacitorStorage` and use
`values` for JSON and key-specific codecs. Set a prefix for application-scoped
clears. Use `browserLifecycle()` from `molecule_device/web_lifecycle.dart` for
a Capacitor web view. For push, pass the PushNotifications proxy's `call` and
`listen` methods to `CapacitorPush`, the LocalNotifications proxy's `call` as
`local` and the badge provider's `set` and `get` methods for badge access.
The registration tests use simulated plugin events, including late arrivals.

### Browser translation and HTTP adapters

Load i18next in the web host before creating `I18nextTranslations` from
`molecule_core/web_i18next.dart`. Detection additionally needs the browser
language detector. The adapter uses the same packs as native Flutter and
updates the document language and direction when the locale changes.

For Axios, load its browser distribution and pass an `AxiosTransport` from
`molecule_http/web_axios.dart` to `HttpClient`. The caller owns the transport
and closes it after use. This adapter buffers response bytes. Use the standard
streaming transport when processing large responses incrementally.

For Flutter Web, load the UMD bundles for `marked` and `marked-footnote`
before binding `MarkedMarkdown` from `molecule_features/web_marked.dart`.
The parser is created per document so references cannot leak between renders.
The native `DartMarkdown` provider needs no browser scripts. Both renderers
apply the same URL policy, heading IDs and attribute validation. Leave
sanitization enabled for untrusted input.

To use the browser search engine, load MiniSearch's UMD bundle and bond
`MiniSearchProvider` from `molecule_providers/web_minisearch.dart` to
`clientSearchBond`. It shares the query grammar and facet filters with
`MemorySearch`. Only searchable text and document IDs go to MiniSearch.

For Leaflet on Flutter Web, load Leaflet's JavaScript and stylesheet
(including the marker images) in the host, then use `LeafletMap` from
`molecule_features/web_leaflet.dart`. Its `onReady` callback receives the
controller. The widget handles resize and disposal. Set `MapConfig.style`
to use your own tile server and attribution. Without a style the provider
requests OpenStreetMap tiles. The browser test uses a loopback tile server.

For queued multipart uploads, bond `FilepondProvider(client)` to `fileUpload`
and call `createUploader(FileUploadOptions(destination))`. The client belongs
to the caller. Convert a platform selection with `UploadSource.fromFile` or
provide a fresh byte stream per attempt. Progress reports bytes read from the
source. Use `onComplete` for server acknowledgement. Call `destroy()` to
cancel outstanding requests and discard the queue.

The binding conformance suite reads inputs and expected values from the
shared framework cases on `main`. It checks chat history merges and local
messages against all 15 examples, then replays eight store cases with both
ValueNotifier and Riverpod. The remaining framework bindings are still
partial. Run `node scripts/sync-bindings.mjs` when these fixtures change.

`AsyncStorage` accepts a method bridge for an existing AsyncStorage host.
On the web, pass the JavaScript module to `asyncStorageModule` from
`molecule_providers/web_async_storage.dart`. Set a nonempty prefix to
isolate the application. An empty prefix makes `clear()` clear the entire
underlying store. Use `values` for JSON or custom codecs. Store credentials
only in platform secure storage.
