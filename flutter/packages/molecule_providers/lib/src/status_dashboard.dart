import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

const statusDashboardBond = Bond<StatusDashboardProvider>('status-dashboard');

enum ServiceStatus { operational, degraded, down, unknown }

enum IncidentSeverity { minor, major, critical }

enum IncidentStatus { investigating, identified, monitoring, resolved }

enum UptimePeriod {
  hour('1h'),
  day('24h'),
  week('7d'),
  month('30d'),
  quarter('90d');

  const UptimePeriod(this.value);
  final String value;
}

typedef StatusService = ({
  String id,
  String name,
  String url,
  String? groupName,
  ServiceStatus status,
  num? latencyMs,
  String? lastCheckedAt,
});
typedef StatusIncident = ({
  String id,
  String serviceId,
  String? serviceName,
  String title,
  String? description,
  IncidentSeverity severity,
  IncidentStatus status,
  String startedAt,
  String? resolvedAt,
  String createdAt,
  String updatedAt,
});
typedef UptimeWindow = ({
  UptimePeriod window,
  num uptimePct,
  int totalChecks,
  int upChecks,
  num avgLatencyMs,
});
typedef ServiceUptime = ({
  String serviceId,
  String serviceName,
  List<UptimeWindow> windows,
});
typedef SystemStatus = ({
  ServiceStatus status,
  List<StatusService> services,
  List<StatusIncident> activeIncidents,
  String lastUpdated,
});
typedef StatusDashboardState = ({
  SystemStatus? systemStatus,
  List<StatusIncident> incidents,
  List<ServiceUptime> uptimeData,
  bool isLoading,
  String? error,
  String? lastFetched,
});

class StatusDashboardConfig {
  const StatusDashboardConfig({
    this.apiBaseUrl,
    this.pollInterval = const Duration(seconds: 30),
    this.headers = const {},
    this.siteName,
  });
  final Uri? apiBaseUrl;
  final Duration pollInterval;
  final Map<String, String> headers;
  final String? siteName;
}

abstract interface class StatusDashboardProvider {
  String get name;
  Future<SystemStatus> fetchStatus(StatusDashboardConfig config);
  Future<List<StatusIncident>> fetchIncidents(
    StatusDashboardConfig config, {
    IncidentStatus? status,
    int? limit,
  });
  Future<List<ServiceUptime>> fetchUptime(
    StatusDashboardConfig config, {
    String? serviceId,
  });
  void Function() startPolling(
    StatusDashboardConfig config,
    void Function(SystemStatus) onUpdate,
  );
  void stopPolling();
}

typedef _Json = Map<String, dynamic>;
List<T> _list<T>(Object? raw, T Function(_Json) read) =>
    List.unmodifiable(((raw ?? const []) as List).cast<_Json>().map(read));
StatusIncident _incident(_Json row) => (
  id: row['id'] as String,
  serviceId: row['serviceId'] as String,
  serviceName: row['serviceName'] as String?,
  title: row['title'] as String,
  description: row['description'] as String?,
  severity: IncidentSeverity.values.byName(row['severity'] as String),
  status: IncidentStatus.values.byName(row['status'] as String),
  startedAt: row['startedAt'] as String,
  resolvedAt: row['resolvedAt'] as String?,
  createdAt: row['createdAt'] as String,
  updatedAt: row['updatedAt'] as String,
);

class HttpStatusDashboardProvider implements StatusDashboardProvider {
  HttpStatusDashboardProvider({
    http.Client? client,
    this.baseUrl,
    this.headers = const {},
  }) : _client = client ?? http.Client(),
       _owns = client == null;
  final http.Client _client;
  final bool _owns;
  final Uri? baseUrl;
  final Map<String, String> headers;
  final _timers = <Timer>{};
  @override
  String get name => 'http';
  Future<_Json> _get(
    StatusDashboardConfig config,
    String path,
    Map<String, String> filters,
  ) async {
    final base = config.apiBaseUrl ?? baseUrl ?? Uri.base.resolve('/');
    final url = base.replace(
      path: '${base.path.replaceFirst(RegExp(r'/+$'), '')}/status$path',
      queryParameters: filters.isEmpty ? null : filters,
    );
    final response = await _client.get(
      url,
      headers: {...headers, ...config.headers},
    );
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (path.isNotEmpty) return {};
      throw I18nError(
        'statusDashboard.error.fetchFailed',
        values: {'status': response.statusCode},
        fallback: 'Failed to fetch status: HTTP {{status}}',
      );
    }
    return jsonDecode(utf8.decode(response.bodyBytes)) as _Json;
  }

  @override
  Future<SystemStatus> fetchStatus(StatusDashboardConfig config) async {
    final body = await _get(config, '', {});
    return (
      status: ServiceStatus.values.byName(body['status'] as String),
      services: _list<StatusService>(
        body['services'],
        (r) => (
          id: r['id'] as String,
          name: r['name'] as String,
          url: r['url'] as String,
          groupName: r['groupName'] as String?,
          status: ServiceStatus.values.byName(r['status'] as String),
          latencyMs: r['latencyMs'] as num?,
          lastCheckedAt: r['lastCheckedAt'] as String?,
        ),
      ),
      activeIncidents: _list(body['activeIncidents'], _incident),
      lastUpdated: body['lastUpdated'] as String,
    );
  }

  @override
  Future<List<StatusIncident>> fetchIncidents(
    StatusDashboardConfig config, {
    IncidentStatus? status,
    int? limit,
  }) async {
    final body = await _get(config, '/incidents', {
      if (status != null) 'status': status.name,
      if (limit != null && limit != 0) 'limit': '$limit',
    });
    return _list(body['incidents'], _incident);
  }

  @override
  Future<List<ServiceUptime>> fetchUptime(
    StatusDashboardConfig config, {
    String? serviceId,
  }) async {
    final body = await _get(config, '/uptime', {
      if (serviceId != null && serviceId.isNotEmpty) 'serviceId': serviceId,
    });
    return _list<ServiceUptime>(
      body['uptime'],
      (r) => (
        serviceId: r['serviceId'] as String,
        serviceName: r['serviceName'] as String,
        windows: _list<UptimeWindow>(
          r['windows'],
          (w) => (
            window: UptimePeriod.values.singleWhere(
              (period) => period.value == w['window'],
            ),
            uptimePct: w['uptimePct'] as num,
            totalChecks: w['totalChecks'] as int,
            upChecks: w['upChecks'] as int,
            avgLatencyMs: w['avgLatencyMs'] as num,
          ),
        ),
      ),
    );
  }

  @override
  void Function() startPolling(
    StatusDashboardConfig config,
    void Function(SystemStatus) onUpdate,
  ) {
    if (config.pollInterval <= Duration.zero)
      throw ArgumentError.value(config.pollInterval);
    bool busy = false;
    late final Timer timer;
    Future<void> poll() async {
      if (busy) return;
      busy = true;
      late final SystemStatus result;
      try {
        result = await fetchStatus(config);
      } catch (_) {
        return;
      } finally {
        busy = false;
      }
      if (timer.isActive) onUpdate(result);
    }

    timer = Timer.periodic(config.pollInterval, (_) => poll());
    _timers.add(timer);
    unawaited(poll());
    return () {
      timer.cancel();
      _timers.remove(timer);
    };
  }

  @override
  void stopPolling() {
    for (final timer in _timers) {
      timer.cancel();
    }
    _timers.clear();
  }

  void dispose() {
    stopPolling();
    if (_owns) _client.close();
  }
}
