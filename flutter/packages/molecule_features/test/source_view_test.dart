import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

void main() {
  testWidgets(
    'code block preserves literals, whitespace, numbering and successful copy feedback',
    (tester) async {
      const code = '<i>literal</i>\n  indented\n';
      String? copied;
      await tester.pumpWidget(
        host(
          CodeBlock(
            code: code,
            language: 'html',
            filename: 'a.txt',
            copy: (value) async {
              copied = value;
              return true;
            },
          ),
        ),
      );
      for (final label in [
        'html',
        'a.txt',
        '<i>literal</i>',
        '  indented',
        '1',
        '2',
        '3',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(copied, code);
      expect(find.text('Copied!'), findsOneWidget);
      await tester.pump(const Duration(milliseconds: 1500));
      expect(find.text('Copy'), findsOneWidget);
    },
  );
  testWidgets(
    'code block does not announce failures and supports a bare display',
    (tester) async {
      await tester.pumpWidget(
        host(CodeBlock(code: 'x', copy: (_) async => false)),
      );
      await tester.tap(find.text('Copy'));
      await tester.pump();
      expect(find.text('Copied!'), findsNothing);
      await tester.pumpWidget(
        host(
          const CodeBlock(code: 'y', showCopy: false, showLineNumbers: false),
        ),
      );
      expect(find.text('1'), findsNothing);
      expect(find.text('Copy'), findsNothing);
      expect(find.text('y'), findsOneWidget);
    },
  );
  test('diff reconstructs each original including repeated lines and trailing newline', () {
    for (final a in ['', 'x', 'a\nb\na', 'a\nb\n', 'one\ntwo\nthree']) {
      for (final b in ['', 'x', 'b\na\nb', 'b\na\n', 'one\nfour\nthree']) {
        final lines = diffLines(a, b);
        String without(ChangeKind k) =>
            lines.where((e) => e.kind != k).map((e) => e.text).join('\n');
        expect(without(ChangeKind.add), a);
        expect(without(ChangeKind.remove), b);
      }
    }
    expect(diffLines('a\nb\nc', 'a\nd\nc').map((e) => e.kind), [
      ChangeKind.context,
      ChangeKind.remove,
      ChangeKind.add,
      ChangeKind.context,
    ]);
  });
  testWidgets(
    'diff renders unified signs and distinct numbered panes in split mode',
    (tester) async {
      await tester.pumpWidget(
        host(
          const DiffViewer(
            before: 'same\nold',
            after: 'same\nnew',
            filename: 'data',
            showLineNumbers: false,
          ),
        ),
      );
      for (final label in ['same', 'old', 'new', 'data', '+', '-']) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.text('1'), findsNothing);
      await tester.pumpWidget(
        host(
          const DiffViewer(
            before: 'same\nold',
            after: 'same\nnew',
            mode: DiffMode.split,
          ),
        ),
      );
      expect(find.text('same'), findsNWidgets(2));
      expect(find.text('2'), findsNWidgets(2));
      expect(
        tester.getCenter(find.text('old')).dx,
        lessThan(tester.getCenter(find.text('new')).dx),
      );
    },
  );
}
