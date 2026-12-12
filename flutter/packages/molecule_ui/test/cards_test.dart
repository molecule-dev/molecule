import "dart:async";

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: SingleChildScrollView(child: child)),
);
void main() {
  test(
    'author bio card resolves social handles, instance domains and full links',
    () {
      expect(
        ui.resolveSocialHref(
          ui.SocialChannel.mastodon,
          ' @name@social.example ',
        ),
        'https://social.example/@name',
      );
      expect(
        ui.resolveSocialHref(ui.SocialChannel.linkedin, '@test'),
        'https://www.linkedin.com/in/test',
      );
      expect(
        ui.resolveSocialHref(ui.SocialChannel.twitter, '@test'),
        'https://twitter.com/test',
      );
      expect(
        ui.resolveSocialHref(ui.SocialChannel.website, '//example.com'),
        'https://example.com',
      );
      expect(
        ui.resolveSocialHref(ui.SocialChannel.github, 'https://example.org/a'),
        'https://example.org/a',
      );
    },
  );
  testWidgets(
    'author bio card delegates follow and profile navigation in both layouts',
    (tester) async {
      final paths = <String>[], changes = <bool>[];
      for (final full in [false, true]) {
        await tester.pumpWidget(
          host(
            ui.AuthorBioCard(
              full: full,
              name: 'Ada',
              bio: 'Writer',
              href: '/ada',
              socials: const {ui.SocialChannel.github: '@ada'},
              onNavigate: paths.add,
              onFollow: changes.add,
              following: full,
            ),
          ),
        );
        expect(find.text('Writer'), findsOneWidget);
        await tester.tap(find.text('Ada'));
        await tester.tap(find.text('GitHub'));
        await tester.tap(find.text(full ? 'Following' : 'Follow'));
      }
      expect(paths, [
        '/ada',
        'https://github.com/ada',
        '/ada',
        'https://github.com/ada',
      ]);
      expect(changes, [true, false]);
    },
  );
  testWidgets('note card exposes pins and isolates embedded actions', (
    tester,
  ) async {
    final calls = <String>[];
    await tester.pumpWidget(
      host(
        ui.NoteCard(
          pinned: true,
          title: const Text('Draft'),
          body: const Text('Read'),
          modifiedAt: const Text('Now'),
          onTap: () => calls.add('card'),
          actions: TextButton(
            onPressed: () => calls.add('edit'),
            child: const Text('Edit'),
          ),
        ),
      ),
    );
    expect(find.bySemanticsLabel(RegExp('Pinned')), findsOneWidget);
    await tester.tap(find.text('Edit'));
    await tester.tap(find.text('Read'));
    expect(calls, ['edit', 'card']);
  });
  testWidgets(
    'vendor card rounds ratings and omits review counts without ratings',
    (tester) async {
      int clicks = 0;
      for (final rating in [4.67, null]) {
        await tester.pumpWidget(
          host(
            ui.VendorCard(
              name: const Text('Shop'),
              description: const Text('Art'),
              rating: rating,
              reviewCount: 16,
              onTap: () => clicks++,
              memberSince: const Text('2025'),
              badges: const Text('Active'),
            ),
          ),
        );
        expect(
          find.text('(16)'),
          rating == null ? findsNothing : findsOneWidget,
        );
        expect(
          find.text('4.7'),
          rating == null ? findsNothing : findsOneWidget,
        );
        await tester.tap(find.text('Shop'));
      }
      expect(clicks, 2);
    },
  );
  testWidgets(
    'related items card preserves item and index, view all and empty state',
    (tester) async {
      final calls = <String>[];
      for (final items in [
        <String>[],
        ['A', 'B'],
      ]) {
        await tester.pumpWidget(
          host(
            ui.RelatedItemsCard<String>(
              title: const Text('More'),
              items: items,
              renderItem: (v, i) => Text(v),
              onItemClick: (v, i) => calls.add('$v$i'),
              onViewAll: () => calls.add('all'),
              emptyState: const Text('None'),
            ),
          ),
        );
        expect(
          find.text('None'),
          items.isEmpty ? findsOneWidget : findsNothing,
        );
        if (items.isNotEmpty) await tester.tap(find.text('B'));
      }
      await tester.tap(find.text('View all'));
      expect(calls, ['B1', 'all']);
    },
  );
  testWidgets(
    'integration card exposes every connection state and invokes the chosen action',
    (tester) async {
      int clicks = 0;
      for (final status in ui.IntegrationStatus.values) {
        await tester.pumpWidget(
          host(
            ui.IntegrationCard(
              title: const Text('Calendar'),
              cta: status == ui.IntegrationStatus.pending,
              status: status,
              action: TextButton(
                onPressed: () => clicks++,
                child: const Text('Configure'),
              ),
            ),
          ),
        );
        expect(
          find.text(
            [
              'Connected',
              'Not connected',
              'Connecting…',
              'Error',
            ][status.index],
          ),
          findsOneWidget,
        );
        await tester.tap(find.text('Configure'));
      }
      expect(clicks, 4);
    },
  );
  testWidgets(
    'weather card labels the hourly trace, rounds negative degrees and honors overrides',
    (tester) async {
      await tester.pumpWidget(
        host(
          const ui.WeatherCard(
            locationName: 'City',
            region: 'North',
            temperature: -1.5,
            unit: '°C',
            high: 4,
            low: -8,
            feelsLike: -3,
            condition: 'Ice',
            alertLevel: ui.WeatherAlertLevel.warning,
            alertLabel: Text('Freeze'),
            trace: [
              (hour: 'noon', temperature: 2),
              (hour: 'evening', temperature: -4),
            ],
          ),
        ),
      );
      for (final label in [
        'City, North',
        '-1°C',
        '↑ 4°C',
        '↓ -8°C',
        'Feels like -3°C',
        'Freeze',
        'Ice',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      expect(
        tester.widget<ui.Sparkline>(find.byType(ui.Sparkline)).semanticLabel,
        'noon 2°C, evening -4°C',
      );
      await tester.pumpWidget(
        host(
          const ui.WeatherCard(
            locationName: 'City',
            temperature: 10,
            feelsLike: 4,
            feelsLikeLabel: Text('Cold'),
          ),
        ),
      );
      expect(find.text('10°F'), findsOneWidget);
      expect(find.text('Cold'), findsOneWidget);
      expect(find.byType(ui.Sparkline), findsNothing);
    },
  );
  test(
    'file card normalizes sizes and switches from relative to absolute dates',
    () {
      expect(
        [
          double.nan,
          -2,
          999,
          1536,
          1048576,
          1024 * 101.4,
        ].map(ui.formatFileSize),
        ['0 B', '0 B', '999 B', '1.5 KB', '1 MB', '101 KB'],
      );
      final now = DateTime.utc(2025, 1, 1);
      expect(
        [0, 1, 60, 1440, 10080, 43200, 525600].map(
          (n) => ui.fileModified(now.subtract(Duration(minutes: n)), now: now),
        ),
        [
          'just now',
          '1 min ago',
          '1 hr ago',
          'yesterday',
          '1 wk ago',
          '1 mo ago',
          '2024-01-02',
        ],
      );
      expect(ui.fileModified('bad', now: now), 'bad');
    },
  );
  testWidgets(
    'file card preserves selection, context activation and folder metadata in both layouts',
    (tester) async {
      final opened = <String>[], menus = <String>[];
      for (final row in [false, true]) {
        final file = ui.FileSummary(
          id: 'a',
          name: 'Project',
          size: 1024,
          kind: row ? ui.FileKind.folder : ui.FileKind.code,
        );
        await tester.pumpWidget(
          host(
            SizedBox(
              width: 250,
              child: ui.FileCard(
                file: file,
                row: row,
                selected: true,
                onTap: (f) => opened.add(f.id),
                onContextMenu: (f, p) => menus.add(f.name),
              ),
            ),
          ),
        );
        expect(find.text('1 KB'), row ? findsNothing : findsOneWidget);
        expect(
          find.bySemanticsLabel(
            RegExp(row ? 'Project, Folder' : 'Project, Code file, Size 1 KB'),
          ),
          findsOneWidget,
        );
        await tester.longPress(find.text('Project'));
        await tester.tap(find.text('Project'));
      }
      expect(opened, ['a', 'a']);
      expect(menus, ['Project', 'Project']);
    },
  );
  testWidgets(
    'listing card optimistically toggles, reconciles server counts and rolls back failures without activating the card',
    (tester) async {
      final requests = <Completer<ui.ListingValue>>[],
          desired = <bool>[],
          errors = <Object>[];
      int clicks = 0;
      await tester.pumpWidget(
        host(
          SizedBox(
            width: 290,
            child: ui.ListingGrid(
              columns: 1,
              children: [
                ui.ListingCard(
                  onTap: () => clicks++,
                  toggle: ui.ListingToggle(
                    value: (pressed: false, count: 0),
                    commit: (v) {
                      desired.add(v);
                      final c = Completer<ui.ListingValue>();
                      requests.add(c);
                      return c.future;
                    },
                    onError: errors.add,
                    activeLabel: 'Saved',
                    inactiveLabel: 'Save',
                  ),
                  children: const [
                    ui.ListingCardMedia(
                      aspect: 16 / 9,
                      child: Text('Cover'),
                      overlay: Align(child: Text('New')),
                    ),
                    ui.ListingCardBody(title: Text('Bike'), price: Text('250')),
                    ui.ListingCardActions(
                      stacked: true,
                      children: [Text('Local')],
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      );
      expect(find.text('New'), findsOneWidget);
      expect(find.text('250'), findsOneWidget);
      await tester.tap(find.text('Save 0'));
      await tester.pump();
      expect(find.text('Saved 1'), findsOneWidget);
      requests.single.complete((pressed: true, count: 7));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Saved 7'));
      await tester.pump();
      expect(find.text('Save 6'), findsOneWidget);
      requests.last.completeError(StateError('offline'));
      await tester.pumpAndSettle();
      expect(find.text('Saved 7'), findsOneWidget);
      expect(errors.single, isA<StateError>());
      expect(desired, [true, false]);
      expect(clicks, 0);
      await tester.tap(find.text('Bike'));
      expect(clicks, 1);
    },
  );
}
