import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
void main() {
  test('piano roll quantizes addition and movement separately and translates MIDI pitches', () {
    expect(pitchLabel(60), 'C4');
    expect(pitchLabel(61), 'C#4');
    expect(isBlackKey(61), isTrue);
    expect(isBlackKey(60), isFalse);
    expect(snapBeat(.49, PianoRollSnap.sixteenth), .25);
    expect(snapBeatRound(.49, PianoRollSnap.sixteenth), .5);
    expect(snapBeat(-1, PianoRollSnap.whole), 0);
    expect(yToPitch(900, 20, 80, 40), 40);
    expect(pitchToY(75, 20, 80), 100);
    expect(pixelsToBeats(beatsToPixels(2, 80), 80), 2);
  });
  testWidgets(
    'piano roll paints notes by pointer and keyboard and suppresses key repeats',
    (tester) async {
      final notes = <MidiNote>[];
      await tester.pumpWidget(
        host(
          PianoRoll(
            notes: const [],
            highestPitch: 64,
            lowestPitch: 60,
            beatsCount: 6,
            onNoteAdd: notes.add,
          ),
        ),
      );
      final grid = find.bySemanticsLabel(RegExp('Note grid'));
      await tester.tapAt(tester.getTopLeft(grid) + const Offset(43, 25));
      await tester.pump();
      expect(notes.single.startBeat, .5);
      expect(notes.single.pitch, 63);
      expect(notes.single.durationBeats, .25);
      expect(notes.single.velocity, 96);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.sendKeyDownEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyRepeatEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(notes, hasLength(2));
      expect(notes.last.startBeat, .75);
      expect(notes.last.pitch, 62);
      expect(notes.last.id, isNot(notes.first.id));
    },
  );
  testWidgets(
    'piano roll moves and resizes independently and supports long press deletion',
    (tester) async {
      final moves = <(String, double, int)>[],
          sizes = <double>[],
          deleted = <String>[];
      await tester.pumpWidget(
        host(
          PianoRoll(
            notes: const [
              MidiNote(id: 'a', pitch: 63, startBeat: 1, durationBeats: 2),
            ],
            highestPitch: 64,
            lowestPitch: 60,
            beatsCount: 6,
            onNoteMove: (id, v, p) => moves.add((id, v, p)),
            onNoteResize: (_, v) => sizes.add(v),
            onNoteDelete: deleted.add,
          ),
        ),
      );
      final body = find.byKey(const ValueKey('move-a'));
      await tester.drag(body, const Offset(40, 20));
      await tester.pumpAndSettle();
      expect(moves.last, ('a', 1.5, 62));
      await tester.drag(
        find.byKey(const ValueKey('resize-a')),
        const Offset(-200, 0),
      );
      await tester.pumpAndSettle();
      expect(sizes.last, 1 / 32);
      await tester.longPress(body);
      expect(deleted, ['a']);
    },
  );
  testWidgets(
    'video call controls delegate independent device and leave actions with state labels',
    (tester) async {
      final events = <String>[];
      await tester.pumpWidget(
        host(
          VideoCallControls(
            audioEnabled: true,
            videoEnabled: false,
            screenSharing: true,
            onToggleAudio: () => events.add('mic'),
            onToggleVideo: () => events.add('camera'),
            onToggleScreenShare: () => events.add('share'),
            onLeave: () => events.add('leave'),
            extraControls: const Text('Chat'),
          ),
        ),
      );
      for (final label in ['Mute microphone', 'Start video', 'Stop sharing']) {
        await tester.tap(find.byTooltip(label));
      }
      expect(find.text('Chat'), findsOneWidget);
      await tester.tap(find.text('Leave'));
      expect(events, ['mic', 'camera', 'share', 'leave']);
    },
  );
  testWidgets(
    'video call participant prioritizes video and renders local mute and raised hand indicators',
    (tester) async {
      Widget view(Widget? video) => host(
        ParticipantTile(
          name: const Text('Ali'),
          videoSlot: video,
          avatarSlot: const Text('Avatar'),
          isLocal: true,
          audioEnabled: false,
          handRaised: true,
          speaking: true,
        ),
      );
      await tester.pumpWidget(view(const Text('Stream')));
      expect(find.text('Stream'), findsOneWidget);
      expect(find.text('Avatar'), findsNothing);
      expect(find.text('(you)'), findsOneWidget);
      expect(find.byIcon(Icons.mic_off), findsOneWidget);
      expect(find.byIcon(Icons.front_hand), findsOneWidget);
      await tester.pumpWidget(view(null));
      expect(find.text('Avatar'), findsOneWidget);
    },
  );
}
