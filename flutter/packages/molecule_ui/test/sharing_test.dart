import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart';

Widget screen(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'copy link selects all text, confirms successful writes and expires feedback',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        screen(
          CopyLinkField(
            'https://example.test',
            label: 'Invite',
            onCopy: () => log.add('done'),
            write: (s) async {
              log.add(s);
            },
          ),
        ),
      );
      await tester.tap(find.byType(TextField));
      await tester.pump();
      final controller = tester
          .widget<TextField>(find.byType(TextField))
          .controller!;
      expect(controller.selection.textInside(controller.text), controller.text);
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(log, ['https://example.test', 'done']);
      expect(find.text('Copied!'), findsOneWidget);
      await tester.pump(const Duration(milliseconds: 1500));
      expect(find.text('Copy'), findsOneWidget);
    },
  );
  testWidgets('copy link suppresses failed and stale confirmations', (
    tester,
  ) async {
    final gate = Completer<void>();
    int count = 0;
    Future<void> render(String value) => tester.pumpWidget(
      screen(
        CopyLinkField(
          value,
          onCopy: () => count++,
          write: (s) =>
              s == 'first' ? gate.future : Future.error(StateError('denied')),
        ),
      ),
    );
    await render('first');
    await tester.tap(find.text('Copy'));
    await render('second');
    gate.complete();
    await tester.pump();
    await tester.tap(find.text('Copy'));
    await tester.pump();
    expect(count, 0);
    expect(find.text('Copied!'), findsNothing);
  });
  testWidgets(
    'share card displays optional QR and controlled password switch with fallback label',
    (tester) async {
      bool? enabled;
      await tester.pumpWidget(
        screen(
          ShareLinkCard(
            url: 'sample',
            title: const Text('Title'),
            description: const Text('Preview'),
            showQR: true,
            qr: const Text('QR'),
            onProtect: (v) => enabled = v,
            protectLabel: const Text(' '),
          ),
        ),
      );
      for (final s in [
        'Title',
        'Preview',
        'QR',
        'Share link',
        'Password protect',
      ]) {
        expect(find.text(s), findsOneWidget);
      }
      await tester.tap(find.text('Password protect'));
      await tester.pump();
      expect(enabled, isTrue);
      await tester.pumpWidget(
        screen(const ShareLinkCard(url: 'next', qr: Text('QR'))),
      );
      expect(find.text('QR'), findsNothing);
      expect(find.byType(SwitchListTile), findsNothing);
    },
  );
  testWidgets(
    'social sharing targets encode links, support custom platform order and copy without launching',
    (tester) async {
      final opened = <Uri>[], copies = <String>[];
      const url = 'https://example.test/?q=1&x=2';
      await tester.pumpWidget(
        screen(
          SocialShareButtons(
            url,
            title: 'Test & share',
            platforms: SocialPlatform.values,
            open: opened.add,
            write: (s) async {
              copies.add(s);
            },
          ),
        ),
      );
      for (final label in [
        'Twitter',
        'X',
        'LinkedIn',
        'Facebook',
        'Reddit',
        'Email',
        'Copy',
      ]) {
        await tester.tap(find.text(label));
        await tester.pump();
      }
      expect(opened.map((uri) => uri.host), [
        'twitter.com',
        'twitter.com',
        'www.linkedin.com',
        'www.facebook.com',
        'www.reddit.com',
        '',
      ]);
      for (final uri in opened) {
        expect(uri.queryParameters.values, contains(url));
      }
      expect(opened.last.queryParameters['subject'], 'Test & share');
      expect(copies, [url]);
      expect(find.text('Copied!'), findsOneWidget);
      await tester.pump(const Duration(seconds: 2));
    },
  );
  testWidgets(
    'safe link targets the top only for matching paths and trailing slashes',
    (tester) async {
      final paths = <String>[];
      for (final to in ['/app', '/app/', '/another']) {
        await tester.pumpWidget(
          screen(
            SafeLink(
              to: to,
              currentPath: '/app',
              onNavigate: paths.add,
              child: const Text('Go'),
            ),
          ),
        );
        await tester.tap(find.text('Go'));
      }
      expect(paths, ['/app#top', '/app#top', '/another']);
    },
  );
  testWidgets(
    'embed snippet substitutes only known placeholders and copies current controlled values',
    (tester) async {
      const template =
          '<div width="{{ width }}" height="{{height}}" theme="{{theme}}">{{other}}</div>';
      var values = <String, Object?>{
        'width': 100,
        'height': '50%',
        'theme': 'dark',
      };
      final copies = <String>[];
      await tester.pumpWidget(
        screen(
          StatefulBuilder(
            builder: (context, update) => EmbedSnippet(
              template,
              width: true,
              height: true,
              theme: true,
              values: values,
              onChange: (next) => update(() => values = next),
              write: (code) async {
                copies.add(code);
              },
              onCopy: copies.add,
            ),
          ),
        ),
      );
      expect(
        find.text(
          '<div width="100px" height="50%" theme="dark">{{other}}</div>',
        ),
        findsOneWidget,
      );
      await tester.enterText(find.byType(TextField).first, '30%');
      await tester.pump();
      await tester.tap(find.text('Dark'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Light').last);
      await tester.pumpAndSettle();
      expect(values, {'width': '30%', 'height': '50%', 'theme': 'light'});
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(copies, List.filled(2, substituteTemplate(template, values)));
      await tester.pump(const Duration(seconds: 2));
    },
  );
}
