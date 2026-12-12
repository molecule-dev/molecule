import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget screen(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: SingleChildScrollView(child: child)),
);

Future<void> enter(WidgetTester tester, List<String> fields) async {
  for (final (index, value) in fields.indexed) {
    final field = find.byType(TextFormField).at(index);
    await tester.ensureVisible(field);
    await tester.enterText(field, value);
  }
  await tester.pumpAndSettle();
}

Future<void> press(WidgetTester tester, String label) async {
  await tester.ensureVisible(find.text(label));
  await tester.tap(find.text(label));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'registration validates input, coalesces taps and clears secrets',
    (tester) async {
      final calls = <(String, String, String)>[];
      final result = Completer<void>();
      await tester.pumpWidget(
        screen(
          ui.SignupForm(
            onSignup: (username, email, password) {
              calls.add((username, email, password));
              return result.future;
            },
          ),
        ),
      );
      await press(tester, 'Create account');
      expect(find.text('This field is required'), findsNWidgets(3));
      await enter(tester, ['has spaces', '@mail', 'secret']);
      await press(tester, 'Create account');
      expect(find.text('Invalid email address'), findsOneWidget);
      expect(find.text('Invalid format'), findsOneWidget);
      expect(calls, isEmpty);
      await enter(tester, ['Ada', ' ada@example.org ', ' pass ']);
      final password = tester.widget<TextField>(find.byType(TextField).last);
      expect(password.obscureText, isTrue);
      await press(tester, 'Create account');
      expect(find.text('Loading...'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
      expect(calls, [('Ada', 'ada@example.org', ' pass ')]);
      result.complete();
      await tester.pumpAndSettle();
      expect(password.controller!.text, isEmpty);
      expect(find.text('Create account'), findsOneWidget);
    },
  );

  testWidgets(
    'login retains credentials for a challenge and reports failure safely',
    (tester) async {
      final calls = <(String, String, String?)>[];
      await tester.pumpWidget(
        screen(
          ui.LoginForm(
            onLogin: (email, password, token) async {
              calls.add((email, password, token));
              if (token == '000000') throw Exception('sensitive response');
              return token != null;
            },
          ),
        ),
      );
      await enter(tester, ['ada@example.org', 'pass']);
      await press(tester, 'Log in');
      expect(calls.single, ('ada@example.org', 'pass', null));
      expect(find.byType(TextFormField), findsNWidgets(3));
      await tester.enterText(find.byType(TextFormField).last, '000000');
      await press(tester, 'Log in');
      expect(find.text('Request failed'), findsOneWidget);
      expect(find.textContaining('sensitive'), findsNothing);
      await tester.enterText(find.byType(TextFormField).last, '123456');
      await press(tester, 'Log in');
      expect(calls.last, ('ada@example.org', 'pass', '123456'));
      expect(find.text('Request failed'), findsNothing);
      expect(
        tester.widget<TextField>(find.byType(TextField).at(1)).controller!.text,
        isEmpty,
      );
    },
  );

  testWidgets('recovery sends an email and redeems the provided token', (
    tester,
  ) async {
    String? requested;
    (String, String)? reset;
    await tester.pumpWidget(
      screen(
        ui.ForgotPassword(
          onRequest: (email) async {
            requested = email;
          },
        ),
      ),
    );
    await enter(tester, ['person@example.org']);
    await press(tester, 'Send reset link');
    expect(requested, 'person@example.org');
    expect(find.textContaining('If an account'), findsOneWidget);
    await tester.pumpWidget(
      screen(
        ui.ResetPassword(
          token: 'example',
          onReset: (token, next) async {
            reset = (token, next);
          },
        ),
      ),
    );
    await tester.enterText(find.byType(TextFormField).last, 'new pass');
    await press(tester, 'Reset password');
    expect(reset, ('example', 'new pass'));
    expect(find.text('Password updated.'), findsOneWidget);
  });

  testWidgets(
    'profile and password submit independently with accessible labels',
    (tester) async {
      String? saved;
      (String, String)? changed;
      await tester.pumpWidget(
        screen(
          ui.SettingsPanel(
            name: 'Ada',
            onSave: (name) async {
              saved = name;
            },
            onChangePassword: (current, next) async {
              changed = (current, next);
            },
          ),
        ),
      );
      expect(find.text('Ada'), findsOneWidget);
      await expectLater(tester, meetsGuideline(labeledTapTargetGuideline));
      await enter(tester, ['Grace']);
      await press(tester, 'Save changes');
      expect(saved, 'Grace');
      expect(changed, isNull);
      expect(find.text('Profile saved.'), findsOneWidget);
      await enter(tester, ['Grace', 'current', 'updated']);
      await press(tester, 'Change password');
      expect(changed, ('current', 'updated'));
      expect(find.text('Password updated.'), findsOneWidget);
      for (final field
          in tester.widgetList<TextField>(find.byType(TextField)).skip(1)) {
        expect(field.obscureText, isTrue);
        expect(field.controller!.text, isEmpty);
      }
    },
  );

  testWidgets('disposing a pending form does not publish late UI state', (
    tester,
  ) async {
    final request = Completer<void>();
    await tester.pumpWidget(
      screen(ui.ForgotPassword(onRequest: (_) => request.future)),
    );
    await enter(tester, ['ada@example.org']);
    await press(tester, 'Send reset link');
    await tester.pumpWidget(const SizedBox.shrink());
    request.complete();
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
  });

  testWidgets('success and error notices use the current dictionary', (
    tester,
  ) async {
    final language = Translations();
    bond(i18nBond, language);
    addTearDown(() {
      unbond(i18nBond);
      language.dispose();
    });
    var reject = false;
    await tester.pumpWidget(
      screen(
        ListenableBuilder(
          listenable: language,
          builder: (context, _) => ui.ForgotPassword(
            onRequest: (_) async {
              if (reject) throw StateError('unavailable');
            },
          ),
        ),
      ),
    );
    await enter(tester, ['ada@example.org']);
    await press(tester, 'Send reset link');
    expect(find.textContaining('If an account'), findsOneWidget);
    language.addTranslations('en', {
      'auth.forgotPassword.success': 'Check mail',
    });
    await tester.pumpAndSettle();
    expect(find.text('Check mail'), findsOneWidget);
    reject = true;
    await press(tester, 'Send reset link');
    expect(find.text('Request failed'), findsOneWidget);
    language.addTranslations('en', {'auth.error.requestFailed': 'Try again'});
    await tester.pumpAndSettle();
    expect(find.text('Try again'), findsOneWidget);
    expect(find.text('Check mail'), findsNothing);
  });
}
