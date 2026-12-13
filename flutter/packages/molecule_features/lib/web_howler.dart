import 'dart:js_interop';

import 'package:flutter/foundation.dart';

import 'src/audio.dart';
import 'src/howler.dart';

@JS('Howl')
extension type _Howl._(JSObject _) implements JSObject {
  external _Howl(JSObject config);
  external void on(String event, JSFunction listener);
  external void play();
  external void pause();
  external void stop();
  external JSAny? seek([double seconds]);
  external double duration();
  external JSAny? volume([double value]);
  external bool playing();
  external void off();
  external void unload();
}

@JS('Howler.volume')
external void _masterVolume(double value);

class _Handle implements HowlHandle {
  _Handle(this.howl);
  final _Howl howl;
  void on(String event, VoidCallback listener) => howl.on(event, listener.toJS);
  void play() => howl.play();
  void pause() => howl.pause();
  void stop() => howl.stop();
  void seek(double seconds) => howl.seek(seconds);
  double get position {
    final raw = howl.seek();
    return raw.isA<JSNumber>() ? (raw as JSNumber).toDartDouble : 0;
  }

  double get duration => howl.duration();
  double get volume => (howl.volume() as JSNumber).toDartDouble;
  set volume(double value) => howl.volume(value);
  bool get playing => howl.playing();
  void unload() {
    howl.off();
    howl.unload();
  }
}

class HowlerProvider implements AudioProvider {
  HowlerProvider({this.html5 = false, double? masterVolume}) {
    if (masterVolume != null) _masterVolume(masterVolume.clamp(0, 1));
  }
  final bool html5;
  String get name => 'howler';
  Future<AudioPlayback> createPlayer(
    List<String> sources, {
    bool autoplay = false,
    bool loop = false,
    double volume = 1,
    VoidCallback? onEnd,
    void Function(Duration, Duration)? onProgress,
  }) async {
    if (sources.isEmpty) throw ArgumentError.value(sources);
    final config =
        {
              'src': sources,
              'autoplay': autoplay,
              'loop': loop,
              'volume': volume.clamp(0, 1),
              'html5': html5,
            }.jsify()
            as JSObject;
    return HowlerPlayback(
      _Handle(_Howl(config)),
      onEnd: onEnd,
      onProgress: onProgress,
    );
  }
}
