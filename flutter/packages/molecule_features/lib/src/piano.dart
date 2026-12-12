import 'dart:math' show max, min;

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum PianoRollSnap {
  sixteenth(.25),
  eighth(.5),
  quarter(1),
  half(2),
  whole(4);

  const PianoRollSnap(this.beats);
  final double beats;
}

double snapBeat(double beat, PianoRollSnap snap) =>
    beat.isFinite ? max(0, (beat / snap.beats).floor() * snap.beats) : 0;
double snapBeatRound(double beat, PianoRollSnap snap) =>
    beat.isFinite ? max(0, (beat / snap.beats).round() * snap.beats) : 0;
double pixelsToBeats(double pixels, double scale) =>
    pixels / (scale > 0 ? scale : 1);
double beatsToPixels(double beats, double scale) =>
    beats * (scale > 0 ? scale : 1);
int yToPitch(double y, double height, int high, int low) =>
    (high - (y / (height > 0 ? height : 1)).floor()).clamp(low, high);
double pitchToY(int pitch, double height, int high) => (high - pitch) * height;
bool isBlackKey(int pitch) => const {1, 3, 6, 8, 10}.contains(pitch % 12);
String pitchLabel(int pitch) {
  const notes = [
    'C',
    'C#',
    'D',
    'D#',
    'E',
    'F',
    'F#',
    'G',
    'G#',
    'A',
    'A#',
    'B',
  ];
  return '${notes[pitch % 12]}${(pitch / 12).floor() - 1}';
}

class MidiNote {
  const MidiNote({
    required this.id,
    required this.pitch,
    required this.startBeat,
    required this.durationBeats,
    this.velocity = 96,
  });
  final String id;
  final int pitch, velocity;
  final double startBeat, durationBeats;
}

class PianoRoll extends StatefulWidget {
  const PianoRoll({
    super.key,
    required this.notes,
    this.pixelsPerBeat = 80,
    this.noteHeight = 20,
    this.lowestPitch = 21,
    this.highestPitch = 108,
    this.snap = PianoRollSnap.sixteenth,
    this.beatsCount,
    this.onNoteAdd,
    this.onNoteMove,
    this.onNoteResize,
    this.onNoteDelete,
  }) : assert(pixelsPerBeat > 0 && noteHeight > 0);
  final List<MidiNote> notes;
  final double pixelsPerBeat, noteHeight;
  final int lowestPitch, highestPitch;
  final PianoRollSnap snap;
  final int? beatsCount;
  final ValueChanged<MidiNote>? onNoteAdd;
  final void Function(String, double, int)? onNoteMove;
  final void Function(String, double)? onNoteResize;
  final ValueChanged<String>? onNoteDelete;
  @override
  State<PianoRoll> createState() => _RollState();
}

class _RollState extends State<PianoRoll> {
  final focus = FocusNode();
  final vertical = ScrollController(), horizontal = ScrollController();
  static int _next = 0;
  int get high => max(widget.highestPitch, widget.lowestPitch);
  int get low => min(widget.highestPitch, widget.lowestPitch);
  double get scale => widget.pixelsPerBeat;
  double get height => widget.noteHeight;
  double get step => widget.snap.beats;
  int get beats => max(
    1,
    widget.beatsCount ??
        widget.notes.fold<int>(
          16,
          (n, note) => max(n, (note.startBeat + note.durationBeats + 4).ceil()),
        ),
  );
  late int pitch = high;
  double beat = 0;
  @override
  void dispose() {
    focus.dispose();
    vertical.dispose();
    horizontal.dispose();
    super.dispose();
  }

  void place() {
    final ids = widget.notes.map((n) => n.id).toSet();
    String id;
    do {
      id = 'note-${_next++}';
    } while (ids.contains(id));
    widget.onNoteAdd?.call(
      MidiNote(id: id, pitch: pitch, startBeat: beat, durationBeats: step),
    );
  }

  void position(double next, int key) {
    setState(() {
      beat = next.clamp(0, max(0, beats - step));
      pitch = key.clamp(low, high);
    });
  }

  void reveal(ScrollController controller, double point, double size) {
    if (!controller.hasClients) return;
    final pos = controller.position;
    if (point < pos.pixels || point + size > pos.pixels + pos.viewportDimension)
      controller.jumpTo(
        (point - pos.viewportDimension / 2).clamp(0, pos.maxScrollExtent),
      );
  }

  KeyEventResult key(FocusNode node, KeyEvent e) {
    final keyboard = HardwareKeyboard.instance;
    if (widget.onNoteAdd == null ||
        e is KeyUpEvent ||
        keyboard.isAltPressed ||
        keyboard.isControlPressed ||
        keyboard.isMetaPressed)
      return KeyEventResult.ignored;
    switch (e.logicalKey) {
      case LogicalKeyboardKey.arrowLeft:
        position(beat - step, pitch);
      case LogicalKeyboardKey.arrowRight:
        position(beat + step, pitch);
      case LogicalKeyboardKey.arrowDown:
        position(beat, pitch - 1);
      case LogicalKeyboardKey.arrowUp:
        position(beat, pitch + 1);
      case LogicalKeyboardKey.enter:
      case LogicalKeyboardKey.space:
        if (e is KeyDownEvent) place();
      default:
        return KeyEventResult.ignored;
    }
    reveal(horizontal, beat * scale, step * scale);
    reveal(vertical, pitchToY(pitch, height, high), height);
    return KeyEventResult.handled;
  }

  final _drags = <(String, bool), (Offset, MidiNote)>{};
  Widget noteTile(MidiNote note) {
    final width = max(1.0, scale * note.durationBeats);
    final colors = Theme.of(context).colorScheme;
    Widget drag(bool resize, Widget child) {
      final id = (note.id, resize);
      return GestureDetector(
        key: ValueKey('${resize ? 'resize' : 'move'}-${note.id}'),
        behavior: HitTestBehavior.opaque,
        onSecondaryTap: widget.onNoteDelete == null
            ? null
            : () => widget.onNoteDelete!(note.id),
        onLongPress: widget.onNoteDelete == null
            ? null
            : () => widget.onNoteDelete!(note.id),
        onPanDown: (e) {
          _drags[id] = (e.globalPosition, note);
        },
        onPanCancel: () => _drags.remove(id),
        onPanEnd: (_) => _drags.remove(id),
        onPanUpdate: (e) {
          final drag = _drags[id];
          if (drag == null) return;
          final delta = e.globalPosition - drag.$1, source = drag.$2;
          if (max(delta.dx.abs(), delta.dy.abs()) < 3) return;
          final shift = pixelsToBeats(delta.dx, scale);
          if (resize) {
            widget.onNoteResize?.call(
              source.id,
              max(
                1 / 32,
                snapBeatRound(source.durationBeats + shift, widget.snap),
              ),
            );
          } else {
            widget.onNoteMove?.call(
              source.id,
              snapBeatRound(source.startBeat + shift, widget.snap),
              (source.pitch - (delta.dy / height).round()).clamp(low, high),
            );
          }
        },
        child: child,
      );
    }

    return Positioned(
      key: ValueKey(note.id),
      left: note.startBeat * scale,
      top: pitchToY(note.pitch, height, high),
      width: width,
      height: height,
      child: Semantics(
        label:
            '${pitchLabel(note.pitch)} · ${note.startBeat} · ${note.durationBeats}',
        child: ColoredBox(
          color: Color.lerp(
            colors.secondaryContainer,
            colors.primary,
            note.velocity.clamp(0, 127) / 127,
          )!,
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Expanded(child: drag(false, const SizedBox.expand())),
              if (widget.onNoteResize != null)
                SizedBox(
                  width: min(width / 2, MoleculeTheme.of(context).gap),
                  child: drag(
                    true,
                    Semantics(
                      label: t(
                        'pianoRoll.aria.resize',
                        defaultValue: 'Resize note',
                      ),
                      child: ColoredBox(color: colors.tertiary),
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final styles = Theme.of(context),
        colors = styles.colorScheme,
        theme = MoleculeTheme.of(context);
    final width = beats * scale;
    final rows = high - low + 1;
    return Semantics(
      container: true,
      label: t('pianoRoll.aria.roll', defaultValue: 'Piano roll'),
      child: SingleChildScrollView(
        controller: vertical,
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SizedBox(
              width: theme.largeGap * 2,
              child: Semantics(
                label: t('pianoRoll.aria.keys', defaultValue: 'Piano keys'),
                child: Column(
                  children: [
                    for (int n = high; n >= low; n--)
                      Container(
                        height: height,
                        alignment: Alignment.center,
                        color: isBlackKey(n)
                            ? colors.inverseSurface
                            : colors.surface,
                        child: Text(
                          pitchLabel(n),
                          style: styles.textTheme.labelSmall?.copyWith(
                            color: isBlackKey(n)
                                ? colors.onInverseSurface
                                : colors.onSurface,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
            ),
            Expanded(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                controller: horizontal,
                child: SizedBox(
                  width: width,
                  height: rows * height,
                  child: Stack(
                    children: [
                      Positioned.fill(
                        child: Semantics(
                          label: t(
                            'pianoRoll.aria.grid',
                            defaultValue: 'Note grid',
                          ),
                          value: '${pitchLabel(pitch)} · $beat',
                          child: Focus(
                            focusNode: focus,
                            onKeyEvent: key,
                            onFocusChange: (_) {
                              if (mounted) setState(() {});
                            },
                            child: GestureDetector(
                              behavior: HitTestBehavior.opaque,
                              onTapUp: widget.onNoteAdd == null
                                  ? null
                                  : (e) {
                                      focus.requestFocus();
                                      position(
                                        snapBeat(
                                          pixelsToBeats(
                                            e.localPosition.dx,
                                            scale,
                                          ),
                                          widget.snap,
                                        ),
                                        yToPitch(
                                          e.localPosition.dy,
                                          height,
                                          high,
                                          low,
                                        ),
                                      );
                                      place();
                                    },
                              child: Stack(
                                children: [
                                  for (int i = 0; i < rows; i++)
                                    Positioned(
                                      top: i * height,
                                      height: height,
                                      left: 0,
                                      right: 0,
                                      child: DecoratedBox(
                                        decoration: BoxDecoration(
                                          color: isBlackKey(high - i)
                                              ? colors.surfaceContainerHigh
                                              : colors.surfaceContainerLow,
                                          border: Border(
                                            bottom: BorderSide(
                                              color: colors.outlineVariant,
                                            ),
                                          ),
                                        ),
                                      ),
                                    ),
                                  for (int i = 0; i < beats; i++)
                                    Positioned(
                                      left: i * scale,
                                      top: 0,
                                      bottom: 0,
                                      child: VerticalDivider(
                                        width: theme.dotOffset,
                                      ),
                                    ),
                                  if (focus.hasFocus)
                                    Positioned(
                                      left: beat * scale,
                                      top: pitchToY(pitch, height, high),
                                      width: step * scale,
                                      height: height,
                                      child: DecoratedBox(
                                        decoration: BoxDecoration(
                                          border: Border.all(
                                            color: colors.primary,
                                          ),
                                        ),
                                      ),
                                    ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                      for (final note in widget.notes) noteTile(note),
                    ],
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
