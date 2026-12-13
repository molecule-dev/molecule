import 'dart:math' show Random;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'sharing.dart';

enum PasswordOption {
  uppercase('Uppercase (A-Z)', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
  lowercase('Lowercase (a-z)', 'abcdefghijklmnopqrstuvwxyz'),
  digits('Digits (0-9)', '0123456789'),
  symbols('Symbols (!@#…)', '!@#\$%^&*()-_=+[]{};:,.<>/?'),
  noSimilar('Skip similar (0/O/1/l/I)', '0Oo1lI'),
  noAmbiguous('Skip ambiguous characters', " '\"\u0060~");

  const PasswordOption(this.label, this.characters);
  final String label, characters;
}

const defaultCharset = {
  PasswordOption.uppercase,
  PasswordOption.lowercase,
  PasswordOption.digits,
  PasswordOption.symbols,
};
String buildCharset(Set<PasswordOption> options) {
  final pool = <String>{
    for (final option in defaultCharset)
      if (options.contains(option)) ...option.characters.split(''),
  };
  if (pool.isEmpty)
    pool.addAll(
      (PasswordOption.lowercase.characters + PasswordOption.digits.characters)
          .split(''),
    );
  for (final skip in [PasswordOption.noSimilar, PasswordOption.noAmbiguous]) {
    if (options.contains(skip)) pool.removeAll(skip.characters.split(''));
  }
  return pool.join();
}

String generatePassword(
  int length, [
  Set<PasswordOption> options = defaultCharset,
]) {
  final random = Random.secure(), pool = buildCharset(options);
  return List.generate(
    length.clamp(8, 64),
    (_) => pool[random.nextInt(pool.length)],
  ).join();
}

Future<void> _writeClipboard(String value) =>
    Clipboard.setData(ClipboardData(text: value));

class PasswordGenerator extends StatefulWidget {
  const PasswordGenerator({
    super.key,
    this.defaultLength = 20,
    this.defaultCharset = const {
      PasswordOption.uppercase,
      PasswordOption.lowercase,
      PasswordOption.digits,
      PasswordOption.symbols,
    },
    this.onPick,
    this.autoCopy = false,
    this.ariaLabel,
    this.write = _writeClipboard,
  });
  final int defaultLength;
  final Set<PasswordOption> defaultCharset;
  final ValueChanged<String>? onPick;
  final bool autoCopy;
  final String? ariaLabel;
  final ClipboardWriter write;
  @override
  State<PasswordGenerator> createState() => _GeneratorState();
}

class _GeneratorState extends State<PasswordGenerator> {
  late int length = widget.defaultLength.clamp(8, 64);
  late final charset = {...widget.defaultCharset};
  late String password;
  final copyKey = GlobalKey<CopyButtonState>();
  void refresh() {
    password = generatePassword(length, charset);
    if (widget.autoCopy) {
      final current = password;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && current == password && widget.autoCopy)
          copyKey.currentState?.copy();
      });
    }
  }

  @override
  void initState() {
    super.initState();
    refresh();
  }

  @override
  void didUpdateWidget(PasswordGenerator oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.autoCopy != oldWidget.autoCopy) refresh();
  }

  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      Semantics(
        label:
            widget.ariaLabel ??
            t(
              'password-generator.readoutLabel',
              defaultValue: 'Generated password',
            ),
        child: SelectableText(password),
      ),
      Wrap(
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          CopyButton(
            password,
            key: copyKey,
            prefix: 'password-generator',
            write: widget.write,
          ),
          OutlinedButton(
            onPressed: () => setState(refresh),
            child: Text(
              t('password-generator.regenerate', defaultValue: 'Regenerate'),
            ),
          ),
          if (widget.onPick != null)
            FilledButton(
              onPressed: () => widget.onPick!(password),
              child: Text(
                t('password-generator.pick', defaultValue: 'Use this password'),
              ),
            ),
        ],
      ),
      Text(
        t(
          'password-generator.length',
          values: {'length': length},
          defaultValue: 'Length: {{length}}',
        ),
      ),
      Semantics(
        label: t(
          'password-generator.lengthLabel',
          defaultValue: 'Password length',
        ),
        child: Slider(
          min: 8,
          max: 64,
          divisions: 56,
          value: length.toDouble(),
          onChanged: (v) {
            if (v.round() == length) return;
            setState(() {
              length = v.round();
              refresh();
            });
          },
        ),
      ),
      for (final option in PasswordOption.values)
        CheckboxListTile(
          dense: true,
          title: Text(
            t(
              'password-generator.toggle.${option.name}',
              defaultValue: option.label,
            ),
          ),
          value: charset.contains(option),
          onChanged: (v) => setState(() {
            if (v == true) {
              charset.add(option);
            } else {
              charset.remove(option);
            }
            refresh();
          }),
        ),
    ],
  );
}

class SecretRowData {
  const SecretRowData({
    required this.id,
    required this.key,
    required this.value,
    this.version,
    this.daysUntilRotation,
    this.lastRotatedAt,
    this.description,
  });
  final String id, key, value;
  final int? daysUntilRotation;
  final Widget? version, lastRotatedAt, description;
}

class SecretRow extends StatefulWidget {
  const SecretRow({
    super.key,
    required this.secret,
    this.onRotate,
    this.onDelete,
    this.maskChar = '•',
    this.write = _writeClipboard,
  });
  final SecretRowData secret;
  final ValueChanged<SecretRowData>? onRotate, onDelete;
  final String maskChar;
  final ClipboardWriter write;
  @override
  State<SecretRow> createState() => _SecretState();
}

class _SecretState extends State<SecretRow> {
  bool visible = false;
  @override
  void didUpdateWidget(SecretRow oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.secret.id != widget.secret.id ||
        oldWidget.secret.value != widget.secret.value)
      visible = false;
  }

  @override
  Widget build(BuildContext context) {
    final item = widget.secret, days = item.daysUntilRotation;
    final gap = MoleculeTheme.of(context).smallGap;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: gap,
          children: [
            Text(item.key, style: Theme.of(context).textTheme.titleMedium),
            ?item.version,
            if (days != null)
              days < 0
                  ? Text(
                      t('secretRow.expired', defaultValue: 'Expired'),
                      style: Theme.of(context).textTheme.labelLarge?.copyWith(
                        color: Theme.of(context).colorScheme.error,
                      ),
                    )
                  : Text(
                      t(
                        'secretRow.rotateIn',
                        values: {'days': days},
                        defaultValue: 'Rotate in {{days}}d',
                      ),
                    ),
            if (item.lastRotatedAt != null) ...[
              Text(t('secretRow.lastRotated', defaultValue: 'Last rotated')),
              item.lastRotatedAt!,
            ],
          ],
        ),
        ?item.description,
        Text(
          visible
              ? item.value
              : widget.maskChar * item.value.length.clamp(8, 24),
        ),
        Wrap(
          spacing: gap,
          children: [
            TextButton(
              onPressed: () => setState(() => visible = !visible),
              child: Text(
                visible
                    ? t('secretRow.hide', defaultValue: 'Hide')
                    : t('secretRow.show', defaultValue: 'Show'),
              ),
            ),
            CopyButton(item.value, prefix: 'secretRow', write: widget.write),
            if (widget.onRotate != null)
              TextButton(
                onPressed: () => widget.onRotate!(item),
                child: Text(t('secretRow.rotate', defaultValue: 'Rotate')),
              ),
            if (widget.onDelete != null)
              TextButton(
                onPressed: () => widget.onDelete!(item),
                child: Text(t('secretRow.delete', defaultValue: 'Delete')),
              ),
          ],
        ),
      ],
    );
  }
}
