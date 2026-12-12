import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum SparkVariant { line, bar, dot }

List<Offset> sparkPoints(List<num> values, Size size) {
  if (values.isEmpty) return const [];
  final low = values.reduce(math.min), high = values.reduce(math.max);
  final range = high == low ? 1 : high - low;
  return [
    for (final (i, n) in values.indexed)
      Offset(
        size.width * i / math.max(1, values.length - 1),
        size.height * (1 - (n - low) / range),
      ),
  ];
}

class Sparkline extends StatelessWidget {
  const Sparkline(
    this.values, {
    super.key,
    this.variant = SparkVariant.line,
    this.width,
    this.height,
    this.color,
    this.semanticLabel,
  });
  final List<num> values;
  final SparkVariant variant;
  final double? width, height;
  final Color? color;
  final String? semanticLabel;
  @override
  Widget build(BuildContext context) {
    final points = values.where((v) => v.isFinite).toList();
    if (points.isEmpty) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context);
    return Semantics(
      image: true,
      label:
          semanticLabel ??
          t('sparkline.aria.trendSparkline', defaultValue: 'Trend sparkline'),
      child: CustomPaint(
        size: Size(width ?? theme.gap * 5, height ?? theme.largeGap),
        painter: _SparkPainter(
          points,
          variant,
          color ?? Theme.of(context).colorScheme.onSurface,
          theme.dotOffset,
        ),
      ),
    );
  }
}

class _SparkPainter extends CustomPainter {
  _SparkPainter(this.data, this.variant, this.color, this.stroke);
  final List<num> data;
  final SparkVariant variant;
  final Color color;
  final double stroke;
  @override
  void paint(Canvas canvas, Size size) {
    final pen = Paint()
      ..color = color
      ..strokeWidth = stroke
      ..strokeCap = StrokeCap.round;
    final inner = Size(
      math.max(0, size.width - 2 * stroke),
      math.max(0, size.height - 2 * stroke),
    );
    final points = sparkPoints(data, inner);
    canvas.save();
    canvas.translate(stroke, stroke);
    if (variant == SparkVariant.bar) {
      final step = inner.width / points.length;
      for (final (i, p) in points.indexed) {
        canvas.drawRect(
          Rect.fromLTWH(
            i * step,
            p.dy,
            math.max(step / 2, step - stroke),
            inner.height - p.dy,
          ),
          pen,
        );
      }
    } else if (variant == SparkVariant.dot || points.length == 1) {
      for (final p in points) {
        canvas.drawCircle(p, stroke, pen);
      }
    } else {
      canvas.drawPath(
        Path()..addPolygon(points, false),
        pen..style = PaintingStyle.stroke,
      );
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_SparkPainter old) =>
      data != old.data ||
      variant != old.variant ||
      color != old.color ||
      stroke != old.stroke;
}

class ProgressRing {
  const ProgressRing(this.value, {required this.max, this.color, this.label});
  final num value, max;
  final Color? color;
  final String? label;
  double get ratio =>
      value.isNaN ? 0 : (value / (max > 0 ? max : 1)).clamp(0, 1).toDouble();
}

class ProgressRings extends StatelessWidget {
  const ProgressRings(
    this.rings, {
    super.key,
    this.size,
    this.strokeWidth,
    this.gap,
    this.cap = StrokeCap.round,
    this.semanticLabel,
  });
  final List<ProgressRing> rings;
  final double? size, strokeWidth, gap;
  final StrokeCap cap;
  final String? semanticLabel;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final side = size ?? theme.gap * 10,
        stroke = strokeWidth ?? theme.largeGap / 2,
        spacing = gap ?? theme.badgeOffset;
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label:
          semanticLabel ??
          t(
            'progressRings.summary',
            values: {'count': rings.length},
            defaultValue: 'Progress rings ({{count}} rings)',
          ),
      child: SizedBox.square(
        dimension: side,
        child: Stack(
          alignment: Alignment.center,
          children: [
            for (final (i, r) in rings.indexed)
              if (side - 2 * i * (stroke + spacing) > stroke)
                SizedBox.square(
                  dimension: side - 2 * i * (stroke + spacing),
                  child: CircularProgressIndicator(
                    value: r.ratio,
                    strokeCap: cap,
                    strokeAlign: CircularProgressIndicator.strokeAlignInside,
                    strokeWidth: stroke,
                    color: r.color ?? theme.tone(context, 'primary'),
                    backgroundColor: theme.tone(context, 'backgroundTertiary'),
                    semanticsLabel:
                        r.label ??
                        t(
                          'progressRings.ring',
                          values: {'index': i + 1},
                          defaultValue: 'Ring {{index}}',
                        ),
                    semanticsValue: '${(r.ratio * 100).round()}%',
                  ),
                ),
          ],
        ),
      ),
    );
  }
}

class CloudWord {
  const CloudWord(this.text, this.value, {this.color});
  final String text;
  final double value;
  final Color? color;
}

typedef PlacedWord = ({
  CloudWord word,
  Rect bounds,
  bool vertical,
  TextStyle style,
});

class WordCloud extends StatelessWidget {
  const WordCloud(
    this.words, {
    super.key,
    this.width,
    this.height,
    this.minFontSize,
    this.maxFontSize,
    this.colorScale = const [],
    this.mixed = false,
    this.onWordClick,
    this.semanticLabel,
  });
  final List<CloudWord> words;
  final double? width, height, minFontSize, maxFontSize;
  final List<Color> colorScale;
  final bool mixed;
  final ValueChanged<CloudWord>? onWordClick;
  final String? semanticLabel;
  List<PlacedWord> layout(BuildContext context, Size size) {
    final theme = MoleculeTheme.of(context);
    final style = Theme.of(context).textTheme.bodyMedium!;
    final palette = colorScale.isEmpty
        ? [
            for (final name in [
              'primary',
              'success',
              'error',
              'secondary',
              'warning',
            ])
              theme.tone(context, name),
          ]
        : colorScale;
    final min = minFontSize ?? Theme.of(context).textTheme.bodySmall!.fontSize!;
    final max =
        maxFontSize ?? Theme.of(context).textTheme.displayLarge!.fontSize!;
    final sorted =
        words.where((w) => w.value.isFinite && w.text.isNotEmpty).toList()
          ..sort((a, b) => b.value.compareTo(a.value));
    final result = <PlacedWord>[];
    final box = Offset.zero & size;
    for (final (i, word) in sorted.indexed) {
      final range = sorted.first.value - sorted.last.value;
      final factor = range == 0
          ? 0.5
          : (word.value - sorted.last.value) / range;
      final font = style.copyWith(
        fontSize: min + (max - min) * factor,
        color: word.color ?? palette[i % palette.length],
      );
      final vertical = mixed && i % 4 == 3;
      final painter = TextPainter(
        text: TextSpan(text: word.text, style: font),
        textDirection: Directionality.of(context),
        textScaler: MediaQuery.textScalerOf(context),
      )..layout();
      final extent = vertical ? painter.size.flipped : painter.size;
      painter.dispose();
      if (extent.width > size.width || extent.height > size.height) continue;
      for (var j = 0; j < 1250; j++) {
        final angle = j * 0.2;
        final radius = angle * theme.dotOffset;
        if (radius > size.longestSide) break;
        final candidate = Rect.fromCenter(
          center: box.center + Offset.fromDirection(angle, radius),
          width: extent.width,
          height: extent.height,
        );
        if (candidate.left < 0 ||
            candidate.top < 0 ||
            candidate.right > size.width ||
            candidate.bottom > size.height)
          continue;
        if (result.any(
          (other) => other.bounds.inflate(theme.dotOffset).overlaps(candidate),
        ))
          continue;
        result.add((
          word: word,
          bounds: candidate,
          vertical: vertical,
          style: font,
        ));
        break;
      }
    }
    return result;
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Semantics(
      container: true,
      label:
          semanticLabel ??
          t('word-cloud.aria.cloud', defaultValue: 'Word cloud'),
      child: SizedBox(
        width: width ?? theme.formWidth,
        height: height ?? theme.formWidth * 0.75,
        child: LayoutBuilder(
          builder: (context, constraints) {
            final placed = layout(context, constraints.biggest);
            if (placed.isEmpty)
              return Center(
                child: Text(
                  t(
                    'word-cloud.aria.empty',
                    defaultValue: 'No words to display',
                  ),
                ),
              );
            return Stack(
              children: [
                for (final p in placed)
                  Positioned.fromRect(
                    rect: p.bounds,
                    child: InkWell(
                      onTap: onWordClick == null
                          ? null
                          : () => onWordClick!(p.word),
                      child: RotatedBox(
                        quarterTurns: p.vertical ? 1 : 0,
                        child: Text(
                          p.word.text,
                          style: p.style,
                          softWrap: false,
                        ),
                      ),
                    ),
                  ),
              ],
            );
          },
        ),
      ),
    );
  }
}
