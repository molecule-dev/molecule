import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'chromium_profile.dart';

void main() {
  test(
    'Compiled preview constrains and replaces a sandboxed iframe in Chromium',
    () async {
      final home = await Directory.systemTemp.createTemp('molecule-preview-');
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      final result = Completer<String>();

      server.listen((request) async {
        final response = request.response;
        response.headers.set('Cache-Control', 'no-store');
        final path = request.uri.path;
        if (path == '/report') {
          final message = await utf8.decoder.bind(request).join();
          if (!result.isCompleted) result.complete(message);
        } else if (path == '/target.html') {
          response.headers.contentType = ContentType.html;
          response.write('<!doctype html><title>Frame</title>');
        } else if (path == '/') {
          response.headers.contentType = ContentType.html;
          response.write(await File('build/web/index.html').readAsString());
          response.write(r"""
<script>
const report = body => fetch('/report',{method:'POST',body});
const frame = () => document.querySelector('iframe[title="Live app"]');
const wait = async fn => {
  for (let i=0; i<500; i++) {
    if (fn()) return;
    await new Promise(resolve => setTimeout(resolve,30));
  }
  throw Error('Timed out waiting for preview');
};
(async () => {
  await wait(() => frame()?.getBoundingClientRect().width);
  const old = frame(), box = old.getBoundingClientRect();
  const url = new URL(old.src);
  if (url.pathname !== '/target.html' || !/^\d+$/.test(url.searchParams.get('_r'))) throw Error(old.src);
  const result = [old.title,box.width,box.height,old.getAttribute('sandbox'),old.hasAttribute('inert'),old.referrerPolicy];
  window.postMessage('refresh',location.origin);
  await wait(() => !old.isConnected && frame() && frame() !== old);
  result.push(document.querySelectorAll('iframe[title="Live app"]').length);
  await report(result.join(','));
})().catch(error => report(String(error)));
</script>
""");
        } else {
          final file = File('build/web$path');
          if (!RegExp(r'^/[a-zA-Z0-9_./-]+$').hasMatch(path) ||
              path.contains('..') ||
              !await file.exists()) {
            response.statusCode = 404;
          } else {
            response.headers.set('Content-Type', switch (path.split('.').last) {
              'js' => 'application/javascript',
              'wasm' => 'application/wasm',
              'json' => 'application/json',
              _ => 'application/octet-stream',
            });
            await response.addStream(file.openRead());
          }
        }
        await response.close();
      });
      final browser = await Process.start(
        Platform.environment['CHROME_EXECUTABLE'] ?? 'google-chrome',
        [
          '--headless',
          '--disable-gpu',
          '--no-first-run',
          '--user-data-dir=${home.path}',
          'http://127.0.0.1:${server.port}/',
        ],
      );
      browser.stdout.drain<void>();
      final errors = browser.stderr.transform(utf8.decoder).join();
      try {
        final evidence = await Future.any([
          result.future,
          browser.exitCode.then(
            (code) async => 'Browser exited $code: ${await errors}',
          ),
        ]).timeout(const Duration(seconds: 35));
        expect(
          evidence,
          'Live app,250,400,allow-scripts allow-forms,true,no-referrer,1',
        );
      } finally {
        browser.kill();
        await browser.exitCode;
        await server.close(force: true);
        await removeChromiumProfile(home);
      }
    },
    timeout: const Timeout(Duration(seconds: 55)),
  );
}
