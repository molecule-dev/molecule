import 'dart:math';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum RuleType { text, number, date, select, boolean }

enum RuleArity { unary, binary, between }

class RuleOperator {
  const RuleOperator(this.id, this.label, [this.arity = RuleArity.binary]);
  final String id, label;
  final RuleArity arity;
}

const _between = RuleOperator('between', 'between', RuleArity.between);
const defaultOperators = {
  RuleType.text: [
    RuleOperator('eq', 'equals'),
    RuleOperator('neq', 'does not equal'),
    RuleOperator('contains', 'contains'),
    RuleOperator('notContains', 'does not contain'),
    RuleOperator('startsWith', 'starts with'),
    RuleOperator('endsWith', 'ends with'),
    RuleOperator('isEmpty', 'is empty', RuleArity.unary),
    RuleOperator('isNotEmpty', 'is not empty', RuleArity.unary),
  ],
  RuleType.number: [
    RuleOperator('eq', '='),
    RuleOperator('neq', '≠'),
    RuleOperator('gt', '>'),
    RuleOperator('gte', '≥'),
    RuleOperator('lt', '<'),
    RuleOperator('lte', '≤'),
    _between,
  ],
  RuleType.date: [
    RuleOperator('eq', 'on'),
    RuleOperator('before', 'before'),
    RuleOperator('after', 'after'),
    _between,
  ],
  RuleType.select: [RuleOperator('eq', 'is'), RuleOperator('neq', 'is not')],
  RuleType.boolean: [
    RuleOperator('isTrue', 'is true', RuleArity.unary),
    RuleOperator('isFalse', 'is false', RuleArity.unary),
  ],
};

class RuleField {
  const RuleField(
    this.name,
    this.label,
    this.type, {
    this.operators,
    this.options = const {},
    this.placeholder,
  });
  final String name, label;
  final RuleType type;
  final List<RuleOperator>? operators;
  final Map<String, String> options;
  final String? placeholder;
  List<RuleOperator> get choices => operators ?? defaultOperators[type]!;
  RuleOperator? operatorById(String id) =>
      choices.where((o) => o.id == id).firstOrNull;
}

final _random = Random.secure();
String _id() =>
    List.generate(8, (_) => _random.nextInt(36).toRadixString(36)).join();

sealed class Rule {
  const Rule(this.id);
  final String id;
  Map<String, Object> toJson();
  Rule replaceById(String target, Rule next) =>
      id == target ? next : _map((child) => child.replaceById(target, next));
  Rule removeById(String target) =>
      _map((child) => child.removeById(target), remove: target);
  Rule appendToGroup(String target, Rule child) =>
      this is RuleGroup && target == id
      ? (this as RuleGroup).append(child)
      : _map((node) => node.appendToGroup(target, child));
  Rule toggleGroupOp(String target) => this is RuleGroup && target == id
      ? (this as RuleGroup).toggle()
      : _map((child) => child.toggleGroupOp(target));
  Rule _map(Rule Function(Rule) change, {String? remove}) => switch (this) {
    RuleLeaf() => this,
    RuleGroup(:final children, :final any) => RuleGroup(
      id,
      any: any,
      children: [
        for (final child in children)
          if (child.id != remove) change(child),
      ],
    ),
  };
}

final class RuleLeaf extends Rule {
  const RuleLeaf(super.id, {this.field = '', this.op = '', this.value});
  factory RuleLeaf.empty() => RuleLeaf(_id());
  final String field, op;
  final Object? value;
  @override
  Map<String, Object> toJson() => {
    'kind': 'leaf',
    'id': id,
    'field': field,
    'op': op,
    'value': ?value,
  };
}

final class RuleGroup extends Rule {
  RuleGroup(super.id, {required Iterable<Rule> children, this.any = false})
    : children = List.unmodifiable(children);
  factory RuleGroup.empty({bool any = false}) =>
      RuleGroup(_id(), children: [RuleLeaf.empty()], any: any);
  final List<Rule> children;
  final bool any;
  RuleGroup append(Rule child) =>
      RuleGroup(id, children: [...children, child], any: any);
  RuleGroup toggle() => RuleGroup(id, children: children, any: !any);
  @override
  Map<String, Object> toJson() => {
    'kind': 'group',
    'id': id,
    'op': any ? 'OR' : 'AND',
    'children': [for (final child in children) child.toJson()],
  };
}

class RuleBuilder extends StatelessWidget {
  const RuleBuilder({
    super.key,
    required this.fields,
    required this.rules,
    required this.onChange,
  });
  final List<RuleField> fields;
  final Rule rules;
  final ValueChanged<Rule> onChange;
  String label(String key, String fallback) =>
      t('ruleBuilder.$key', defaultValue: fallback);
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final root = rules is RuleGroup
          ? rules as RuleGroup
          : RuleGroup('root', children: [rules]);
      final tokens = MoleculeTheme.of(context);
      Widget group(RuleGroup g) => Card(
        key: ValueKey(g.id),
        child: Padding(
          padding: EdgeInsets.all(tokens.smallGap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: tokens.smallGap,
            children: [
              Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  TextButton(
                    onPressed: () => onChange(root.toggleGroupOp(g.id)),
                    child: Text(
                      g.any ? label('op.or', 'OR') : label('op.and', 'AND'),
                      semanticsLabel: label('aria.toggleOp', 'Toggle AND / OR'),
                    ),
                  ),
                  Text(
                    g.any
                        ? label('help.anyMustMatch', 'Any condition may match')
                        : label(
                            'help.allMustMatch',
                            'All conditions must match',
                          ),
                  ),
                  if (g != root)
                    TextButton(
                      onPressed: () => onChange(root.removeById(g.id)),
                      child: Text(label('action.removeGroup', 'Remove group')),
                    ),
                ],
              ),
              for (final child in g.children)
                switch (child) {
                  RuleGroup() => group(child),
                  RuleLeaf() => leaf(child, root),
                },
              Wrap(
                children: [
                  TextButton(
                    onPressed: () =>
                        onChange(root.appendToGroup(g.id, RuleLeaf.empty())),
                    child: Text(
                      label('action.addCondition', '+ Add condition'),
                    ),
                  ),
                  TextButton(
                    onPressed: () =>
                        onChange(root.appendToGroup(g.id, RuleGroup.empty())),
                    child: Text(label('action.addGroup', '+ Add group')),
                  ),
                ],
              ),
            ],
          ),
        ),
      );
      return group(root);
    },
  );

  Widget choice(
    String name,
    String? value,
    Map<String, String> options,
    ValueChanged<String> changed,
  ) => Semantics(
    label: name,
    child: DropdownButton<String>(
      isExpanded: true,
      value: options.containsKey(value) ? value : null,
      items: [
        for (final entry in options.entries)
          DropdownMenuItem(value: entry.key, child: Text(entry.value)),
      ],
      onChanged: (v) {
        if (v != null) changed(v);
      },
    ),
  );
  Widget leaf(RuleLeaf node, RuleGroup root) {
    final field = fields.where((f) => f.name == node.field).firstOrNull;
    void replace(RuleLeaf next) => onChange(root.replaceById(node.id, next));
    void update(Object value) => replace(
      RuleLeaf(node.id, field: node.field, op: node.op, value: value),
    );
    return Column(
      key: ValueKey(node.id),
      mainAxisSize: MainAxisSize.min,
      children: [
        choice(
          label('aria.field', 'Field'),
          node.field,
          {
            '': label('field.placeholder', 'Select field…'),
            for (final f in fields) f.name: f.label,
          },
          (name) {
            final f = fields.where((entry) => entry.name == name).firstOrNull;
            replace(
              RuleLeaf(
                node.id,
                field: name,
                op: f?.choices.firstOrNull?.id ?? '',
              ),
            );
          },
        ),
        if (field != null) ...[
          choice(label('aria.operator', 'Operator'), node.op, {
            for (final o in field.choices)
              o.id: label('operator.${o.id}', o.label),
          }, (op) => replace(RuleLeaf(node.id, field: field.name, op: op))),
          KeyedSubtree(
            key: ValueKey((node.field, node.op)),
            child: editor(field, node, update),
          ),
        ],
        TextButton(
          onPressed: () => onChange(root.removeById(node.id)),
          child: Text(
            label('action.removeCondition', 'Remove'),
            semanticsLabel: label('aria.removeCondition', 'Remove condition'),
          ),
        ),
      ],
    );
  }

  Widget editor(RuleField field, RuleLeaf leaf, ValueChanged<Object> update) {
    final arity = field.operatorById(leaf.op)?.arity;
    if (arity == RuleArity.unary) return const SizedBox.shrink();
    final numeric = field.type == RuleType.number;
    final name = label('aria.value', 'Value');
    Widget input(String title, Object? current, ValueChanged<Object> changed) =>
        TextFormField(
          initialValue: current?.toString() ?? '',
          keyboardType: numeric
              ? const TextInputType.numberWithOptions(
                  decimal: true,
                  signed: true,
                )
              : field.type == RuleType.date
              ? TextInputType.datetime
              : TextInputType.text,
          decoration: InputDecoration(
            labelText: title,
            hintText: field.placeholder,
          ),
          onChanged: (v) {
            if (!numeric) {
              changed(v);
              return;
            }
            final n = num.tryParse(v.isEmpty ? '0' : v);
            if (n != null && n.isFinite) changed(n);
          },
        );
    if (arity == RuleArity.between) {
      final value = leaf.value;
      final pair = value is List && value.length == 2
          ? value
          : numeric
          ? [0, 0]
          : ['', ''];
      return Row(
        children: [
          Expanded(
            child: input(
              label('aria.valueFrom', 'From'),
              pair.first,
              (v) => update([v, pair.last]),
            ),
          ),
          Text(label('between.separator', '–')),
          Expanded(
            child: input(
              label('aria.valueTo', 'To'),
              pair.last,
              (v) => update([pair.first, v]),
            ),
          ),
        ],
      );
    }
    if (field.type == RuleType.select)
      return choice(name, leaf.value?.toString(), field.options, update);
    if (field.type == RuleType.boolean)
      return choice(name, leaf.value?.toString(), {
        'true': label('boolean.true', 'true'),
        'false': label('boolean.false', 'false'),
      }, (v) => update(v == 'true'));
    return input(name, leaf.value, update);
  }
}
