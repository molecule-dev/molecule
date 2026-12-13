import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void labels(List<String> labels) {
  for (final label in labels) {
    expect(find.text(label), findsOneWidget);
  }
}

void main() {
  testWidgets(
    'list item row disables opening without disabling nested actions',
    (tester) async {
      final log = <String>[];
      Widget view(bool disabled) => host(
        ListItemRow(
          title: const Text('Book'),
          leading: const Icon(Icons.book),
          subtitle: const Text('Author'),
          metadata: const Text('Date'),
          compact: true,
          selected: true,
          disabled: disabled,
          onClick: () => log.add('open'),
          actions: TextButton(
            onPressed: () => log.add('menu'),
            child: const Text('Menu'),
          ),
          toggle: Switch(value: false, onChanged: (_) => log.add('toggle')),
        ),
      );
      await tester.pumpWidget(view(true));
      labels(['Book', 'Author', 'Date']);
      await tester.tap(find.text('Book'));
      await tester.tap(find.text('Menu'));
      await tester.tap(find.byType(Switch));
      await tester.pumpWidget(view(false));
      await tester.tap(find.text('Book'));
      expect(log, ['menu', 'toggle', 'open']);
    },
  );
  testWidgets(
    'inbox row separates starring and opening with avatar and attachment semantics',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        host(
          InboxRow(
            sender: const Text('Rae'),
            subject: const Text('Notes'),
            preview: const Text('Read this'),
            labels: const Text('Work'),
            timestamp: const Text('Today'),
            unread: true,
            starred: true,
            hasAttachment: true,
            selectionSlot: const Text('Pick'),
            onClick: () => log.add('open'),
            onToggleStar: () => log.add('star'),
          ),
        ),
      );
      labels(['Rae', 'R', 'Read this', 'Work', 'Today', 'Pick']);
      expect(find.byIcon(Icons.attach_file), findsOneWidget);
      await tester.tap(find.byTooltip('Unstar'));
      await tester.tap(find.text('Notes'));
      expect(log, ['star', 'open']);
    },
  );
  testWidgets(
    'forum thread row prioritizes voting controls and shows zero counts and moderation flags',
    (tester) async {
      bool opened = false;
      Widget view(Widget? controls) => host(
        ForumThreadRow(
          title: const Text('Thread'),
          excerpt: const Text('Excerpt'),
          author: const Text('Alex'),
          tags: const Text('News'),
          locked: true,
          pinned: true,
          replyCount: 0,
          viewCount: 12,
          voteScore: -3,
          voteControls: controls,
          onClick: () => opened = true,
        ),
      );
      await tester.pumpWidget(view(null));
      labels(['-3 votes', '0 replies', '12 views', 'Excerpt', 'Alex', 'News']);
      expect(find.byIcon(Icons.lock), findsOneWidget);
      expect(find.byIcon(Icons.push_pin), findsOneWidget);
      await tester.tap(find.text('Thread'));
      expect(opened, isTrue);
      await tester.pumpWidget(view(const Text('Vote')));
      expect(find.text('-3 votes'), findsNothing);
      labels(['Vote']);
    },
  );
  testWidgets(
    'audit log row shows a transition only when both sides exist and opens trace details',
    (tester) async {
      bool opened = false;
      Widget view(Widget? old) => host(
        AuditLogRow(
          entry: AuditLogEntry(
            id: 'a',
            actor: const Text('Sam'),
            action: const Text('changed'),
            timestamp: const Text('Now'),
            environment: const Text('Test'),
            traceId: const Text('trace'),
            target: const Text('Plan'),
            oldValue: old,
            newValue: const Text('Paid'),
          ),
          onClick: () => opened = true,
        ),
      );
      await tester.pumpWidget(view(const Text('Free')));
      labels([
        'Sam',
        'changed',
        'Now',
        'Test',
        'trace',
        'Plan',
        'Free',
        '→',
        'Paid',
      ]);
      await tester.tap(find.text('trace'));
      expect(opened, isTrue);
      await tester.pumpWidget(view(null));
      expect(find.text('→'), findsNothing);
    },
  );
  testWidgets(
    'job listing row exposes position details and independent apply action',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        host(
          JobListingRow(
            title: const Text('Designer'),
            company: const Text('Acme'),
            location: const Text('Remote'),
            type: const Text('Contract'),
            salary: const Text('120k'),
            postedAt: const Text('Monday'),
            tags: const Text('UX'),
            actions: TextButton(
              onPressed: () => log.add('apply'),
              child: const Text('Apply'),
            ),
            onClick: () => log.add('open'),
          ),
        ),
      );
      labels([
        'Designer',
        'Acme',
        'Remote',
        'Contract',
        '120k',
        'Monday',
        'UX',
      ]);
      await tester.tap(find.text('Apply'));
      await tester.tap(find.text('Designer'));
      expect(log, ['apply', 'open']);
    },
  );
  testWidgets(
    'medication row shows zero refills, supply and prescriber with action',
    (tester) async {
      bool edited = false;
      await tester.pumpWidget(
        host(
          MedicationRow(
            name: const Text('Sample'),
            dosage: const Text('Dose'),
            form: const Text('Form'),
            instructions: const Text('Notes'),
            prescriber: const Text('Clinic'),
            supplyDays: 30,
            refills: 0,
            actions: TextButton(
              onPressed: () => edited = true,
              child: const Text('Edit'),
            ),
          ),
        ),
      );
      labels([
        'Sample',
        'Dose',
        'Form',
        'Notes',
        'Prescribed by',
        'Clinic',
        '30 day supply',
        '0 refills',
      ]);
      await tester.tap(find.text('Edit'));
      expect(edited, isTrue);
    },
  );
  testWidgets(
    'comparison row formats finite signed changes and honors custom output',
    (tester) async {
      Widget view(double d, {Widget Function(double)? format}) => host(
        ComparisonRow(
          label: const Text('Orders'),
          current: const Text('Today'),
          previous: const Text('Yesterday'),
          periodLabel: const Text('Daily'),
          deltaPct: d,
          formatDelta: format,
        ),
      );
      await tester.pumpWidget(view(-4.52));
      labels(['Orders', 'Today', 'Yesterday', 'Daily', '▼ 4.5%']);
      await tester.pumpWidget(view(0));
      labels(['– 0.0%']);
      await tester.pumpWidget(view(1, format: (v) => Text('plus $v')));
      labels(['plus 1.0']);
      await tester.pumpWidget(
        view(double.nan, format: (_) => throw StateError('nonfinite')),
      );
      expect(find.textContaining('%'), findsNothing);
    },
  );
  testWidgets(
    'ticker row formats percentage points, filters nonfinite changes and opens details',
    (tester) async {
      bool opened = false;
      Widget view(double d, [Widget? display]) => host(
        TickerRow(
          symbol: const Text('ABC'),
          name: const Text('Alpha'),
          meta: const Text('Day'),
          price: const Text('100'),
          changePct: d,
          changeDisplay: display,
          sparkline: const Text('Trend'),
          onClick: () => opened = true,
        ),
      );
      await tester.pumpWidget(view(-1.5));
      labels(['ABC', 'Alpha', 'Day', '100', 'Trend', '-1.50%']);
      await tester.tap(find.text('ABC'));
      expect(opened, isTrue);
      await tester.pumpWidget(view(double.infinity));
      expect(find.textContaining('%'), findsNothing);
      await tester.pumpWidget(view(1, const Text('Gain')));
      labels(['Gain']);
    },
  );
  testWidgets(
    'wiki page header shows breadcrumb, version, authorship and separate actions',
    (tester) async {
      final log = <String>[];
      await tester.pumpWidget(
        host(
          WikiPageHeader(
            title: const Text('Page'),
            breadcrumb: const Text('Folder'),
            version: const Text('v2'),
            updatedAt: const Text('Now'),
            updatedBy: const Text('Lee'),
            tags: const Text('Tag'),
            onHistory: () => log.add('history'),
            onEdit: () => log.add('edit'),
            extraActions: const Text('Export'),
          ),
        ),
      );
      labels([
        'Page',
        'Folder',
        'v2',
        'Updated',
        'Now',
        'Lee',
        'Tag',
        'Export',
      ]);
      await tester.tap(find.text('History'));
      await tester.tap(find.text('Edit'));
      expect(log, ['history', 'edit']);
    },
  );
}
