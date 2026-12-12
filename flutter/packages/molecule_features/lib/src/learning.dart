import 'dart:math' show max;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

Widget _card(BuildContext context, List<Widget> children) {
  final gap = MoleculeTheme.of(context).gap;
  return Card(
    child: Padding(
      padding: EdgeInsets.all(gap),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: gap,
        children: children,
      ),
    ),
  );
}

enum SrsGrade {
  again('Again'),
  hard('Hard'),
  good('Good'),
  easy('Easy');

  const SrsGrade(this.label);
  final String label;
}

class FlashcardCard extends StatefulWidget {
  const FlashcardCard({
    super.key,
    required this.front,
    required this.back,
    this.onGrade,
    this.progress,
    this.defaultRevealed = false,
  });
  final Widget front, back;
  final Widget? progress;
  final ValueChanged<SrsGrade>? onGrade;
  final bool defaultRevealed;
  @override
  State<FlashcardCard> createState() => _FlashState();
}

class _FlashState extends State<FlashcardCard> {
  late bool revealed = widget.defaultRevealed;
  @override
  Widget build(BuildContext context) => _card(context, [
    ?widget.progress,
    Semantics(liveRegion: true, child: revealed ? widget.back : widget.front),
    if (!revealed)
      FilledButton(
        onPressed: () => setState(() => revealed = true),
        child: Text(t('flashcard.reveal', defaultValue: 'Show answer')),
      )
    else
      Wrap(
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          for (final grade in SrsGrade.values)
            OutlinedButton(
              onPressed: () {
                setState(() => revealed = false);
                widget.onGrade?.call(grade);
              },
              child: Text(
                t('flashcard.${grade.name}', defaultValue: grade.label),
              ),
            ),
        ],
      ),
  ]);
}

class QuizOption {
  const QuizOption(this.id, this.label);
  final String id;
  final Widget label;
}

class QuizCard extends StatefulWidget {
  const QuizCard({
    super.key,
    required this.question,
    required this.options,
    this.correctId,
    this.onAnswer,
    this.progress,
    this.timer,
    this.explanation,
  });
  final Widget question;
  final List<QuizOption> options;
  final String? correctId;
  final void Function(String, bool?)? onAnswer;
  final Widget? progress, timer, explanation;
  @override
  State<QuizCard> createState() => _QuizState();
}

class _QuizState extends State<QuizCard> {
  String? selection;
  bool submitted = false;
  void submit() {
    if (submitted || selection == null) return;
    setState(() => submitted = true);
    widget.onAnswer?.call(
      selection!,
      widget.correctId == null ? null : selection == widget.correctId,
    );
  }

  @override
  Widget build(BuildContext context) => _card(context, [
    ?widget.progress,
    ?widget.timer,
    widget.question,
    for (final option in widget.options)
      Semantics(
        selected: selection == option.id,
        child: OutlinedButton(
          onPressed: submitted
              ? null
              : () => setState(() => selection = option.id),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                selection == option.id
                    ? Icons.radio_button_checked
                    : Icons.radio_button_off,
              ),
              Flexible(child: option.label),
              if (submitted && widget.correctId != null)
                if (option.id == widget.correctId)
                  Icon(
                    Icons.check,
                    semanticLabel: t(
                      'quizCard.correct',
                      defaultValue: 'Correct',
                    ),
                    color: Theme.of(context).colorScheme.tertiary,
                  )
                else if (selection == option.id)
                  Icon(
                    Icons.close,
                    semanticLabel: t(
                      'quizCard.incorrect',
                      defaultValue: 'Incorrect',
                    ),
                    color: Theme.of(context).colorScheme.error,
                  ),
            ],
          ),
        ),
      ),
    if (!submitted)
      FilledButton(
        onPressed: selection == null ? null : submit,
        child: Text(t('quizCard.submit', defaultValue: 'Submit answer')),
      )
    else if (widget.explanation != null)
      Semantics(liveRegion: true, child: widget.explanation!),
  ]);
}

typedef StreakDay = ({String date, int count});

class HabitStreakCard extends StatelessWidget {
  const HabitStreakCard({
    super.key,
    required this.name,
    required this.currentStreak,
    this.bestStreak,
    this.totalCompletions,
    this.icon,
    this.heatmap = const [],
    this.heatmapDays = 30,
  });
  final Widget name;
  final Widget? icon;
  final int currentStreak, heatmapDays;
  final int? bestStreak, totalCompletions;
  final List<StreakDay> heatmap;
  @override
  Widget build(BuildContext context) {
    final days = heatmap.skip(max(0, heatmap.length - heatmapDays));
    final peak = days.fold<int>(1, (n, day) => max(n, day.count));
    final colors = Theme.of(context).colorScheme,
        theme = MoleculeTheme.of(context);
    return _card(context, [
      Wrap(spacing: theme.smallGap, children: [?icon, name]),
      Wrap(
        spacing: theme.gap,
        children: [
          Text(
            '$currentStreak ${t('habit.currentStreak', defaultValue: 'day streak')}',
          ),
          if (bestStreak != null)
            Text('$bestStreak ${t('habit.bestStreak', defaultValue: 'best')}'),
          if (totalCompletions != null)
            Text(
              '$totalCompletions ${t('habit.total', defaultValue: 'total')}',
            ),
        ],
      ),
      if (days.isNotEmpty)
        Semantics(
          container: true,
          label: t(
            'habit.aria.recentActivity',
            defaultValue: 'Recent activity',
          ),
          child: Wrap(
            spacing: theme.smallGap,
            runSpacing: theme.smallGap,
            children: [
              for (final day in days)
                Tooltip(
                  message: t(
                    'habit.heatmap.label',
                    values: {'date': day.date, 'count': day.count},
                    defaultValue: '{{date}}: {{count}}',
                  ),
                  child: ColoredBox(
                    color: Color.lerp(
                      colors.surfaceContainerHighest,
                      colors.primary,
                      (day.count / peak).clamp(0, 1),
                    )!,
                    child: SizedBox.square(dimension: theme.gap),
                  ),
                ),
            ],
          ),
        ),
    ]);
  }
}

enum GpaScale { four, five, percentage }

enum GpaTrend { up, down, flat }

enum GradebookColumn { title, letter, numeric, weight, contribution, posted }

class Grade {
  const Grade({
    required this.id,
    required this.title,
    required this.score,
    this.letter,
    this.maxPoints,
    this.weight,
    this.contribution,
    this.postedAt,
  });
  final String id;
  final Widget title;
  final num score;
  final String? letter;
  final num? maxPoints, weight, contribution;
  final Widget? postedAt;
}

double computePercentage(Grade grade) {
  final max = (grade.maxPoints ?? 0) > 0 ? grade.maxPoints! : 100;
  final value = grade.score / max * 100;
  return value.isFinite ? value.clamp(0, 100).toDouble() : 0;
}

int defaultGpaMax(GpaScale scale) => switch (scale) {
  GpaScale.four => 4,
  GpaScale.five => 5,
  GpaScale.percentage => 100,
};
String formatGpa(num value, GpaScale scale) {
  final safe = value.isFinite ? value : 0;
  return scale == GpaScale.percentage
      ? '${safe.round()}%'
      : safe.toStringAsFixed(2);
}

class GpaCard extends StatelessWidget {
  const GpaCard({
    super.key,
    required this.gpa,
    required this.scale,
    this.max,
    this.trend,
    this.trendLabel,
  });
  final num gpa;
  final GpaScale scale;
  final num? max;
  final GpaTrend? trend;
  final Widget? trendLabel;
  @override
  Widget build(BuildContext context) => _card(context, [
    Text(t('gradebook.gpa.title', defaultValue: 'GPA')),
    Text(
      formatGpa(gpa, scale),
      style: Theme.of(context).textTheme.headlineMedium,
    ),
    Text(
      t(
        'gradebook.gpa.max',
        values: {'max': max ?? defaultGpaMax(scale)},
        defaultValue: 'out of {{max}}',
      ),
    ),
    if (trend != null)
      Wrap(
        children: [
          Icon(switch (trend!) {
            GpaTrend.up => Icons.arrow_upward,
            GpaTrend.down => Icons.arrow_downward,
            GpaTrend.flat => Icons.arrow_forward,
          }),
          Text(
            t(
              'gradebook.gpa.trend.${trend!.name}',
              defaultValue: switch (trend!) {
                GpaTrend.up => 'Trending up',
                GpaTrend.down => 'Trending down',
                GpaTrend.flat => 'Steady',
              },
            ),
          ),
          ?trendLabel,
        ],
      ),
  ]);
}

class Gradebook extends StatelessWidget {
  const Gradebook({
    super.key,
    required this.grades,
    required this.gpaScale,
    this.onCellClick,
  });
  final List<Grade> grades;
  final GpaScale gpaScale;
  final void Function(Grade, GradebookColumn)? onCellClick;
  @override
  Widget build(BuildContext context) {
    if (grades.isEmpty)
      return Text(t('gradebook.empty', defaultValue: 'No grades yet.'));
    final percentage = gpaScale == GpaScale.percentage;
    final headings = {
      'title': 'Course',
      'letter': 'Letter',
      if (percentage) 'numericPct': 'Score (%)' else 'numeric': 'Score',
      'weight': 'Weight',
      'contribution': 'GPA contribution',
      'posted': 'Posted',
    };
    Widget cell(Grade g, GradebookColumn col) => switch (col) {
      GradebookColumn.title => g.title,
      GradebookColumn.letter => Text(g.letter ?? '—'),
      GradebookColumn.numeric => Text(
        percentage
            ? '${computePercentage(g).round()}%'
            : (g.maxPoints ?? 0) > 0
            ? '${g.score} / ${g.maxPoints}'
            : '${g.score}',
      ),
      GradebookColumn.weight => Text(
        g.weight == null ? '—' : '${(g.weight! * 100).round()}%',
      ),
      GradebookColumn.contribution => Text(
        g.contribution == null ? '—' : formatGpa(g.contribution!, gpaScale),
      ),
      GradebookColumn.posted => g.postedAt ?? const Text('—'),
    };
    return Semantics(
      label: t('gradebook.aria.region', defaultValue: 'Gradebook'),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: DataTable(
          columns: [
            for (final entry in headings.entries)
              DataColumn(
                label: Text(
                  t('gradebook.col.${entry.key}', defaultValue: entry.value),
                ),
              ),
          ],
          rows: [
            for (final grade in grades)
              DataRow(
                key: ValueKey(grade.id),
                cells: [
                  for (final column in GradebookColumn.values)
                    DataCell(
                      cell(grade, column),
                      onTap: onCellClick == null
                          ? null
                          : () => onCellClick!(grade, column),
                    ),
                ],
              ),
          ],
        ),
      ),
    );
  }
}
