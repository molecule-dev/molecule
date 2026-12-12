import 'dart:math' show max;

import 'package:flutter/gestures.dart' show PointerScrollEvent;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum TrackKind { video, audio, subtitle }

enum VideoTimelineMode { ripple, insert }

class TimelineClip {
  const TimelineClip({
    required this.id,
    required this.startTime,
    required this.duration,
    this.label,
    this.color,
  });
  final String id;
  final double startTime, duration;
  final Widget? label;
  final Color? color;
}

class TimelineTrack {
  const TimelineTrack({
    required this.id,
    required this.kind,
    required this.clips,
    this.name,
  });
  final String id;
  final TrackKind kind;
  final List<TimelineClip> clips;
  final String? name;
}

typedef ClipEdit = void Function(String clipId, double seconds, String? lane);
double _scale(double n) => n.isFinite && n > 0 ? n : 1;
double clampClipMove(double start) => start.isFinite ? max(0, start) : 0;
double pixelsToTime(double pixels, double pixelsPerSecond) =>
    clampClipMove(pixels / _scale(pixelsPerSecond));
({double left, double width}) clipToPixels(
  TimelineClip clip,
  double pixelsPerSecond,
) => (
  left: clip.startTime * _scale(pixelsPerSecond),
  width: max(1, clip.duration * _scale(pixelsPerSecond)),
);
double clampZoom(double value, double min, double max) =>
    value.isFinite ? value.clamp(min, max) : min;
double zoomFromWheelDelta(
  double current,
  double deltaY,
  double min,
  double max,
) => clampZoom(
  current *
      (deltaY < 0
          ? 1.1
          : deltaY > 0
          ? 1 / 1.1
          : 1),
  min,
  max,
);
typedef RulerTick = ({double time, double pixel});
List<RulerTick> computeRulerTicks(double duration, double pixelsPerSecond) {
  if (duration <= 0 ||
      pixelsPerSecond <= 0 ||
      !duration.isFinite ||
      !pixelsPerSecond.isFinite)
    return [(time: 0.0, pixel: 0.0)];
  const candidates = <double>[
    .1,
    .2,
    .5,
    1,
    2,
    5,
    10,
    15,
    30,
    60,
    120,
    300,
    600,
    1800,
    3600,
  ];
  final interval = candidates.firstWhere(
    (v) => v >= 60 / pixelsPerSecond,
    orElse: () => candidates.last,
  );
  return [
    for (int i = 0; i <= 10000 && i * interval <= duration + 1e-9; i++)
      (time: i * interval, pixel: i * interval * pixelsPerSecond),
  ];
}

String formatTickTime(double time) => time < 60
    ? '${time.toStringAsFixed(time == time.floor() ? 0 : 1)}s'
    : '${time ~/ 60}:${(time.floor() % 60).toString().padLeft(2, '0')}';
typedef ClipMove = ({String id, double startTime});
List<ClipMove> computeRippleUpdates(
  List<TimelineClip> clips,
  String draggedId,
  double proposed,
) {
  final origin = clips.where((c) => c.id == draggedId).firstOrNull;
  if (origin == null) return [];
  final start = clampClipMove(proposed), delta = start - origin.startTime;
  return [
    (id: draggedId, startTime: start),
    if (delta != 0)
      for (final clip in clips)
        if (clip.id != draggedId && clip.startTime > origin.startTime)
          (id: clip.id, startTime: clampClipMove(clip.startTime + delta)),
  ];
}

class TrackLane extends StatelessWidget {
  const TrackLane({
    super.key,
    required this.clips,
    this.name,
    this.lane,
    this.height = kMinInteractiveDimension,
    this.pixelsPerSecond = 20,
    this.selectedClipId,
    this.onClipClick,
    this.onClipMove,
    this.onClipResize,
  });
  final List<TimelineClip> clips;
  final Widget? name;
  final String? lane, selectedClipId;
  final double height, pixelsPerSecond;
  final ClipEdit? onClipMove, onClipResize;
  final void Function(String, String?)? onClipClick;
  @override
  Widget build(BuildContext context) {
    final styles = Theme.of(context), theme = MoleculeTheme.of(context);
    Widget tile(TimelineClip clip) {
      final layout = clipToPixels(clip, pixelsPerSecond);
      final selected = selectedClipId == clip.id;
      final background =
          clip.color ??
          (selected
              ? styles.colorScheme.primaryContainer
              : styles.colorScheme.secondaryContainer);
      final handle = theme.gap.clamp(0.0, layout.width / 2);
      return Positioned(
        left: layout.left,
        width: layout.width,
        top: 0,
        bottom: 0,
        child: Semantics(
          selected: selected,
          label: t(
            'trackLane.aria.clip',
            values: {
              'label': clip.id,
              'startTime': clip.startTime,
              'duration': clip.duration,
            },
            defaultValue:
                'Clip {{label}} starting at {{startTime}}s for {{duration}}s',
          ),
          child: Material(
            color: background,
            borderRadius: BorderRadius.circular(theme.radius),
            child: Row(
              children: [
                Expanded(
                  child: _DragSurface(
                    key: ValueKey('move-${clip.id}'),
                    origin: clip.startTime,
                    scale: pixelsPerSecond,
                    callback: onClipMove == null
                        ? null
                        : (v) => onClipMove!(clip.id, clampClipMove(v), lane),
                    onTap: onClipClick == null
                        ? null
                        : () => onClipClick!(clip.id, lane),
                    child: Center(
                      child: DefaultTextStyle.merge(
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        child: clip.label ?? Text(clip.id),
                      ),
                    ),
                  ),
                ),
                if (onClipResize != null)
                  SizedBox(
                    width: handle,
                    child: _DragSurface(
                      key: ValueKey('resize-${clip.id}'),
                      origin: clip.duration,
                      scale: pixelsPerSecond,
                      callback: (v) =>
                          onClipResize!(clip.id, max(.05, v), lane),
                      child: Center(
                        child: Icon(
                          Icons.drag_indicator,
                          size: handle,
                          semanticLabel: t(
                            'trackLane.aria.resize',
                            defaultValue: 'Resize clip',
                          ),
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
      );
    }

    return SizedBox(
      height: height,
      child: Row(
        children: [
          ?name,
          Expanded(
            child: ColoredBox(
              color: styles.colorScheme.surfaceContainer,
              child: Stack(
                fit: StackFit.expand,
                children: [for (final clip in clips) tile(clip)],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _DragSurface extends StatefulWidget {
  const _DragSurface({
    super.key,
    this.onTap,
    required this.origin,
    required this.scale,
    required this.callback,
    required this.child,
  });
  final VoidCallback? onTap;
  final double origin, scale;
  final ValueChanged<double>? callback;
  final Widget child;
  @override
  State<_DragSurface> createState() => _DragState();
}

class _DragState extends State<_DragSurface> {
  double start = 0, origin = 0;
  int? pointer;
  bool moved = false;
  @override
  Widget build(BuildContext context) => Listener(
    behavior: HitTestBehavior.opaque,
    onPointerDown: (e) {
      moved = false;
      start = e.position.dx;
      origin = widget.origin;
      pointer = e.pointer;
    },
    onPointerMove: (e) {
      if (pointer != e.pointer) return;
      final dx = e.position.dx - start;
      if (dx.abs() >= 3) moved = true;
      if (moved) widget.callback?.call(origin + dx / _scale(widget.scale));
    },
    onPointerCancel: (_) => pointer = null,
    onPointerUp: (_) => pointer = null,
    child: GestureDetector(
      onHorizontalDragStart: widget.callback == null
          ? null
          : (_) => moved = true,
      child: InkWell(
        onTap: widget.onTap == null
            ? null
            : () {
                if (!moved) widget.onTap!();
                moved = false;
              },
        child: widget.child,
      ),
    ),
  );
}

class VideoTimeline extends StatelessWidget {
  const VideoTimeline({
    super.key,
    required this.tracks,
    required this.duration,
    required this.currentTime,
    this.mode = VideoTimelineMode.ripple,
    this.onSeek,
    this.onZoomChange,
    this.onClipClick,
    this.onClipMove,
    this.onClipResize,
    this.selectedClipId,
    this.pixelsPerSecond = 20,
    this.zoomMin = 2,
    this.zoomMax = 200,
    this.trackHeight = kMinInteractiveDimension,
    this.laneHeaderWidth,
    this.rulerHeight,
  });
  final List<TimelineTrack> tracks;
  final double currentTime,
      duration,
      pixelsPerSecond,
      zoomMin,
      zoomMax,
      trackHeight;
  final double? laneHeaderWidth, rulerHeight;
  final VideoTimelineMode mode;
  final String? selectedClipId;
  final ValueChanged<double>? onSeek, onZoomChange;
  final ClipEdit? onClipMove, onClipResize;
  final void Function(String, String?)? onClipClick;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context), styles = Theme.of(context);
    final scale = _scale(pixelsPerSecond), end = clampClipMove(duration);
    final header = laneHeaderWidth ?? theme.largeGap * 5,
        ruler = rulerHeight ?? theme.largeGap;
    void zoom(double direction) => onZoomChange?.call(
      zoomFromWheelDelta(scale, direction, zoomMin, zoomMax),
    );
    void move(TimelineTrack track, String id, double start) {
      final updates = mode == VideoTimelineMode.insert
          ? [(id: id, startTime: start)]
          : computeRippleUpdates(track.clips, id, start);
      for (final update in updates) {
        onClipMove?.call(update.id, update.startTime, track.id);
      }
    }

    return Semantics(
      container: true,
      label: t('videoTimeline.aria.root', defaultValue: 'Video timeline'),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Row(
            children: [
              Text(
                mode == VideoTimelineMode.insert
                    ? t('videoTimeline.mode.insert', defaultValue: 'Insert')
                    : t('videoTimeline.mode.ripple', defaultValue: 'Ripple'),
              ),
              IconButton(
                tooltip: t('videoTimeline.zoom.out', defaultValue: 'Zoom out'),
                onPressed: onZoomChange == null ? null : () => zoom(1),
                icon: const Icon(Icons.zoom_out),
              ),
              Expanded(
                child: Slider(
                  label: t(
                    'videoTimeline.aria.zoom',
                    defaultValue: 'Timeline zoom',
                  ),
                  min: zoomMin,
                  max: zoomMax,
                  value: clampZoom(scale, zoomMin, zoomMax),
                  onChanged: onZoomChange,
                ),
              ),
              IconButton(
                tooltip: t('videoTimeline.zoom.in', defaultValue: 'Zoom in'),
                onPressed: onZoomChange == null ? null : () => zoom(-1),
                icon: const Icon(Icons.zoom_in),
              ),
            ],
          ),
          Listener(
            onPointerSignal: (event) {
              if (event is PointerScrollEvent) zoom(event.scrollDelta.dy);
            },
            child: SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              child: SizedBox(
                width: header + scale * end,
                child: Stack(
                  children: [
                    Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Padding(
                          padding: EdgeInsets.only(left: header),
                          child: Semantics(
                            label: t(
                              'videoTimeline.aria.ruler',
                              defaultValue: 'Time ruler',
                            ),
                            child: GestureDetector(
                              behavior: HitTestBehavior.opaque,
                              onTapUp: onSeek == null
                                  ? null
                                  : (e) => onSeek!(
                                      pixelsToTime(
                                        e.localPosition.dx,
                                        scale,
                                      ).clamp(0, end),
                                    ),
                              child: SizedBox(
                                height: ruler,
                                width: double.infinity,
                                child: Stack(
                                  children: [
                                    for (final tick in computeRulerTicks(
                                      end,
                                      scale,
                                    ))
                                      Positioned(
                                        left: tick.pixel,
                                        child: Text(
                                          formatTickTime(tick.time),
                                          style: styles.textTheme.labelSmall,
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                        for (final track in tracks)
                          TrackLane(
                            key: ValueKey(track.id),
                            name: SizedBox(
                              width: header,
                              child: Text(
                                track.name ??
                                    t(
                                      'videoTimeline.trackKind.${track.kind.name}',
                                      defaultValue: switch (track.kind) {
                                        TrackKind.audio => 'Audio',
                                        TrackKind.video => 'Video',
                                        TrackKind.subtitle => 'Subtitle',
                                      },
                                    ),
                              ),
                            ),
                            clips: track.clips,
                            lane: track.id,
                            height: trackHeight,
                            pixelsPerSecond: scale,
                            selectedClipId: selectedClipId,
                            onClipClick: onClipClick,
                            onClipResize: onClipResize,
                            onClipMove: onClipMove == null
                                ? null
                                : (id, time, _) => move(track, id, time),
                          ),
                      ],
                    ),
                    Positioned(
                      left: header + currentTime.clamp(0, end) * scale,
                      top: 0,
                      bottom: 0,
                      child: IgnorePointer(
                        child: Semantics(
                          label: t(
                            'videoTimeline.aria.playhead',
                            values: {'time': currentTime.toStringAsFixed(2)},
                            defaultValue: 'Playhead at {{time}}s',
                          ),
                          child: VerticalDivider(
                            width: theme.dotOffset,
                            color: styles.colorScheme.primary,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
