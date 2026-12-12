import 'package:flutter_svg/flutter_svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart';

void main() {
  tearDown(reset);
  test('icon registry enforces missing providers, lookup and encoded path attributes', () {
    expect(hasIconSet(), isFalse);
    expect(() => getIcon('custom'), throwsStateError);
    setIconSet(moleculeIcons);
    expect(hasIconSet(), isTrue);
    expect(() => getIcon('custom'), throwsStateError);
    expect(getIcon('arrow-down').viewBox, '0 0 16 16');
    expect(getIcon('logo-mark').markup(), contains('<g transform='));
    setIconSet(const {
      'custom': MoleculeIconData(
        [
          IconPath(
            'M0 0',
            opacity: 0,
            fill: '#fff',
            fillRule: 'evenodd',
            clipRule: 'nonzero',
          ),
        ],
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'bevel',
      ),
    });
    final encoded = getIconDataUrl('custom', color: '#abcdef');
    expect(encoded, contains('%23abcdef'));
    final markup = Uri.decodeComponent(encoded);
    for (final attr in [
      'stroke-width="2"',
      'stroke-linecap="round"',
      'stroke-linejoin="bevel"',
      'opacity="0"',
      'fill-rule="evenodd"',
      'clip-rule="nonzero"',
      'fill="#fff"',
    ]) {
      expect(markup, contains(attr));
    }
  });
  testWidgets(
    'icon library renders each synced SVG with semantic label and requested dimensions',
    (tester) async {
      setIconSet(moleculeIcons);
      expect(moleculeIcons, hasLength(88));
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: Wrap(
              children: [
                for (final name in moleculeIcons.keys)
                  MoleculeIcon(name, size: 24, label: name),
              ],
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(SvgPicture), findsNWidgets(88));
      expect(
        tester.getSize(find.byType(SvgPicture).first),
        const Size.square(24),
      );
      expect(find.bySemanticsLabel('arrow-down'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
  testWidgets(
    'country flags resolve all curated regions, fallback, size and replacement',
    (tester) async {
      expect(hasCountryFlags(), isFalse);
      expect(getCountryFlag('US'), isNull);
      setCountryFlags(countryFlags);
      expect(hasCountryFlags(), isTrue);
      expect(getCountryFlag('xx'), isNull);
      for (final code in ['us', 'cn', 'eu']) {
        final data = getCountryFlag(code)!;
        expect(data.svg, contains('viewBox='));
        expect(data.aspectRatio, 1.5);
        await tester.pumpWidget(
          MaterialApp(
            home: Scaffold(body: CountryFlag(code, height: 20, label: code)),
          ),
        );
        await tester.pumpAndSettle();
        expect(tester.getSize(find.byType(SvgPicture)), const Size(30, 20));
        expect(find.bySemanticsLabel(code), findsOneWidget);
      }
      setCountryFlags({});
      await tester.pumpWidget(const MaterialApp(home: CountryFlag('us')));
      expect(find.text('US'), findsOneWidget);
    },
  );
}
