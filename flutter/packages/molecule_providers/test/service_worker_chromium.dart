import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/service_worker.dart';

import 'chromium_profile.dart';

void main() {
  test('Chromium installs two scoped workers, waits for approval and serves the new shell', () async {
    final home = await Directory.systemTemp.createTemp('molecule-sw-');
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final result = Completer<String>();
    int revision = 1;
    server.listen((request) async {
      final response = request.response;
      response.headers.set('Cache-Control', 'no-store');
      switch (request.uri.path) {
        case '/app/worker.js':
          response.headers.contentType = ContentType(
            'application',
            'javascript',
            charset: 'utf-8',
          );
          response.write(
            buildServiceWorker(revision: '$revision', assets: [], maxImages: 1),
          );
        case '/app/index.html':
          response.headers.contentType = ContentType.html;
          response.write('version-$revision');
        case '/app/api/profile.png':
          response.write('private-$revision');
        case '/app/one.png':
        case '/app/two.png':
          response.headers.set('Cache-Control', 'public, max-age=0');
          response.write('image-$revision');
        case '/advance':
          revision = 2;
        case '/report':
          final message = await utf8.decoder.bind(request).join();
          if (!result.isCompleted) result.complete(message);
        case '/app/':
          response.headers.contentType = ContentType.html;
          response.write(r"""
<!doctype html><title>Worker test</title>
<script>
const report = body => fetch('/report',{method:'POST',body});
const wait = async (label, check) => {
  for (let i=0; i<200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve,30));
  }
  throw Error(label);
};
(async () => {
  const sw = navigator.serviceWorker;
  const reg = await sw.register('worker.js', {updateViaCache:'none'});
  await sw.ready;
  await wait('first control', () => sw.controller);
  const old = sw.controller;
  const read = async path => (await fetch(path)).text();
  const first = await read('index.html');
  await read('api/profile.png');
  await read('one.png');
  await wait('first image', () => caches.match('one.png'));
  await read('two.png');
  await wait('image eviction', async () => await caches.match('two.png') && !await caches.match('one.png'));
  if (await caches.match('api/profile.png')) throw Error('API cached');
  await fetch('/advance');
  if (await read('two.png') !== 'image-1') throw Error('stale response missing');
  await wait('revalidation', async () => (await (await caches.match('two.png')).text()) === 'image-2');
  await reg.update();
  await wait('waiting', () => reg.waiting);
  const before = await read('index.html');
  reg.waiting.postMessage({type:'SKIP_WAITING'});
  await wait('activation', () => sw.controller !== old);
  const after = await read('index.html');
  const frame = document.createElement('iframe');
  frame.src = 'settings';
  document.body.append(frame);
  await wait('navigation', () => frame.contentDocument?.body?.textContent === after);
  const remaining = (await caches.keys()).filter(k => k.includes(':build:')).length;
  await reg.unregister();
  await report([first,before,after,remaining].join(','));
})().catch(error => report(String(error)));
</script>
""");
        default:
          response.statusCode = 404;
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
        'http://127.0.0.1:${server.port}/app/',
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
      expect(evidence, 'version-1,version-1,version-2,1');
    } finally {
      browser.kill();
      await browser.exitCode;
      await server.close(force: true);
      await removeChromiumProfile(home);
    }
  }, timeout: const Timeout(Duration(seconds: 55)));

  test('Chromium worker with push extension leaves /health and /socket.io on network and handles WINDOW_FOCUSED', () async {
    final home = await Directory.systemTemp.createTemp('molecule-sw-push-');
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    final result = Completer<String>();
    var healthHits = 0;
    var socketHits = 0;
    server.listen((request) async {
      final response = request.response;
      response.headers.set('Cache-Control', 'no-store');
      switch (request.uri.path) {
        case '/app/worker.js':
          response.headers.contentType = ContentType(
            'application',
            'javascript',
            charset: 'utf-8',
          );
          response.write(
            buildServiceWorker(
              revision: 'push-1',
              assets: [],
              pushNotifications: true,
            ),
          );
        case '/app/index.html':
          response.headers.contentType = ContentType.html;
          response.write('shell-ok');
        case '/app/health':
          healthHits++;
          response.write('ok-$healthHits');
        case '/app/socket.io/':
          socketHits++;
          response.write('ws-$socketHits');
        case '/report':
          final message = await utf8.decoder.bind(request).join();
          if (!result.isCompleted) result.complete(message);
        case '/app/':
          response.headers.contentType = ContentType.html;
          response.write(r"""
<!doctype html><title>Worker push test</title>
<script>
const report = body => fetch('/report',{method:'POST',body});
const wait = async (label, check) => {
  for (let i=0; i<200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve,30));
  }
  throw Error(label);
};
(async () => {
  const sw = navigator.serviceWorker;
  const reg = await sw.register('worker.js', {updateViaCache:'none'});
  await sw.ready;
  await wait('controller', () => sw.controller);
  const h1 = await (await fetch('health')).text();
  const h2 = await (await fetch('health')).text();
  const s1 = await (await fetch('socket.io/')).text();
  sw.controller.postMessage({type:'WINDOW_FOCUSED'});
  await reg.unregister();
  await report([h1, h2, s1].join(','));
})().catch(error => report(String(error)));
</script>
""");
        default:
          response.statusCode = 404;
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
        'http://127.0.0.1:${server.port}/app/',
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
      expect(evidence, 'ok-1,ok-2,ws-1');
    } finally {
      browser.kill();
      await browser.exitCode;
      await server.close(force: true);
      await removeChromiumProfile(home);
    }
  }, timeout: const Timeout(Duration(seconds: 55)));
}
