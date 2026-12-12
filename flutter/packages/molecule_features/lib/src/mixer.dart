import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'effect_tokens.dart';

class AudioSend {
  const AudioSend(this.id, this.level, {this.label});
  final String id;
  final String? label;
  final double level;
}

class AudioChannel {
  const AudioChannel({
    required this.id,
    required this.name,
    required this.level,
    this.pan = 0,
    this.muted = false,
    this.solo = false,
    this.sends = const [],
    this.color,
  });
  final String id, name;
  final double level, pan;
  final bool muted, solo;
  final List<AudioSend> sends;
  final Color? color;
}

class ChannelChangePatch {
  const ChannelChangePatch(
    this.id, {
    this.level,
    this.pan,
    this.muted,
    this.solo,
    this.sendId,
    this.sendLevel,
  });
  final String id;
  final String? sendId;
  final double? level, pan, sendLevel;
  final bool? muted, solo;
}

double clampLevel(double level) => level.isFinite ? level.clamp(0, 1) : 0;
double clampPan(double pan) => pan.isFinite ? pan.clamp(-1, 1) : 0;

class AudioMixer extends StatelessWidget {
  const AudioMixer({
    super.key,
    required this.channels,
    this.master,
    this.onChannelChange,
    this.onMasterChange,
    this.faderHeight,
  });
  final List<AudioChannel> channels;
  final AudioChannel? master;
  final ValueChanged<ChannelChangePatch>? onChannelChange, onMasterChange;
  final double? faderHeight;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    Widget channel(
      AudioChannel c,
      ValueChanged<ChannelChangePatch>? change,
      bool master,
    ) {
      final name = master
          ? t('audioMixer.master', defaultValue: 'Master')
          : c.name;
      Widget slider(
        String key,
        String label,
        double value,
        ValueChanged<double> action, {
        bool pan = false,
      }) => Semantics(
        label: label,
        child: Slider(
          key: ValueKey('${c.id}-$key'),
          min: pan ? -1 : 0,
          max: 1,
          divisions: pan ? 200 : 100,
          value: pan ? clampPan(value) : clampLevel(value),
          activeColor: c.color,
          onChanged: change == null ? null : action,
        ),
      );
      return SizedBox(
        width: theme.largeGap * 6,
        child: Card(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(name, style: Theme.of(context).textTheme.titleMedium),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  IconButton(
                    isSelected: c.muted,
                    tooltip: t('audioMixer.button.mute', defaultValue: 'Mute'),
                    onPressed: change == null
                        ? null
                        : () =>
                              change(ChannelChangePatch(c.id, muted: !c.muted)),
                    icon: Icon(c.muted ? Icons.volume_off : Icons.volume_up),
                  ),
                  IconButton(
                    isSelected: c.solo,
                    tooltip: t('audioMixer.button.solo', defaultValue: 'Solo'),
                    onPressed: change == null
                        ? null
                        : () => change(ChannelChangePatch(c.id, solo: !c.solo)),
                    icon: const Icon(Icons.headphones),
                  ),
                ],
              ),
              SizedBox(
                height: faderHeight ?? theme.largeGap * 7,
                child: RotatedBox(
                  quarterTurns: 3,
                  child: slider(
                    'level',
                    t(
                      'audioMixer.aria.fader',
                      values: {'name': name},
                      defaultValue: '{{name}} fader',
                    ),
                    c.level,
                    (v) => change?.call(ChannelChangePatch(c.id, level: v)),
                  ),
                ),
              ),
              slider(
                'pan',
                t(
                  'audioMixer.aria.pan',
                  values: {'name': name},
                  defaultValue: '{{name}} pan',
                ),
                c.pan,
                (v) => change?.call(ChannelChangePatch(c.id, pan: v)),
                pan: true,
              ),
              for (final send in c.sends) ...[
                Text(send.label ?? send.id),
                slider(
                  'send-${send.id}',
                  send.label ?? send.id,
                  send.level,
                  (v) => change?.call(
                    ChannelChangePatch(c.id, sendId: send.id, sendLevel: v),
                  ),
                ),
              ],
            ],
          ),
        ),
      );
    }

    return Semantics(
      container: true,
      label: t('audioMixer.aria.console', defaultValue: 'Audio mixer console'),
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            for (final c in channels) channel(c, onChannelChange, false),
            if (master != null) channel(master!, onMasterChange, true),
          ],
        ),
      ),
    );
  }
}

enum EffectKind {
  eq,
  compressor,
  reverb,
  delay,
  distortion,
  gate,
  limiter,
  chorus,
  flanger,
  phaser,
}

class EffectParamSchema {
  const EffectParamSchema(
    this.id,
    this.min,
    this.max,
    this.step,
    this.defaultValue,
  );
  final String id;
  final double min, max, step, defaultValue;
}

final effectParamSchemas =
    Map<EffectKind, List<EffectParamSchema>>.unmodifiable(
      (jsonDecode(effectTokens) as Map<String, dynamic>).map(
        (key, value) => MapEntry(
          EffectKind.values.byName(key),
          List<EffectParamSchema>.unmodifiable(
            (value as List).map(
              (row) => EffectParamSchema(
                row[0] as String,
                (row[1] as num).toDouble(),
                (row[2] as num).toDouble(),
                (row[3] as num).toDouble(),
                (row[4] as num).toDouble(),
              ),
            ),
          ),
        ),
      ),
    );

class AudioEffect {
  const AudioEffect(
    this.id,
    this.kind, {
    this.enabled = true,
    this.params = const {},
  });
  final String id;
  final EffectKind kind;
  final bool enabled;
  final Map<String, double> params;
}

class EffectChangePatch {
  const EffectChangePatch(
    this.id, {
    this.enabled,
    this.paramId,
    this.paramValue,
  });
  final String id;
  final bool? enabled;
  final String? paramId;
  final double? paramValue;
}

double resolveParamValue(AudioEffect effect, EffectParamSchema schema) {
  final value = effect.params[schema.id];
  return value != null && value.isFinite
      ? value.clamp(schema.min, schema.max)
      : schema.defaultValue;
}

List<AudioEffect> reorderEffects(List<AudioEffect> effects, int from, int to) {
  if (effects.isEmpty) return effects;
  final source = from.clamp(0, effects.length - 1),
      target = to.clamp(0, effects.length - 1);
  if (source == target) return effects;
  final result = effects.toList();
  final item = result.removeAt(source);
  result.insert(target, item);
  return result;
}

class AudioEffectsRack extends StatelessWidget {
  const AudioEffectsRack({
    super.key,
    required this.effects,
    this.onChange,
    this.onReorder,
    this.onAdd,
    this.onRemove,
  });
  final List<AudioEffect> effects;
  final ValueChanged<EffectChangePatch>? onChange;
  final ValueChanged<List<AudioEffect>>? onReorder;
  final ValueChanged<EffectKind>? onAdd;
  final ValueChanged<String>? onRemove;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    String title(String id) =>
        id == 'eq' ? 'EQ' : id[0].toUpperCase() + id.substring(1);
    String kindName(EffectKind kind) =>
        t('audioEffectsRack.kind.${kind.name}', defaultValue: title(kind.name));
    Widget panel(AudioEffect effect, int index) {
      final kind = effect.kind;
      return Card(
        key: ValueKey(effect.id),
        child: Padding(
          padding: EdgeInsets.all(theme.smallGap),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  if (onReorder != null)
                    ReorderableDragStartListener(
                      index: index,
                      child: Icon(
                        Icons.drag_handle,
                        semanticLabel: t(
                          'audioEffectsRack.aria.drag',
                          defaultValue: 'Drag to reorder',
                        ),
                      ),
                    ),
                  Expanded(child: Text(kindName(kind))),
                  IconButton(
                    isSelected: !effect.enabled,
                    tooltip: t(
                      'audioEffectsRack.button.bypass',
                      defaultValue: 'Bypass',
                    ),
                    onPressed: onChange == null
                        ? null
                        : () => onChange!(
                            EffectChangePatch(
                              effect.id,
                              enabled: !effect.enabled,
                            ),
                          ),
                    icon: Icon(effect.enabled ? Icons.power : Icons.power_off),
                  ),
                  if (onRemove != null)
                    IconButton(
                      tooltip: t(
                        'audioEffectsRack.button.remove',
                        defaultValue: 'Remove effect',
                      ),
                      onPressed: () => onRemove!(effect.id),
                      icon: const Icon(Icons.delete_outline),
                    ),
                ],
              ),
              for (final schema in effectParamSchemas[kind]!)
                Row(
                  children: [
                    Text(
                      t(
                        'audioEffectsRack.param.${kind.name}.${schema.id}',
                        defaultValue: title(schema.id),
                      ),
                    ),
                    Expanded(
                      child: Slider(
                        key: ValueKey('${effect.id}-${schema.id}'),
                        min: schema.min,
                        max: schema.max,
                        divisions: ((schema.max - schema.min) / schema.step)
                            .round(),
                        value: resolveParamValue(effect, schema),
                        onChanged: onChange == null
                            ? null
                            : (v) => onChange!(
                                EffectChangePatch(
                                  effect.id,
                                  paramId: schema.id,
                                  paramValue: v,
                                ),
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

    return Semantics(
      container: true,
      label: t(
        'audioEffectsRack.aria.rack',
        defaultValue: 'Audio effects rack',
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (onAdd != null)
            PopupMenuButton<EffectKind>(
              tooltip: t(
                'audioEffectsRack.button.add',
                defaultValue: 'Add effect',
              ),
              onSelected: onAdd,
              itemBuilder: (_) => [
                for (final kind in EffectKind.values)
                  PopupMenuItem(value: kind, child: Text(kindName(kind))),
              ],
              icon: const Icon(Icons.add),
            ),
          if (effects.isEmpty)
            Text(
              t(
                'audioEffectsRack.empty',
                defaultValue: 'No effects in chain — add one to get started.',
              ),
            )
          else
            Flexible(
              child: ReorderableListView.builder(
                shrinkWrap: true,
                buildDefaultDragHandles: false,
                itemCount: effects.length,
                onReorderItem: (from, to) =>
                    onReorder?.call(reorderEffects(effects, from, to)),
                itemBuilder: (_, index) => panel(effects[index], index),
              ),
            ),
        ],
      ),
    );
  }
}
