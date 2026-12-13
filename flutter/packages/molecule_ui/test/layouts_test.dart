import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget screen(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void wide(WidgetTester tester) {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = const Size(1200, 800);
  addTearDown(tester.view.reset);
}

const items = [
  ui.NavItem('docs', '/docs', 'Docs', icon: Icon(Icons.book)),
  ui.NavItem('topics', '/docs/topics', 'Topics'),
];
void main() {
  testWidgets(
    'application shell bounds content while retaining full header and footer',
    (tester) async {
      wide(tester);
      await tester.pumpWidget(
        screen(
          const ui.AppShellLayout(
            header: Text('Header'),
            footer: Text('Footer'),
            maxWidth: 550,
            child: SizedBox.expand(key: ValueKey('main')),
          ),
        ),
      );
      expect(tester.getSize(find.byKey(const ValueKey('main'))).width, 550);
      expect(tester.getSize(find.text('Header')).width, 1200);
      expect(tester.getCenter(find.text('Footer')).dy, greaterThan(750));
    },
  );
  testWidgets(
    'top navigation matches case-insensitive segment boundaries and keeps compact icons accessible',
    (tester) async {
      expect(ui.navItemActive('/docs-archive', '/docs'), isFalse);
      expect(ui.navItemActive('/Docs/nested', '/docs/'), isTrue);
      expect(ui.navItemActive('/Docs', '/'), isFalse);
      final log = <String>[];
      wide(tester);
      await tester.pumpWidget(
        screen(
          ui.TopNavLayout(
            appName: 'Project',
            navItems: items,
            pathname: '/Docs',
            onNavigate: log.add,
            userMenu: const Text('Me'),
            child: const Text('Body'),
          ),
        ),
      );
      await tester.tap(find.text('Project'));
      await tester.tap(find.text('Topics'));
      expect(log, ['/', '/docs/topics']);
      tester.view.physicalSize = const Size(420, 650);
      await tester.pumpAndSettle();
      expect(find.text('Docs'), findsNothing);
      expect(find.bySemanticsLabel('Docs'), findsOneWidget);
      expect(find.text('Me'), findsOneWidget);
    },
  );
  testWidgets(
    'sidebar chooses longest active path, adds top fragment and switches to drawer',
    (tester) async {
      wide(tester);
      final log = <String>[];
      await tester.pumpWidget(
        screen(
          ui.SidebarLayout(
            appName: 'Library',
            navItems: items,
            pathname: '/docs/topics',
            onNavigate: log.add,
            userMenu: const Text('Account'),
            themeToggle: const Text('Theme'),
            child: const Text('Article'),
          ),
        ),
      );
      expect(
        tester
            .widgetList<ListTile>(find.byType(ListTile))
            .map((tile) => tile.selected),
        [false, true],
      );
      await tester.tap(find.text('Topics'));
      expect(log, ['/docs/topics#top']);
      expect(find.text('Theme'), findsOneWidget);
      tester.view.physicalSize = const Size(380, 650);
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(Icons.menu));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Docs'));
      await tester.pumpAndSettle();
      expect(log.last, '/docs');
      expect(find.text('Topics'), findsNothing);
    },
  );
  testWidgets(
    'page chrome composes headings, metadata, actions and responsive hero media',
    (tester) async {
      wide(tester);
      await tester.pumpWidget(
        screen(
          const Column(
            children: [
              ui.PageHeader(
                title: Text('Report'),
                icon: Icon(Icons.article),
                breadcrumbs: Text('Path'),
                subtitle: Text('Context'),
                actions: Text('Export'),
                meta: Text('Date'),
                extraBold: true,
              ),
              ui.HeroSection(
                title: Text('Launch'),
                eyebrow: Text('News'),
                description: Text('Story'),
                media: Text('Image'),
                primaryAction: Text('Read'),
                secondaryAction: Text('Skip'),
              ),
            ],
          ),
        ),
      );
      for (final label in [
        'Report',
        'Path',
        'Context',
        'Export',
        'Date',
        'News',
        'Story',
        'Read',
        'Skip',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      expect(
        tester.getCenter(find.text('Image')).dx,
        greaterThan(tester.getCenter(find.text('Launch')).dx),
      );
      tester.view.physicalSize = const Size(370, 800);
      await tester.pumpAndSettle();
      expect(
        tester.getCenter(find.text('Image')).dy,
        greaterThan(tester.getCenter(find.text('Read')).dy),
      );
    },
  );
  testWidgets(
    'detail header pins status, search and actions while detail content scrolls',
    (tester) async {
      await tester.pumpWidget(
        screen(
          const ui.DetailPageLayout(
            topBar: ui.DetailHeader(
              sticky: true,
              title: Text('Issue'),
              status: Text('Open'),
              subtitle: Text('Details'),
              leading: Text('Back'),
              actions: Text('Edit'),
              meta: Text('Owner'),
              search: Text('Search'),
            ),
            breadcrumb: Text('Tracker'),
            main: SizedBox(height: 1800),
          ),
        ),
      );
      final before = tester.getCenter(find.text('Issue'));
      await tester.drag(
        find.byType(SingleChildScrollView),
        const Offset(0, -400),
      );
      await tester.pumpAndSettle();
      expect(tester.getCenter(find.text('Issue')), before);
      for (final label in [
        'Open',
        'Details',
        'Back',
        'Edit',
        'Owner',
        'Search',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      expect(tester.getCenter(find.text('Tracker')).dy, lessThan(0));
    },
  );
  testWidgets(
    'detail layout puts left and right sidebars beside wide content and below narrow content',
    (tester) async {
      wide(tester);
      for (final left in [true, false]) {
        await tester.pumpWidget(
          screen(
            ui.DetailPageLayout(
              sidebarLeft: left,
              sidebar: const Text('Aside'),
              main: const Text('Main'),
              breadcrumb: const Text('Trail'),
              topBar: const Text('Controls'),
            ),
          ),
        );
        expect(
          tester.getCenter(find.text('Aside')).dx <
              tester.getCenter(find.text('Main')).dx,
          left,
        );
      }
      tester.view.physicalSize = const Size(400, 700);
      await tester.pumpAndSettle();
      expect(
        tester.getCenter(find.text('Aside')).dy,
        greaterThan(tester.getCenter(find.text('Main')).dy),
      );
    },
  );
  testWidgets(
    'card grid collapses below tablet breakpoint and bento respects column and named spans',
    (tester) async {
      wide(tester);
      await tester.pumpWidget(
        screen(
          const ui.CardGrid(
            columns: 2,
            children: [Text('A'), Text('B'), Text('C')],
          ),
        ),
      );
      expect(
        tester.getTopLeft(find.text('A')).dy,
        tester.getTopLeft(find.text('B')).dy,
      );
      tester.view.physicalSize = const Size(400, 600);
      await tester.pumpAndSettle();
      expect(
        tester.getTopLeft(find.text('A')).dy,
        lessThan(tester.getTopLeft(find.text('B')).dy),
      );
      for (final areas in [null, '"A A B" "A A C"']) {
        await tester.pumpWidget(
          screen(
            ui.BentoGrid(
              columns: 3,
              areas: areas,
              items: const [
                ui.BentoItem(
                  'A',
                  SizedBox(
                    height: 140,
                    width: double.infinity,
                    key: ValueKey('A'),
                  ),
                  rowSpan: 2,
                  colSpan: 2,
                ),
                ui.BentoItem(
                  'B',
                  SizedBox(
                    height: 60,
                    width: double.infinity,
                    key: ValueKey('B'),
                  ),
                  colSpan: 1,
                ),
                ui.BentoItem(
                  'C',
                  SizedBox(
                    height: 60,
                    width: double.infinity,
                    key: ValueKey('C'),
                  ),
                  colSpan: 1,
                ),
              ],
            ),
          ),
        );
        Rect box(String key) => tester.getRect(find.byKey(ValueKey(key)).last);
        expect(box('A').width, greaterThan(box('B').width * 2));
        expect(box('B').left, box('C').left);
        expect(box('B').bottom, lessThan(box('C').top));
      }
    },
  );
}
