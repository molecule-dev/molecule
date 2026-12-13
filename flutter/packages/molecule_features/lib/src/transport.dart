import 'dart:math' show max;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class Chapter {
  const Chapter(this.id, this.title, this.startTime, {this.thumbnail});
  final String id, title;
  final double startTime;
  final ImageProvider? thumbnail;
}

String formatTimestamp(num seconds) {
  final total = seconds.isFinite && seconds > 0 ? seconds.floor() : 0;
  final h = total ~/ 3600, m = total ~/ 60 % 60, s = total % 60;
  return '${h > 0 ? '$h:${m.toString().padLeft(2, '0')}' : m}:${s.toString().padLeft(2, '0')}';
}

int findActiveChapterIndex(List<Chapter> chapters, double time) =>
    chapters.takeWhile((c) => c.startTime <= time).length - 1;

class ChapterList extends StatelessWidget {
  const ChapterList({
    super.key,
    required this.chapters,
    required this.currentTime,
    this.onSeek,
    this.rowTrailing,
  });
  final List<Chapter> chapters;
  final double currentTime;
  final ValueChanged<double>? onSeek;
  final Widget Function(Chapter)? rowTrailing;
  @override
  Widget build(BuildContext context) {
    final active = findActiveChapterIndex(chapters, currentTime);
    return Semantics(
      container: true,
      label: t('chapterList.aria.region', defaultValue: 'Chapters'),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (chapters.isEmpty)
            Text(
              t(
                'chapterList.empty',
                defaultValue: 'No chapters available for this episode.',
              ),
            ),
          for (final (i, c) in chapters.indexed)
            ListTile(
              key: ValueKey(c.id),
              selected: i == active,
              onTap: onSeek == null ? null : () => onSeek!(c.startTime),
              leading: c.thumbnail == null
                  ? null
                  : Image(
                      image: c.thumbnail!,
                      width: kMinInteractiveDimension,
                      semanticLabel: t(
                        'chapterList.aria.thumbnail',
                        values: {'title': c.title},
                        defaultValue: 'Thumbnail for {{title}}',
                      ),
                    ),
              title: Text(c.title),
              subtitle: Text(formatTimestamp(c.startTime)),
              trailing: Row(
                mainAxisSize: MainAxisSize.min,
                spacing: MoleculeTheme.of(context).smallGap,
                children: [
                  if (i == active)
                    Text(t('chapterList.current', defaultValue: 'Now playing')),
                  ?rowTrailing?.call(c),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

class TransportBar extends StatelessWidget {
  const TransportBar({
    super.key,
    required this.isPlaying,
    required this.onPlayToggle,
    required this.onStop,
    this.canStop = true,
    this.canSkip = true,
    this.loop = false,
    this.isRecording = false,
    this.onSkipForward,
    this.onSkipBack,
    this.onLoopToggle,
    this.onRecordToggle,
    this.timeDisplay,
    this.child,
  });
  final bool isPlaying, canStop, canSkip, loop, isRecording;
  final VoidCallback onPlayToggle, onStop;
  final VoidCallback? onSkipBack, onSkipForward, onRecordToggle, onLoopToggle;
  final Widget? timeDisplay, child;
  @override
  Widget build(BuildContext context) {
    Widget action(
      String key,
      String label,
      IconData icon,
      VoidCallback? handler, [
      bool? selected,
    ]) => IconButton(
      tooltip: t('transportBar.aria.$key', defaultValue: label),
      icon: Icon(icon),
      onPressed: handler,
      isSelected: selected,
    );
    return Semantics(
      container: true,
      label: t(
        'transportBar.aria.region',
        defaultValue: 'Playback transport controls',
      ),
      child: Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          if (onSkipBack != null)
            action(
              'skipBack',
              'Skip backward',
              Icons.skip_previous,
              canSkip ? onSkipBack : null,
            ),
          isPlaying
              ? action('pause', 'Pause', Icons.pause, onPlayToggle)
              : action('play', 'Play', Icons.play_arrow, onPlayToggle),
          action('stop', 'Stop', Icons.stop, canStop ? onStop : null),
          if (onSkipForward != null)
            action(
              'skipForward',
              'Skip forward',
              Icons.skip_next,
              canSkip ? onSkipForward : null,
            ),
          if (onRecordToggle != null)
            action(
              isRecording ? 'stopRecording' : 'record',
              isRecording ? 'Stop recording' : 'Record',
              isRecording ? Icons.stop_circle : Icons.fiber_manual_record,
              onRecordToggle,
              isRecording,
            ),
          if (onLoopToggle != null)
            action(
              loop ? 'loopOn' : 'loopOff',
              loop ? 'Disable loop' : 'Enable loop',
              Icons.repeat,
              onLoopToggle,
              loop,
            ),
          ?timeDisplay,
          ?child,
        ],
      ),
    );
  }
}

int timeToFrame(num time, num fps) =>
    time > 0 && fps > 0 && (time * fps).isFinite ? (time * fps).round() : 0;
double frameToTime(num frame, num fps) =>
    frame.isFinite && frame > 0 && fps.isFinite && fps > 0 ? frame / fps : 0;
double _valid(double n) => n.isFinite && n > 0 ? n : 0;
double snapTimeToFrame(double time, double fps, double duration) =>
    frameToTime(timeToFrame(_valid(time).clamp(0, _valid(duration)), fps), fps);
String formatFrameNumber(num frame) =>
    '#${frame.isFinite ? max(0, frame.round()) : 0}';
typedef FilmstripTick = ({double time, double position});
List<FilmstripTick> computeFilmstripTicks(double duration, int count) {
  final n = count.clamp(1, 1000);
  return List.generate(n, (i) {
    final position = i / max(1, n - 1);
    return (time: _valid(duration) * position, position: position);
  });
}

typedef Thumbnail = ({double time, ImageProvider src});
Thumbnail? selectClosestThumbnail(List<Thumbnail> thumbnails, double target) =>
    thumbnails.isEmpty
    ? null
    : thumbnails.reduce(
        (a, b) => (b.time - target).abs() < (a.time - target).abs() ? b : a,
      );
double seekTimeFromClick(double x, double width, double duration) =>
    _valid(width) == 0 ? 0 : (_valid(x) / width).clamp(0, 1) * _valid(duration);

class VideoScrubber extends StatelessWidget {
  const VideoScrubber({
    super.key,
    required this.duration,
    required this.currentTime,
    this.fps = 24,
    this.thumbnails = const [],
    this.onSeek,
    this.showFrameNumber = true,
    this.thumbnailCount = 12,
    this.thumbnailHeight = kMinInteractiveDimension,
  });
  final double duration, currentTime, fps, thumbnailHeight;
  final List<Thumbnail> thumbnails;
  final ValueChanged<double>? onSeek;
  final bool showFrameNumber;
  final int thumbnailCount;
  @override
  Widget build(BuildContext context) {
    final ticks = computeFilmstripTicks(duration, thumbnailCount);
    final frame = timeToFrame(snapTimeToFrame(currentTime, fps, duration), fps),
        total = timeToFrame(duration, fps);
    void seek(double value) =>
        onSeek?.call(snapTimeToFrame(value, fps, duration));
    return Semantics(
      container: true,
      label: t('videoScrubber.aria.root', defaultValue: 'Video scrubber'),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          LayoutBuilder(
            builder: (context, box) {
              void point(Offset p) =>
                  seek(seekTimeFromClick(p.dx, box.maxWidth, duration));
              return GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTapUp: onSeek == null ? null : (e) => point(e.localPosition),
                onHorizontalDragUpdate: onSeek == null
                    ? null
                    : (e) => point(e.localPosition),
                child: SizedBox(
                  height: thumbnailHeight,
                  child: thumbnails.isEmpty
                      ? Center(
                          child: Text(
                            t(
                              'videoScrubber.thumbnails.empty',
                              defaultValue: 'No preview',
                            ),
                          ),
                        )
                      : Row(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            for (final tick in ticks)
                              Expanded(
                                child: Image(
                                  image: selectClosestThumbnail(
                                    thumbnails,
                                    tick.time,
                                  )!.src,
                                  fit: BoxFit.cover,
                                  semanticLabel: t(
                                    'videoScrubber.aria.thumbnail',
                                    defaultValue: 'Frame preview',
                                  ),
                                ),
                              ),
                          ],
                        ),
                ),
              );
            },
          ),
          Slider(
            value: frame.toDouble(),
            max: total.toDouble(),
            divisions: total > 0 ? total : null,
            onChanged: onSeek == null
                ? null
                : (v) => onSeek!(frameToTime(v.round(), fps)),
            semanticFormatterCallback: (v) => t(
              'videoScrubber.aria.frame',
              values: {'frame': v.round(), 'total': total},
              defaultValue: 'Frame {{frame}} of {{total}}',
            ),
          ),
          if (showFrameNumber)
            Text(
              '${formatFrameNumber(frame)} ${t('videoScrubber.frames', values: {'total': total}, defaultValue: '/ {{total}} frames')}',
            ),
        ],
      ),
    );
  }
}

class WaveformRegion {
  const WaveformRegion(this.id, this.startTime, this.duration, {this.color});
  final String id;
  final double startTime, duration;
  final Color? color;
}

class AudioWaveform extends StatelessWidget {
  const AudioWaveform({
    super.key,
    required this.peaks,
    required this.duration,
    this.currentTime = 0,
    this.onSeek,
    this.regions = const [],
    this.height,
    this.progressColor,
    this.waveColor,
  });
  final List<double> peaks;
  final List<WaveformRegion> regions;
  final double duration, currentTime;
  final double? height;
  final ValueChanged<double>? onSeek;
  final Color? progressColor, waveColor;
  @override
  Widget build(BuildContext context) {
    if (peaks.isEmpty)
      return Text(
        t('audioWaveform.empty', defaultValue: 'No waveform data available.'),
      );
    final colors = Theme.of(context).colorScheme;
    final end = _valid(duration), time = _valid(currentTime).clamp(0.0, end);
    return LayoutBuilder(
      builder: (context, box) {
        void point(Offset p) =>
            onSeek?.call(seekTimeFromClick(p.dx, box.maxWidth, duration));
        return Semantics(
          label: t('audioWaveform.aria.region', defaultValue: 'Audio waveform'),
          value: formatTimestamp(time),
          increasedValue: onSeek == null
              ? null
              : formatTimestamp((time + 1).clamp(0, end)),
          decreasedValue: onSeek == null
              ? null
              : formatTimestamp((time - 1).clamp(0, end)),
          onIncrease: onSeek == null
              ? null
              : () => onSeek!((time + 1).clamp(0, end)),
          onDecrease: onSeek == null
              ? null
              : () => onSeek!((time - 1).clamp(0, end)),
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTapUp: onSeek == null ? null : (e) => point(e.localPosition),
            onHorizontalDragUpdate: onSeek == null
                ? null
                : (e) => point(e.localPosition),
            child: CustomPaint(
              size: Size(
                box.maxWidth,
                height ?? MoleculeTheme.of(context).largeGap * 3,
              ),
              painter: _Peaks(
                peaks,
                regions,
                end,
                time,
                progressColor ?? colors.primary,
                waveColor ?? colors.outline,
                colors.secondaryContainer,
              ),
            ),
          ),
        );
      },
    );
  }
}

class _Peaks extends CustomPainter {
  _Peaks(
    this.samples,
    this.regions,
    this.duration,
    this.time,
    this.played,
    this.pending,
    this.region,
  );
  final List<double> samples;
  final List<WaveformRegion> regions;
  final double duration, time;
  final Color played, pending, region;
  @override
  void paint(Canvas canvas, Size size) {
    double x(double seconds) =>
        duration > 0 ? size.width * (seconds / duration).clamp(0, 1) : 0;
    for (final item in regions) {
      canvas.drawRect(
        Rect.fromLTRB(
          x(item.startTime),
          0,
          x(item.startTime + item.duration),
          size.height,
        ),
        Paint()..color = item.color ?? region,
      );
    }
    final width = size.width / samples.length;
    final brush = Paint()..strokeWidth = width * .8;
    for (final (i, peak) in samples.indexed) {
      final center = (i + .5) * width,
          half = max(.5, _valid(peak).clamp(0, 1) * size.height / 2);
      brush.color = center <= x(time) ? played : pending;
      canvas.drawLine(
        Offset(center, size.height / 2 - half),
        Offset(center, size.height / 2 + half),
        brush,
      );
    }
  }

  @override
  bool shouldRepaint(_Peaks old) =>
      old.samples != samples ||
      old.regions != regions ||
      old.duration != duration ||
      old.time != time ||
      old.played != played ||
      old.pending != pending ||
      old.region != region;
}
