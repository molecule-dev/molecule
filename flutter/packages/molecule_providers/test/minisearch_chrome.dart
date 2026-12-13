import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_minisearch.dart';
import 'package:web/web.dart' as web;

import 'search_test.dart' show searchContract;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('MINISEARCH_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/minisearch.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });
  searchContract(
    const MiniSearchProvider(),
    const MiniSearchProvider(matchAll: false),
  );
}
