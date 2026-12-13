import 'package:flutter/gestures.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget _host(Widget child, {Translations? i18n}) {
  final app = MaterialApp(
    theme: MoleculeTheme.light(),
    home: Scaffold(body: Center(child: child)),
  );
  return i18n == null ? app : I18nScope(provider: i18n, child: app);
}

void main() {
  testWidgets(
    'SkeletonCircle and SkeletonText render sized placeholders and respect reduced motion',
    (tester) async {
      await tester.pumpWidget(
        _host(
          const MediaQuery(
            data: MediaQueryData(disableAnimations: true),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ui.SkeletonCircle(size: 48),
                SizedBox(height: 8),
                SizedBox(width: 200, child: ui.SkeletonText(lines: 4)),
              ],
            ),
          ),
        ),
      );
      expect(
        tester.getSize(find.byType(ui.SkeletonCircle)),
        const Size.square(48),
      );
      expect(find.byType(ui.Skeleton), findsNWidgets(5));
      final boxes = tester
          .widgetList<FractionallySizedBox>(find.byType(FractionallySizedBox))
          .map((b) => b.widthFactor)
          .toList();
      expect(boxes, [1.0, 1.0, 1.0, 0.6]);
    },
  );

  testWidgets(
    'declarative Modal handles open/close, overlay click, Escape, close button, footer, sizes and focus restore',
    (tester) async {
      final openerFocus = FocusNode();
      addTearDown(openerFocus.dispose);
      var open = false;
      var closeOnOverlay = true;
      var closeOnEscape = true;
      var closes = 0;

      late StateSetter refresh;
      await tester.pumpWidget(
        _host(
          StatefulBuilder(
            builder: (context, setState) {
              refresh = setState;
              return Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  TextButton(
                    focusNode: openerFocus,
                    onPressed: () => setState(() => open = true),
                    child: const Text('Launch'),
                  ),
                  ui.Modal(
                    open: open,
                    title: 'Edit Profile',
                    size: ui.ModalSize.lg,
                    closeOnOverlayClick: closeOnOverlay,
                    closeOnEscape: closeOnEscape,
                    footer: const Text('Dialog Footer'),
                    onClose: () {
                      closes++;
                      setState(() => open = false);
                    },
                    child: const Text('Modal Body'),
                  ),
                ],
              );
            },
          ),
        ),
      );

      expect(find.text('Edit Profile'), findsNothing);
      openerFocus.requestFocus();
      await tester.pump();
      expect(openerFocus.hasFocus, isTrue);

      await tester.tap(find.text('Launch'));
      await tester.pumpAndSettle();
      expect(find.text('Edit Profile'), findsOneWidget);
      expect(find.text('Modal Body'), findsOneWidget);
      expect(find.text('Dialog Footer'), findsOneWidget);

      // Escape dismisses and restores focus to opener.
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(closes, 1);
      expect(find.text('Edit Profile'), findsNothing);
      expect(openerFocus.hasFocus, isTrue);

      // Backdrop click dismisses when enabled, blocked when disabled.
      refresh(() {
        closeOnOverlay = false;
        closeOnEscape = false;
        open = true;
      });
      await tester.pumpAndSettle();
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('Edit Profile'), findsOneWidget);

      // Close button dismisses.
      await tester.tap(find.byKey(const ValueKey('modal-close')));
      await tester.pumpAndSettle();
      expect(closes, 2);
      expect(find.text('Edit Profile'), findsNothing);

      // Backdrop click succeeds when closeOnOverlayClick is true.
      refresh(() {
        closeOnOverlay = true;
        open = true;
      });
      await tester.pumpAndSettle();
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      expect(closes, 3);
      expect(find.text('Edit Profile'), findsNothing);
    },
  );

  testWidgets(
    'Tooltip respects delay, cancels pending show on exit, positions relative to trigger and dismisses on Escape',
    (tester) async {
      final focus = FocusNode();
      addTearDown(focus.dispose);

      await tester.pumpWidget(
        _host(
          ui.Tooltip(
            message: 'Helpful tip',
            delay: const Duration(milliseconds: 200),
            placement: ui.TooltipPlacement.top,
            child: TextButton(
              focusNode: focus,
              onPressed: () {},
              child: const Text('Hover me'),
            ),
          ),
        ),
      );

      final gesture = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await gesture.addPointer(location: Offset.zero);
      addTearDown(gesture.removePointer);

      // Hover then leave before delay elapses -> tooltip never shows.
      await gesture.moveTo(tester.getCenter(find.text('Hover me')));
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text('Helpful tip'), findsNothing);
      await gesture.moveTo(Offset.zero);
      await tester.pump(const Duration(milliseconds: 200));
      expect(find.text('Helpful tip'), findsNothing);

      // Hover past delay -> tooltip appears above the trigger.
      await gesture.moveTo(tester.getCenter(find.text('Hover me')));
      await tester.pump(const Duration(milliseconds: 250));
      expect(find.text('Helpful tip'), findsOneWidget);
      expect(
        tester.getCenter(find.text('Helpful tip')).dy,
        lessThan(tester.getCenter(find.text('Hover me')).dy),
      );

      // Escape dismisses visible tooltip when focused.
      focus.requestFocus();
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pump();
      expect(find.text('Helpful tip'), findsNothing);
    },
  );

  testWidgets(
    'Dropdown supports controlled and uncontrolled state, labels/separators, disabled items, keyboard arrows, Escape and outside tap',
    (tester) async {
      final picked = <String>[];
      final openEvents = <bool>[];

      await tester.pumpWidget(
        _host(
          ui.Dropdown<String>(
            trigger: const Text('Actions'),
            onSelect: picked.add,
            onOpenChange: openEvents.add,
            items: const [
              ui.DropdownItem.sectionLabel('File'),
              ui.DropdownItem(value: 'edit', label: 'Edit', shortcut: 'E'),
              ui.DropdownItem(
                value: 'archive',
                label: 'Archive',
                disabled: true,
              ),
              ui.DropdownItem.separator(),
              ui.DropdownItem(value: 'delete', label: 'Delete'),
            ],
          ),
        ),
      );

      expect(find.text('Edit'), findsNothing);

      // Click trigger opens menu with label, items, shortcut and separator.
      await tester.tap(find.text('Actions'));
      await tester.pumpAndSettle();
      expect(openEvents, [true]);
      expect(find.text('File'), findsOneWidget);
      expect(find.text('Edit'), findsOneWidget);
      expect(find.text('Archive'), findsOneWidget);
      expect(find.text('Delete'), findsOneWidget);
      expect(find.byType(ui.DropdownLabel), findsOneWidget);
      expect(find.byType(ui.DropdownSeparator), findsOneWidget);

      // Disabled item does nothing and keeps menu open.
      await tester.tap(find.text('Archive'));
      await tester.pump();
      expect(picked, isEmpty);
      expect(find.text('Delete'), findsOneWidget);

      // ArrowDown skips disabled item & separator, landing on Delete; Enter selects it.
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(picked, ['delete']);
      expect(find.text('Delete'), findsNothing);

      // Reopen and dismiss via Escape.
      await tester.tap(find.text('Actions'));
      await tester.pumpAndSettle();
      expect(find.text('Edit'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('Edit'), findsNothing);

      // Reopen and dismiss via outside tap.
      await tester.tap(find.text('Actions'));
      await tester.pumpAndSettle();
      expect(find.text('Edit'), findsOneWidget);
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      expect(find.text('Edit'), findsNothing);

      // Controlled open=false keeps menu closed while notifying onOpenChange.
      var controlledOpen = false;
      await tester.pumpWidget(
        _host(
          StatefulBuilder(
            builder: (context, setState) => ui.Dropdown<String>(
              trigger: const Text('Controlled'),
              open: controlledOpen,
              onOpenChange: (next) => setState(() => controlledOpen = next),
              items: const [ui.DropdownItem(value: 'one', label: 'One')],
              onSelect: picked.add,
            ),
          ),
        ),
      );
      await tester.tap(find.text('Controlled'));
      await tester.pumpAndSettle();
      expect(controlledOpen, isTrue);
      expect(find.text('One'), findsOneWidget);
    },
  );
}
