import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'dropzone.dart';

enum SurveyKind {
  single,
  multiple,
  trueFalse,
  shortText,
  longText,
  numeric,
  rating,
  nps,
  date,
  fileUpload,
  matrix,
}

class SurveyQuestionDef {
  const SurveyQuestionDef(
    this.id,
    this.kind,
    this.prompt, {
    this.description,
    this.helpText,
    this.required = false,
    this.options = const {},
    this.trueLabel,
    this.falseLabel,
    this.placeholder,
    this.maxLength,
    this.rows = 4,
    this.min,
    this.max,
    this.step,
    this.unit,
    this.lowLabel,
    this.highLabel,
    this.earliest,
    this.latest,
    this.accept,
    this.multiple = false,
    this.maxSize,
    this.matrixRows = const {},
  });
  final String id, prompt;
  final SurveyKind kind;
  final String? description,
      helpText,
      trueLabel,
      falseLabel,
      placeholder,
      unit,
      lowLabel,
      highLabel,
      accept;
  final Map<String, String> options, matrixRows;
  final int? maxSize, maxLength;
  final int rows;
  final bool required, multiple;
  final num? min, max, step;
  final DateTime? earliest, latest;
}

bool hasSurveyAnswer(SurveyKind kind, Object? value) => switch (kind) {
  SurveyKind.multiple ||
  SurveyKind.fileUpload => value is List && value.isNotEmpty,
  SurveyKind.matrix => value is Map && value.isNotEmpty,
  SurveyKind.numeric ||
  SurveyKind.rating ||
  SurveyKind.nps => value is num && value.isFinite,
  SurveyKind.trueFalse => value is bool,
  _ => value is String && value.trim().isNotEmpty,
};

class SurveyQuestion extends StatefulWidget {
  const SurveyQuestion({
    super.key,
    required this.question,
    this.value,
    this.onChange,
    this.onSubmit,
    this.readOnly = false,
  });
  final SurveyQuestionDef question;
  final Object? value;
  final ValueChanged<Object?>? onChange, onSubmit;
  final bool readOnly;
  @override
  State<SurveyQuestion> createState() => _SurveyState();
}

class _SurveyState extends State<SurveyQuestion> {
  SurveyQuestionDef get q => widget.question;
  late Object? answer = widget.value;
  late final text = TextEditingController(text: answer?.toString() ?? '');
  String? error;
  @override
  void didUpdateWidget(SurveyQuestion oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.question.id != q.id ||
        oldWidget.question.kind != q.kind ||
        oldWidget.value != widget.value && widget.value != answer) {
      answer = widget.value;
      error = null;
      text.text = answer?.toString() ?? '';
    }
  }

  @override
  void dispose() {
    text.dispose();
    super.dispose();
  }

  void change(Object value) {
    if (widget.readOnly) return;
    setState(() {
      answer = value;
      error = null;
    });
    widget.onChange?.call(value);
  }

  void submit() {
    if (q.required && !hasSurveyAnswer(q.kind, answer)) {
      setState(
        () => error = t(
          'surveyQuestion.required',
          defaultValue: 'This question requires an answer.',
        ),
      );
      return;
    }
    if (q.kind == SurveyKind.numeric && answer is num) {
      final n = answer as num;
      if (!n.isFinite ||
          q.min != null && n < q.min! ||
          q.max != null && n > q.max! ||
          q.step != null &&
              q.step! > 0 &&
              (((n - (q.min ?? 0)) / q.step!) -
                          ((n - (q.min ?? 0)) / q.step!).round())
                      .abs() >
                  1e-8) {
        setState(
          () => error = t(
            'surveyQuestion.invalidNumber',
            defaultValue: 'Enter a valid number.',
          ),
        );
        return;
      }
    }
    widget.onSubmit?.call(answer);
  }

  Future<void> pickDate() async {
    final id = q.id;
    final start = q.earliest ?? DateTime(1),
        end = q.latest ?? DateTime(9999, 12, 31);
    final value = DateTime.tryParse(answer?.toString() ?? '') ?? DateTime.now();
    final selected = await showDatePicker(
      context: context,
      initialDate: value.isBefore(start)
          ? start
          : value.isAfter(end)
          ? end
          : value,
      firstDate: start,
      lastDate: end,
    );
    if (mounted && q.id == id && selected != null)
      change(selected.toIso8601String().split('T').first);
  }

  Widget _scale() {
    final nps = q.kind == SurveyKind.nps;
    final min = nps ? 0 : q.min?.toInt() ?? 1,
        max = nps ? 10 : q.max?.toInt() ?? 5;
    final low =
        q.lowLabel ??
        (nps
            ? t('surveyQuestion.nps.low', defaultValue: 'Not at all likely')
            : null);
    final high =
        q.highLabel ??
        (nps
            ? t('surveyQuestion.nps.high', defaultValue: 'Extremely likely')
            : null);
    return Wrap(
      spacing: MoleculeTheme.of(context).smallGap,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (low != null) Text(low),
        for (int i = min; i <= max; i++)
          ChoiceChip(
            label: Text('$i'),
            selected: answer == i,
            onSelected: widget.readOnly ? null : (_) => change(i),
          ),
        if (high != null) Text(high),
      ],
    );
  }

  Widget _input() {
    final disabled = widget.readOnly;
    switch (q.kind) {
      case SurveyKind.single:
      case SurveyKind.trueFalse:
        final choices = <Object, String>{
          if (q.kind == SurveyKind.single)
            ...q.options
          else ...{
            true:
                q.trueLabel ??
                t('surveyQuestion.trueFalse.true', defaultValue: 'True'),
            false:
                q.falseLabel ??
                t('surveyQuestion.trueFalse.false', defaultValue: 'False'),
          },
        };
        return RadioGroup<Object>(
          groupValue: answer,
          onChanged: (v) {
            if (v != null) change(v);
          },
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final option in choices.entries)
                RadioListTile<Object>(
                  value: option.key,
                  title: Text(option.value),
                  enabled: !disabled,
                ),
            ],
          ),
        );
      case SurveyKind.multiple:
        final selected = List<String>.of(answer as List<String>? ?? const []);
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final option in q.options.entries)
              CheckboxListTile(
                value: selected.contains(option.key),
                title: Text(option.value),
                onChanged: disabled
                    ? null
                    : (checked) {
                        final next = selected.toList();
                        if (checked == true) {
                          next.add(option.key);
                        } else {
                          next.remove(option.key);
                        }
                        change(next);
                      },
              ),
          ],
        );
      case SurveyKind.shortText:
      case SurveyKind.longText:
      case SurveyKind.numeric:
        final numeric = q.kind == SurveyKind.numeric;
        return TextField(
          controller: text,
          readOnly: disabled,
          maxLength: q.maxLength,
          maxLines: q.kind == SurveyKind.longText ? q.rows : 1,
          keyboardType: numeric
              ? const TextInputType.numberWithOptions(
                  decimal: true,
                  signed: true,
                )
              : null,
          decoration: InputDecoration(
            labelText: q.prompt,
            hintText: q.placeholder,
            suffixText: q.unit,
          ),
          onChanged: (v) => change(numeric ? num.tryParse(v) ?? '' : v),
        );
      case SurveyKind.nps:
      case SurveyKind.rating:
        return _scale();
      case SurveyKind.date:
        return OutlinedButton.icon(
          onPressed: disabled ? null : pickDate,
          icon: const Icon(Icons.calendar_today),
          label: Text(
            answer?.toString() ??
                MaterialLocalizations.of(context).dateInputLabel,
          ),
        );
      case SurveyKind.fileUpload:
        final files = answer as List<PlatformFile>? ?? const [];
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            FileDropzone(
              key: ValueKey(q.id),
              accept: q.accept,
              multiple: q.multiple,
              maxSize: q.maxSize,
              disabled: disabled,
              onFiles: change,
            ),
            if (files.isEmpty)
              Text(
                t(
                  'surveyQuestion.file.noFiles',
                  defaultValue: 'No files selected.',
                ),
              ),
            for (final file in files) Text(file.name),
          ],
        );
      case SurveyKind.matrix:
        final selected = answer as Map<String, String>? ?? const {};
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (final row in q.matrixRows.entries)
              Semantics(
                container: true,
                label: row.value,
                child: RadioGroup<String>(
                  groupValue: selected[row.key],
                  onChanged: (value) {
                    if (value != null) change({...selected, row.key: value});
                  },
                  child: Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(row.value),
                      for (final column in q.options.entries)
                        Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Semantics(
                              label: column.value,
                              child: Radio<String>(
                                value: column.key,
                                enabled: !disabled,
                              ),
                            ),
                            Text(column.value),
                          ],
                        ),
                    ],
                  ),
                ),
              ),
          ],
        );
    }
  }

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    mainAxisSize: MainAxisSize.min,
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      Semantics(
        header: true,
        child: Wrap(
          children: [
            Text(q.prompt, style: Theme.of(context).textTheme.titleMedium),
            if (q.required)
              Text(
                ' *',
                semanticsLabel: t(
                  'surveyQuestion.requiredIndicator',
                  defaultValue: 'required',
                ),
              ),
          ],
        ),
      ),
      if (q.description != null) Text(q.description!),
      _input(),
      if (q.helpText != null) Text(q.helpText!),
      if (error != null)
        Semantics(
          liveRegion: true,
          child: Text(
            error!,
            style: Theme.of(context).textTheme.bodyMedium
                ?.copyWith(color: Theme.of(context).colorScheme.error),
          ),
        ),
      if (!widget.readOnly && widget.onSubmit != null)
        FilledButton(
          onPressed: submit,
          child: Text(t('surveyQuestion.submit', defaultValue: 'Submit')),
        ),
    ],
  );
}
