import 'package:material_ui/material_ui.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;
import 'package:molecule_core/molecule_core.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  testWidgets(
    'page window, next, previous, localized range, page size and boundary behavior',
    (tester) async {
      int selected = 0, size = 0;
      ui.PaginationBar bar(int page, int pages, int total) => ui.PaginationBar(
        page: page,
        totalPages: pages,
        pageSize: 10,
        total: total,
        onPageChange: (n) => selected = n,
        pageSizeOptions: const [10, 25],
        onPageSizeChange: (n) => size = n,
      );
      expect(bar(6, 15, 150).window, [1, null, 5, 6, 7, null, 15]);
      expect(bar(1, 5, 50).window, [1, 2, 3, 4, 5]);
      await tester.pumpWidget(host(bar(2, 3, 28)));
      expect(find.text('Showing 11 to 20 of 28 items'), findsOneWidget);
      await tester.tap(find.byTooltip('Next page'));
      expect(selected, 3);
      await tester.tap(find.byTooltip('Previous page'));
      expect(selected, 1);
      await tester.tap(find.text('3'));
      expect(selected, 3);
      await tester.tap(find.text('10'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('25').last);
      await tester.pumpAndSettle();
      expect(size, 25);
      await tester.pumpWidget(host(bar(1, 1, 0)));
      expect(find.text('Showing 0 to 0 of 0 items'), findsOneWidget);
      expect(
        tester
            .widgetList<IconButton>(find.byType(IconButton))
            .every((b) => b.onPressed == null),
        isTrue,
      );
    },
  );
  testWidgets(
    'reading tracks scroll extent, article clipping, full viewport and disposal',
    (tester) async {
      expect(ui.computeWindowProgress(1, 0), 0);
      expect(
        ui.computeArticleProgress(top: -25, height: 200, viewport: 100),
        .25,
      );
      expect(ui.computeArticleProgress(top: 1, height: 50, viewport: 100), 0);
      expect(ui.computeArticleProgress(top: 0, height: 50, viewport: 100), 1);
      final controller = ScrollController();
      addTearDown(controller.dispose);
      final article = GlobalKey();
      Widget reader(GlobalKey? key) => host(
        SizedBox(
          height: 200,
          child: ui.ReadingProgressBar(
            bottom: true,
            thickness: 6,
            article: key,
            child: SingleChildScrollView(
              controller: controller,
              child: Column(
                children: [
                  const SizedBox(height: 100),
                  SizedBox(key: article, height: 500),
                ],
              ),
            ),
          ),
        ),
      );
      LinearProgressIndicator progress() =>
          tester.widget(find.byType(LinearProgressIndicator));
      await tester.pumpWidget(reader(null));
      await tester.pumpAndSettle();
      expect(progress().value, 0);
      controller.jumpTo(200);
      await tester.pumpAndSettle();
      expect(progress().value, .5);
      await tester.pumpWidget(reader(article));
      await tester.pumpAndSettle();
      expect(progress().value, .333);
      expect(progress().minHeight, 6);
      controller.jumpTo(400);
      await tester.pumpAndSettle();
      expect(progress().value, 1);
      await tester.pumpWidget(const SizedBox.shrink());
      expect(tester.takeException(), isNull);
    },
  );
}
