import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

import 'release_notes_builder.dart';

/// Default interval between periodic version checks (5 minutes).
const Duration defaultVersionCheckInterval = Duration(minutes: 5);

/// Default endpoint polled for deployed build metadata.
const String defaultVersionUrl = '/version.json';

/// File every build writes next to `index.html`.
const String releaseNotesFilename = defaultReleaseNotesFilename;

/// `<meta name>` carrying the build's commit time (ISO 8601).
const String buildTimeMetaName = defaultBuildTimeMetaName;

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

  Map<String, dynamic> toJson() => {
    'buildId': buildId,
    'version': version,
    if (buildTime != null) 'buildTime': buildTime,
    if (commitHash != null) 'commitHash': commitHash,
    if (branch != null) 'branch': branch,
  };
}

/// Immutable snapshot of the version provider state, matching `@molecule/app-version`'s
/// `VersionState`.
class VersionState {
  const VersionState({
    required this.buildId,
    required this.version,
    this.buildTime,
    this.commitHash,
    this.branch,
    this.newBuildId,
    this.newVersion,
    required this.isUpdateAvailable,
    required this.isServiceWorkerWaiting,
    this.lastChecked,
    required this.isChecking,
  });

  final String buildId;
  final String version;
  final String? buildTime;
  final String? commitHash;
  final String? branch;
  final String? newBuildId;
  final String? newVersion;
  final bool isUpdateAvailable;
  final bool isServiceWorkerWaiting;
  final DateTime? lastChecked;
  final bool isChecking;
}

enum VersionEvent {
  checkStart,
  checkComplete,
  checkError,
  updateAvailable,
  serviceWorkerWaiting,
  serviceWorkerActivated,
}

typedef VersionEventHandler = void Function(Object? data);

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

extension VersionProviderStateExtension on VersionProvider {
  /// Returns an immutable [VersionState] snapshot mirroring upstream `getState()`.
  VersionState get state => VersionState(
    buildId: current.buildId,
    version: current.version,
    buildTime: current.buildTime,
    commitHash: current.commitHash,
    branch: current.branch,
    newBuildId: available?.buildId,
    newVersion: available?.version,
    isUpdateAvailable: available != null,
    isServiceWorkerWaiting: waiting,
    lastChecked: lastChecked,
    isChecking: checking,
  );
}

const versionBond = Bond<VersionProvider>('version');

/// Registers [provider] as the active version bond singleton.
void setVersionProvider(VersionProvider provider) {
  bond(versionBond, provider);
}

/// Returns whether a [VersionProvider] is currently bonded.
bool hasVersionProvider() => isBonded(versionBond);

/// Retrieves the bonded [VersionProvider]. If none is bonded, auto-creates a
/// default [VersionChecker] (matching upstream `getProvider()`).
VersionProvider getVersionProvider() {
  if (!isBonded(versionBond)) {
    bond(
      versionBond,
      VersionChecker(initial: const VersionInfo(), reload: () {}),
    );
  }
  return getProvider(versionBond);
}

VersionState getVersionState() => getVersionProvider().state;

void setCurrentVersion(VersionInfo info) =>
    getVersionProvider().setCurrentVersion(info);

Future<bool> checkForUpdates() => getVersionProvider().checkForUpdates();

void startPeriodicVersionChecks({
  Duration interval = defaultVersionCheckInterval,
  bool immediate = false,
}) => getVersionProvider().startPeriodicChecks(
  interval: interval,
  immediate: immediate,
);

void stopPeriodicVersionChecks() => getVersionProvider().stopPeriodicChecks();

void applyVersionUpdate({bool force = false}) =>
    getVersionProvider().applyUpdate(force: force);

void dismissVersionUpdate() => getVersionProvider().dismissUpdate();

class VersionChecker extends ChangeNotifier implements VersionProvider {
  VersionChecker({
    required VersionInfo initial,
    required this.reload,
    this.worker,
    Uri? url,
    http.Client? client,
  }) : _current = initial,
       _url = url ?? Uri.base.resolve(defaultVersionUrl),
       _client = client ?? http.Client(),
       _owns = client == null {
    _subscription = worker?.changes.listen((waiting) {
      if (_disposed) return;
      _emit(
        waiting
            ? VersionEvent.serviceWorkerWaiting
            : VersionEvent.serviceWorkerActivated,
        waiting ? {'waiting': true} : const <String, Object?>{},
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
  final _handlers = <VersionEvent, Set<VersionEventHandler>>{};
  StreamSubscription<bool>? _subscription;
  Timer? _timer;
  VersionInfo _current;
  VersionInfo? _available;
  Future<bool>? _pending;
  DateTime? _lastChecked;
  Object? lastError;
  bool _disposed = false, _applying = false;

  @override
  bool get checking => _pending != null;
  @override
  bool get waiting => worker?.waiting ?? false;
  @override
  VersionInfo get current => _current;
  @override
  VersionInfo? get available => _available;
  @override
  DateTime? get lastChecked => _lastChecked;
  @override
  Stream<VersionEvent> get events => _events.stream;

  /// Subscribes [handler] to [event] with event-specific payload data and
  /// returns an unsubscribe callback (matching upstream `on`/`off`).
  VoidCallback on(VersionEvent event, VersionEventHandler handler) {
    final set = _handlers.putIfAbsent(event, () => <VersionEventHandler>{});
    set.add(handler);
    return () => off(event, handler);
  }

  /// Unsubscribes [handler] from [event].
  void off(VersionEvent event, VersionEventHandler handler) {
    _handlers[event]?.remove(handler);
  }

  void _emit(VersionEvent event, [Object? data]) {
    _events.add(event);
    final listeners = _handlers[event];
    if (listeners != null && listeners.isNotEmpty) {
      for (final listener in List<VersionEventHandler>.of(listeners)) {
        listener(data);
      }
    }
    notifyListeners();
  }

  @override
  void setCurrentVersion(VersionInfo info) {
    _current = info;
    _available = null;
    notifyListeners();
  }

  @override
  void dismissUpdate() {
    _available = null;
    notifyListeners();
  }

  @override
  void applyUpdate({bool force = false}) {
    if (_applying) return;
    if (waiting) {
      _applying = true;
      worker!.activate();
    } else if (force || available != null) {
      reload();
    }
  }

  @override
  Future<bool> checkForUpdates() {
    if (_disposed) throw StateError('Version checker disposed');
    if (_pending != null) return _pending!;
    final pending = _pending = Future.microtask(_check);
    _emit(VersionEvent.checkStart, const <String, Object?>{});
    return pending;
  }

  Future<bool> _check() async {
    try {
      final response = await _client
          .get(_url, headers: {'Cache-Control': 'no-cache'})
          .timeout(const Duration(seconds: 30));
      if (_disposed) return false;
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw http.ClientException(
          t(
            'version.error.fetchFailed',
            values: {'status': response.statusCode},
            defaultValue: 'Failed to fetch version: {{status}}',
          ),
          _url,
        );
      }
      final info = VersionInfo.fromJson(
        jsonDecode(utf8.decode(response.bodyBytes)) as Map<String, dynamic>,
      );
      if (info.buildId.isEmpty && info.version.isEmpty) {
        throw const FormatException('Missing build ID and version');
      }
      bool changed(String a, String b) =>
          a.isNotEmpty && b.isNotEmpty && a != b;
      final update =
          changed(current.buildId, info.buildId) ||
          changed(current.version, info.version);
      final previous = _current;
      _available = update ? info : null;
      if (!update) {
        _current = VersionInfo(
          buildId: current.buildId.isEmpty ? info.buildId : current.buildId,
          version: current.version.isEmpty ? info.version : current.version,
          buildTime: current.buildTime ?? info.buildTime,
          branch: current.branch ?? info.branch,
          commitHash: current.commitHash ?? info.commitHash,
        );
      }
      _lastChecked = DateTime.now();
      lastError = null;
      _pending = null;
      _emit(
        update ? VersionEvent.updateAvailable : VersionEvent.checkComplete,
        update
            ? {'current': previous, 'new': info}
            : const {'hasUpdate': false},
      );
      return update;
    } catch (error) {
      if (!_disposed) {
        lastError = error;
        _pending = null;
        _emit(VersionEvent.checkError, {'error': error});
      }
      return false;
    }
  }

  @override
  void startPeriodicChecks({
    Duration interval = defaultVersionCheckInterval,
    bool immediate = false,
  }) {
    if (interval <= Duration.zero) throw ArgumentError.value(interval);
    stopPeriodicChecks();
    _timer = Timer.periodic(interval, (_) => checkForUpdates());
    if (immediate) checkForUpdates();
  }

  @override
  void stopPeriodicChecks() {
    _timer?.cancel();
    _timer = null;
  }

  Future<UpdateSummary?> summary({Uri? url, DateTime? since}) async {
    since ??= DateTime.tryParse(current.buildTime ?? '');
    if (since == null) return null;
    final notes = await fetchReleaseNotes(
      url: url ?? _url.resolve(releaseNotesFilename),
      client: _client,
    );
    if (notes == null) return null;
    final entries = notes.entries.map((e) => e.toJson()).toList();
    final text = summarizeReleaseNotes(entries, since);
    final compact = summarizeReleaseNotes(entries, since, compact: true);
    return text == null || compact == null
        ? null
        : (text: text, compact: compact);
  }

  @override
  void dispose() {
    _disposed = true;
    stopPeriodicChecks();
    _subscription?.cancel();
    _handlers.clear();
    _events.close();
    if (_owns) _client.close();
    super.dispose();
  }
}

/// Fetches the deployed `release-notes.json`, bypassing caches with a timestamp
/// query parameter and `Cache-Control: no-store`.
Future<ReleaseNotes?> fetchReleaseNotes({Uri? url, http.Client? client}) async {
  final target = url ?? Uri.base.resolve('/$releaseNotesFilename');
  final httpClient = client ?? http.Client();
  final ownsClient = client == null;
  try {
    final response = await httpClient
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
    final decoded = jsonDecode(utf8.decode(response.bodyBytes));
    if (decoded is! Map<String, dynamic> || decoded['entries'] is! List) {
      return null;
    }
    return ReleaseNotes.fromJson(decoded);
  } catch (_) {
    return null;
  } finally {
    if (ownsClient) httpClient.close();
  }
}

/// Computes an [UpdateSummary] from typed [ReleaseNotes] and an ISO [since]
/// timestamp.
UpdateSummary? buildUpdateSummary(ReleaseNotes notes, String? since) {
  final parsedSince = since == null ? null : DateTime.tryParse(since);
  if (parsedSince == null) return null;
  final raw = notes.entries.map((e) => e.toJson()).toList();
  final text = summarizeReleaseNotes(raw, parsedSince);
  final compact = summarizeReleaseNotes(raw, parsedSince, compact: true);
  return text == null || compact == null
      ? null
      : (text: text, compact: compact);
}

String? summarizeReleaseNotes(
  List<Map<String, dynamic>> entries,
  DateTime since, {
  bool compact = false,
}) {
  final changes = entries
      .where(
        (e) => DateTime.tryParse('${e['time'] ?? ''}')?.isAfter(since) == true,
      )
      .toList();
  if (changes.isEmpty) return null;
  final notable = changes
      .where((e) => const {'feat', 'fix', 'perf'}.contains(e['type']))
      .toList();
  if (notable.isEmpty) {
    return t('version.summary.minor', defaultValue: 'Minor improvements');
  }
  if (notable.length == 1) {
    final text = notable.first['text'];
    if (text is String &&
        text.isNotEmpty &&
        text.length <= (compact ? 40 : 80)) {
      return text;
    }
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
