import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum FileKind {
  image(Icons.image, 'Image file'),
  video(Icons.movie, 'Video file'),
  audio(Icons.audiotrack, 'Audio file'),
  document(Icons.description, 'Document'),
  archive(Icons.archive, 'Archive'),
  code(Icons.code, 'Code file'),
  folder(Icons.folder, 'Folder'),
  other(Icons.insert_drive_file, 'File');

  const FileKind(this.icon, this.label);
  final IconData icon;
  final String label;
  String get localized => t('file-card.kind.$name', defaultValue: label);
}

class FileIcon extends StatelessWidget {
  const FileIcon(this.kind, {super.key, this.size, this.ariaLabel});
  final FileKind kind;
  final double? size;
  final String? ariaLabel;
  @override
  Widget build(BuildContext context) =>
      Icon(kind.icon, size: size, semanticLabel: ariaLabel ?? kind.localized);
}

class FileSummary {
  const FileSummary({
    required this.id,
    required this.name,
    required this.size,
    required this.kind,
    this.modifiedAt,
    this.thumbnail,
  });
  final String id, name;
  final num size;
  final FileKind kind;
  final Object? modifiedAt;
  final ImageProvider? thumbnail;
}

({String n, String unit}) sizeParts(num bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  if (!bytes.isFinite || bytes < 0) return (n: '0', unit: 'B');
  var value = bytes.toDouble();
  int i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return (
    n: i == 0 || value >= 100
        ? value.round().toString()
        : value.toStringAsFixed(1).replaceFirst(RegExp(r'\.0$'), ''),
    unit: units[i],
  );
}

String formatFileSize(num bytes) {
  final (:n, :unit) = sizeParts(bytes);
  return t(
    'file-card.size.${unit.toLowerCase()}',
    values: {'n': n},
    defaultValue: '$n $unit',
  );
}

String fileModified(Object at, {DateTime? now}) {
  final date = switch (at) {
    DateTime d => d,
    num n when n.isFinite && n.abs() <= 8640000000000000 =>
      DateTime.fromMillisecondsSinceEpoch(n.toInt()),
    _ => DateTime.tryParse(at.toString()),
  };
  if (date == null) return at.toString();
  final minutes = (now ?? DateTime.now()).difference(date).inMinutes;
  if (minutes < 1)
    return t('file-card.modified.just-now', defaultValue: 'just now');
  if (minutes >= 365 * 1440)
    return date.toUtc().toIso8601String().split('T').first;
  final (unit, divisor, label) = switch (minutes) {
    < 60 => ('minute', 1, 'min'),
    < 1440 => ('hour', 60, 'hr'),
    < 10080 => ('day', 1440, 'days'),
    < 43200 => ('week', 10080, 'wk'),
    _ => ('month', 43200, 'mo'),
  };
  final n = minutes ~/ divisor;
  return t(
    'file-card.modified.$unit-${n == 1 ? 'one' : 'other'}',
    values: {'count': n},
    defaultValue: unit == 'day' && n == 1 ? 'yesterday' : '$n $label ago',
  );
}

class FileCard extends StatelessWidget {
  const FileCard({
    super.key,
    required this.file,
    this.selected = false,
    this.row = false,
    this.now,
    this.actions,
    this.onTap,
    this.onContextMenu,
  });
  final FileSummary file;
  final DateTime? now;
  final bool selected, row;
  final Widget? actions;
  final ValueChanged<FileSummary>? onTap;
  final void Function(FileSummary, Offset)? onContextMenu;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final preview = file.thumbnail == null
        ? FileIcon(file.kind)
        : Image(
            image: file.thumbnail!,
            fit: BoxFit.cover,
            errorBuilder: (_, _, _) => FileIcon(file.kind),
          );
    final size = file.kind == FileKind.folder
        ? null
        : formatFileSize(file.size);
    final when = file.modifiedAt == null
        ? null
        : fileModified(file.modifiedAt!, now: now);
    final label = t(
      'file-card.aria.root',
      values: {'name': file.name, 'kind': file.kind.localized},
      defaultValue: '${file.name}, ${file.kind.localized}',
    );
    final info = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(file.name, maxLines: 1, overflow: TextOverflow.ellipsis),
        Wrap(
          spacing: theme.smallGap,
          children: [
            if (size != null) Text(size),
            if (when != null) Text(when),
          ],
        ),
      ],
    );
    final description = [
      label,
      if (size != null)
        t(
          'file-card.aria.size',
          values: {'size': size},
          defaultValue: 'Size $size',
        ),
      if (when != null)
        t(
          'file-card.aria.modified',
          values: {'when': when},
          defaultValue: 'Modified $when',
        ),
    ].join(', ');
    final content = Semantics(
      label: description,
      button: onTap != null,
      selected: selected,
      child: GestureDetector(
        onSecondaryTapUp: onContextMenu == null
            ? null
            : (e) => onContextMenu!(file, e.globalPosition),
        onLongPressStart: onContextMenu == null
            ? null
            : (e) => onContextMenu!(file, e.globalPosition),
        child: InkWell(
          onTap: onTap == null ? null : () => onTap!(file),
          child: ExcludeSemantics(
            child: Padding(
              padding: EdgeInsets.all(theme.smallGap),
              child: row
                  ? Row(
                      spacing: theme.smallGap,
                      children: [
                        SizedBox.square(
                          dimension: kMinInteractiveDimension,
                          child: preview,
                        ),
                        Expanded(child: info),
                      ],
                    )
                  : Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        AspectRatio(aspectRatio: 4 / 3, child: preview),
                        info,
                      ],
                    ),
            ),
          ),
        ),
      ),
    );
    return Card(
      color: selected ? Theme.of(context).colorScheme.secondaryContainer : null,
      child: row
          ? Row(
              children: [
                Expanded(child: content),
                ?actions,
              ],
            )
          : Column(
              mainAxisSize: MainAxisSize.min,
              children: [content, ?actions],
            ),
    );
  }
}
