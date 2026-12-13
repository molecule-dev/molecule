import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:flutter/foundation.dart' show ValueChanged, VoidCallback;
import 'package:web/web.dart' as web;

/// Watches a browser `<track>`'s active cue text, switching between `hidden`
/// inline and `showing` in fullscreen and restoring the original mode on detach.
VoidCallback watchBrowserCaptions(
  web.HTMLVideoElement video,
  web.TextTrack track,
  ValueChanged<String> onText,
) {
  final originalMode = track.mode;

  String readCueText() {
    final cues = track.activeCues;
    if (cues == null || cues.length == 0) return '';
    final lines = <String>[];
    for (var i = 0; i < cues.length; i++) {
      final cue = (cues as JSObject).getProperty(i.toJS);
      if (cue != null && cue.isA<web.VTTCue>()) {
        final text = (cue as web.VTTCue).text.trim();
        if (text.isNotEmpty) lines.add(text);
      }
    }
    return lines.join('\n');
  }

  void syncMode() {
    final inFullscreen = web.document.fullscreenElement == video;
    track.mode = inFullscreen ? 'showing' : 'hidden';
  }

  void handleCueChange(web.Event _) => onText(readCueText());
  void handleFullscreen(web.Event _) => syncMode();

  final cueJs = handleCueChange.toJS;
  final fsJs = handleFullscreen.toJS;

  syncMode();
  track.addEventListener('cuechange', cueJs);
  web.document.addEventListener('fullscreenchange', fsJs);
  onText(readCueText());

  return () {
    track.removeEventListener('cuechange', cueJs);
    web.document.removeEventListener('fullscreenchange', fsJs);
    track.mode = originalMode;
  };
}
