import 'dart:convert';

/// Default filename written alongside `index.html` containing recent changes.
const String defaultReleaseNotesFilename = 'release-notes.json';

/// Default `<meta name="...">` carrying the build's ISO 8601 commit timestamp.
const String defaultBuildTimeMetaName = 'molecule-build-time';

/// Conventional-commit types that never reach end users.
const Set<String> internalReleaseNoteCommitTypes = {
  'test',
  'tests',
  'ci',
  'docs',
  'style',
  'build',
};

/// Separators `git log --format` cannot produce inside a commit message.
const String gitLogFieldSeparator = '\x1f';
const String gitLogRecordSeparator = '\x1e';

/// Kind of user-visible change in `release-notes.json`.
enum ReleaseNoteType {
  feat,
  fix,
  perf,
  other;

  static ReleaseNoteType fromName(String? raw) => switch (raw) {
    'feat' => ReleaseNoteType.feat,
    'fix' => ReleaseNoteType.fix,
    'perf' => ReleaseNoteType.perf,
    _ => ReleaseNoteType.other,
  };
}

/// One change listed in `release-notes.json`.
class ReleaseNoteEntry {
  const ReleaseNoteEntry({required this.type, required this.time, this.text});

  final ReleaseNoteType type;
  final String time;
  final String? text;

  factory ReleaseNoteEntry.fromJson(Map<String, dynamic> json) =>
      ReleaseNoteEntry(
        type: ReleaseNoteType.fromName(json['type'] as String?),
        time: (json['time'] as String?) ?? '',
        text: json['text'] as String?,
      );

  Map<String, dynamic> toJson() => {
    'type': type.name,
    'time': time,
    if (text != null && text!.isNotEmpty) 'text': text,
  };

  @override
  bool operator ==(Object other) =>
      other is ReleaseNoteEntry &&
      other.type == type &&
      other.time == time &&
      other.text == text;

  @override
  int get hashCode => Object.hash(type, time, text);

  @override
  String toString() =>
      'ReleaseNoteEntry(type: ${type.name}, time: $time, text: $text)';
}

/// Shape of `release-notes.json`.
class ReleaseNotes {
  const ReleaseNotes({this.builtAt, required this.entries});

  final String? builtAt;
  final List<ReleaseNoteEntry> entries;

  factory ReleaseNotes.fromJson(Map<String, dynamic> json) {
    final rawEntries = json['entries'];
    final entries = rawEntries is List
        ? rawEntries
              .whereType<Map<dynamic, dynamic>>()
              .map(
                (entry) => ReleaseNoteEntry.fromJson(
                  entry.map((k, v) => MapEntry('$k', v)),
                ),
              )
              .toList()
        : const <ReleaseNoteEntry>[];
    return ReleaseNotes(builtAt: json['builtAt'] as String?, entries: entries);
  }

  Map<String, dynamic> toJson() => {
    if (builtAt != null && builtAt!.isNotEmpty) 'builtAt': builtAt,
    'entries': entries.map((e) => e.toJson()).toList(),
  };

  String toJsonString() => jsonEncode(toJson());
}

/// What a waiting update brings, as one line for the update banner.
typedef UpdateSummary = ({String text, String compact});

final RegExp _releaseNoteTrailerPattern = RegExp(
  r'^release-note:\s*(.+)$',
  caseSensitive: false,
  multiLine: true,
);

final RegExp _conventionalSubjectPattern = RegExp(
  r'^(\w+)(?:\([^)]*\))?!?:\s*(.+)$',
);

String _sentenceCase(String text) {
  final trimmed = text.replaceFirst(RegExp(r'\.+$'), '').trim();
  if (trimmed.isEmpty) return '';
  return trimmed[0].toUpperCase() + trimmed.substring(1);
}

/// Converts a single commit into a [ReleaseNoteEntry], or returns `null` for
/// commits users never see (internal types or `Release-Note: none`).
ReleaseNoteEntry? commitToReleaseNote(
  String time,
  String subject, [
  String body = '',
]) {
  final trailer = _releaseNoteTrailerPattern.firstMatch(body)?.group(1)?.trim();
  if (trailer != null && trailer.toLowerCase() == 'none') return null;

  final match = _conventionalSubjectPattern.firstMatch(subject.trim());
  final kind = match?.group(1)?.toLowerCase();
  if (kind != null && internalReleaseNoteCommitTypes.contains(kind)) {
    return null;
  }

  final type = switch (kind) {
    'feat' => ReleaseNoteType.feat,
    'fix' => ReleaseNoteType.fix,
    'perf' => ReleaseNoteType.perf,
    _ => ReleaseNoteType.other,
  };

  final description =
      trailer ??
      (type == ReleaseNoteType.other ? null : match?.group(2)?.trim());
  final text = description == null || description.isEmpty
      ? null
      : _sentenceCase(description);

  return ReleaseNoteEntry(
    type: type,
    time: time,
    text: text == null || text.isEmpty ? null : text,
  );
}

/// Parses `git log --format=%cI\x1f%s\x1f%b\x1e` output into [ReleaseNotes].
ReleaseNotes parseGitLogReleaseNotes(String rawLog, {String? builtAt}) {
  final entries = <ReleaseNoteEntry>[];
  for (final rawRecord in rawLog.split(gitLogRecordSeparator)) {
    final record = rawRecord.replaceFirst(RegExp(r'^\n+'), '');
    if (record.isEmpty) continue;
    final parts = record.split(gitLogFieldSeparator);
    final time = parts.isNotEmpty ? parts[0] : '';
    final subject = parts.length > 1 ? parts[1] : '';
    final body = parts.length > 2
        ? parts.sublist(2).join(gitLogFieldSeparator)
        : '';
    final entry = commitToReleaseNote(time, subject, body);
    if (entry != null) entries.add(entry);
  }
  return ReleaseNotes(
    builtAt: builtAt == null || builtAt.isEmpty ? null : builtAt,
    entries: entries,
  );
}

/// Reads release notes by executing `git` through [runGit]. Returns empty
/// [ReleaseNotes] when the directory is not a git checkout or [runGit] throws.
ReleaseNotes buildReleaseNotesFromGit({
  required String Function(List<String> args) runGit,
  String rev = 'HEAD',
  int limit = 200,
}) {
  if (limit <= 0) throw RangeError.value(limit, 'limit', 'Must be positive');
  try {
    final builtAt = runGit(['log', '-1', '--format=%cI', rev]).trim();
    final raw = runGit([
      'log',
      '-$limit',
      '--no-merges',
      '--format=%cI$gitLogFieldSeparator%s$gitLogFieldSeparator%b$gitLogRecordSeparator',
      rev,
      '--',
      '.',
    ]);
    return parseGitLogReleaseNotes(raw, builtAt: builtAt);
  } catch (_) {
    return const ReleaseNotes(entries: []);
  }
}

String _escapeHtmlAttr(String value) => value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

/// Builds the `<meta name="molecule-build-time" content="...">` HTML tag, or
/// returns `null` when [builtAt] is missing/empty.
String? buildTimeMetaTag(
  String? builtAt, {
  String metaName = defaultBuildTimeMetaName,
}) {
  if (builtAt == null || builtAt.trim().isEmpty) return null;
  return '<meta name="${_escapeHtmlAttr(metaName)}" content="${_escapeHtmlAttr(builtAt.trim())}">';
}

/// Stamps `<meta name="molecule-build-time">` into [html] (idempotently
/// replacing any prior stamp with the same [metaName]).
String injectBuildTimeMeta(
  String html,
  String? builtAt, {
  String metaName = defaultBuildTimeMetaName,
}) {
  final tag = buildTimeMetaTag(builtAt, metaName: metaName);
  if (tag == null) return html;
  final existing = RegExp(
    '<meta\\b[^>]*\\bname=["\']${RegExp.escape(metaName)}["\'][^>]*>',
    caseSensitive: false,
  );
  if (existing.hasMatch(html)) {
    return html.replaceFirst(existing, tag);
  }
  final headClose = RegExp(r'</head>', caseSensitive: false);
  if (headClose.hasMatch(html)) {
    return html.replaceFirst(headClose, '  $tag\n</head>');
  }
  return '$tag\n$html';
}

/// Build output produced by the release-notes build step: the `release-notes.json`
/// asset plus the optional `<meta>` tag descriptor to inject into `index.html`.
class ReleaseNotesBuildArtifacts {
  const ReleaseNotesBuildArtifacts({
    required this.fileName,
    required this.source,
    required this.notes,
    this.metaTag,
    this.metaAttrs,
  });

  final String fileName;
  final String source;
  final ReleaseNotes notes;
  final String? metaTag;
  final Map<String, String>? metaAttrs;
}

/// Produces the build-time `release-notes.json` asset and HTML head meta stamp.
ReleaseNotesBuildArtifacts createReleaseNotesBuildArtifacts(
  ReleaseNotes notes, {
  String fileName = defaultReleaseNotesFilename,
  String metaName = defaultBuildTimeMetaName,
}) {
  final metaTag = buildTimeMetaTag(notes.builtAt, metaName: metaName);
  return ReleaseNotesBuildArtifacts(
    fileName: fileName,
    source: notes.toJsonString(),
    notes: notes,
    metaTag: metaTag,
    metaAttrs: metaTag == null
        ? null
        : {'name': metaName, 'content': notes.builtAt!.trim()},
  );
}
