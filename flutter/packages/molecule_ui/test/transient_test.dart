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
    'toast countdown subtracts elapsed time and respects overlapping pause reasons',
    (tester) async {
      var now = Duration.zero, calls = 0;
      final timer = ui.ToastCountdown(() => calls++, now: () => now);
      timer.start(const Duration(seconds: 3));
      now = const Duration(seconds: 1);
      await tester.pump(now);
      timer.setPaused(ui.ToastPause.hover, true);
      timer.setPaused(ui.ToastPause.focus, true);
      timer.setPaused(ui.ToastPause.hover, false);
      await tester.pump(const Duration(seconds: 4));
      expect(calls, 0);
      timer.setPaused(ui.ToastPause.focus, false);
      await tester.pump(const Duration(milliseconds: 1999));
      expect(calls, 0);
      await tester.pump(const Duration(milliseconds: 1));
      expect(calls, 1);
      timer.dismiss();
      timer.start(const Duration(seconds: 1));
      await tester.pump(const Duration(seconds: 2));
      expect(calls, 1);
    },
  );
  testWidgets(
    'toast overlay persists for zero duration, anchors and dismisses once',
    (tester) async {
      var calls = 0;
      await tester.pumpWidget(host(const Text('anchor')));
      final close = ui.ToastNotice(
        title: 'Saved',
        description: 'Success',
        duration: Duration.zero,
        position: ui.ToastPosition.topRight,
        status: ui.ToastStatus.success,
        onDismiss: () => calls++,
      ).show(tester.element(find.text('anchor')));
      await tester.pump();
      await tester.pump(const Duration(seconds: 60));
      expect(tester.getCenter(find.text('Saved')).dx, greaterThan(400));
      expect(tester.getCenter(find.text('Success')).dy, lessThan(300));
      await tester.tap(find.byTooltip('Close'));
      await tester.pumpAndSettle();
      expect(find.text('Saved'), findsNothing);
      close();
      expect(calls, 1);
    },
  );
  testWidgets(
    'toast focus pauses a live notification and releasing focus resumes it',
    (tester) async {
      final focus = FocusNode();
      await tester.pumpWidget(
        host(
          ui.ToastNotice(
            duration: const Duration(seconds: 2),
            dismissible: false,
            child: TextButton(
              focusNode: focus,
              onPressed: () {},
              child: const Text('Retry'),
            ),
          ),
        ),
      );
      focus.requestFocus();
      await tester.pump();
      await tester.pump(const Duration(seconds: 4));
      expect(find.text('Retry'), findsOneWidget);
      focus.unfocus();
      await tester.pump();
      await tester.pump(const Duration(seconds: 3));
      expect(find.text('Retry'), findsNothing);
      focus.dispose();
    },
  );
  testWidgets(
    'textarea keeps multiline values and applies fixed or growing limits',
    (tester) async {
      String? value;
      await tester.pumpWidget(
        host(
          ui.Textarea(
            label: 'Notes',
            hint: 'Details',
            minRows: 3,
            maxRows: 6,
            onValueChange: (v) => value = v,
          ),
        ),
      );
      await tester.enterText(find.byType(TextFormField), 'first\nsecond');
      expect(value, 'first\nsecond');
      expect(tester.widget<TextField>(find.byType(TextField)).maxLines, 6);
      await tester.pumpWidget(
        host(
          const ui.Textarea(autoResize: false, minRows: 4, error: 'Missing'),
        ),
      );
      expect(tester.widget<TextField>(find.byType(TextField)).maxLines, 4);
      expect(find.text('Missing'), findsOneWidget);
    },
  );
  testWidgets(
    'skeleton respects reduced motion and separators expose optional semantics',
    (tester) async {
      Widget view(bool reduce) => host(
        MediaQuery(
          data: MediaQueryData(disableAnimations: reduce),
          child: const Column(
            children: [
              ui.Skeleton(
                circle: true,
                height: 40,
                animation: ui.SkeletonAnimation.wave,
              ),
              ui.Separator(decorative: false),
            ],
          ),
        ),
      );
      await tester.pumpWidget(view(false));
      await tester.pump(const Duration(milliseconds: 100));
      expect(tester.binding.hasScheduledFrame, isTrue);
      expect(tester.getSize(find.byType(ui.Skeleton)), const Size.square(40));
      expect(find.bySemanticsLabel('Separator'), findsOneWidget);
      await tester.pumpWidget(view(true));
      await tester.pumpAndSettle();
      expect(tester.binding.hasScheduledFrame, isFalse);
    },
  );
}
