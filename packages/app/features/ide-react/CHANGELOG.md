# @molecule/app-ide-react

## 4.11.6

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.4

## 4.11.5

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.3

## 4.11.4

### Patch Changes

- Render markdown formatting in automatic platform chat messages while keeping user-typed text literal.

## 4.11.3

### Patch Changes

- Support word-boundary underscore italic and bold formatting in chat MarkdownContent while preserving snake_case identifiers.

## 4.11.2

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.2

## 4.11.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.1

## 4.11.0

### Minor Changes

- Add a configurable 15s `/autocheck` post-response lint/typecheck countdown (`autoCheckReducer`, `parseAutoCheckCommand`, `deferVerification`), make auto-commit countdowns cancelable, and hold auto-commit until verification checks succeed.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.12.0

## 4.10.0

### Minor Changes

- Allow registered custom chat event cards to supply an optional inline `customNode` element rendered directly in the chat timeline.

### Patch Changes

- Right-align bottom action buttons on chat notice cards across all IDE framework packages.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.11.0

## 4.9.4

### Patch Changes

- Keep the composer work tray on a single horizontally scrollable row with non-shrinking chips so dynamic chip updates no longer cause wrapping flicker.

## 4.9.3

### Patch Changes

- Format `check`, `run_tests`, `list_api_routes`, and `send_api_request` tool call cards with descriptive labels and outcomes, and render work-tray controls in a single unified left-aligned wrapping row without redundant file-count captions.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.2

## 4.9.2

### Patch Changes

- Stack the chat work tray into two balanced rows when chips overflow, and prevent auto-commit from firing or showing "No changes to commit." on an already-clean tree.

## 4.9.1

### Patch Changes

- Align IDE chat cards, composer tray, modals, and clickable context tooltip with crisp 3px corners, symmetric tray padding, and uniform label sizing.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.1

## 4.9.0

### Minor Changes

- Allow free-tier users to select models strictly cheaper than the free-tier default model (raises the `@molecule/app-ai-models` peer floor to `^1.6.0`).

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.10.0

## 4.8.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.9.0

## 4.8.0

### Minor Changes

- Add composable ChatWorkTrayItem component to place custom chips inside ChatPanel's work tray.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.8.0

## 4.7.2

### Patch Changes

- Fix doubled left padding on model picker rows in the IDE chat panel so row content aligns cleanly beside the provider accent bar.
- Add optional `byId` attribution on setting/model/mode card events and omit the `— <name>` suffix for the viewer's own changes.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.7.1

## 4.7.1

### Patch Changes

- Right-align the chat commit action as a split button with its changed-files disclosure arrow attached inside and align text sizing across all work-bar buttons.

## 4.7.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks
- Improve slash-command menu and model picker layout, add `/models` alias and provider filtering, sync host commands in `/settings`, and silently refresh stale model catalogs.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.7.0

## 4.6.0

### Minor Changes

- Refine the IDE context usage hover tooltip and modal with structured cards, a remaining allowance meter, a stacked request-composition breakdown bar, and an area history chart.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.6.0

## 4.5.0

### Minor Changes

- Sync server-side working checklists and active plan paths across chat history, live SSE/remote events, and all five IDE framework ports, and add expandable chip chevrons and Open plan actions to PlanCard.

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.5.0

## 4.4.5

### Patch Changes

- Guard IDE formatters, timestamp range handling, localStorage persistence, IME composition, keyboard shortcuts navigation, and Vue composer keydown listener cleanup.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.3

## 4.4.4

### Patch Changes

- Restore inline file links and row typography in `ToolCallCard`, stack expanded `CommitCardItem` file lists below the header row, prevent region-pill overlap in the `ChatPanel` model picker, remove nested interactive controls in pending-file rows, and restore small text sizing in `ReportModal` and `ShareModal`.

## 4.4.3

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.4.2

### Patch Changes

- Uses the dedicated feature imports from the framework binding.

## 4.4.1

### Patch Changes

- Type browser dictation, keyboard undo, and chat notice rendering against their actual inputs.
- Bug reports, sharing, quick pickers, the keyboard shortcuts reference and the chat panel overlay open as kit modals: Escape closes only the top one, focus stays inside and returns to the opener, and the page behind stops scrolling. Requires `@molecule/app-ui` 1.10.0 and `@molecule/app-ui-react` 4.8.1 or later.
- Requires `@molecule/app-ai-models` 1.4.0 and `@molecule/app-i18n` 1.2.0 or later, which `@molecule/app-ide-panel-logic` needs.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.2

## 4.4.0

### Minor Changes

- 7a92839: Use SelectField for the chat settings, script options and share role.

## 4.3.2

### Patch Changes

- A work tray's chips keep the strips' order as strips come and go, and a strip's detail, actions and hint render only while they have something to show.

## 4.3.1

### Patch Changes

- `ActivityCard` deepens its whole border on hover, so the frame keeps a readable value for each side.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.1

## 4.3.0

### Minor Changes

- ChatPanel runs its logic from `@molecule/app-ide-panel-logic`; the skill card is one translated sentence, a long message's expand strip is named and measures again as the message grows, and the untitled conversation is translated.

### Patch Changes

- Examples read the router through the framework binding and the routing bond's providers.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.4.0

## 4.2.2

### Patch Changes

- Chat Markdown no longer freezes the page when a streamed message stops right after a header marker (`## `) and before its text.

## 4.2.1

### Patch Changes

- Updated dependencies
  - @molecule/app-ide-panel-logic@1.3.1

## 4.2.0

### Minor Changes

- Run the preview panel's behaviour from @molecule/app-ide-panel-logic so every framework's IDE shares it, export the command, setting and share label helpers, and fix chat panel, accessibility and translation details.

### Patch Changes

- The preview's loading overlay now fades out when the app appears instead of being removed and shown again, and the chat header's new-conversation button has a `data-mol-id`.
- Updated dependencies
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.3.0

## 4.1.1

### Patch Changes

- The tests bar's and tests card's labels (`runningLabel`, `testsBarLabel`, `testsChipLabel`) are exported from `@molecule/app-ide-panel-logic/panels`, so every framework's IDE shows the same text.
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.2.0

## 4.1.0

### Minor Changes

- Add `@molecule/app-ide-panel-logic`, the framework-neutral logic of the IDE panels (slash commands, settings, chat utilities, the chat card style, custom event cards, shortcut matching, panel types), which `@molecule/app-ide-react` re-exports. `useKeyboardShortcuts` now fires an `allowInEditor` shortcut inside the Monaco editor, `ChatTimestamp` re-formats on a locale switch, and `findKeyboardShortcut` and `isShortcutBlockedByFocus` are new exports.

### Patch Changes

- The plan-review card says when approving the plan publishes the app and runs its test suite on the live app.
- Updated dependencies
- Updated dependencies
  - @molecule/app-ide-panel-logic@1.1.0

## 4.0.3

### Patch Changes

- `DEFAULT_SEARCH_EXCLUDED_DIRS` is exported as a value, so a host can show or extend the default search exclusions.

## 4.0.2

### Patch Changes

- Components read translations through `useTranslation()`, so their text changes language the moment the locale switches instead of on their next unrelated re-render.

## 4.0.1

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0
  - @molecule/app-ui-react@4.0.0

## 3.2.1

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 3.2.0

### Minor Changes

- Allow hosts to show durable native test history in the existing Tests browser.

## 3.1.0

### Minor Changes

- `ChatPanel` accepts `watchTestRuns` and shows every test run in the project, labelled by who started it.

### Patch Changes

- Verification badges now preserve and display non-blocking render-check-unavailable advisories.
- Use the shared warning ClassMap token for render-check-unavailable verification badges.

## 3.0.4

### Patch Changes

- Refresh stale commit counts and explain commits that are skipped.

## 3.0.3

### Patch Changes

- Keep test discovery and run results responsive when React reconnects the chat panel.

## 3.0.2

### Patch Changes

- Combine commit file counts and auto-commit countdowns in one action, and add hover feedback to work-tray controls.
- Restore the colored context ring with context and allowance summaries, detailed usage controls, localized labels, and persistent, dismissible tooltips.

## 3.0.1

### Patch Changes

- Add a team-message permission for read-only public conversation viewers.

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0
  - @molecule/app-ui-react@3.0.0

## 2.0.1

### Patch Changes

- The file explorer follows storage changes after mount, so an asynchronous provider's persisted expand/collapse state hydrates the mounted tree instead of leaving it at the defaults.
- Persist the file explorer's expand/collapse state through the bonded `@molecule/app-storage` provider instead of `localStorage`.

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0
- @molecule/app-ui-react@2.0.0

## 1.22.2

### Patch Changes

- 3566742: Clarify that effort choices follow each model's declared reasoning settings.

## 1.22.1

### Patch Changes

- 5baacda: Document the disabled-reasoning option in model-specific effort controls.

## 1.22.0

### Minor Changes

- 0f4fb2f: Show context composition and background progress, and support durable editable messages queued during active turns.

## 1.21.2

### Patch Changes

- 44373e1: The preview panel tracks whether the current document has fired `load` in the same commit that mounts it, so a page that loads but never renders is reported as blank instead of leaving the preview on a loading status.

## 1.21.1

### Patch Changes

- 0546142: The auto-approve setting's description now says how it relates to the project's network allowlist and Full access.

## 1.21.0

### Minor Changes

- 3398d26: `ShareModal` accepts host sections as `children`, a `showLinks` toggle and a `refreshSignal`; `ChatPanel` forwards them as `shareModalContent`, `shareLinksAllowed` and `shareLinksRefreshSignal`.

### Patch Changes

- 5ceee42: The free-tier model picker now follows the server's per-mode defaults and the catalog's `freeTier` flag instead of hardcoded model ids.

## 1.20.5

### Patch Changes

- a9b594b: The work tray's tests chip is one short figure; the counts and the Tests button are in its opened detail.

## 1.20.4

### Patch Changes

- 9435d09: The plan, background tasks, tests and uncommitted files are one row of chips in a full-width tray under the composer's top edge, and a plan step stops spinning when no turn is running (it says whether it is waiting for you or stopped).

## 1.20.3

### Patch Changes

- 6c803a7: The plan, background tasks, tests and uncommitted files now share one card above the composer.

## 1.20.2

### Patch Changes

- b525227: The plan, background tasks, tests and uncommitted files share one strip style above the composer; the plan updates in place instead of repeating in the chat, background tasks show their purpose, and command cards wrap the full command and output.

## 1.20.1

### Patch Changes

- 8f29d12: The working-plan card marks tasks with a check icon, the molecule spinner or an empty ring, and drops the "!" priority marker.

## 1.20.0

### Minor Changes

- 8849096: Scrolling toward the top of the IDE conversation now loads earlier messages automatically, holding the scroll position steady as each page mounts in. The separate "Show earlier messages" button is gone.

## 1.19.13

### Patch Changes

- eec0529: The added/removed line count on an edit card is now computed in bounded time and memory, so an edit that replaces a whole large file no longer freezes the IDE.
- e913685: The added/removed line count on an edit card now keeps the order of the lines in view when a replacement is too large for the exact diff, so a big reordering shows its line changes instead of `+0 −0`.
- 137e6f7: The edit-card line-diff bound is now enforced on the axis it documents: the two LCS rows are sized by the shorter of the two line lists, so the diff's memory stays bounded by the cell cap instead of growing with the longer side.
- e0996dd: Tool-call cards no longer crash the whole IDE when model-authored input is malformed at the element level: an `edit_file` replacement entry that is null or a non-object is skipped instead of read, and the live activity label reads each declared-string tool-input field through the same string coercion the cards use.
- a11aae9: An acceptance-judge card now lists every failure the judge reported, not only the first, and the failures are no longer repeated in the card's report body.
- 0c36ae1: An acceptance-judge card now lists every failure the judge reported when the judge wrote them as plain lines instead of bullets, rather than only the first.
- ed24d0f: No runtime change — a test pins that a judge card's ISSUES block is stripped from the report body literally, including issue lines that contain `$` characters.
- 74c7ea7: A backtick in a model-supplied file name, command or plan name no longer splits a tool card's clickable code spans apart — it is rendered as a quote, so a card label can no longer turn separator text into a link that opens the wrong file.
- 0c36ae1: A batch `read_file` card now opens the file each listed name belongs to when one of the requested paths has no file name (a trailing-slash path like `src/`), instead of opening that path.
- 99ee466: A batch `read_file` card no longer renders a dangling comma when one of the requested paths has no file name (a trailing-slash path like `src/`).

## 1.19.12

### Patch Changes

- e4bf40c: A `read_file` card now names every file a batch read opened (each name opens its own file) instead of showing a bare "Read", and the streaming indicator names the file being read.

  The text on a tool card can now be selected and copied, and a "Wait for background task" card names the command it is waiting on.

## 1.19.11

### Patch Changes

- 22f9459: The `/model` usage hint lists example model ids from the live model catalog instead of a fixed, outdated set.

## 1.19.10

### Patch Changes

- cad587d: The chat panel announces new messages to screen readers through a live log (additions only, so a streaming reply is not read token by token), ignores Enter while an input method composition is active, and names the message box and the Send and Stop buttons.

## 1.19.9

### Patch Changes

- 1630c79: Voice-dictated messages now carry a red mic badge in the chat: text dictated through the mic button flags the sent message `viaDictation` (persisted server-side, so the badge survives a reload), and the message header renders a muted-red mic beside the author name — same 16px icon box as the other header glyphs, with a "Dictated by voice" tooltip.

## 1.19.8

### Patch Changes

- 83e8d04: A recovered provider blip no longer ends the turn in the chat; an interrupted tool call is shown as interrupted, not done; a failed subagent shows one plain line.

## 1.19.7

### Patch Changes

- ae06e16: Chat card actions with protocol-relative URLs (`//host`) open in a new tab with `noopener noreferrer` instead of navigating the current tab to another origin.

## 1.19.6

### Patch Changes

- 76b8cd6: A chat message whose author account was deleted (an `author` with a name but no id) renders its name as plain text instead of a profile button, so the click no longer opens the viewer's own profile.

## 1.19.5

### Patch Changes

- 91f061b: Package-doc card clicks open the package's README.md, not the pre-rename MOLECULE.md path.

## 1.19.4

### Patch Changes

- Clicking a package name on a `read_molecule_doc` or `find_package` card opens the package's `README.md` in the editor. The link still named the pre-rename `MOLECULE.md`, so the editor switched views but no file ever loaded.

## 1.19.2

### Patch Changes

- Model picker rows carry their provider color as the shared inset accent bar.

## 1.19.1

### Patch Changes

- be01db9: Card actions in chat cards and the help card now go through the same URL-scheme allowlist as markdown links — an action whose `href` carries a scriptable scheme (`javascript:`, `data:`, …) renders as inert text instead of an anchor.
- 616cb0c: The preview panel's outbound postMessage bridge commands are now targeted at the preview iframe's current origin instead of a wildcard, so page-driving commands are only deliverable to the page the panel is actually talking to.
- The streaming indicator renders the shared `moleculeSpinnerMarkSvg` mark instead of its own inline copy, so it matches the IDE spinner and the deployed-app attribution badge exactly.

## 1.19.0

### Minor Changes

- 4f5f2d8: Tests bar: the idle line says how many tests have not run yet, the status dot is gone, and the collapsed bar shows a coloured passed / failed / skipped count.

### Patch Changes

- 552bc23: Peak pricing can exclude dates (`peakPricing.excludedDatesUtc`), and the DeepSeek models exclude Chinese public holidays, which DeepSeek bills off-peak. `peakPricing.rule` records the provider's own peak-hours sentence and where it is published.

## 1.18.1

### Patch Changes

- ae79a67: Import order in `BackgroundTasksStrip` follows the package lint rules; no behavior change.

## 1.18.0

### Minor Changes

- 9194e79: Work that outlives the tool call that started it is now visible: a `background_task` stream event carries each detached command or subagent, `useChat` exposes them as `backgroundTasks`, and the chat panel shows what is running, for how long, and how each one ended.
- f4f5f3c: The preview panel now honours `molecule:viewport` from the preview bridge, so `page.setViewportSize` actually resizes the frame. The panel already read a requested size for the iframe but nothing ever set it, so every viewport request was answered with the unchanged size — phone-width layouts could not be measured from a build.

## 1.17.0

### Minor Changes

- ask_user options accept `{ label, description?, preview? }` objects and `multiSelect` — descriptions render under labels, previews side-by-side (inline on narrow screens), multi-select confirms as one answer. New dedicated tool cards: the working-plan checklist (`update_task_list`), the plan-review approval layout (plan name, step count, checklist preview, prominent approve/request-changes CTAs), and `spawn_agent` subagents (explore/judge badge, judge `VERDICT: PASS/FAIL` banner with issues).

### Patch Changes

- e842b8c: Chat markdown links now only open http(s)/mailto URLs as anchors; any other scheme (e.g. `javascript:`) renders as plain text.

## 1.16.0

### Minor Changes

- 8961d63: The `/test` card now names the test on screen while a run is in flight — the runner's own group and title with a live per-file tally — and a running file can be skipped without ending the run; a skipped file reads `Skipped`, never as a pass. The executor's own long-running command gains the same Skip.

## 1.15.0

### Minor Changes

- 6133613: The `/test` card's failed rows gain a "Fix with Synthase" action (and a batch action in the header) that hands the failing file and its runner output to the chat; runner output starts collapsed behind Show/Hide output; every action renders as a filled button, and a design guard test keeps command-card actions from shipping as text links.

## 1.14.0

### Minor Changes

- 20be04f: Adds the Tests bar: an expandable row above the composer that lists the project's end-to-end specs and unit tests and runs them, one at a time or all together, streaming each result inline (hosts provide `listTests`/`runTests`); the locale bond gains the `ide.tests.*` strings.

## 1.13.0

### Minor Changes

- Limit errors now carry `billingAction` and `upgradeTier`, and the IDE passes them together with `limitType` to `buildUpgradeCta`, so the host renders the call-to-action that matches the user's billing state instead of a generic upgrade button.

## 1.12.1

### Patch Changes

- 5eaa9b2: The preview's freeze watchdog reports a frozen page only after the current document has heartbeat at least once; a page that has just reloaded and is still loading is not reported as frozen.
- e9107c5: The preview's health probe no longer declares a heartbeating page down and reloads it while the sandbox is busy; only a page whose heartbeat has stopped is reloaded when the server answers again.

## 1.12.0

### Minor Changes

- 740234e: `ChatPanel` timestamps: off by default (your own messages and critical events still show one), shown on every message and event with `/timestamps on` or `setChatTimestampsVisible`; labels are minute-precise ("5 minutes ago", then "9:25 AM", then "Sep 12, 9:25 AM") and advance each minute, a run of identical labels shows once, and custom cards can set `critical: true`.

## 1.11.3

### Patch Changes

- b5bd9f8: The preview panel honours a `molecule:viewport` request from the previewed page (an e2e spec's `page.setViewportSize`), sizing the frame like a device preset until a device is picked again.

## 1.11.2

### Patch Changes

- 005f4ab: `ChatPanel`: a pending `ask_user` whose tool-call block was never persisted still renders from the record — a question the user cannot see parks the turn with no way forward.

## 1.11.1

### Patch Changes

- 592d405: `PreviewPanel`: a pending AI navigation command is re-posted when the preview iframe's `load` event fires, so a navigate can no longer outlive its reply window in a backgrounded tab (the retry interval and the bridge's frames are timer-scheduled and throttled there; the load event is not).

## 1.11.0

### Minor Changes

- 74d28df: The `/cost` card now names the allowance window the host reports (`allowanceWindow`), so a monthly allowance reads "this month's" rather than "today's", and reset countdowns beyond a day render as "in about N days" instead of "tomorrow".

## 1.10.2

### Patch Changes

- 278adfd: `PreviewPanel`: a raw document the user clicks to inside the preview (a feed, a JSON file, `llms.txt`) is shown as content instead of being covered by the "preview is blank" notice; the bridge reports the link click as a navigation intent.

## 1.10.1

### Patch Changes

- The command menu now dedupes by id, so a host-provided command with the same id as a shared one replaces it instead of listing twice.

## 1.10.0

### Minor Changes

- f1c7b25: Adds an optional `onRestartBackend` escalation hook to the preview panel: when the backing server answers probes but the app has not confirmed a render for minutes and an automatic reload was already tried, the panel asks the host to restart the backing dev server — at most once per broken episode, with a long cooldown, never during a build. This recovers failure classes a document reload cannot (e.g. module failures cached against the dev server's immutable versioned URLs). Hosts that omit the prop are unaffected.

### Patch Changes

- 1491a42: Peak-hour pricing windows can be restricted to certain UTC weekdays (`peakPricing.windows[].daysOfWeekUtc`), and the DeepSeek entries now carry the Monday-through-Friday qualifier their rate card publishes, so weekend hours inside those windows no longer meter at the peak multiplier. The `/models` picker labels a weekday-only window with the days it applies on.
- 4917f72: The preview panel now recovers on its own after its server comes back: while the "can't load here" or "preview is blank" notice is showing, it keeps probing the preview URL and reloads automatically once the app is serving again (for example after a slow sandbox wake), instead of waiting for a manual reload.
- 8848b7f: The preview's stuck-load recovery no longer reloads a heartbeating document: the inline bridge heartbeats from HTML-parse time, so liveness means the module graph is still loading — reloading it aborted every in-flight module fetch and could trap large apps (slow module graphs behind a proxy) in a permanent reload-and-blank loop. Recovery still fires for a genuinely dead document.
- 9ef4dad: The preview's first-load spinner can no longer sit forever without a way out: if the preview server hasn't answered after 45 seconds, the panel shows the reload / open-in-new-tab notice while it keeps polling (mounting and clearing the notice by itself when the server appears), and the 30-second stuck backstop now re-checks after wake/build holds instead of disarming permanently.
- f90da75: Viewers watching a teammate's turn now see the normal streaming activity indicator; previously the chat activity slot showed "Waiting for the development environment to finish starting…" for the whole remote turn even when the environment was already running.
- eded2d3: Team notes (/teamsay) now send immediately even while a response is streaming, instead of silently queuing until the turn ends; and read-only viewers no longer arm the auto-commit countdown, which fired /commit on their behalf and surfaced a spurious "view-only access, so this command is unavailable" notice.
- 8185523: Read-only viewers no longer auto-send the initial prompt on mount (a stale project-keyed prompt could start a turn the server rejects) and the auto-fix countdown can never dispatch a fix turn from a viewer's client.

## 1.9.1

### Patch Changes

- ba8f87b: The context-usage ring's mount-time restore retries transient failures instead of silently losing the ring for the whole session.
- `/effort` now opens a selectable level picker (like `/model`): bare `/effort` lists the target mode's model-native levels with current/default indicators, live typing filter, a mode selector, and keyboard navigation. `/effort ?` keeps the textual status view; `/effort <level>` still sets directly.
- 16559e0: The preview freeze watchdog is visibility-aware: a hidden tab's throttled timers no longer read as an 18–58s "app stopped responding" freeze (banner + alert once per throttle wake, ~every minute, for as long as the tab stayed backgrounded). Checks pause while hidden and re-baseline on return to the foreground.

## 1.9.0

### Minor Changes

- 625b824: `ShareLinkManager` accepts a `refreshSignal` prop so a host's live-update channel can reload the link list in place, and the ChatPanel's settings re-read signal now refreshes the full agent-behavior bag (per-mode models, effort, regions, max tool loops, auto-fix, auto-approve) — so pickers and toggles reflect changes another collaborator just made instead of holding stale values.

## 1.8.0

### Minor Changes

- 583cd49: Live collaborative chat streaming: pushed broadcast frames from a turn running elsewhere (a teammate's send, another tab) render in real time — text and thinking deltas, tool activity, verification, completion — via the new `useChat.applyRemoteEvent` ingestion path, with a `readOnly` watcher mode for viewers and a progress-preserving history reconcile. Agent-setting changes (model, effort, fast mode, max tool loops, processing region, auto-fix, auto-approve) surface as shared, attributed transcript cards through the new `setting` card kind.

## 1.7.0

### Minor Changes

- d2e73b0: Add `canShare` to ChatPanel and `canManage`/`canCreate`/`canRevoke` to ShareModal so hosts that gate share-link management above the edit role can hide the /share command, header share button, and modal controls instead of surfacing requests the backend rejects; read-only viewers no longer trigger a settings write when their selected model is delisted. The locale bond adds the matching `ide.chat.share.notAllowed` message in all languages.

## 1.6.0

### Minor Changes

- d15589c: ChatPanel gains a `canEdit` prop (default `true`): when `false` — a read-only project viewer — the composer blocks a plain message or write-command with a read-only note (team `/teamsay` and viewer-safe commands still pass), slash commands default-deny unless the command registry flags them `viewerSafe`, the plan/fast mode toggles disable, and a view-only note shows above the composer. `CommandDef` gains a `viewerSafe` flag. The `/model` picker now refreshes when the custom-model catalog changes (editing a BYO provider no longer leaves the old model shown), and a removed custom model re-points to the same provider before a platform fallback. Also renders teammates' human-only team notes (the `message` stream event) and matches side-channel command aliases. app-locales-ide adds the read-only-viewer strings.

## 1.5.0

### Minor Changes

- 5d8f3dd: Share modal now reflects a project's current public link: when one exists it shows the full, absolute URL with click-to-copy and a Revoke control and no longer offers to create another; when none exists it offers create. Adds a reusable `ShareLinkManager` component (export) so a host can render the same UI in its own team/access panel.

## 1.4.0

### Minor Changes

- b5dfe6b: Add an `extraCommands` prop to `ChatPanel` so a host can merge its own slash commands into the command menu, `/help`, and the keyboard dispatcher alongside the shared registry. Selecting one fills the input with `/<id> ` for the host's own handler to run; ids must not collide with a built-in command.

## 1.3.4

### Patch Changes

- Parameterized scripts and built-in commands in the /scripts panel, plus ShareModal copy-button alignment.

## 1.3.3

### Patch Changes

- Anchor queued chat messages above the composer with compact rows.

## 1.3.2

### Patch Changes

- c90b25b: ChatPanel: drop a `requiresSignup` limit banner once `isAnonymous` is `false`, so a viewer who signs in mid-session no longer sees the guest-tier limit and its dead-end sign-up buttons.

## 1.3.1

### Patch Changes

- 8c4c483: PreviewPanel: the steady-state health probe now allows 5s and requires two consecutive misses before treating the app as down, so a preview behind a remote edge is no longer reloaded on a single slow probe.

## 1.3.0

### Minor Changes

- be78cca: Custom chat cards can declare `coversLimitType`, and ChatPanel then hides such a card while its limit banner is stating the same limit, so one limit is never shown twice.

## 1.2.6

### Patch Changes

- 6d3a546: `PreviewPanel` now asks the preview host for a CORS-readable status before mounting the app, so an edge's "unavailable" error page is no longer mistaken for a working preview; hosts that do not serve `/__mol/preview-status` keep the previous behaviour.
- 01e02be: `ShareModal` offers only the roles the host actually grants, via a new `roles` prop that defaults to `['viewer']` — a public link is an unauthenticated credential, so write access through one is opt-in. The role `<select>` renders only when there is a real choice; with one role the dialog states what the link will grant.

## 1.2.5

### Patch Changes

- 03280cc: ask_user option recovery prefers whichever JSON parse yields a recognized text key: a mangled option whose stray escapes make it parse into a label-less object now recovers its label via the collapsed-escape re-parse instead of rendering raw JSON.

## 1.2.4

### Patch Changes

- 4e3bf06: ask_user option recovery also handles mangled pseudo-JSON with mixed escaping (a failed parse retries with collapsed escapes, then falls back to extracting the label key), so a weak model's malformed option payloads still render as readable labels.

## 1.2.3

### Patch Changes

- cbc3247: ask_user cards now unwrap option objects the model pre-serialized as JSON strings (e.g. `'{"key": "x", "label": "Build a new app"}'`) and render the label text, matching the existing object-option normalization.

## 1.2.2

### Patch Changes

- 72d3985: A preview UI command posted while the preview iframe is reloading is now re-sent as soon as the iframe reports back, so preview tools no longer time out in a hidden tab.

## 1.2.1

### Patch Changes

- 8c346c3: Tool cards no longer render raw tool input. A model-supplied field of the wrong type — for example an `ask_user` option sent as `{ label }` instead of a string — is coerced to its text rather than reaching JSX, and each chat timeline item renders inside its own error boundary so one unrenderable item cannot blank the chat. `ChatPanel` accepts `onRenderError` to report a caught item error to the host.

## 1.2.0

### Minor Changes

- The model picker prices models on cache reads — the dominant cost in agentic traffic — instead of list input price alone, and flags models whose region is in a peak-surcharge window.

## 1.1.2

### Patch Changes

- Mode surfaces now show the model that mode actually uses, and pending sends always carry the `automatic` flag — including kickoffs that were suppressed while a send was in flight.

## 1.1.1

### Patch Changes

- 1f01d1f: Add `UIClassMap.touchTargetCompact` — a 36px coarse-pointer hit-area floor for inline CTAs in dense surfaces (banner/chat-card actions) where the full 44px `touchTarget` is visually heavy; chat notice-card actions with a semantic `color` now use it.

## 1.1.0

### Minor Changes

- b0c821a: Chat notice-card actions accept an optional semantic `color` (`ChatEventCardAction.color`); colored actions render as standard ClassMap `cm.button` buttons so CTAs match the host app's other buttons.

## 1.0.5

### Patch Changes

- ChatPanel: derive stick-to-bottom from the scroll position on the actual scroll event, not from touch direction. A streaming burst grows the content without firing a scroll event, so it can no longer be mistaken for the user scrolling up; the auto-pin keeps the live response in view while a deliberate scroll up (and back) still works. Replaces a touch handler that latched "scrolled up" on any downward drag.

## 1.0.4

### Patch Changes

- ChatPanel: on mount, scroll to the latest message after layout settles. The panel remounts on the boot→IDE transition starting at the top, so the live response spinner sat below the fold until the user scrolled (mobile). Now it lands at the bottom once the transition finishes.

## 1.0.3

### Patch Changes

- ChatPanel: keep the conversation pinned to the latest message when the chat container is resized (layout change, on-screen keyboard, orientation), not only when a new message arrives — so the live response never ends up scrolled out of view. Respects a deliberate scroll-up.

## 1.0.2

### Patch Changes

- PreviewPanel: wait longer before flagging a preview as blank so a sandbox that is still cold-starting (or served through a preview proxy) is never falsely reported as "didn't render anything". A real render still clears the overlay immediately.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-ai-chat@1.0.1
  - @molecule/app-ai-models@1.0.1
  - @molecule/app-ai-voice@1.0.1
  - @molecule/app-code-editor@1.0.1
  - @molecule/app-country-flags@1.0.1
  - @molecule/app-i18n@1.0.1
  - @molecule/app-icons@1.0.1
  - @molecule/app-ide@1.0.1
  - @molecule/app-live-preview@1.0.1
  - @molecule/app-logger@1.0.1
  - @molecule/app-react@1.0.1
  - @molecule/app-storage@1.0.1
  - @molecule/app-ui@1.0.1
  - @molecule/app-ui-react@1.0.1
