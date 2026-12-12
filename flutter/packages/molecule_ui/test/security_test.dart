import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

import 'account_test.dart' show enter, press, screen;

void main() {
  testWidgets(
    'settings validates email, saves profile and keeps the password operation independent',
    (tester) async {
      final updates = <(String, String)>[];
      await tester.pumpWidget(
        screen(
          ui.SettingsPanel(
            name: 'Alex',
            email: 'a@example.org',
            onProfile: (name, email) async => updates.add((name, email)),
            onSave: (_) async => fail('wrong callback'),
            onChangePassword: (a, b) async {},
          ),
        ),
      );
      await enter(tester, ['New', 'bad']);
      await press(tester, 'Save changes');
      expect(updates, isEmpty);
      await enter(tester, ['New', 'b@example.org']);
      await press(tester, 'Save changes');
      expect(updates, [('New', 'b@example.org')]);
    },
  );
  testWidgets(
    'settings requires verification to change two-factor and does not repeat setup when disabling',
    (tester) async {
      int setups = 0;
      final calls = <(bool, String)>[];
      await tester.pumpWidget(
        screen(
          ui.TwoFactorSection(
            enabled: false,
            setup: () async {
              setups++;
              return const ui.SecuritySetup(secret: 'setup value');
            },
            verify: (next, code) async {
              if (code == 'invalid') throw StateError('rejected');
              calls.add((next, code));
            },
          ),
        ),
      );
      await press(tester, 'Enable');
      expect(find.text('setup value'), findsOneWidget);
      await enter(tester, ['invalid']);
      await press(tester, 'Verify & enable');
      expect(calls, isEmpty);
      expect(find.text('Request failed'), findsOneWidget);
      await enter(tester, ['654321']);
      await press(tester, 'Verify & enable');
      expect(find.text('On'), findsOneWidget);
      await press(tester, 'Disable');
      await enter(tester, ['123456']);
      await tester.tap(find.text('Disable').last);
      await tester.pumpAndSettle();
      expect(setups, 1);
      expect(calls, [(true, '654321'), (false, '123456')]);
      expect(find.text('Enable'), findsOneWidget);
    },
  );
  testWidgets(
    'settings protects current device, cancels and then revokes remote access with refresh',
    (tester) async {
      final devices = [
        ui.SessionDevice.fromJson({
          'id': 'here',
          'name': 'Local',
          'platform': 'web',
          'isCurrent': true,
        }),
        const ui.SessionDevice('there', 'Away', 'Android'),
      ];
      await tester.pumpWidget(
        screen(
          ui.DevicesSection(
            load: () async => devices.toList(),
            revoke: (id) async => devices.removeWhere((d) => d.id == id),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('Sign out'), findsOneWidget);
      await press(tester, 'Sign out');
      await press(tester, 'Cancel');
      expect(devices.length, 2);
      await press(tester, 'Sign out');
      await tester.tap(find.text('Sign out').last);
      await tester.pumpAndSettle();
      expect(devices.single.id, 'here');
      expect(find.text('Away'), findsNothing);
      expect(find.text('This Device'), findsOneWidget);
    },
  );
  testWidgets(
    'settings displays device status and rolls back denied notifications',
    (tester) async {
      bool dark = false, deny = true;
      await tester.pumpWidget(
        screen(
          Column(
            children: [
              const ui.ThisDeviceSection(
                online: false,
                platform: 'Linux',
                browser: 'Chromium',
              ),
              ui.AccountPreferences(
                dark: false,
                onTheme: (v) => dark = v,
                notifications: false,
                onNotifications: (v) async {
                  if (deny) throw StateError('denied');
                },
              ),
            ],
          ),
        ),
      );
      expect(find.text('Offline'), findsOneWidget);
      await press(tester, 'Dark mode');
      expect(dark, isTrue);
      await press(tester, 'Push notifications');
      expect(find.text('Request failed'), findsOneWidget);
      expect(
        tester.widget<SwitchListTile>(find.byType(SwitchListTile).last).value,
        isFalse,
      );
      deny = false;
      await press(tester, 'Push notifications');
      expect(
        tester.widget<SwitchListTile>(find.byType(SwitchListTile).last).value,
        isTrue,
      );
    },
  );
  testWidgets(
    'settings separates sign out from password-confirmed account deletion',
    (tester) async {
      int exits = 0;
      final deleted = <String>[];
      await tester.pumpWidget(
        screen(
          ui.LogOutDeleteSection(
            onLogout: () => exits++,
            onDelete: (value) async => deleted.add(value),
          ),
        ),
      );
      await press(tester, 'Sign out');
      expect(exits, 1);
      await press(tester, 'Delete account');
      await tester.tap(find.text('Delete account').last);
      await tester.pumpAndSettle();
      expect(deleted, isEmpty);
      await enter(tester, [' keep spaces ']);
      await tester.tap(find.text('Delete account').last);
      await tester.pumpAndSettle();
      expect(deleted, [' keep spaces ']);
      expect(find.byType(AlertDialog), findsNothing);
    },
  );

  testWidgets(
    'settings closes the containing route before navigating to upgrade',
    (tester) async {
      final actions = <String>[];
      await tester.pumpWidget(
        screen(
          ui.SettingsContainer(
            onClose: () => actions.add('close'),
            child: ui.BillingSection(
              plan: 'Team',
              upgrade: () => actions.add('upgrade'),
            ),
          ),
        ),
      );
      expect(find.text('Plan: Team'), findsOneWidget);
      await press(tester, 'Upgrade');
      expect(actions, ['close', 'upgrade']);
    },
  );
}
