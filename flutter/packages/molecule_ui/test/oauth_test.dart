import 'dart:async';

import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'OAuth logos render each branded and monochrome SVG, including X and fallback',
    (tester) async {
      const providers = [
        'google',
        'github',
        'gitlab',
        'twitter',
        'x',
        'apple',
        'facebook',
        'microsoft',
        'linkedin',
        'discord',
        'slack',
      ];
      for (final mono in [false, true]) {
        await tester.pumpWidget(
          host(
            Wrap(
              children: [
                for (final provider in providers)
                  ui.OAuthProviderLogo(provider, mono: mono, size: 30),
                const ui.OAuthProviderLogo('other', fallback: Text('Other')),
              ],
            ),
          ),
        );
        await tester.pumpAndSettle();
        expect(find.byType(SvgPicture), findsNWidgets(11));
        expect(find.text('Other'), findsOneWidget);
        expect(
          tester.getSize(find.byType(SvgPicture).first),
          const Size.square(30),
        );
        expect(find.bySemanticsLabel('GitHub'), findsOneWidget);
        expect(find.bySemanticsLabel('X'), findsOneWidget);
        expect(tester.takeException(), isNull);
      }
    },
  );
  testWidgets(
    'OAuth buttons deduplicate, label unknown providers and lock all choices until success',
    (tester) async {
      final done = Completer<void>();
      final selected = <String>[], finished = <String>[];
      await tester.pumpWidget(
        host(
          ui.OAuthButtons(
            const ['google', 'github', 'google', 'example'],
            onSelect: (name) {
              selected.add(name);
              return done.future;
            },
            onSuccess: finished.add,
            showLabels: true,
            brandButtons: true,
          ),
        ),
      );
      expect(find.byType(OutlinedButton), findsNWidgets(3));
      expect(find.bySemanticsLabel('Continue with GitHub'), findsOneWidget);
      expect(find.text('Example'), findsOneWidget);
      await tester.tap(find.text('Google'));
      await tester.pump();
      await tester.tap(find.text('GitHub'));
      expect(selected, ['google']);
      expect(finished, isEmpty);
      expect(find.byType(CircularProgressIndicator), findsOneWidget);
      done.complete();
      await tester.pumpAndSettle();
      expect(finished, ['google']);
      expect(find.byType(CircularProgressIndicator), findsNothing);
    },
  );
  testWidgets(
    'OAuth buttons wrap into a grid, honor columns, stretch vertically and hide empty groups',
    (tester) async {
      const providers = ['apple', 'twitter', 'google', 'gitlab', 'github'];
      await tester.pumpWidget(
        host(const ui.OAuthButtons(providers, showLabels: true)),
      );
      Offset at(String name) => tester.getTopLeft(find.byKey(ValueKey(name)));
      expect(at('apple').dy, at('twitter').dy);
      expect(at('google').dy, greaterThan(at('twitter').dy));
      await tester.pumpWidget(
        host(
          const ui.OAuthButtons(
            providers,
            layout: ui.OAuthLayout.grid,
            columns: 3,
          ),
        ),
      );
      expect(at('apple').dy, at('google').dy);
      expect(at('gitlab').dy, greaterThan(at('google').dy));
      await tester.pumpWidget(
        host(const ui.OAuthButtons(providers, layout: ui.OAuthLayout.vertical)),
      );
      expect(at('twitter').dy, greaterThan(at('apple').dy));
      expect(tester.getSize(find.byType(OutlinedButton).first).width, 800);
      await tester.pumpWidget(host(const ui.OAuthButtons([])));
      expect(find.byType(OutlinedButton), findsNothing);
    },
  );
  testWidgets(
    'auth OAuth divider and safe error alert recover after a successful redirect',
    (tester) async {
      var failed = true, success = 0;
      final errors = <String>[];
      Widget view(List<String> names) => host(
        ui.AuthOAuthButtons(
          providers: names,
          redirect: (id) async {
            expect(id, 'github');
            if (failed) throw StateError('sensitive');
          },
          onSuccess: () => success++,
          onError: errors.add,
          showLabels: true,
        ),
      );
      await tester.pumpWidget(view([]));
      expect(find.byType(ui.OAuthDivider), findsNothing);
      await tester.pumpWidget(view(['github']));
      expect(find.text('or continue with'), findsOneWidget);
      await tester.tap(find.text('GitHub'));
      await tester.pumpAndSettle();
      expect(errors.single, isNot(contains('sensitive')));
      expect(find.text(errors.single), findsOneWidget);
      expect(success, 0);
      failed = false;
      await tester.tap(find.text('GitHub'));
      await tester.pumpAndSettle();
      expect(success, 1);
      expect(find.text(errors.single), findsNothing);
    },
  );
}
