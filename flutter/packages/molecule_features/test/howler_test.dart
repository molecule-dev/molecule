import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/howler.dart';

class _Handle implements HowlHandle {
  final events = <String, void Function()>{};
  bool playing = false;
  int unloaded = 0;
  double volume = 1, duration = 3, position = 0;
  void on(String event, void Function() handler) {
    events[event] = handler;
  }

  void play() {
    playing = true;
    events['play']!();
  }

  void pause() {
    playing = false;
    events['pause']!();
  }

  void stop() {
    playing = false;
    position = 0;
    events['stop']!();
  }

  void seek(double value) {
    position = value;
  }

  void unload() {
    unloaded++;
  }
}

void main() {
  testWidgets(
    'Howler updates progress only during playback, clamps controls and unloads once',
    (tester) async {
      final handle = _Handle();
      final positions = <Duration>[];
      int ended = 0;
      final player = HowlerPlayback(
        handle,
        onProgress: (value, _) => positions.add(value),
        onEnd: () => ended++,
      );
      await player.play();
      handle.position = 1.5;
      await tester.pump(const Duration(milliseconds: 35));
      expect(positions.last, const Duration(milliseconds: 1500));
      expect(player.duration, const Duration(seconds: 3));
      await player.pause();
      final count = positions.length;
      await tester.pump(const Duration(milliseconds: 50));
      expect(positions, hasLength(count));
      await player.seek(const Duration(seconds: -2));
      expect(handle.position, 0);
      await player.setVolume(2);
      expect(handle.volume, 1);
      await player.setVolume(-1);
      expect(handle.volume, 0);
      await player.play();
      handle.events['end']!();
      expect(ended, 1);
      await player.destroy();
      await player.destroy();
      expect(handle.unloaded, 1);
      handle.events['end']!();
      expect(ended, 1);
    },
  );
}
