import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart' show VoidCallback;
import 'package:molecule_core/molecule_core.dart';
import 'package:web/web.dart' as web;

import 'web_version.dart';

export 'src/release_notes_builder.dart' show UpdateSummary;
export 'web_version.dart';

/// Current PWA display mode reported by the browser.
enum PwaDisplayMode { browser, standalone, minimalUi, fullscreen }

/// Detects the active PWA display mode from CSS media queries and Safari's
/// `navigator.standalone` flag.
PwaDisplayMode detectPwaDisplayMode() {
  if (web.window.matchMedia('(display-mode: fullscreen)').matches) {
    return PwaDisplayMode.fullscreen;
  }
  if (web.window.matchMedia('(display-mode: standalone)').matches) {
    return PwaDisplayMode.standalone;
  }
  if (web.window.matchMedia('(display-mode: minimal-ui)').matches) {
    return PwaDisplayMode.minimalUi;
  }
  final nav = web.window.navigator as JSObject;
  if (nav.has('standalone') &&
      nav.getProperty<JSAny?>('standalone'.toJS) == true.toJS) {
    return PwaDisplayMode.standalone;
  }
  return PwaDisplayMode.browser;
}

/// Captures `beforeinstallprompt` and `appinstalled` lifecycle events so the
/// app can present a custom install trigger and react to installation.
class PwaInstallController {
  PwaInstallController() {
    _beforeInstallListener = ((web.Event event) {
      event.preventDefault();
      _deferredPrompt = event as JSObject;
      _emit();
    }).toJS;
    _appInstalledListener = ((web.Event _) {
      _deferredPrompt = null;
      _installed = true;
      _emit();
    }).toJS;
    web.window.addEventListener('beforeinstallprompt', _beforeInstallListener);
    web.window.addEventListener('appinstalled', _appInstalledListener);
  }

  late final JSFunction _beforeInstallListener;
  late final JSFunction _appInstalledListener;
  final _changes =
      StreamController<({bool canInstall, bool installed})>.broadcast();
  JSObject? _deferredPrompt;
  bool _installed = false;
  bool _disposed = false;

  bool get canInstall => _deferredPrompt != null && !_installed;
  bool get installed =>
      _installed || detectPwaDisplayMode() != PwaDisplayMode.browser;
  Stream<({bool canInstall, bool installed})> get changes => _changes.stream;

  void _emit() {
    if (!_disposed) {
      _changes.add((canInstall: canInstall, installed: installed));
    }
  }

  /// Triggers the captured browser install prompt and returns the user choice
  /// outcome (`'accepted'` or `'dismissed'`), or `null` if unavailable.
  Future<String?> promptInstall() async {
    final promptEvent = _deferredPrompt;
    if (promptEvent == null) return null;
    _deferredPrompt = null;
    _emit();
    if (promptEvent.has('prompt')) {
      final res = promptEvent.callMethod<JSAny?>('prompt'.toJS);
      if (res != null && res.isA<JSPromise>()) {
        await (res as JSPromise).toDart;
      }
    }
    if (promptEvent.has('userChoice')) {
      final choice = promptEvent.getProperty<JSAny?>('userChoice'.toJS);
      if (choice != null && choice.isA<JSPromise>()) {
        final resolved = await (choice as JSPromise).toDart;
        if (resolved != null && resolved.isA<JSObject>()) {
          final outcome = (resolved as JSObject).getProperty<JSAny?>(
            'outcome'.toJS,
          );
          if (outcome != null && outcome.isA<JSString>()) {
            final value = (outcome as JSString).toDart;
            if (value == 'accepted') {
              _installed = true;
              _emit();
            }
            return value;
          }
        }
      }
    }
    return null;
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    web.window.removeEventListener(
      'beforeinstallprompt',
      _beforeInstallListener,
    );
    web.window.removeEventListener('appinstalled', _appInstalledListener);
    _deferredPrompt = null;
    _changes.close();
  }
}

const String _bannerId = 'pwa-update-banner';
const String _styleId = 'pwa-update-style';
const String _textId = 'pwa-update-text';
const String _titleId = 'pwa-update-title';
const String _summaryId = 'pwa-update-summary';
const String _buttonId = 'pwa-update-btn';

JSFunction? _activeSummaryResizeListener;
PwaRegistrationHandle? _activePwaRegistration;

/// Renders the plain-DOM PWA update banner matching `@molecule/app-pwa-default`:
/// - Uses `textContent` exclusively (never `innerHTML`) so translated strings
///   and commit descriptions never inject markup
/// - Themed via `--color-surface/--color-border/--color-foreground/--color-success`
/// - Deduplicates by `#pwa-update-banner`
/// - Marks `aria-busy="true"`, changes headline to `pwa.updating`, and invokes
///   [onUpdate] once on click.
void showPwaUpdateBanner(VoidCallback onUpdate) {
  if (web.document.getElementById(_bannerId) != null) return;

  final style = web.document.createElement('style') as web.HTMLStyleElement
    ..id = _styleId
    ..textContent = '''
    @keyframes pwa-slide-up {
      from { transform: translateY(100%); }
      to { transform: translateY(0); }
    }
    #pwa-update-banner {
      position: fixed;
      z-index: 9999;
      bottom: 0;
      left: 0;
      right: 0;
      box-sizing: border-box;
      min-height: 55px;
      padding: 8px 16px;
      padding-bottom: max(8px, env(safe-area-inset-bottom));
      background: var(--color-surface, var(--mol-color-surface, #1c1c1c));
      border-top: 1px solid var(--color-border, var(--mol-color-border, #292929));
      color: var(--color-foreground, var(--mol-color-text, #e0e0e0));
      font-family: var(--font-sans, inherit);
      font-size: 18px;
      box-shadow: 0 -2px 8px rgba(0, 0, 0, 0.3);
      animation: pwa-slide-up 0.3s ease-out;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 16px;
    }
    #pwa-update-text {
      display: flex;
      align-items: baseline;
      gap: 10px;
      min-width: 0;
    }
    #pwa-update-title,
    #pwa-update-summary {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      line-height: 24px;
    }
    #pwa-update-title {
      flex-shrink: 0;
      max-width: 100%;
    }
    #pwa-update-summary {
      min-width: 0;
      font-size: 16px;
      opacity: 0.75;
    }
    #pwa-update-summary[hidden] {
      display: none;
    }
    #pwa-update-btn {
      flex-shrink: 0;
      padding: 6px 20px;
      border: none;
      border-radius: 6px;
      cursor: pointer;
      background: var(--color-success, var(--mol-color-success, #309000));
      color: var(--color-foreground-inverse, var(--mol-color-text-inverse, #fff));
      font-size: 16px;
      font-weight: 600;
      line-height: 24px;
    }
    #pwa-update-banner[aria-busy='true'] {
      pointer-events: none;
      opacity: 0.7;
    }
    #pwa-update-banner[aria-busy='true'] #pwa-update-btn {
      opacity: 0.5;
    }
    @media (max-width: 600px) {
      #pwa-update-banner {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        column-gap: 12px;
        row-gap: 2px;
        align-items: center;
      }
      #pwa-update-text {
        display: contents;
      }
      #pwa-update-title {
        grid-column: 1;
        grid-row: 1;
        white-space: normal;
        font-size: 15px;
        font-weight: 600;
        line-height: 20px;
      }
      #pwa-update-summary {
        grid-column: 1 / -1;
        grid-row: 2;
        max-width: 100%;
        font-size: 13px;
        line-height: 18px;
      }
      #pwa-update-btn {
        grid-column: 2;
        grid-row: 1;
        padding: 6px 14px;
        font-size: 15px;
      }
    }
  ''';

  final banner = web.document.createElement('div') as web.HTMLDivElement
    ..id = _bannerId
    ..setAttribute('role', 'alert');

  final text = web.document.createElement('span') as web.HTMLSpanElement
    ..id = _textId;
  final title = web.document.createElement('span') as web.HTMLSpanElement
    ..id = _titleId
    ..textContent = t('pwa.updateAvailable', defaultValue: 'Update available');
  final summary = web.document.createElement('span') as web.HTMLSpanElement
    ..id = _summaryId
    ..hidden = true.toJS;
  text.append(title);
  text.append(summary);

  final button = web.document.createElement('button') as web.HTMLButtonElement
    ..id = _buttonId
    ..type = 'button'
    ..textContent = t('pwa.update', defaultValue: 'Update');

  banner.append(text);
  banner.append(button);
  web.document.head?.appendChild(style);
  web.document.body?.appendChild(banner);

  var clicked = false;
  button.addEventListener(
    'click',
    ((web.Event _) {
      if (clicked) return;
      clicked = true;
      banner.setAttribute('aria-busy', 'true');
      title.textContent = t('pwa.updating', defaultValue: 'Updating…');
      onUpdate();
    }).toJS,
  );
}

/// Populates the plain-DOM banner's one-line update summary, picking `lines.text`
/// where it fits and `lines.compact` where it overflows, re-checked on resize.
void showPwaUpdateSummary(UpdateSummary lines) {
  final summary = web.document.getElementById(_summaryId) as web.HTMLElement?;
  if (summary == null) return;
  summary.title = lines.text;
  summary.hidden = false.toJS;

  void fit() {
    summary.textContent = lines.text;
    if (summary.scrollWidth > summary.clientWidth) {
      summary.textContent = lines.compact;
    }
  }

  fit();
  final prev = _activeSummaryResizeListener;
  if (prev != null) {
    web.window.removeEventListener('resize', prev);
  }
  final listener = ((web.Event _) => fit()).toJS;
  _activeSummaryResizeListener = listener;
  web.window.addEventListener('resize', listener);
}

/// Removes the plain-DOM PWA update banner and its resize listener.
void removePwaUpdateBanner() {
  final prev = _activeSummaryResizeListener;
  if (prev != null) {
    web.window.removeEventListener('resize', prev);
    _activeSummaryResizeListener = null;
  }
  web.document.getElementById(_bannerId)?.remove();
  web.document.getElementById(_styleId)?.remove();
}

/// Handle returned by [registerWebPwa] for lifecycle inspection and cleanup.
class PwaRegistrationHandle {
  PwaRegistrationHandle._({
    required this.registered,
    required this.skippedReason,
    required this.worker,
    required VoidCallback onDispose,
    required void Function(UpdateSummary? summary) onTriggerNeedRefresh,
  }) : _onDispose = onDispose,
       _onTriggerNeedRefresh = onTriggerNeedRefresh;

  final bool registered;
  final String? skippedReason;
  final WebUpdateWorker? worker;
  final VoidCallback _onDispose;
  final void Function(UpdateSummary? summary) _onTriggerNeedRefresh;
  bool _disposed = false;

  bool get disposed => _disposed;

  /// Invokes the need-refresh banner flow (used by tests or custom SW triggers).
  void triggerNeedRefresh({UpdateSummary? summary}) {
    if (_disposed) return;
    _onTriggerNeedRefresh(summary);
  }

  void dispose() {
    if (_disposed) return;
    _disposed = true;
    _onDispose();
  }
}

/// Registers the PWA service worker with full `@molecule/app-pwa-default`
/// lifecycle management:
/// - Skips dev mode (`isDev: true`) and iframes (`allowInIframe: false` when
///   `window.top != window`)
/// - Idempotent per page (calling twice returns the active handle)
/// - Guards first-visit `clientsClaim()` `controllerchange` so only real
///   updates reload, and reloads at most once
/// - Shows the XSS-safe plain-DOM update banner and fills the release summary
///   asynchronously
/// - Sends `WINDOW_FOCUSED` on window focus and triggers fatal-error recovery
///   when a controlled page has a pending SW update.
PwaRegistrationHandle registerWebPwa({
  String scriptUrl = '/service-worker.js',
  Duration checkInterval = defaultVersionCheckInterval,
  bool isDev = false,
  bool allowInIframe = false,
  bool autoRegisterWorker = true,
  WebUpdateWorker? worker,
  VoidCallback? reload,
  Future<UpdateSummary?> Function()? summaryLoader,
  void Function(Object error)? onRegisterError,
}) {
  if (isDev) {
    return PwaRegistrationHandle._(
      registered: false,
      skippedReason: 'dev',
      worker: null,
      onDispose: () {},
      onTriggerNeedRefresh: (_) {},
    );
  }
  final inIframe = web.window.top != web.window;
  if (!allowInIframe && inIframe) {
    return PwaRegistrationHandle._(
      registered: false,
      skippedReason: 'iframe',
      worker: null,
      onDispose: () {},
      onTriggerNeedRefresh: (_) {},
    );
  }
  if (_activePwaRegistration != null && !_activePwaRegistration!.disposed) {
    return _activePwaRegistration!;
  }

  final effectiveWorker = worker ?? WebUpdateWorker();
  final ownsWorker = worker == null;
  final doReload = reload ?? () => web.window.location.reload();
  final loadSummary = summaryLoader ?? getWebUpdateSummary;

  var reloading = false;
  void reloadOnce() {
    if (reloading) return;
    reloading = true;
    doReload();
  }

  void handleNeedRefresh(UpdateSummary? explicitSummary) {
    showPwaUpdateBanner(() {
      effectiveWorker.activate();
    });
    if (explicitSummary != null) {
      showPwaUpdateSummary(explicitSummary);
      return;
    }
    unawaited(
      loadSummary()
          .then((summary) {
            if (summary != null) showPwaUpdateSummary(summary);
          })
          .catchError((_) {}),
    );
  }

  final sub = effectiveWorker.changes.listen((waiting) {
    if (waiting) {
      handleNeedRefresh(null);
    } else {
      reloadOnce();
    }
  });

  final errorListener = ((web.Event _) {
    if (!effectiveWorker.supported) return;
    final container = web.window.navigator.serviceWorker;
    if (container.controller == null) return;
    unawaited(
      container.ready.toDart
          .then((registration) async {
            if (registration.installing != null ||
                registration.waiting != null) {
              await registration.unregister().toDart;
              reloadOnce();
            }
          })
          .catchError((_) {}),
    );
  }).toJS;
  web.window.addEventListener('error', errorListener);

  if (autoRegisterWorker) {
    unawaited(
      effectiveWorker
          .register(
            scriptUrl: scriptUrl,
            interval: checkInterval,
            onError: onRegisterError,
          )
          .catchError((Object err) {
            onRegisterError?.call(err);
            return false;
          }),
    );
  }

  late final PwaRegistrationHandle handle;
  handle = PwaRegistrationHandle._(
    registered: true,
    skippedReason: null,
    worker: effectiveWorker,
    onTriggerNeedRefresh: handleNeedRefresh,
    onDispose: () {
      web.window.removeEventListener('error', errorListener);
      unawaited(sub.cancel());
      removePwaUpdateBanner();
      if (ownsWorker) effectiveWorker.dispose();
      if (identical(_activePwaRegistration, handle)) {
        _activePwaRegistration = null;
      }
    },
  );
  _activePwaRegistration = handle;
  return handle;
}
