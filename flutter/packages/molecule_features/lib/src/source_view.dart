import 'dart:async';
import 'dart:math' show max;
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class CodeBlock extends StatefulWidget {
  const CodeBlock({
    super.key,
    required this.code,
    this.filename,
    this.language,
    this.showLineNumbers = true,
    this.showCopy = true,
    this.copy,
  });
  final String code;
  final String? filename, language;
  final bool showLineNumbers, showCopy;
  final Future<bool> Function(String)? copy;
  @override
  State<CodeBlock> createState() => _CodeBlockState();
}

class _CodeBlockState extends State<CodeBlock> {
  Timer? _timer;
  bool _copied = false;
  int _request = 0;
  @override
  void didUpdateWidget(CodeBlock oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.code != widget.code) {
      _request++;
      _timer?.cancel();
      _copied = false;
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    final request = ++_request;
    try {
      final copy = widget.copy;
      if (copy != null) {
        if (!await copy(widget.code)) return;
      } else {
        await Clipboard.setData(ClipboardData(text: widget.code));
      }
    } on PlatformException {
      return;
    }
    if (!mounted || request != _request) return;
    _timer?.cancel();
    setState(() => _copied = true);
    _timer = Timer(
      const Duration(milliseconds: 1500),
      () => setState(() => _copied = false),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Wrap(
          spacing: theme.gap,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            if (widget.filename != null)
              Text(
                widget.filename!,
                style: Theme.of(context).textTheme.titleSmall,
              ),
            if (widget.language != null) Text(widget.language!),
            if (widget.showCopy)
              TextButton(
                onPressed: _copy,
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    _copied
                        ? t('codeBlock.copied', defaultValue: 'Copied!')
                        : t('codeBlock.copy', defaultValue: 'Copy'),
                  ),
                ),
              ),
          ],
        ),
        _SourceRows(
          numbers: widget.showLineNumbers,
          lines: [
            for (final line in widget.code.split('\n'))
              (kind: ChangeKind.context, text: line),
          ],
          diff: false,
        ),
      ],
    );
  }
}

enum ChangeKind { add, remove, context }

typedef DiffLine = ({ChangeKind kind, String text});

enum DiffMode { unified, split }

/// Longest common subsequence with deletions preceding insertions on ties.
/// Trim shared boundaries first to avoid allocating a matrix for unchanged files.
List<DiffLine> diffLines(String before, String after) {
  final a = before.split('\n'), b = after.split('\n');
  final result = <DiffLine>[];
  int start = 0, n = a.length, m = b.length;
  while (start < n && start < m && a[start] == b[start]) {
    result.add((kind: ChangeKind.context, text: a[start++]));
  }
  while (n > start && m > start && a[n - 1] == b[m - 1]) {
    n--;
    m--;
  }
  final dp = List.generate(n - start + 1, (_) => Uint32List(m - start + 1));
  for (int i = n - 1; i >= start; i--) {
    for (int j = m - 1; j >= start; j--) {
      final x = i - start, y = j - start;
      dp[x][y] = a[i] == b[j]
          ? dp[x + 1][y + 1] + 1
          : max(dp[x + 1][y], dp[x][y + 1]);
    }
  }
  int i = start, j = start;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] == b[j]) {
      result.add((kind: ChangeKind.context, text: a[i++]));
      j++;
    } else if (j == m ||
        (i < n &&
            dp[i - start + 1][j - start] >= dp[i - start][j - start + 1])) {
      result.add((kind: ChangeKind.remove, text: a[i++]));
    } else {
      result.add((kind: ChangeKind.add, text: b[j++]));
    }
  }
  for (final line in a.skip(n)) {
    result.add((kind: ChangeKind.context, text: line));
  }
  return result;
}

class DiffViewer extends StatelessWidget {
  const DiffViewer({
    super.key,
    required this.before,
    required this.after,
    this.filename,
    this.showLineNumbers = true,
    this.mode = DiffMode.unified,
  });
  final String before, after;
  final String? filename;
  final bool showLineNumbers;
  final DiffMode mode;
  @override
  Widget build(BuildContext context) {
    final lines = diffLines(before, after);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (filename != null)
          Text(filename!, style: Theme.of(context).textTheme.titleSmall),
        if (mode == DiffMode.unified)
          _SourceRows(numbers: showLineNumbers, lines: lines)
        else
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (final excluded in [ChangeKind.add, ChangeKind.remove])
                Expanded(
                  child: _SourceRows(
                    numbers: showLineNumbers,
                    lines: lines
                        .where((line) => line.kind != excluded)
                        .toList(),
                  ),
                ),
            ],
          ),
      ],
    );
  }
}

class _SourceRows extends StatelessWidget {
  const _SourceRows({
    required this.lines,
    required this.numbers,
    this.diff = true,
  });
  final List<DiffLine> lines;
  final bool numbers, diff;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), gap = MoleculeTheme.of(context).smallGap;
    final colors = theme.colorScheme;
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: SelectionArea(
        child: Table(
          defaultColumnWidth: const IntrinsicColumnWidth(),
          children: [
            for (final (i, line) in lines.indexed)
              TableRow(
                decoration: BoxDecoration(
                  color: switch (line.kind) {
                    ChangeKind.add => colors.tertiaryContainer,
                    ChangeKind.remove => colors.errorContainer,
                    ChangeKind.context => colors.surfaceContainer,
                  },
                ),
                children: [
                  for (final value in [
                    if (numbers) '${i + 1}',
                    if (diff)
                      switch (line.kind) {
                        ChangeKind.add => '+',
                        ChangeKind.remove => '-',
                        ChangeKind.context => ' ',
                      },
                    line.text,
                  ])
                    Padding(
                      padding: EdgeInsets.symmetric(horizontal: gap),
                      child: Text(
                        value,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: switch (line.kind) {
                            ChangeKind.add => colors.onTertiaryContainer,
                            ChangeKind.remove => colors.onErrorContainer,
                            ChangeKind.context => colors.onSurface,
                          },
                        ),
                      ),
                    ),
                ],
              ),
          ],
        ),
      ),
    );
  }
}
