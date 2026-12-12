import 'dart:math' as math;

import 'package:flutter/gestures.dart';
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:vector_math/vector_math_64.dart' show Vector3;

import 'mesh.dart';

enum ThreeViewerLighting { studio, sunset, flat }

class ThreeViewer extends StatefulWidget {
  const ThreeViewer({
    super.key,
    required this.src,
    this.format,
    this.lighting = ThreeViewerLighting.studio,
    this.background,
    this.autoRotate = false,
    this.cameraTarget,
    this.onLoad,
    this.onError,
    this.read,
  });
  final Uri src;
  final ThreeViewerFormat? format;
  final ThreeViewerLighting lighting;
  final Color? background;
  final bool autoRotate;
  final Vector3? cameraTarget;
  final VoidCallback? onLoad;
  final ValueChanged<Object>? onError;
  final MeshLoader? read;
  @override
  State<ThreeViewer> createState() => _ThreeState();
}

class _ThreeState extends State<ThreeViewer>
    with SingleTickerProviderStateMixin {
  late final spin = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 30),
  );
  TriangleMesh? mesh;
  int generation = 0;
  bool failed = false;
  double yaw = 0, pitch = 0, zoom = 1, initial = 1;
  http.Client? client;
  @override
  void initState() {
    super.initState();
    load();
    if (widget.autoRotate) spin.repeat();
  }

  @override
  void didUpdateWidget(ThreeViewer old) {
    super.didUpdateWidget(old);
    if (old.src != widget.src ||
        old.format != widget.format ||
        old.read != widget.read)
      load();
    if (old.autoRotate != widget.autoRotate) {
      if (widget.autoRotate) {
        spin.repeat();
      } else {
        spin.stop();
      }
    }
  }

  Future<void> load() async {
    final revision = ++generation;
    client?.close();
    client = widget.read == null ? http.Client() : null;
    mesh = null;
    failed = false;
    TriangleMesh result;
    try {
      final source = widget.src;
      final data = source.data;
      result = await TriangleMesh.load(
        source,
        widget.read ??
            (data != null
                ? (_) async => data.contentAsBytes()
                : client!.readBytes),
        format: widget.format,
      );
    } catch (e) {
      if (!mounted || revision != generation) return;
      setState(() => failed = true);
      widget.onError?.call(e);
      return;
    }
    if (!mounted || revision != generation) return;
    setState(() {
      mesh = result;
      zoom = 1;
      yaw = pitch = 0;
    });
    widget.onLoad?.call();
  }

  @override
  void dispose() {
    generation++;
    client?.close();
    spin.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context).colorScheme;
    final model = mesh;
    void magnify(double z) => setState(() => zoom = z.clamp(.1, 10));
    return LayoutBuilder(
      builder: (context, box) {
        final height = box.hasBoundedHeight
            ? math.max(box.maxHeight, 240.0)
            : 240.0;
        final width = box.hasBoundedWidth ? box.maxWidth : 240.0;
        return ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 240),
          child: ColoredBox(
            color: widget.background ?? theme.surface,
            child: SizedBox(
              width: width,
              height: height,
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (model != null && !failed)
                    Semantics(
                      label: t(
                        'threeViewer.aria.canvas',
                        defaultValue: '3D model viewer',
                      ),
                      onIncrease: () => magnify(zoom * 1.1),
                      onDecrease: () => magnify(zoom / 1.1),
                      child: Listener(
                        onPointerSignal: (e) {
                          if (e is PointerScrollEvent) {
                            GestureBinding.instance.pointerSignalResolver
                                .register(
                                  e,
                                  (_) => magnify(
                                    zoom * math.exp(-e.scrollDelta.dy * .001),
                                  ),
                                );
                          }
                        },
                        child: GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onScaleStart: (_) => initial = zoom,
                          onScaleUpdate: (e) {
                            yaw += e.focalPointDelta.dx * .01;
                            pitch = (pitch + e.focalPointDelta.dy * .01).clamp(
                              -math.pi / 2,
                              math.pi / 2,
                            );
                            magnify(initial * e.scale);
                          },
                          child: CustomPaint(
                            size: Size(width, height),
                            painter: MeshPainter(
                              model,
                              widget.cameraTarget ?? model.center,
                              yaw,
                              pitch,
                              zoom,
                              spin,
                              theme,
                              widget.lighting,
                            ),
                          ),
                        ),
                      ),
                    ),
                  if (failed)
                    Center(
                      child: Semantics(
                        liveRegion: true,
                        child: Text(
                          t(
                            'threeViewer.error',
                            defaultValue: 'Failed to load 3D model.',
                          ),
                        ),
                      ),
                    )
                  else if (model == null)
                    Center(
                      child: CircularProgressIndicator(
                        semanticsLabel: t(
                          'threeViewer.loading',
                          defaultValue: 'Loading 3D model…',
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        );
      },
    );
  }
}

class MeshPainter extends CustomPainter {
  MeshPainter(
    this.mesh,
    this.target,
    this.yaw,
    this.pitch,
    this.zoom,
    this.spin,
    this.scheme,
    this.lighting,
  ) : super(repaint: spin);
  final TriangleMesh mesh;
  final Vector3 target;
  final double yaw, pitch, zoom;
  final Animation<double> spin;
  final ColorScheme scheme;
  final ThreeViewerLighting lighting;
  @override
  void paint(Canvas canvas, Size size) {
    final theta = yaw + spin.value * 2 * math.pi;
    final rotation = Matrix4.rotationX(pitch)
      ..multiply(Matrix4.rotationY(theta));
    final center = size.center(Offset.zero), distance = 3 * mesh.radius;
    final focal = size.shortestSide * 1.25 * zoom;
    Vector3 rotate(Vector3 v) => rotation.transform3(v - target);
    Offset project(Vector3 v) =>
        center + Offset(v.x, -v.y) * (focal / (distance - v.z));
    final triangles = <({double depth, Path path, Color color})>[];
    for (final face in mesh.faces) {
      final a = rotate(face.a), b = rotate(face.b), c = rotate(face.c);
      if (math.max(a.z, math.max(b.z, c.z)) >= distance) continue;
      final normal = (b - a).cross(c - a)..normalize();
      if (normal.z < 0) normal.negate();
      double light(double x, double y, double z) =>
          math.max(0, normal.dot(Vector3(x, y, z)..normalize()));
      final color = face.color;
      Color ink = color == null
          ? scheme.primary
          : Color.from(
              alpha: color[3],
              red: color[0],
              green: color[1],
              blue: color[2],
            );
      if (lighting == ThreeViewerLighting.sunset)
        ink = Color.lerp(ink, scheme.tertiary, .4 * (1 - normal.y))!;
      final level = switch (lighting) {
        ThreeViewerLighting.flat => 1.0,
        ThreeViewerLighting.sunset =>
          .35 + .65 * light(5, 3, 2) + .2 * light(-4, 2, -3),
        ThreeViewerLighting.studio =>
          .4 +
              .55 * light(5, 5, 5) +
              .3 * light(-5, 2, 3) +
              .2 * light(0, 4, -5),
      };
      final shaded = ink.withValues(
        red: (ink.r * level).clamp(0, 1),
        green: (ink.g * level).clamp(0, 1),
        blue: (ink.b * level).clamp(0, 1),
      );
      triangles.add((
        depth: a.z + b.z + c.z,
        path: Path()..addPolygon([project(a), project(b), project(c)], true),
        color: shaded,
      ));
    }
    triangles.sort((a, b) => a.depth.compareTo(b.depth));
    canvas.save();
    canvas.clipRect(Offset.zero & size);
    final paint = Paint();
    for (final triangle in triangles)
      canvas.drawPath(triangle.path, paint..color = triangle.color);
    canvas.restore();
  }

  @override
  bool shouldRepaint(MeshPainter old) =>
      mesh != old.mesh ||
      yaw != old.yaw ||
      pitch != old.pitch ||
      zoom != old.zoom ||
      target != old.target ||
      lighting != old.lighting ||
      scheme != old.scheme ||
      spin != old.spin;
}
