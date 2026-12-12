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
    'flashcard reveals the back and returns to front after each grade',
    (tester) async {
      final log = <SrsGrade>[];
      await tester.pumpWidget(
        host(
          FlashcardCard(
            front: const Text('Question'),
            back: const Text('Answer'),
            progress: const Text('1/4'),
            onGrade: log.add,
          ),
        ),
      );
      expect(find.text('1/4'), findsOneWidget);
      for (final grade in SrsGrade.values) {
        expect(find.text('Answer'), findsNothing);
        await tester.tap(find.text('Show answer'));
        await tester.pump();
        expect(find.text('Answer'), findsOneWidget);
        expect(find.text('Question'), findsNothing);
        await tester.tap(find.text(grade.label));
        await tester.pump();
        expect(find.text('Question'), findsOneWidget);
      }
      expect(log, SrsGrade.values);
    },
  );
  testWidgets(
    'quiz gates submission, reveals feedback only after commitment and prevents resubmission',
    (tester) async {
      final answers = <(String, bool?)>[];
      for (final correct in [null, 'b', 'a']) {
        await tester.pumpWidget(
          host(
            QuizCard(
              key: ValueKey(correct),
              question: const Text('Pick'),
              timer: const Text('Time'),
              options: const [
                QuizOption('a', Text('A')),
                QuizOption('b', Text('B')),
              ],
              correctId: correct,
              onAnswer: (id, ok) => answers.add((id, ok)),
              explanation: const Text('Why'),
            ),
          ),
        );
        expect(
          tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
          isNull,
        );
        await tester.tap(find.text('A'));
        await tester.pump();
        expect(find.text('Why'), findsNothing);
        await tester.tap(find.text('Submit answer'));
        await tester.pump();
        expect(find.text('Why'), findsOneWidget);
        expect(find.text('Submit answer'), findsNothing);
        expect(
          find.byIcon(Icons.check),
          correct == null ? findsNothing : findsOneWidget,
        );
        expect(
          find.byIcon(Icons.close),
          correct == 'b' ? findsOneWidget : findsNothing,
        );
        expect(
          tester
              .widget<OutlinedButton>(find.byType(OutlinedButton).last)
              .onPressed,
          isNull,
        );
      }
      expect(answers, [('a', null), ('a', false), ('a', true)]);
    },
  );
  testWidgets(
    'streak trims old dates and preserves zero activity labels and summary',
    (tester) async {
      await tester.pumpWidget(
        host(
          const HabitStreakCard(
            name: Text('Reading'),
            currentStreak: 2,
            bestStreak: 7,
            totalCompletions: 10,
            heatmapDays: 2,
            heatmap: [
              (date: 'Mon', count: 5),
              (date: 'Tue', count: 0),
              (date: 'Wed', count: 2),
            ],
          ),
        ),
      );
      for (final label in ['2 day streak', '7 best', '10 total']) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.byTooltip('Mon: 5'), findsNothing);
      expect(find.byTooltip('Tue: 0'), findsOneWidget);
      expect(find.byTooltip('Wed: 2'), findsOneWidget);
    },
  );
  test('gradebook normalizes bounds and formats finite and missing grades', () {
    Grade grade(num n, [num? max]) =>
        Grade(id: '1', title: const Text('A'), score: n, maxPoints: max);
    expect(computePercentage(grade(7, 8)), 87.5);
    expect(computePercentage(grade(8, 0)), 8);
    expect(computePercentage(grade(150)), 100);
    expect(computePercentage(grade(-2)), 0);
    expect(computePercentage(grade(double.nan)), 0);
    expect(formatGpa(double.infinity, GpaScale.four), '0.00');
    expect(formatGpa(89.6, GpaScale.percentage), '90%');
    expect(GpaScale.values.map(defaultGpaMax), [4, 5, 100]);
  });
  testWidgets(
    'gradebook renders all columns, identifies the clicked cell and shows GPA trend',
    (tester) async {
      const grade = Grade(
        id: 'math',
        title: Text('Math'),
        score: 9,
        maxPoints: 10,
        letter: 'A',
        weight: .2,
        contribution: 18,
        postedAt: Text('May'),
      );
      GradebookColumn? column;
      await tester.pumpWidget(
        host(
          Gradebook(
            grades: const [grade],
            gpaScale: GpaScale.percentage,
            onCellClick: (item, c) {
              expect(item, grade);
              column = c;
            },
          ),
        ),
      );
      for (final label in ['Math', 'A', '90%', '20%', '18%', 'May']) {
        expect(find.text(label), findsOneWidget);
      }
      await tester.tap(find.text('90%'));
      expect(column, GradebookColumn.numeric);
      await tester.pumpWidget(
        host(const Gradebook(grades: [grade], gpaScale: GpaScale.four)),
      );
      expect(find.text('9 / 10'), findsOneWidget);
      expect(find.text('18.00'), findsOneWidget);
      await tester.pumpWidget(
        host(const Gradebook(grades: [], gpaScale: GpaScale.five)),
      );
      expect(find.text('No grades yet.'), findsOneWidget);
      await tester.pumpWidget(
        host(
          const GpaCard(
            gpa: 3.5,
            scale: GpaScale.five,
            trend: GpaTrend.up,
            trendLabel: Text('Spring'),
          ),
        ),
      );
      for (final label in ['3.50', 'out of 5', 'Trending up', 'Spring']) {
        expect(find.text(label), findsOneWidget);
      }
    },
  );
}
