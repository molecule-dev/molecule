import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:video_player/video_player.dart' as media;

const videoBond = Bond<VideoProvider>('video');

String formatVideoTime(num seconds) {
  if (!seconds.isFinite || seconds < 0) return '0:00';
  final hours = seconds ~/ 3600;
  final minutes = (seconds ~/ 60) % 60;
  final tail = (seconds.toInt() % 60).toString().padLeft(2, '0');
  return hours > 0
      ? "$hours:${minutes.toString().padLeft(2, '0')}:$tail"
      : '$minutes:$tail';
}

double parseVideoTime(String value) {
  final parts = value
      .split(':')
      .map((part) => double.tryParse(part) ?? 0)
      .toList();
  if (parts.length > 3) return parts.first;
  return parts.fold<double>(0, (result, n) => result * 60 + n);
}

String? getVideoType(String path) => const {
  'mp4': 'video/mp4',
  'webm': 'video/webm',
  'ogv': 'video/ogg',
  'ogg': 'video/ogg',
  'm3u8': 'application/x-mpegURL',
  'mpd': 'application/dash+xml',
}[Uri.parse(path).path.split('.').last.toLowerCase()];

class VideoSource {
  const VideoSource(
    this.uri, {
    this.label,
    this.bitrate,
    this.resolution,
    this.mimeType,
    this.headers = const {},
  });
  final Uri uri;
  final String? label, resolution, mimeType;
  final int? bitrate;
  final Map<String, String> headers;
}

enum TextTrackKind { subtitles, captions, descriptions, chapters, metadata }

class CaptionTrack {
  const CaptionTrack(
    this.uri,
    this.language,
    this.label, {
    this.kind = TextTrackKind.subtitles,
    this.isDefault = false,
  });
  final Uri uri;
  final String language, label;
  final TextTrackKind kind;
  final bool isDefault;
}

class VideoQualityLevel {
  const VideoQualityLevel({
    required this.id,
    required this.label,
    required this.index,
    this.bitrate,
    this.resolution,
  });
  final String id, label;
  final int index;
  final int? bitrate;
  final String? resolution;
}

class ControlsConfig {
  const ControlsConfig({
    this.playPause = true,
    this.progress = true,
    this.currentTime = true,
    this.duration = true,
    this.volume = true,
    this.mute = true,
    this.fullscreen = true,
    this.pip = false,
    this.settings = false,
    this.captions = true,
    this.quality = false,
    this.playbackRate = false,
    this.download = false,
    this.seekForward = false,
    this.seekBackward = false,
    this.seekTime = 10,
    this.playbackRates = const [0.5, 1.0, 1.25, 1.5, 2.0],
  });
  final bool playPause,
      progress,
      currentTime,
      duration,
      volume,
      mute,
      fullscreen,
      pip,
      settings,
      captions,
      quality,
      playbackRate,
      download,
      seekForward,
      seekBackward;
  final int seekTime;
  final List<double> playbackRates;
}

enum PlayerEvent {
  play,
  pause,
  ended,
  timeupdate,
  progress,
  seeking,
  seeked,
  volumechange,
  ratechange,
  waiting,
  canplay,
  canplaythrough,
  loadedmetadata,
  loadeddata,
  durationchange,
  error,
  fullscreenchange,
  enterpictureinpicture,
  leavepictureinpicture,
  qualitychange,
}

class PlayerStateSnapshot {
  const PlayerStateSnapshot({
    required this.playing,
    required this.paused,
    required this.ended,
    required this.seeking,
    required this.waiting,
    required this.fullscreen,
    required this.pip,
    required this.currentTime,
    required this.duration,
    required this.volume,
    required this.muted,
    required this.playbackRate,
    required this.aspectRatio,
    this.buffered = const [],
    this.quality,
  });
  final bool playing, paused, ended, seeking, waiting, fullscreen, pip, muted;
  final Duration currentTime, duration;
  final double volume, playbackRate, aspectRatio;
  final List<({Duration start, Duration end})> buffered;
  final VideoQualityLevel? quality;
}

abstract interface class VideoProviderInfo {
  String get name;
  bool get isLoaded;
  List<String> get supportedFormats;
  bool get supportsHls;
  bool get supportsDash;
}

abstract interface class VideoProvider {
  Future<media.VideoPlayerController> open(VideoSource source);
  Future<media.ClosedCaptionFile> read(CaptionTrack track);
  Widget view(media.VideoPlayerController player);
}

void setVideoProvider(VideoProvider provider) => bond(videoBond, provider);
bool hasVideoProvider() => isBonded(videoBond);
VideoProvider getVideoProvider() =>
    get(videoBond) ?? const NativeVideoProvider();

class NativeVideoProvider implements VideoProvider, VideoProviderInfo {
  const NativeVideoProvider();
  @override
  String get name => 'video_player';
  @override
  bool get isLoaded => true;
  @override
  List<String> get supportedFormats => const [
    'video/mp4',
    'application/x-mpegURL',
    'application/dash+xml',
  ];
  @override
  bool get supportsHls => true;
  @override
  bool get supportsDash => true;
  @override
  Future<media.VideoPlayerController> open(VideoSource source) async {
    final type = source.mimeType ?? getVideoType(source.uri.toString());
    final player = source.uri.scheme == 'asset'
        ? media.VideoPlayerController.asset(
            source.uri.path.replaceFirst(RegExp('^/'), ''),
          )
        : media.VideoPlayerController.networkUrl(
            source.uri,
            httpHeaders: source.headers,
            formatHint: switch (type?.toLowerCase()) {
              'application/x-mpegurl' ||
              'application/vnd.apple.mpegurl' => media.VideoFormat.hls,
              'application/dash+xml' => media.VideoFormat.dash,
              _ => null,
            },
          );
    try {
      await player.initialize();
      return player;
    } catch (_) {
      await player.dispose();
      rethrow;
    }
  }

  @override
  Future<media.ClosedCaptionFile> read(CaptionTrack track) async {
    final text = utf8.decode(await http.readBytes(track.uri));
    return track.uri.path.toLowerCase().endsWith('.srt')
        ? media.SubRipCaptionFile(text)
        : media.WebVTTCaptionFile(text);
  }

  @override
  Widget view(media.VideoPlayerController player) => media.VideoPlayer(player);
}

class VideoSession extends ChangeNotifier {
  VideoSession({
    VideoProvider? provider,
    this.tracks = const [],
    this.loop = false,
    this.onPlay,
    this.onPause,
    this.onEnded,
  }) : provider = provider ?? get(videoBond) ?? const NativeVideoProvider();
  final VideoProvider provider;
  final List<CaptionTrack> tracks;
  final bool loop;
  final VoidCallback? onPlay, onPause, onEnded;
  media.VideoPlayerController? _player;
  media.VideoPlayerController? get player => _player;
  media.VideoPlayerValue? get state => _player?.value;
  VideoSource? _source;
  VideoSource? get source => _source;
  CaptionTrack? _track;
  CaptionTrack? get track => _track;
  Object? _error;
  Object? get error => _error ?? state?.errorDescription;
  int _revision = 0, _trackRevision = 0;
  bool _closed = false,
      _playing = false,
      _ended = false,
      _fullscreen = false,
      _pip = false,
      _controlsVisible = true;
  double _unmutedVolume = 1;
  List<VideoSource> _availableSources = const [];
  VideoQualityLevel? _activeQuality;
  final _eventHandlers = <PlayerEvent, List<ValueChanged<Object?>>>{};

  bool get muted => state?.volume == 0;
  bool get isFullscreen => _fullscreen;
  bool get isPip => _pip;
  bool get controlsVisible => _controlsVisible;
  VideoQualityLevel? get quality => _activeQuality;
  List<CaptionTrack> getTextTracks() => List.unmodifiable(tracks);
  CaptionTrack? getActiveTextTrack() => _track;
  Future<void> setTextTrack(String? language) => setTrack(
    language == null
        ? null
        : tracks.where((t) => t.language == language).firstOrNull,
  );
  List<VideoQualityLevel> getQualityLevels() => [
    for (final (i, item) in _availableSources.indexed)
      VideoQualityLevel(
        id: item.label ?? item.resolution ?? 'source-$i',
        label: item.label ?? item.resolution ?? 'Source ${i + 1}',
        index: i,
        bitrate: item.bitrate,
        resolution: item.resolution,
      ),
  ];
  Future<void> setQuality(Object selector) async {
    final levels = getQualityLevels();
    VideoQualityLevel? target;
    if (selector is int) {
      if (selector >= 0 && selector < levels.length) target = levels[selector];
    } else if (selector is String) {
      for (final level in levels) {
        if (level.id == selector || level.label == selector) {
          target = level;
          break;
        }
      }
    }
    if (target == null) return;
    _activeQuality = target;
    await load(
      [_availableSources[target.index]],
      autoplay: _playing,
      muted: muted,
      preservePosition: true,
    );
    _emit(PlayerEvent.qualitychange, target);
  }

  void showControls() {
    if (_controlsVisible) return;
    _controlsVisible = true;
    notifyListeners();
  }

  void hideControls() {
    if (!_controlsVisible) return;
    _controlsVisible = false;
    notifyListeners();
  }

  void enterFullscreen() {
    if (_fullscreen) return;
    _fullscreen = true;
    _emit(PlayerEvent.fullscreenchange, true);
    notifyListeners();
  }

  void exitFullscreen() {
    if (!_fullscreen) return;
    _fullscreen = false;
    _emit(PlayerEvent.fullscreenchange, false);
    notifyListeners();
  }

  void toggleFullscreen() => _fullscreen ? exitFullscreen() : enterFullscreen();

  void enterPip() {
    if (_pip) return;
    _pip = true;
    _emit(PlayerEvent.enterpictureinpicture, true);
    notifyListeners();
  }

  void exitPip() {
    if (!_pip) return;
    _pip = false;
    _emit(PlayerEvent.leavepictureinpicture, false);
    notifyListeners();
  }

  void togglePip() => _pip ? exitPip() : enterPip();

  VoidCallback on(PlayerEvent event, ValueChanged<Object?> handler) {
    final list = _eventHandlers.putIfAbsent(event, () => []);
    list.add(handler);
    return () => off(event, handler);
  }

  void off(PlayerEvent event, ValueChanged<Object?> handler) {
    _eventHandlers[event]?.remove(handler);
  }

  void _emit(PlayerEvent event, [Object? data]) {
    if (_closed) return;
    final copy = List<ValueChanged<Object?>>.of(
      _eventHandlers[event] ?? const [],
    );
    for (final fn in copy) {
      fn(data);
    }
  }

  PlayerStateSnapshot get snapshot {
    final current = state;
    return PlayerStateSnapshot(
      playing: current?.isPlaying ?? false,
      paused: !(current?.isPlaying ?? false),
      ended: _ended,
      seeking: false,
      waiting: current?.isBuffering ?? false,
      fullscreen: _fullscreen,
      pip: _pip,
      currentTime: current?.position ?? Duration.zero,
      duration: current?.duration ?? Duration.zero,
      volume: current?.volume ?? 1,
      muted: muted,
      playbackRate: current?.playbackSpeed ?? 1,
      aspectRatio: current?.aspectRatio ?? (16 / 9),
      buffered: [
        for (final range in current?.buffered ?? const <media.DurationRange>[])
          (start: range.start, end: range.end),
      ],
      quality: _activeQuality,
    );
  }

  void _update() {
    if (_closed) return;
    final current = state;
    if (current == null) return;
    final ended = current.isCompleted && !_ended;
    final changed = current.isPlaying != _playing;
    _ended = current.isCompleted;
    _playing = current.isPlaying;
    if (ended) {
      onEnded?.call();
      _emit(PlayerEvent.ended);
    } else if (changed) {
      (_playing ? onPlay : onPause)?.call();
      _emit(_playing ? PlayerEvent.play : PlayerEvent.pause);
    }
    if (current.isBuffering) _emit(PlayerEvent.waiting);
    _emit(PlayerEvent.timeupdate, current.position);
    if (!_closed) notifyListeners();
  }

  Future<void> load(
    List<VideoSource> sources, {
    bool autoplay = false,
    bool muted = false,
    bool preservePosition = false,
  }) async {
    if (sources.isEmpty) throw ArgumentError('Provide a video source');
    if (_closed) throw StateError('Closed video session');
    if (!preservePosition) _availableSources = List.unmodifiable(sources);
    final revision = ++_revision;
    final previous = state;
    _error = null;
    for (final item in sources) {
      media.VideoPlayerController? next;
      try {
        next = await provider.open(item);
        if (revision != _revision) {
          await next.dispose();
          return;
        }
        await next.setLooping(loop);
        await next.setVolume(muted ? 0 : previous?.volume ?? 1);
        if (preservePosition && previous != null) {
          await next.seekTo(previous.position);
          await next.setPlaybackSpeed(previous.playbackSpeed);
        }
        if (revision != _revision) {
          await next.dispose();
          return;
        }
      } catch (error) {
        await next?.dispose();
        if (_revision != revision) return;
        _error = error;
        continue;
      }
      final old = _player;
      old?.removeListener(_update);
      _player = next;
      _source = item;
      _error = null;
      _trackRevision++;
      _track = null;
      _playing = false;
      _ended = false;
      next.addListener(_update);
      _update();
      await old?.dispose();
      if (revision != _revision) return;
      if (autoplay) await next.play();
      return;
    }
    if (!_closed) notifyListeners();
  }

  Future<void> setTrack(CaptionTrack? selected) async {
    final player = _player;
    if (player == null) return;
    final id = ++_trackRevision;
    final captions = selected == null ? null : await provider.read(selected);
    if (id != _trackRevision || _closed) return;
    await player.setClosedCaptionFile(
      captions == null ? null : Future.value(captions),
    );
    if (id == _trackRevision && !_closed) {
      _track = selected;
      notifyListeners();
    }
  }

  Future<void> play() async => _player?.play();
  Future<void> pause() async => _player?.pause();
  Future<void> togglePlay() => state?.isPlaying == true ? pause() : play();
  Future<void> stop() async {
    await pause();
    await seek(Duration.zero);
  }

  Future<void> seek(Duration time) async {
    final active = _player;
    if (active == null) return;
    final clamped = time.isNegative
        ? Duration.zero
        : time > active.value.duration
        ? active.value.duration
        : time;
    _emit(PlayerEvent.seeking, clamped);
    await active.seekTo(clamped);
    _emit(PlayerEvent.seeked, clamped);
  }

  Future<void> skip(Duration delta) =>
      seek((state?.position ?? Duration.zero) + delta);
  Future<void> setVolume(double value) async {
    final level = value.clamp(0.0, 1.0);
    if (level > 0) _unmutedVolume = level;
    await _player?.setVolume(level);
    _emit(PlayerEvent.volumechange, level);
  }

  Future<void> toggleMute() => setVolume(muted ? _unmutedVolume : 0);
  Future<void> setPlaybackRate(double rate) async {
    await _player?.setPlaybackSpeed(rate);
    _emit(PlayerEvent.ratechange, rate);
  }

  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    _revision++;
    _trackRevision++;
    _eventHandlers.clear();
    _player?.removeListener(_update);
    unawaited(_player?.dispose());
    _player = null;
    super.dispose();
  }
}

class VideoPlayer extends StatefulWidget {
  const VideoPlayer(
    this.src, {
    super.key,
    this.provider,
    this.poster,
    this.captionsSrc,
    this.captionsLang = 'en',
    this.captionsLabel,
    this.autoPlay = false,
    this.defaultMuted = false,
    this.onPlay,
    this.onPause,
    this.onEnded,
  });
  final Uri src;
  final VideoProvider? provider;
  final ImageProvider? poster;
  final Uri? captionsSrc;
  final String captionsLang;
  final String? captionsLabel;
  final bool autoPlay, defaultMuted;
  final VoidCallback? onPlay, onPause, onEnded;
  @override
  State<VideoPlayer> createState() => _VideoState();
}

class _VideoState extends State<VideoPlayer> {
  late VideoSession session;
  Route<void>? fullscreen;
  bool hasFrame = false;
  @override
  void initState() {
    super.initState();
    _open();
  }

  @override
  void didUpdateWidget(VideoPlayer old) {
    super.didUpdateWidget(old);
    if (old.src != widget.src ||
        old.provider != widget.provider ||
        old.captionsSrc != widget.captionsSrc ||
        old.captionsLang != widget.captionsLang) {
      session.dispose();
      _open();
    }
  }

  Future<void> _open() async {
    hasFrame = false;
    final next = session = VideoSession(
      provider: widget.provider,
      onPlay: () {
        hasFrame = true;
        widget.onPlay?.call();
      },
      onPause: () => widget.onPause?.call(),
      onEnded: () => widget.onEnded?.call(),
    );
    await next.load(
      [VideoSource(widget.src)],
      autoplay: widget.autoPlay,
      muted: widget.defaultMuted,
    );
    if (!mounted || session != next) return;
    final uri = widget.captionsSrc;
    if (uri != null) {
      try {
        await next.setTrack(
          CaptionTrack(
            uri,
            widget.captionsLang,
            widget.captionsLabel ??
                t('video.captions', defaultValue: 'Captions'),
          ),
        );
      } catch (_) {
        /* A caption outage does not prevent video playback. */
      }
    }
  }

  Future<void> _fullscreen() async {
    if (fullscreen != null) return;
    final route = MaterialPageRoute<void>(
      fullscreenDialog: true,
      builder: (context) => Scaffold(
        body: SafeArea(child: Center(child: _view(context, true))),
      ),
    );
    fullscreen = route;
    await Navigator.of(context).push(route);
    fullscreen = null;
  }

  Widget _view(BuildContext context, bool full) => ListenableBuilder(
    listenable: session,
    builder: (context, _) {
      if (session.error != null)
        return Text(t('video.error.playback', defaultValue: 'Playback failed'));
      final player = session.player;
      if (player == null)
        return widget.poster != null
            ? Image(image: widget.poster!)
            : const Center(child: CircularProgressIndicator());
      final value = player.value;
      final duration = value.duration.inMilliseconds;
      return Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            child: AspectRatio(
              aspectRatio: value.aspectRatio,
              child: GestureDetector(
                onTap: session.togglePlay,
                onDoubleTap: full ? () => Navigator.pop(context) : _fullscreen,
                child: !hasFrame && widget.poster != null
                    ? Image(image: widget.poster!, fit: BoxFit.contain)
                    : session.provider.view(player),
              ),
            ),
          ),
          if (value.caption.text.isNotEmpty)
            Semantics(
              liveRegion: true,
              label: session.track?.label,
              child: Text(
                value.caption.text,
                locale: Locale(widget.captionsLang),
              ),
            ),
          if (value.isBuffering) const LinearProgressIndicator(),
          Row(
            children: [
              IconButton(
                tooltip: value.isPlaying
                    ? t('video.pause', defaultValue: 'Pause')
                    : t('video.play', defaultValue: 'Play'),
                icon: Icon(value.isPlaying ? Icons.pause : Icons.play_arrow),
                onPressed: session.togglePlay,
              ),
              Text(formatVideoTime(value.position.inSeconds)),
              Expanded(
                child: Semantics(
                  label: t('video.seek', defaultValue: 'Seek'),
                  child: Slider(
                    value: duration <= 0
                        ? 0
                        : (value.position.inMilliseconds / duration).clamp(
                            0,
                            1,
                          ),
                    onChanged: duration <= 0
                        ? null
                        : (v) => session.seek(
                            Duration(milliseconds: (duration * v).round()),
                          ),
                  ),
                ),
              ),
              Text(formatVideoTime(value.duration.inSeconds)),
              IconButton(
                tooltip: session.muted
                    ? t('video.unmute', defaultValue: 'Unmute')
                    : t('video.mute', defaultValue: 'Mute'),
                onPressed: session.toggleMute,
                icon: Icon(session.muted ? Icons.volume_off : Icons.volume_up),
              ),
              IconButton(
                tooltip: full
                    ? t('video.exitFullscreen', defaultValue: 'Exit fullscreen')
                    : t('video.fullscreen', defaultValue: 'Fullscreen'),
                onPressed: full ? () => Navigator.pop(context) : _fullscreen,
                icon: Icon(full ? Icons.fullscreen_exit : Icons.fullscreen),
              ),
            ],
          ),
        ],
      );
    },
  );
  @override
  Widget build(BuildContext context) => _view(context, false);
  @override
  void dispose() {
    final route = fullscreen;
    if (route != null)
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (route.isActive) route.navigator?.removeRoute(route);
      });
    session.dispose();
    super.dispose();
  }
}
