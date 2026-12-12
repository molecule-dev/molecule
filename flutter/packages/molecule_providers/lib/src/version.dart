import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

class VersionInfo {
  const VersionInfo({
    this.buildId = '',
    this.version = '',
    this.buildTime,
    this.commitHash,
    this.branch,
  });
  final String buildId, version;
  final String? buildTime, commitHash, branch;
  factory VersionInfo.fromJson(Map<String, dynamic> data) => VersionInfo(
    buildId: data['buildId'] ?? '',
    version: data['version'] ?? '',
    buildTime: data['buildTime'],
    commitHash: data['commitHash'],
    branch: data['branch'],
  );
}

enum VersionEvent {
  checkStart,
  checkComplete,
  checkError,
  updateAvailable,
  serviceWorkerWaiting,
  serviceWorkerActivated,
}

abstract interface class UpdateWorker {
  bool get waiting;
  Stream<bool> get changes;
  void activate();
}

abstract interface class VersionProvider implements Listenable {
  VersionInfo get current;
  VersionInfo? get available;
  bool get checking;
  DateTime? get lastChecked;
  bool get waiting;
  Stream<VersionEvent> get events;
  Future<bool> checkForUpdates();
  void setCurrentVersion(VersionInfo info);
  void startPeriodicChecks({Duration interval, bool immediate});
  void stopPeriodicChecks();
  void applyUpdate({bool force});
  void dismissUpdate();
  void dispose();
}

const versionBond = Bond<VersionProvider>('version');

class VersionChecker extends ChangeNotifier implements VersionProvider {
  VersionChecker({
    required VersionInfo initial,
    required this.reload,
    this.worker,
    Uri? url,
    http.Client? client,
  }) : _current = initial,
       _url = url ?? Uri.base.resolve('/version.json'),
       _client = client ?? http.Client(),
       _owns = client == null {
    _subscription = worker?.changes.listen((waiting) {
      if (_disposed) return;
      _emit(
        waiting
            ? VersionEvent.serviceWorkerWaiting
            : VersionEvent.serviceWorkerActivated,
      );
      if (!waiting && _applying) {
        _applying = false;
        reload();
      }
    });
  }
  final UpdateWorker? worker;
  final VoidCallback reload;
  final http.Client _client;
  final Uri _url;
  final bool _owns;
  final _events = StreamController<VersionEvent>.broadcast();
  StreamSubscription<bool>? _subscription;
  Timer? _timer;
  VersionInfo _current;
  VersionInfo? _available;
  Future<bool>? _pending;
  DateTime? _lastChecked;
  Object? lastError;
  bool _disposed = false, _applying = false;
  bool get checking => _pending != null;
  bool get waiting => worker?.waiting ?? false;
  VersionInfo get current => _current;
  VersionInfo? get available => _available;
  DateTime? get lastChecked => _lastChecked;
  Stream<VersionEvent> get events => _events.stream;
  void _emit(VersionEvent event) {
    _events.add(event);
    notifyListeners();
  }

  void setCurrentVersion(VersionInfo info) {
    _current = info;
    _available = null;
    notifyListeners();
  }

  void dismissUpdate() {
    _available = null;
    notifyListeners();
  }

  void applyUpdate({bool force = false}) {
    if (_applying) return;
    if (waiting) {
      _applying = true;
      worker!.activate();
    } else if (force || available != null)
      reload();
  }

  Future<bool> checkForUpdates() {
    if (_disposed) throw StateError('Version checker disposed');
    if (_pending != null) return _pending!;
    final pending = _pending = Future.microtask(_check);
    _emit(VersionEvent.checkStart);
    return pending;
  }

  Future<bool> _check() async {
    try {
      final response = await _client
          .get(_url, headers: {'Cache-Control': 'no-cache'})
          .timeout(const Duration(seconds: 30));
      if (_disposed) return false;
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw http.ClientException(
          t(
            'version.error.fetchFailed',
            values: {'status': response.statusCode},
            defaultValue: 'Failed to fetch version: {{status}}',
          ),
          _url,
        );
      final info = VersionInfo.fromJson(
        jsonDecode(utf8.decode(response.bodyBytes)),
      );
      if (info.buildId.isEmpty && info.version.isEmpty)
        throw const FormatException('Missing build ID and version');
      bool changed(String a, String b) =>
          a.isNotEmpty && b.isNotEmpty && a != b;
      final update =
          changed(current.buildId, info.buildId) ||
          changed(current.version, info.version);
      _available = update ? info : null;
      if (!update)
        _current = VersionInfo(
          buildId: current.buildId.isEmpty ? info.buildId : current.buildId,
          version: current.version.isEmpty ? info.version : current.version,
          buildTime: current.buildTime ?? info.buildTime,
          branch: current.branch ?? info.branch,
          commitHash: current.commitHash ?? info.commitHash,
        );
      _lastChecked = DateTime.now();
      lastError = null;
      _pending = null;
      _emit(update ? VersionEvent.updateAvailable : VersionEvent.checkComplete);
      return update;
    } catch (error) {
      if (!_disposed) {
        lastError = error;
        _pending = null;
        _emit(VersionEvent.checkError);
      }
      return false;
    }
  }

  void startPeriodicChecks({
    Duration interval = const Duration(minutes: 5),
    bool immediate = false,
  }) {
    if (interval <= Duration.zero) throw ArgumentError.value(interval);
    stopPeriodicChecks();
    _timer = Timer.periodic(interval, (_) => checkForUpdates());
    if (immediate) checkForUpdates();
  }

  void stopPeriodicChecks() {
    _timer?.cancel();
    _timer = null;
  }

  Future<({String text, String compact})?> summary({
    Uri? url,
    DateTime? since,
  }) async {
    since ??= DateTime.tryParse(current.buildTime ?? '');
    if (since == null) return null;
    try {
      final target = url ?? _url.resolve('release-notes.json');
      final response = await _client
          .get(
            target.replace(
              queryParameters: {
                ...target.queryParameters,
                't': '${DateTime.now().millisecondsSinceEpoch}',
              },
            ),
            headers: {'Cache-Control': 'no-store'},
          )
          .timeout(const Duration(seconds: 30));
      if (response.statusCode != 200) return null;
      final entries =
          (jsonDecode(utf8.decode(response.bodyBytes))['entries'] as List)
              .cast<Map<String, dynamic>>();
      final text = summarizeReleaseNotes(entries, since);
      final compact = summarizeReleaseNotes(entries, since, compact: true);
      return text == null || compact == null
          ? null
          : (text: text, compact: compact);
    } catch (_) {
      return null;
    }
  }

  @override
  void dispose() {
    _disposed = true;
    stopPeriodicChecks();
    _subscription?.cancel();
    _events.close();
    if (_owns) _client.close();
    super.dispose();
  }
}

String? summarizeReleaseNotes(
  List<Map<String, dynamic>> entries,
  DateTime since, {
  bool compact = false,
}) {
  final changes = entries
      .where((e) => DateTime.tryParse(e['time'] ?? '')?.isAfter(since) == true)
      .toList();
  if (changes.isEmpty) return null;
  final notable = changes
      .where((e) => const {'feat', 'fix', 'perf'}.contains(e['type']))
      .toList();
  if (notable.isEmpty)
    return t('version.summary.minor', defaultValue: 'Minor improvements');
  if (notable.length == 1) {
    final text = notable.first['text'];
    if (text is String && text.isNotEmpty && text.length <= (compact ? 40 : 80))
      return text;
  }
  final parts = <String>[];
  for (final kind in ['feat', 'fix', 'perf']) {
    final count = notable.where((e) => e['type'] == kind).length;
    if (count == 0) continue;
    final key = switch (kind) {
      'feat' => 'features',
      'fix' => 'fixes',
      _ => 'performance',
    };
    final fallback = switch (kind) {
      'feat' =>
        '{{count}} ${compact ? "" : "new "}feature${count == 1 ? "" : "s"}',
      'fix' =>
        compact
            ? '{{count}} ${count == 1 ? "fix" : "fixes"}'
            : '{{count}} bug${count == 1 ? "" : "s"} fixed',
      _ => compact ? 'faster' : 'performance improvements',
    };
    parts.add(
      t(
        'version.summary.$key${compact ? "Short" : ""}${count == 1 && kind != "perf" ? "_one" : ""}',
        count: count,
        values: {'count': count},
        defaultValue: fallback,
      ),
    );
  }
  final result = compact
      ? parts.join(', ')
      : localizedList(parts, translations.locale);
  return result[0].toUpperCase() + result.substring(1);
}
