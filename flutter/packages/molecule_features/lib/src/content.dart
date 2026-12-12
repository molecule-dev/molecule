import 'plugin_material.dart';

import 'package:fl_chart/fl_chart.dart';
import 'package:flutter_code_editor/flutter_code_editor.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_quill/flutter_quill.dart';
import 'package:latlong2/latlong.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:video_player/video_player.dart';

const content = Bond<ContentProvider>('content');

abstract interface class ContentProvider {
  Widget markdown(String source, {ValueChanged<Uri>? open});
  Widget code(CodeController controller);
  Widget richText(QuillController controller);
  Widget lineChart(List<double> values, {required String label});
  Widget map({
    required LatLng center,
    required String tiles,
    required String userAgentPackageName,
    List<Marker> markers,
  });
  Widget calendar({
    required DateTime first,
    required DateTime last,
    required DateTime selected,
    required ValueChanged<DateTime> onChanged,
  });
  Widget video(VideoPlayerController controller);
}

/// Controllers are owned by the caller so state survives switching views.
class FlutterContent implements ContentProvider {
  const FlutterContent();
  @override
  Widget markdown(String source, {ValueChanged<Uri>? open}) => MarkdownBody(
    data: source,
    selectable: true,
    onTapLink: (text, url, title) {
      final uri = Uri.tryParse(url ?? '');
      if (uri != null && {'https', 'http', 'mailto'}.contains(uri.scheme))
        open?.call(uri);
    },
  );
  @override
  Widget code(CodeController controller) =>
      PluginMaterial(child: CodeField(controller: controller));
  @override
  Widget richText(QuillController controller) => PluginMaterial(
    child: Column(
      children: [
        QuillSimpleToolbar(controller: controller),
        Expanded(child: QuillEditor.basic(controller: controller)),
      ],
    ),
  );
  @override
  Widget lineChart(List<double> values, {required String label}) => Builder(
    builder: (context) => Semantics(
      label: label,
      value: values.join(', '),
      child: LineChart(
        LineChartData(
          lineBarsData: [
            LineChartBarData(
              color: Theme.of(context).colorScheme.primary,
              spots: [
                for (final (i, value) in values.indexed)
                  FlSpot(i.toDouble(), value),
              ],
            ),
          ],
        ),
      ),
    ),
  );
  @override
  Widget map({
    required LatLng center,
    required String tiles,
    required String userAgentPackageName,
    List<Marker> markers = const [],
  }) => FlutterMap(
    options: MapOptions(initialCenter: center),
    children: [
      TileLayer(urlTemplate: tiles, userAgentPackageName: userAgentPackageName),
      MarkerLayer(markers: markers),
    ],
  );
  @override
  Widget calendar({
    required DateTime first,
    required DateTime last,
    required DateTime selected,
    required ValueChanged<DateTime> onChanged,
  }) => CalendarDatePicker(
    initialDate: selected,
    firstDate: first,
    lastDate: last,
    onDateChanged: onChanged,
  );
  @override
  Widget video(VideoPlayerController controller) =>
      ValueListenableBuilder<VideoPlayerValue>(
        valueListenable: controller,
        builder: (context, state, _) {
          if (state.hasError)
            return Text(
              t('video.error.playback', defaultValue: 'Playback failed'),
            );
          if (!state.isInitialized)
            return const Center(child: CircularProgressIndicator());
          return Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              AspectRatio(
                aspectRatio: state.aspectRatio,
                child: VideoPlayer(controller),
              ),
              VideoProgressIndicator(controller, allowScrubbing: true),
              IconButton(
                tooltip: state.isPlaying
                    ? t('video.pause', defaultValue: 'Pause')
                    : t('video.play', defaultValue: 'Play'),
                onPressed: state.isPlaying ? controller.pause : controller.play,
                icon: Icon(state.isPlaying ? Icons.pause : Icons.play_arrow),
              ),
            ],
          );
        },
      );
}
