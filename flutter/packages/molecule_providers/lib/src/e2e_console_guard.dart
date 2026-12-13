/// One captured browser console or uncaught page error.
class ConsoleErrorEntry {
  const ConsoleErrorEntry({
    required this.type,
    required this.text,
    this.location,
  });

  /// Either `'pageerror'` or `'console.error'`.
  final String type;
  final String text;
  final String? location;

  @override
  String toString() =>
      '  - [$type] $text${location != null ? '  ($location)' : ''}';
}

/// Default browser-noise patterns ignored by [ConsoleGuard] (Vite HMR reconnect
/// warnings, headless Chrome service-worker 404s, and third-party HTTPS DevTools
/// source map fetch warnings).
final List<RegExp> alwaysIgnoreConsolePatterns = [
  RegExp(r'\[vite\].*connecting', caseSensitive: false),
  RegExp(r'\[vite\].*server connection lost', caseSensitive: false),
  RegExp(r'service worker.*404', caseSensitive: false),
  RegExp(
    r'devtools failed to load source ?map.*https://',
    caseSensitive: false,
  ),
];

/// Captures unexpected browser `pageerror` and `console.error` events during an
/// E2E test and fails teardown with a formatted diagnostic unless allowed.
class ConsoleGuard {
  ConsoleGuard({List<String?>? allowedPatterns}) {
    if (allowedPatterns != null) {
      for (final pattern in allowedPatterns) {
        allow(pattern);
      }
    }
  }

  final _entries = <ConsoleErrorEntry>[];
  final _allowed = <String?>[];

  List<ConsoleErrorEntry> get entries => List.unmodifiable(_entries);

  /// Allows matching errors to pass without failing the guard.
  /// Passing `null` allows all errors (matching an annotation with no description).
  void allow([String? pattern]) {
    _allowed.add(pattern);
  }

  static bool _matchesAllowed(String text, String? description) {
    if (description == null) return true;
    try {
      return RegExp(description).hasMatch(text);
    } on FormatException {
      return text.contains(description);
    }
  }

  bool shouldIgnore(String text) {
    if (alwaysIgnoreConsolePatterns.any((re) => re.hasMatch(text))) {
      return true;
    }
    return _allowed.any((desc) => _matchesAllowed(text, desc));
  }

  void recordPageError(String message) {
    final text = message.isEmpty ? 'Error' : message;
    if (shouldIgnore(text)) return;
    _entries.add(ConsoleErrorEntry(type: 'pageerror', text: text));
  }

  void recordConsoleError(String text, {String? url, int? lineNumber}) {
    if (shouldIgnore(text)) return;
    final location = url != null && url.isNotEmpty
        ? (lineNumber != null ? '$url:$lineNumber' : url)
        : null;
    _entries.add(
      ConsoleErrorEntry(type: 'console.error', text: text, location: location),
    );
  }

  /// Throws a [StateError] listing every unignored error recorded so far.
  void assertClean() {
    if (_entries.isEmpty) return;
    final lines = _entries.map((e) => e.toString()).join('\n');
    throw StateError(
      'Browser console error(s) during test (${_entries.length}):\n$lines',
    );
  }
}
