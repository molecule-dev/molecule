import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test('Translation revisions track published fallback edits and deduplicate content registration', () async {
    final t = Translations(
      loader: (language) async => {
        'module': {'title': language},
      },
    );
    expect(t.revision, 0);
    t.registerContent('docs', (l) async => {'copy': 'docs-$l'});
    t.registerContent('docs', (_) async => throw StateError('duplicate'));
    await t.setLocale('fr');
    expect(t.revision, 1);
    expect(t.resources('fr', module: 'docs')['copy'], 'docs-fr');
    final snapshot = t.resources('en')..clear();
    expect(snapshot, isEmpty);
    expect(t.resources('en')['title'], 'en');
    t.addTranslations('en', {'base': 'fallback'});
    expect(t.revision, 2);
    expect(t.translate('base'), 'fallback');
    t.addTranslations('en', {'base': 'fallback'});
    expect(t.revision, 2);
    t.addTranslations('new', {});
    expect(t.revision, 3);
    t.addTranslations('new', {'new': 'unread'});
    expect(t.revision, 3);
    t.removeLocale('en');
    expect(t.exists('base'), isFalse);
    expect(t.revision, 4);
  });
  test('Locale removal during loading prevents stale publication and plural defaults use English', () async {
    final pending = Completer<LocalePack>();
    final t = Translations(loader: (_) => pending.future, primaryLocale: 'fr');
    final request = t.setLocale('de');
    t.removeLocale('de');
    pending.complete({});
    await request;
    expect(t.locale, 'fr');
    expect(
      t.translate(
        'none',
        count: 0,
        pluralDefaults: {'one': 'one', 'other': 'other'},
      ),
      'other',
    );
  });
}
