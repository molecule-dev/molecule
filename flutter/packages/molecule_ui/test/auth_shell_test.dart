import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart';

void main() {
  test('auth draft hydration preserves early edits and recovers after storage errors', () async {
    final read = Completer<String?>();
    final values = <String, String>{};
    final failures = <Object>[];
    var fail = true;
    final storage = AuthDraftStorage(
      read: (_) => read.future,
      write: (k, v) async {
        if (fail) throw StateError('read only');
        values[k] = v;
      },
      remove: (k) async {
        values.remove(k);
      },
    );
    final draft = AuthFormState(
      storage: storage,
      initialFields: {'name': 'A'},
      onWarning: failures.add,
    );
    draft.setField('email', 'new');
    expect(draft.hydrated, isFalse);
    read.complete('{"email":"old","city":"Berlin","name":"B"}');
    await draft.settled;
    expect(draft.hydrated, isTrue);
    expect(draft.fields, {'email': 'new', 'city': 'Berlin', 'name': 'A'});
    expect(failures.single, isStateError);
    fail = false;
    draft.setFields({'name': 'Grace', 'city': 'Paris'});
    await draft.settled;
    expect(jsonDecode(values[defaultAuthFormKey]!), draft.fields);
    draft.clear();
    await draft.settled;
    expect(values, isEmpty);
    draft.dispose();
  });
  test('clearing before hydration discards stale state and still deletes after unmount', () async {
    final read = Completer<String?>();
    final removed = <String>[];
    final draft = AuthFormState(
      storage: AuthDraftStorage(
        read: (_) => read.future,
        write: (_, _) async {},
        remove: (k) async {
          removed.add(k);
        },
      ),
    );
    draft.clear();
    draft.dispose();
    read.complete('{"email":"stale"}');
    await draft.settled;
    expect(draft.fields, isEmpty);
    expect(removed, [defaultAuthFormKey]);
  });
  testWidgets(
    'auth shell shares only email between views and clears the draft after success',
    (tester) async {
      final values = <String, String>{};
      final storage = AuthDraftStorage(
        read: (k) async => values[k],
        write: (k, v) async {
          values[k] = v;
        },
        remove: (k) async {
          values.remove(k);
        },
      );
      final routes = <String>[];
      Future<void> render(Widget child) async {
        await tester.pumpWidget(
          MaterialApp(
            theme: MoleculeTheme.light(),
            home: Scaffold(
              body: AuthShell(
                heading: 'Welcome',
                subheading: 'Account',
                eyebrow: 'Start',
                brand: const Text('Brand'),
                footer: const Text('Terms'),
                panel: const Text('Aside'),
                decoration: const Text('Sky'),
                storage: storage,
                backTo: '/home',
                onBack: routes.add,
                child: child,
              ),
            ),
          ),
        );
        await tester.pumpAndSettle();
      }

      await render(LoginForm(onLogin: (_, _, _) async => false));
      for (final s in [
        'Welcome',
        'Account',
        'Start',
        'Brand',
        'Terms',
        'Aside',
        'Sky',
      ]) {
        expect(find.text(s), findsOneWidget);
      }
      await tester.enterText(
        find.byType(TextFormField).first,
        'person@example.test',
      );
      await tester.enterText(find.byType(TextFormField).last, 'temporary');
      await tester.pumpAndSettle();
      expect(jsonDecode(values[defaultAuthFormKey]!), {
        'email': 'person@example.test',
      });
      await tester.ensureVisible(find.text('Back to home'));
      await tester.tap(find.text('Back to home'));
      await tester.pumpAndSettle();
      expect(routes, ['/home']);
      await render(SignupForm(onSignup: (_, _, _) async {}));
      expect(find.text('person@example.test'), findsOneWidget);
      expect(find.text('temporary'), findsNothing);
      await tester.enterText(find.byType(TextFormField).first, 'tester');
      await tester.enterText(find.byType(TextFormField).last, 'temporary');
      await tester.ensureVisible(find.text('Create account'));
      await tester.tap(find.text('Create account'));
      await tester.pumpAndSettle();
      expect(values, isEmpty);
    },
  );
  testWidgets(
    'auth shell switches from stacked to split panels without losing draft',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(400, 700);
      addTearDown(tester.view.reset);
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: AuthShell(
              heading: 'Title',
              initialFields: {'email': 'starter'},
              showBackLink: false,
              panel: const Text('Panel'),
              child: Builder(
                builder: (context) =>
                    Text(AuthFormScope.of(context).fields['email']!),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(
        tester.getCenter(find.text('Panel')).dy,
        lessThan(tester.getCenter(find.text('starter')).dy),
      );
      expect(find.text('Back to home'), findsNothing);
      tester.view.physicalSize = const Size(1200, 700);
      await tester.pumpAndSettle();
      expect(
        tester.getCenter(find.text('Panel')).dx,
        lessThan(tester.getCenter(find.text('starter')).dx),
      );
    },
  );
}
