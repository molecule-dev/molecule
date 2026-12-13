import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/src/hls.dart';
import 'package:molecule_features/src/video.dart';
import 'package:molecule_features/web_hls.dart';
import 'package:molecule_features/web_video.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Chrome decodes an HLS segment through the adaptive engine and releases it on clear', () async {
    const root = String.fromEnvironment('HLS_TEST_ORIGIN');
    expect(root, isNotEmpty);
    final script = web.HTMLScriptElement()..src = '$root/hls.js';
    final ready = script.onLoad.first;
    web.document.head!.appendChild(script);
    addTearDown(() => script.remove());
    await ready.timeout(const Duration(seconds: 8));
    final video = web.HTMLVideoElement()..muted = true;
    web.document.body!.appendChild(video);
    addTearDown(() => video.remove());
    final surface = BrowserVideoSurface(video, preferAdaptive: true);
    final player = HlsPlayer(surface);
    addTearDown(player.dispose);
    final loaded = video.onLoadedData.first;
    final source = VideoSource(Uri.parse('$root/master.m3u8'));
    player.load([source]);
    expect(player.source, same(source));
    await loaded.timeout(const Duration(seconds: 15));
    expect(video.videoWidth, 160);
    expect(video.videoHeight, 90);
    expect(video.duration, closeTo(2, 0.2));
    expect(player.qualityLevels.map((l) => l.label), ['Auto', '90p']);
    player.setQuality(0);
    player.setQuality(-1);
    player.load([]);
    expect(player.source, isNull);
    expect(player.qualityLevels, isEmpty);
    expect(video.getAttribute('src'), isNull);
  });

  test('watchBrowserCaptions switches track mode to hidden inline and restores original mode on detach', () {
    final video = web.HTMLVideoElement();
    web.document.body!.appendChild(video);
    addTearDown(() => video.remove());
    final track = video.addTextTrack('captions', 'English', 'en');
    track.mode = 'disabled';
    final seen = <String>[];
    final detach = watchBrowserCaptions(video, track, seen.add);
    expect(track.mode, 'hidden');
    expect(seen, ['']);
    detach();
    expect(track.mode, 'disabled');
  });
}
