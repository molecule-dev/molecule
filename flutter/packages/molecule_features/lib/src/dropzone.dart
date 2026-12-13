import 'dart:typed_data';

import 'package:cross_file/cross_file.dart';
import 'package:desktop_drop/desktop_drop.dart';
import 'package:file_picker/file_picker.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

import 'upload.dart';

final class DroppedFile extends PlatformFile {
  DroppedFile(this.xFile);
  @override
  final XFile xFile;
  @override
  String get name => xFile.name;
  @override
  Uri get uri => Uri.tryParse(xFile.path)?.hasScheme == true
      ? Uri.parse(xFile.path)
      : Uri.file(xFile.path);
  @override
  int? lengthSync() => null;
  @override
  Future<int> length() => xFile.length();
  @override
  Future<Uint8List> readAsBytes() => xFile.readAsBytes();
  @override
  Stream<Uint8List> readAsByteStream() => xFile.openRead();
}

class FileDropzone extends StatefulWidget {
  const FileDropzone({
    super.key,
    required this.onFiles,
    this.accept,
    this.multiple = false,
    this.disabled = false,
    this.maxSize,
    this.onRejected,
    this.onError,
    this.child,
  });
  final ValueChanged<List<PlatformFile>> onFiles;
  final ValueChanged<List<PlatformFile>>? onRejected;
  final ValueChanged<Object>? onError;
  final String? accept;
  final int? maxSize;
  final bool multiple, disabled;
  final Widget? child;
  @override
  State<FileDropzone> createState() => _DropzoneState();
}

class _DropzoneState extends State<FileDropzone> {
  bool _hover = false, _busy = false;
  Future<void> _deliver(Future<List<PlatformFile>> Function() read) async {
    if (widget.disabled || _busy) return;
    setState(() {
      _busy = true;
      _hover = false;
    });
    final accepted = <PlatformFile>[], rejected = <PlatformFile>[];
    try {
      final files = await read();
      for (final file in files) {
        final size = await file.length();
        if (!mounted || widget.disabled) return;
        final mime = file is DroppedFile ? file.xFile.mimeType : null;
        if (size == null ||
            filterPickedFiles(
              [
                (
                  name: file.name,
                  size: size,
                  type: mime ?? getMimeType(file.name),
                ),
              ],
              accept: widget.accept,
              maxSize: widget.maxSize,
            ).rejected.isNotEmpty) {
          rejected.add(file);
        } else if (widget.multiple || accepted.isEmpty) {
          accepted.add(file);
        }
      }
    } catch (error) {
      if (!mounted) return;
      if (widget.onError == null) rethrow;
      widget.onError!(error);
      return;
    } finally {
      if (mounted) setState(() => _busy = false);
    }
    if (!mounted || widget.disabled) return;
    if (accepted.isNotEmpty) widget.onFiles(accepted);
    if (rejected.isNotEmpty) widget.onRejected?.call(rejected);
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final enabled = !widget.disabled && !_busy;
    return DropTarget(
      enable: enabled,
      onDragEntered: (_) => setState(() => _hover = true),
      onDragExited: (_) => setState(() => _hover = false),
      onDragDone: (event) => _deliver(
        () async =>
            event.files.whereType<DropItemFile>().map(DroppedFile.new).toList(),
      ),
      child: OutlinedButton(
        onPressed: enabled
            ? () => _deliver(() => getProvider(filePicker).pick())
            : null,
        style: _hover && enabled
            ? OutlinedButton.styleFrom(
                backgroundColor: Theme.of(context).colorScheme.primaryContainer,
              )
            : null,
        child: Padding(
          padding: EdgeInsets.all(theme.largeGap),
          child:
              widget.child ??
              ListenableBuilder(
                listenable: translations,
                builder: (context, _) => Column(
                  mainAxisSize: MainAxisSize.min,
                  spacing: theme.smallGap,
                  children: [
                    Text(
                      t(
                        'fileDropzone.dropHere',
                        defaultValue: 'Drop files here or click to browse',
                      ),
                    ),
                    if (widget.accept case final accept?)
                      Text(
                        t(
                          'fileDropzone.accepts',
                          values: {'accept': accept},
                          defaultValue: 'Accepts: {{accept}}',
                        ),
                      ),
                  ],
                ),
              ),
        ),
      ),
    );
  }
}
