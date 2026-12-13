import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

void main() {
  testWidgets(
    'announcement actions and dismissals respect controlled visibility',
    (tester) async {
      final log = <String>[];
      Widget bar(bool? visible) => host(
        AnnouncementBar(
          visible: visible,
          kind: AnnouncementKind.promo,
          icon: const Icon(Icons.info),
          actionLabel: const Text('Open'),
          href: '/event',
          navigate: log.add,
          onAction: () => log.add('click'),
          onDismiss: () => log.add('dismiss'),
          child: const Text('Event'),
        ),
      );
      await tester.pumpWidget(bar(true));
      await tester.tap(find.text('Open'));
      await tester.tap(find.byTooltip('Dismiss'));
      await tester.pump();
      expect(log, ['click', '/event', 'dismiss']);
      expect(find.text('Event'), findsOneWidget);
      await tester.pumpWidget(bar(false));
      expect(find.text('Event'), findsNothing);
      await tester.pumpWidget(bar(null));
      await tester.tap(find.byTooltip('Dismiss'));
      await tester.pump();
      expect(find.text('Event'), findsNothing);
      expect(log.last, 'dismiss');
    },
  );
  testWidgets(
    'cookie choices keep required categories enabled, save opt-ins and dismiss after callbacks',
    (tester) async {
      final log = <String>[];
      Map<String, bool>? saved;
      await tester.pumpWidget(
        host(
          CookieBanner(
            categories: const [
              CookieCategory(
                id: 'session',
                label: Text('Session'),
                required: true,
              ),
              CookieCategory(
                id: 'stats',
                label: Text('Stats'),
                description: Text('Analytics'),
                defaultEnabled: true,
              ),
              CookieCategory(id: 'ads', label: Text('Ads')),
            ],
            policyHref: '/privacy',
            navigate: log.add,
            onSave: (values) {
              saved = values;
              log.add('saved');
            },
            onDismiss: () => log.add('dismiss'),
            onRejectAll: () => log.add('reject'),
            onAcceptAll: () => log.add('accept'),
          ),
        ),
      );
      expect(find.text('Stats'), findsNothing);
      await tester.tap(find.text('Learn more'));
      await tester.tap(find.text('Customize'));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<SwitchListTile>(find.byKey(const ValueKey('session')))
            .onChanged,
        isNull,
      );
      expect(
        tester
            .widget<SwitchListTile>(find.byKey(const ValueKey('stats')))
            .value,
        isTrue,
      );
      for (final label in [
        'Stats',
        'Ads',
        'Save preferences',
        'Reject all',
        'Accept all',
        'Hide details',
      ]) {
        await tester.tap(find.text(label));
        await tester.pumpAndSettle();
      }
      expect(saved, {'session': true, 'stats': false, 'ads': true});
      expect(log, [
        '/privacy',
        'saved',
        'dismiss',
        'reject',
        'dismiss',
        'accept',
        'dismiss',
      ]);
      expect(find.text('Stats'), findsNothing);
    },
  );
  testWidgets(
    'contact form validates, preserves failed input and clears after retry',
    (tester) async {
      ContactFormValues? values;
      await tester.pumpWidget(
        host(
          ContactForm(
            extraFields: const Text('Extra'),
            onSubmit: (v) {
              if (values == null) {
                values = v;
                throw StateError('failed');
              }
              values = v;
            },
          ),
        ),
      );
      expect(find.text('Extra'), findsOneWidget);
      await tester.tap(find.text('Send message'));
      await tester.pump();
      expect(values, isNull);
      expect(find.text('Required'), findsNWidgets(3));
      final fields = find.byType(TextFormField);
      for (final (i, value) in ['Ada', 'a@example.org', 'Hello'].indexed) {
        await tester.enterText(fields.at(i), value);
      }
      await tester.tap(find.text('Send message'));
      await tester.pumpAndSettle();
      expect(find.text('Submission failed'), findsOneWidget);
      expect(find.text('Hello'), findsOneWidget);
      await tester.tap(find.text('Send message'));
      await tester.pumpAndSettle();
      expect(values, (name: 'Ada', email: 'a@example.org', message: 'Hello'));
      expect(find.text('Hello'), findsNothing);
      expect(find.text('Submission failed'), findsNothing);
    },
  );
  testWidgets(
    'newsletter prevents duplicate submissions and replaces fields after success',
    (tester) async {
      final wait = Completer<void>(), log = <String>[];
      await tester.pumpWidget(
        host(
          NewsletterSignup(
            onSubscribe: (address) {
              log.add(address);
              return wait.future;
            },
            successContent: const Text('Welcome'),
          ),
        ),
      );
      await tester.enterText(find.byType(TextFormField), 'bad');
      await tester.tap(find.text('Subscribe'));
      await tester.pump();
      expect(find.text('Invalid email'), findsOneWidget);
      expect(log, isEmpty);
      await tester.enterText(find.byType(TextFormField), 'reader@example.org');
      await tester.tap(find.text('Subscribe'));
      await tester.pump();
      expect(find.text('Subscribing…'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      wait.complete();
      await tester.pumpAndSettle();
      expect(log, ['reader@example.org']);
      expect(find.text('Welcome'), findsOneWidget);
      expect(find.byType(TextFormField), findsNothing);
    },
  );
}
