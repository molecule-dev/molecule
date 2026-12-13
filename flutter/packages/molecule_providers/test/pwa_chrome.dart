import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_pwa.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Web PWA registration guards dev mode, is idempotent, renders XSS-safe DOM banner with summary, and captures install prompt lifecycle in Chrome', () async {
    addTearDown(removePwaUpdateBanner);

    // Dev mode skips registration cleanly.
    final devHandle = registerWebPwa(isDev: true);
    expect(devHandle.registered, isFalse);
    expect(devHandle.skippedReason, 'dev');

    // Active registration is idempotent on repeat calls (allowInIframe: true
    // because flutter test runs inside the test harness host page/iframe).
    final handle = registerWebPwa(
      allowInIframe: true,
      autoRegisterWorker: false,
    );
    addTearDown(handle.dispose);
    expect(handle.registered, isTrue);
    final duplicate = registerWebPwa(
      allowInIframe: true,
      autoRegisterWorker: false,
    );
    expect(identical(duplicate, handle), isTrue);

    // Show DOM update banner with hostile XSS strings in summary — must stay textContent only.
    var updateClicks = 0;
    showPwaUpdateBanner(() => updateClicks++);
    // Duplicate call must not create a second banner.
    showPwaUpdateBanner(() => updateClicks++);
    expect(web.document.querySelectorAll('#pwa-update-banner').length, 1);

    final banner =
        web.document.getElementById('pwa-update-banner') as web.HTMLDivElement;
    expect(banner.getAttribute('role'), 'alert');
    showPwaUpdateSummary((
      text: '<img src=x onerror=alert(1)> & "quotes"',
      compact: '1 fix',
    ));
    final summaryEl =
        web.document.getElementById('pwa-update-summary') as web.HTMLElement;
    expect(summaryEl.hidden, isFalse);
    expect(summaryEl.querySelector('img'), isNull);
    expect(summaryEl.title, '<img src=x onerror=alert(1)> & "quotes"');

    // Clicking Update sets aria-busy="true", switches title to Updating…, and invokes callback once.
    final button =
        web.document.getElementById('pwa-update-btn') as web.HTMLButtonElement;
    button.click();
    button.click();
    expect(updateClicks, 1);
    expect(banner.getAttribute('aria-busy'), 'true');
    final titleEl =
        web.document.getElementById('pwa-update-title') as web.HTMLElement;
    expect(titleEl.textContent, 'Updating…');

    // Install prompt & appinstalled lifecycle.
    expect(detectPwaDisplayMode(), PwaDisplayMode.browser);
    final install = PwaInstallController();
    addTearDown(install.dispose);
    expect(install.canInstall, isFalse);

    var promptCalled = false;
    final promptEvent = web.Event(
      'beforeinstallprompt',
      web.EventInit(cancelable: true),
    );
    (promptEvent as JSObject).setProperty(
      'prompt'.toJS,
      (() {
        promptCalled = true;
        return Future<void>.value().toJS;
      }).toJS,
    );
    final choice = JSObject()..setProperty('outcome'.toJS, 'accepted'.toJS);
    (promptEvent as JSObject).setProperty(
      'userChoice'.toJS,
      Future<JSObject>.value(choice).toJS,
    );

    web.window.dispatchEvent(promptEvent);
    expect(promptEvent.defaultPrevented, isTrue);
    expect(install.canInstall, isTrue);

    final outcome = await install.promptInstall();
    expect(promptCalled, isTrue);
    expect(outcome, 'accepted');
    expect(install.installed, isTrue);
    expect(install.canInstall, isFalse);
  });
}
