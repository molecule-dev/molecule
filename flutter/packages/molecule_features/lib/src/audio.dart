import 'dart:async';
import 'dart:convert';

import 'package:audioplayers/audioplayers.dart' as sound;
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:video_player/video_player.dart' show WebVTTCaptionFile;

const audioBond = Bond<AudioProvider>('audio');

abstract interface class AudioProvider {
  String get name;
  Future<AudioPlayback> createPlayer(
    List<String> sources, {
    bool autoplay,
    bool loop,
    double volume,
    VoidCallback? onEnd,
    void Function(Duration, Duration)? onProgress,
  });
}

class NativeAudioProvider implements AudioProvider {
  const NativeAudioProvider({this.create});
  final sound.AudioPlayer Function()? create;
  @override
  String get name => 'audioplayers';
  @override
  Future<AudioPlayback> createPlayer(
    List<String> sources, {
    bool autoplay = false,
    bool loop = false,
    double volume = 1,
    VoidCallback? onEnd,
    void Function(Duration, Duration)? onProgress,
  }) async {
    if (sources.isEmpty)
      throw ArgumentError('At least one audio source is required');
    for (final (index, src) in sources.indexed) {
      final player = AudioPlayback._(
        create?.call() ?? sound.AudioPlayer(),
        onEnd,
        onProgress,
      );
      try {
        await player._backend.setReleaseMode(
          loop ? sound.ReleaseMode.loop : sound.ReleaseMode.stop,
        );
        await player.setVolume(volume);
        final uri = Uri.parse(src);
        final sound.Source source = switch (uri.scheme) {
          'asset' => sound.AssetSource(uri.path.replaceFirst(RegExp('^/'), '')),
          'file' => sound.DeviceFileSource(uri.toFilePath()),
          _ => sound.UrlSource(src),
        };
        await player._backend.setSource(source);
        if (autoplay) await player.play();
        return player;
      } catch (_) {
        await player.destroy();
        if (index == sources.length - 1) rethrow;
      }
    }
    throw StateError('Audio sources failed');
  }
}

class AudioPlayback extends ChangeNotifier {
  AudioPlayback._(this._backend, this.onEnd, this.onProgress) {
    _listen(_backend.onDurationChanged, (value) => _duration = value);
    _listen(_backend.onPositionChanged, (value) {
      _position = value;
      onProgress?.call(value, _duration);
    });
    _listen(
      _backend.onPlayerStateChanged,
      (value) => _playing = value == sound.PlayerState.playing,
    );
    _listen(_backend.onPlayerComplete, (_) {
      _playing = false;
      onEnd?.call();
    });
  }
  final sound.AudioPlayer _backend;
  final VoidCallback? onEnd;
  final void Function(Duration, Duration)? onProgress;
  final _subscriptions = <StreamSubscription<dynamic>>[];
  bool _playing = false, _closed = false;
  Duration _position = Duration.zero, _duration = Duration.zero;
  Object? _error;
  Object? get error => _error;
  void _listen<T>(Stream<T> source, ValueChanged<T> update) {
    _subscriptions.add(
      source.listen(
        (value) {
          if (_closed) return;
          update(value);
          if (!_closed) notifyListeners();
        },
        onError: (Object error) {
          if (!_closed) {
            _error = error;
            notifyListeners();
          }
        },
      ),
    );
  }

  bool get isPlaying => _playing;
  Duration get currentTime => _position;
  Duration get duration => _duration;
  double get volume => _backend.volume;
  Future<void> play() => _backend.resume();
  Future<void> pause() => _backend.pause();
  Future<void> stop() async {
    await _backend.stop();
    _position = Duration.zero;
    if (!_closed) notifyListeners();
  }

  Future<void> seek(Duration time) => _backend.seek(
    time.isNegative
        ? Duration.zero
        : duration > Duration.zero && time > duration
        ? duration
        : time,
  );
  Future<void> setVolume(double value) async {
    await _backend.setVolume(value.clamp(0, 1));
    if (!_closed) notifyListeners();
  }

  Future<void>? _closing;
  Future<void> destroy() {
    dispose();
    return _closing!;
  }

  Future<void> _close() async {
    await Future.wait([
      for (final s in _subscriptions) s.cancel(),
      _backend.dispose(),
    ]);
  }

  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    _closing = _close();
    super.dispose();
  }
}

String formatMediaTime(Duration time) {
  final seconds = time.isNegative ? 0 : time.inSeconds;
  return '${seconds ~/ 60}:${(seconds % 60).toString().padLeft(2, '0')}';
}

class NowPlayingTrack {
  const NowPlayingTrack(this.id, this.title, this.artist, {this.artwork});
  final String id, title, artist;
  final ImageProvider? artwork;
}

class NowPlayingBar extends StatelessWidget {
  const NowPlayingBar({
    super.key,
    required this.track,
    required this.isPlaying,
    required this.onPlay,
    required this.onPause,
    required this.currentTime,
    required this.duration,
    required this.onSeek,
    this.onNext,
    this.onPrev,
    this.volume,
    this.onVolumeChange,
    this.trailing,
  });
  final NowPlayingTrack? track;
  final bool isPlaying;
  final VoidCallback onPlay, onPause;
  final VoidCallback? onNext, onPrev;
  final Duration currentTime, duration;
  final ValueChanged<Duration> onSeek;
  final double? volume;
  final ValueChanged<double>? onVolumeChange;
  final Widget? trailing;
  @override
  Widget build(BuildContext context) {
    final item = track;
    if (item == null)
      return Text(t('nowPlaying.empty', defaultValue: 'Nothing playing'));
    return Semantics(
      container: true,
      label: t(
        'nowPlaying.aria.label',
        values: {'title': item.title},
        defaultValue: 'Now playing: {{title}}',
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            leading: item.artwork == null
                ? null
                : Image(
                    image: item.artwork!,
                    semanticLabel: t(
                      'nowPlaying.artwork',
                      values: {'title': item.title},
                      defaultValue: 'Artwork for {{title}}',
                    ),
                  ),
            title: Text(item.title),
            subtitle: Text(item.artist),
            trailing: trailing,
          ),
          Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              IconButton(
                tooltip: t(
                  'nowPlaying.aria.prev',
                  defaultValue: 'Previous track',
                ),
                icon: const Icon(Icons.skip_previous),
                onPressed: onPrev,
              ),
              _play(isPlaying, isPlaying ? onPause : onPlay),
              IconButton(
                tooltip: t('nowPlaying.aria.next', defaultValue: 'Next track'),
                icon: const Icon(Icons.skip_next),
                onPressed: onNext,
              ),
            ],
          ),
          _seek(currentTime, duration, onSeek),
          if (volume != null)
            Semantics(
              label: t('nowPlaying.aria.volume', defaultValue: 'Volume'),
              child: Slider(
                value: volume!.clamp(0, 1),
                onChanged: onVolumeChange,
              ),
            ),
        ],
      ),
    );
  }
}

Widget _play(bool playing, VoidCallback run) => IconButton(
  tooltip: playing
      ? t('audio.pause', defaultValue: 'Pause')
      : t('audio.play', defaultValue: 'Play'),
  icon: Icon(playing ? Icons.pause : Icons.play_arrow),
  onPressed: run,
);
Widget _seek(Duration current, Duration duration, ValueChanged<Duration> seek) {
  final end = duration.inMilliseconds;
  return Row(
    children: [
      Text(formatMediaTime(current)),
      Expanded(
        child: Semantics(
          label: t('audio.seek', defaultValue: 'Seek'),
          child: Slider(
            value: end <= 0 ? 0 : (current.inMilliseconds / end).clamp(0, 1),
            semanticFormatterCallback: (value) =>
                formatMediaTime(Duration(milliseconds: (value * end).round())),
            onChanged: end <= 0
                ? null
                : (v) => seek(Duration(milliseconds: (v * end).round())),
          ),
        ),
      ),
      Text(formatMediaTime(duration)),
    ],
  );
}

class AudioPlayer extends StatefulWidget {
  const AudioPlayer(
    this.src, {
    super.key,
    this.title,
    this.subtitle,
    this.visualizer,
    this.captions,
    this.captionsLang,
    this.captionsLabel,
    this.defaultMuted = false,
    this.autoPlay = false,
    this.onPlay,
    this.onPause,
    this.onEnded,
    this.provider,
    this.readCaptions,
  });
  final String src;
  final Widget? title, subtitle, visualizer;
  final Uri? captions;
  final String? captionsLang, captionsLabel;
  final Future<String> Function(Uri)? readCaptions;
  final bool defaultMuted, autoPlay;
  final VoidCallback? onPlay, onPause, onEnded;
  final AudioProvider? provider;
  @override
  State<AudioPlayer> createState() => _AudioPlayerState();
}

class _AudioPlayerState extends State<AudioPlayer> {
  AudioPlayback? player;
  WebVTTCaptionFile? file;
  bool failed = false, playing = false;
  int revision = 0, captionRevision = 0;
  @override
  void initState() {
    super.initState();
    _open();
    _captions();
  }

  @override
  void didUpdateWidget(AudioPlayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.src != widget.src || oldWidget.provider != widget.provider)
      _open();
    if (oldWidget.captions != widget.captions || oldWidget.src != widget.src)
      _captions();
  }

  Future<void> _captions() async {
    final turn = ++captionRevision;
    file = null;
    final path = widget.captions;
    if (path == null) return;
    try {
      final text =
          await (widget.readCaptions?.call(path) ??
              http.readBytes(path).then(utf8.decode));
      final next = WebVTTCaptionFile(text);
      if (mounted && turn == captionRevision) setState(() => file = next);
    } catch (_) {
      /* Optional captions must not interrupt playback. */
    }
  }

  void _changed() {
    final active = player;
    if (!mounted || active == null) return;
    if (active.isPlaying != playing) {
      playing = active.isPlaying;
      (playing ? widget.onPlay : widget.onPause)?.call();
    }
    if (mounted) setState(() {});
  }

  void _release() {
    player?.removeListener(_changed);
    player?.dispose();
    player = null;
  }

  Future<void> _open() async {
    final turn = ++revision;
    _release();
    failed = false;
    playing = false;
    try {
      final next =
          await (widget.provider ??
                  get(audioBond) ??
                  const NativeAudioProvider())
              .createPlayer(
                [widget.src],
                volume: widget.defaultMuted ? 0 : 1,
                onEnd: () {
                  if (mounted && turn == revision) widget.onEnded?.call();
                },
              );
      if (!mounted || revision != turn) {
        await next.destroy();
        return;
      }
      player = next..addListener(_changed);
      _changed();
      if (widget.autoPlay) await next.play();
    } catch (_) {
      if (mounted && revision == turn) setState(() => failed = true);
    }
  }

  @override
  void dispose() {
    revision++;
    _release();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final active = player;
    if (failed || active?.error != null)
      return Text(t('audio.error', defaultValue: 'Playback failed'));
    if (active == null) return const Center(child: CircularProgressIndicator());
    final caption = file?.captions
        .where(
          (c) => active.currentTime >= c.start && active.currentTime < c.end,
        )
        .firstOrNull;
    final muted = active.volume == 0;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        ?widget.title,
        ?widget.subtitle,
        ?widget.visualizer,
        if (caption != null)
          Semantics(
            liveRegion: true,
            label: widget.captionsLabel,
            child: Text(
              caption.text,
              locale: widget.captionsLang == null
                  ? null
                  : Locale(widget.captionsLang!),
            ),
          ),
        Row(
          children: [
            _play(playing, playing ? active.pause : active.play),
            Expanded(
              child: _seek(active.currentTime, active.duration, active.seek),
            ),
            IconButton(
              tooltip: muted
                  ? t('audio.unmute', defaultValue: 'Unmute')
                  : t('audio.mute', defaultValue: 'Mute'),
              onPressed: () => active.setVolume(muted ? 1 : 0),
              icon: Icon(muted ? Icons.volume_off : Icons.volume_up),
            ),
          ],
        ),
      ],
    );
  }
}
