import 'dart:convert';
import 'dart:io';

/// Environment variable naming the preview browser log file.
const previewBrowserLogEnv = 'MOL_PREVIEW_BROWSER_LOG';

/// Maximum retained tail size of the preview browser log file (512 KB).
const maxPreviewLogBytes = 512 * 1024;

/// Maximum character length of a single formatted log entry body.
const maxPreviewEntryChars = 2000;

String _asString(Object? value) => value is String ? value : '';

/// Formats a preview page `console` or `pageerror` event as a single log line.
/// Returns `null` for event kinds the log does not record.
String? formatPreviewLogEntry(Map<String, Object?> event, {DateTime? now}) {
  final stamp = (now ?? DateTime.now().toUtc()).toUtc().toIso8601String();
  final kind = event['event'];
  if (kind == 'console') {
    final rawType = _asString(event['type']);
    final level = rawType == 'warning'
        ? 'warn'
        : (rawType.isEmpty ? 'log' : rawType);
    final body = _asString(event['text']);
    final clipped = body.length > maxPreviewEntryChars
        ? body.substring(0, maxPreviewEntryChars)
        : body;
    return '[$stamp] [$level] $clipped\n';
  }
  if (kind == 'pageerror') {
    final url = _asString(event['url']);
    final where = url.isNotEmpty ? ' ($url:${event['lineNumber'] ?? 0})' : '';
    final stack = _asString(event['stack']);
    final rawMsg = _asString(event['message']);
    final msg = rawMsg.isEmpty ? 'Error' : rawMsg;
    final body = 'Uncaught: $msg$where${stack.isNotEmpty ? '\n$stack' : ''}';
    final clipped = body.length > maxPreviewEntryChars
        ? body.substring(0, maxPreviewEntryChars)
        : body;
    return '[$stamp] [error] $clipped\n';
  }
  return null;
}

/// Appends preview browser console and pageerror events to a bounded log file,
/// keeping the newest [maxBytes] (512 KB default) when the file outgrows its cap.
class PreviewConsoleLogWriter {
  PreviewConsoleLogWriter(this.file, {this.maxBytes = maxPreviewLogBytes})
    : _size = file.existsSync() ? file.lengthSync() : 0;

  final File file;
  final int maxBytes;
  int _size;

  /// Creates a writer for [path] (defaulting to `MOL_PREVIEW_BROWSER_LOG`), or
  /// returns `null` when unset/empty.
  static PreviewConsoleLogWriter? fromPath([String? path]) {
    final target = path ?? Platform.environment[previewBrowserLogEnv];
    if (target == null || target.isEmpty) return null;
    return PreviewConsoleLogWriter(File(target));
  }

  void write(Map<String, Object?> event, {DateTime? now}) {
    final entry = formatPreviewLogEntry(event, now: now);
    if (entry == null) return;
    try {
      final bytes = utf8.encode(entry);
      file.writeAsBytesSync(bytes, mode: FileMode.append, flush: true);
      _size += bytes.length;
      if (_size > maxBytes) {
        final full = file.readAsBytesSync();
        final start = full.length > maxBytes ? full.length - maxBytes : 0;
        final tail = full.sublist(start);
        file.writeAsBytesSync(tail, mode: FileMode.write, flush: true);
        _size = tail.length;
      }
    } catch (_) {
      // Unwritable log drops only this entry so the preview keeps running.
    }
  }
}
