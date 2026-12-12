import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart' as features;

void main() {
  setUp(() {
    final messages = Translations(
      loader: (code) async => {
        '@molecule/app-locales-legal-default': {
          'content.privacyPolicy':
              '<h2>Consent</h2><p><strong>{{appName}}</strong> $code</p><ul><li>Policy clause</li></ul><script>hidden</script>',
          'content.termsOfService': '<p>Terms $code</p>',
        },
      },
    );
    bond(i18nBond, messages);
  });
  tearDown(() => unbond(i18nBond));
  Widget app(Widget child) => MaterialApp(home: Scaffold(body: child));
  testWidgets(
    'legal page and footer share native rich text, escape app names and exclude embedded script',
    (tester) async {
      const appName = '<b>A</b>';
      await tester.pumpWidget(
        app(
          const features.LegalContentPage(
            kind: features.LegalKind.privacy,
            appName: appName,
            header: Text('Top'),
            footer: Text('Bottom'),
          ),
        ),
      );
      await tester.pumpAndSettle();
      for (final s in [
        'Top',
        'Legal',
        'Privacy Policy',
        'Consent',
        '<b>A</b> en',
        'Policy clause',
        'Bottom',
      ]) {
        expect(find.text(s), findsOneWidget);
      }
      expect(find.text('hidden'), findsNothing);
      await setLocale('de');
      await tester.pumpAndSettle();
      expect(find.text('<b>A</b> de'), findsOneWidget);
      await tester.pumpWidget(
        app(
          features.AppFooter(
            appName: appName,
            aboutHref: '/about',
            navigate: (_) {},
          ),
        ),
      );
      await tester.tap(find.text('Privacy Policy'));
      await tester.pumpAndSettle();
      expect(find.text('<b>A</b> de'), findsOneWidget);
      await tester.tap(find.byType(CloseButton));
      await tester.pumpAndSettle();
      expect(find.text('Consent'), findsNothing);
      await tester.tap(find.text('Terms of Service'));
      await tester.pumpAndSettle();
      expect(find.text('Terms de'), findsOneWidget);
    },
  );
  testWidgets(
    'legal section composition, custom labels and blank policy fallback',
    (tester) async {
      await tester.pumpWidget(
        app(const features.PrivacyPage(introDefault: 'Privacy intro')),
      );
      expect(find.text('Privacy intro'), findsOneWidget);
      await tester.pumpWidget(
        app(
          const features.TermsPage(
            child: features.LegalPageSection(
              title: Text('Scope'),
              child: Text('Details'),
            ),
          ),
        ),
      );
      for (final s in ['Terms', 'Scope', 'Details']) {
        expect(find.text(s), findsOneWidget);
      }
      final loads = <String>[];
      await tester.pumpWidget(
        app(
          features.LegalModalLinks(
            loader: loads.add,
            only: features.LegalKind.privacy,
            privacyLabel: const Text('Read'),
          ),
        ),
      );
      expect(find.text('Terms of Service'), findsNothing);
      await tester.tap(find.text('Read'));
      await tester.pumpAndSettle();
      expect(loads, ['privacyPolicy']);
      expect(find.textContaining('not been configured'), findsOneWidget);
    },
  );
  testWidgets(
    'footer routes to custom destinations, reports version and changes locale',
    (tester) async {
      final opened = <String>[];
      await tester.pumpWidget(
        app(
          features.AppFooter(
            appName: 'Demo',
            aboutHref: 'https://example.org/about',
            navigate: opened.add,
            version: '3.2.1',
            legalRoutes: true,
            privacyTo: '/private',
            termsTo: '/legal',
          ),
        ),
      );
      expect(find.text('v3.2.1'), findsOneWidget);
      for (final s in ['About Demo', 'Privacy Policy', 'Terms of Service']) {
        await tester.tap(find.text(s));
      }
      expect(opened, ['https://example.org/about', '/private', '/legal']);
      await tester.tap(find.byIcon(Icons.language));
      await tester.pumpAndSettle();
      final german = find.text(languageNames['de']!);
      await tester.ensureVisible(german);
      await tester.pumpAndSettle();
      await tester.tap(german);
      await tester.pumpAndSettle();
      expect(translations.locale, 'de');
      expect(find.byType(SimpleDialog), findsNothing);
      expect(german, findsOneWidget);
    },
  );
}
