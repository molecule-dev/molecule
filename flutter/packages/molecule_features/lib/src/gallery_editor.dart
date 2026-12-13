import 'dart:async';

import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'dropzone.dart';
import 'upload.dart';

typedef GalleryUpload = FutureOr<List<ImageProvider?>> Function(
  List<PlatformFile> files,
);

class ImageGalleryEditor extends StatefulWidget {
  const ImageGalleryEditor({
    super.key,
    required this.slots,
    required this.onChange,
    this.onPickFiles,
    this.onError,
    this.maxImages = 24,
    this.header,
    this.counter,
    this.dropZoneTitle,
    this.dropZoneHint,
    this.confirmRemoveMessage,
    this.statusMessage,
    this.emptySlotIcon,
  }) : assert(maxImages >= 0);
  final List<ImageProvider?> slots;
  final ValueChanged<List<ImageProvider?>> onChange;
  final GalleryUpload? onPickFiles;
  final ValueChanged<Object>? onError;
  final int maxImages;
  final Widget? header,
      counter,
      dropZoneTitle,
      dropZoneHint,
      statusMessage,
      emptySlotIcon;
  final String? confirmRemoveMessage;
  @override
  State<ImageGalleryEditor> createState() => _GalleryEditorState();
}

class _GalleryEditorState extends State<ImageGalleryEditor> {
  bool busy = false, failed = false;
  List<ImageProvider?> get slots =>
      widget.slots.take(widget.maxImages).toList();
  String label(String key, String fallback) =>
      t('imageGalleryEditor.$key', defaultValue: fallback);
  void report(Object error) {
    if (!mounted) return;
    setState(() => failed = true);
    widget.onError?.call(error);
  }

  Future<void> place(List<PlatformFile> files, [int? index]) async {
    if (busy || files.isEmpty) return;
    setState(() {
      busy = true;
      failed = false;
    });
    try {
      final available = index == null
          ? slots.where((s) => s == null).length
          : 1;
      if (available == 0) return;
      final upload = widget.onPickFiles;
      final images = upload != null
          ? await upload(files)
          : await Future.wait(
              files
                  .take(available)
                  .map((file) async => MemoryImage(await file.readAsBytes())),
            );
      if (!mounted) return;
      final next = slots;
      if (index != null) {
        if (index >= next.length || next[index] != null || images.isEmpty)
          return;
        next[index] = images.first;
      } else {
        for (final image in images) {
          final i = next.indexOf(null);
          if (i < 0) break;
          next[i] = image;
        }
      }
      widget.onChange(next);
    } catch (error) {
      report(error);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> activateSlot(int i) async {
    final image = slots[i];
    if (image == null) {
      try {
        final files = await getProvider(filePicker)
            .pick(extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
        if (mounted) await place(files, i);
      } catch (error) {
        report(error);
      }
      return;
    }
    final yes = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(label('remove.title', 'Remove image?')),
        content: Text(
          widget.confirmRemoveMessage ??
              label('remove.message', 'Remove this image?'),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(MaterialLocalizations.of(context).cancelButtonLabel),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(label('aria.removeImage', 'Remove image')),
          ),
        ],
      ),
    );
    if (!mounted || yes != true) return;
    final next = slots;
    if (i < next.length && next[i] == image) {
      next[i] = null;
      widget.onChange(next);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final tokens = MoleculeTheme.of(context);
      return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: tokens.gap,
        children: [
          if (widget.header != null || widget.counter != null)
            Row(
              children: [
                Expanded(child: widget.header ?? const SizedBox()),
                ?widget.counter,
              ],
            ),
          FileDropzone(
            accept: 'image/*',
            multiple: true,
            disabled: busy || !slots.contains(null),
            onFiles: place,
            onError: report,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Icon(Icons.upload),
                widget.dropZoneTitle ??
                    Text(label('dropZone.title', 'Drag and drop assets here')),
                widget.dropZoneHint ??
                    Text(
                      label('dropZone.hint', 'or click to browse local files'),
                    ),
              ],
            ),
          ),
          Wrap(
            spacing: tokens.smallGap,
            runSpacing: tokens.smallGap,
            children: [
              for (final (i, image) in slots.indexed)
                SizedBox.square(
                  dimension: kMinInteractiveDimension * 2,
                  child: IconButton(
                    key: ValueKey('gallery-slot-$i'),
                    tooltip: image == null
                        ? label('aria.addImage', 'Add image')
                        : label('aria.removeImage', 'Remove image'),
                    onPressed: busy ? null : () => activateSlot(i),
                    icon: image == null
                        ? widget.emptySlotIcon ?? const Icon(Icons.image)
                        : Image(
                            image: image,
                            fit: BoxFit.cover,
                            errorBuilder: (_, _, _) =>
                                const Icon(Icons.broken_image),
                          ),
                  ),
                ),
            ],
          ),
          if (busy) const LinearProgressIndicator(),
          if (failed)
            Semantics(
              liveRegion: true,
              child: Text(
                t(
                  'error.unknown',
                  defaultValue: 'An unexpected error occurred.',
                ),
              ),
            ),
          ?widget.statusMessage,
        ],
      );
    },
  );
}
