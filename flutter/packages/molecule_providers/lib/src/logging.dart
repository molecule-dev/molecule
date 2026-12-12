part of 'telemetry.dart';

typedef LogTransport = FutureOr<void> Function(LogEntry);
typedef LogFormatter = String Function(LogEntry);

class LogEntry {
  LogEntry._(
    this.level,
    this.timestamp,
    this.message,
    this.args,
    this.logger,
    this.context,
  );
  final LogLevel level;
  final DateTime timestamp;
  final String message;
  final List<Object?> args;
  final String? logger;
  final Properties context;
  factory LogEntry(
    LogLevel level,
    String message, {
    List<Object?> args = const [],
    String? logger,
    Properties context = const {},
    DateTime? timestamp,
  }) {
    final clean = redact({
      'message': message,
      'args': args,
      'logger': logger,
      'context': context,
    });
    return LogEntry._(
      level,
      timestamp ?? DateTime.now().toUtc(),
      clean['message'] as String,
      List.unmodifiable(clean['args'] as List),
      clean['logger'] as String?,
      Map.unmodifiable(clean['context'] as Properties),
    );
  }
  LogEntry copy() => LogEntry(
    level,
    message,
    args: args,
    logger: logger,
    context: context,
    timestamp: timestamp,
  );
  Properties toJson() => {
    'timestamp': timestamp.toUtc().toIso8601String(),
    'level': level == LogLevel.warning ? 'warn' : level.name,
    'message': message,
    'args': args,
    if (logger != null) 'logger': logger,
    if (context.isNotEmpty) 'context': context,
  };
}

String defaultLogFormat(LogEntry entry) {
  final level = entry.level == LogLevel.warning
      ? 'WARN'
      : entry.level.name.toUpperCase();
  final name = entry.logger == null ? '' : '[${entry.logger}]';
  return '${entry.timestamp.toUtc().toIso8601String()} $level$name: ${entry.message}';
}

class Logger {
  Logger._(
    this._owner,
    this.name,
    this.level,
    Properties context,
    Iterable<LogTransport> transports,
    this.timestamps,
    this.format,
  ) : _context = redact(context),
      _local = transports.toSet();
  final Telemetry _owner;
  final String? name;
  final bool timestamps;
  final LogFormatter format;
  final Properties _context;
  final Set<LogTransport> _local;
  LogLevel level;
  Logger child(String childName, {Properties context = const {}}) => Logger._(
    _owner,
    name == null ? childName : '$name:$childName',
    level,
    {..._context, ...context},
    _local,
    timestamps,
    format,
  );
  Logger withContext(Properties updates) {
    _context.addAll(redact(updates));
    return this;
  }

  VoidCallback addTransport(LogTransport transport) {
    _local.add(transport);
    return () => removeTransport(transport);
  }

  void removeTransport(LogTransport transport) => _local.remove(transport);
  Future<void> trace(String message, [List<Object?> args = const []]) =>
      write(LogLevel.trace, message, args: args);
  Future<void> debug(String message, [List<Object?> args = const []]) =>
      write(LogLevel.debug, message, args: args);
  Future<void> info(String message, [List<Object?> args = const []]) =>
      write(LogLevel.info, message, args: args);
  Future<void> warn(String message, [List<Object?> args = const []]) =>
      write(LogLevel.warning, message, args: args);
  Future<void> error(Object error, [List<Object?> args = const []]) => write(
    LogLevel.error,
    error is String ? error : error.runtimeType.toString(),
    args: [if (error is! String) error, ...args],
  );
  Future<void> write(
    LogLevel priority,
    String message, {
    List<Object?> args = const [],
    Properties fields = const {},
  }) async {
    if (!_owner.isEnabled ||
        priority == LogLevel.silent ||
        priority.index < level.index)
      return;
    final entry = LogEntry(
      priority,
      message,
      args: args,
      logger: name,
      context: {..._context, ...fields},
    );
    final text = timestamps ? format(entry.copy()) : entry.message;
    final tasks = <Future<void>>[
      _owner._send('log', {
        'level': priority.name,
        'message': text,
        'fields': entry.context,
        if (entry.logger != null) 'logger': entry.logger,
        if (entry.args.isNotEmpty) 'args': entry.args,
      }),
      for (final send in {..._owner._transports, ..._local})
        _owner._observe(
          Future.sync(() => send(entry.copy())).catchError((Object error) {
            _owner.onTransportFailure?.call(error);
          }),
        ),
    ];
    await Future.wait(tasks);
  }
}

class RemoteLogTransport {
  RemoteLogTransport(
    this.url, {
    this.minLevel = LogLevel.warning,
    this.batchSize = 10,
    this.interval = const Duration(seconds: 5),
    this.headers = const {},
    http.Client? client,
  }) : assert(batchSize > 0),
       _client = client ?? http.Client(),
       _ownsClient = client == null;
  final Uri url;
  final LogLevel minLevel;
  final int batchSize;
  final Duration interval;
  final Map<String, String> headers;
  final http.Client _client;
  final bool _ownsClient;
  Timer? _timer;
  bool _closed = false;
  final _buffer = <Properties>[];
  Future<void> _tail = Future.value();
  Object? lastFailure;
  void call(LogEntry entry) {
    if (_closed) throw StateError('Transport closed');
    if (entry.level.index < minLevel.index || entry.level == LogLevel.silent)
      return;
    _buffer.add(entry.copy().toJson());
    if (_buffer.length >= batchSize) {
      _dispatch();
    } else {
      _timer ??= Timer(interval, _dispatch);
    }
  }

  void _dispatch() {
    _timer?.cancel();
    _timer = null;
    if (_buffer.isEmpty) return;
    final batch = _buffer.toList();
    _buffer.clear();
    _tail = _tail.then((_) async {
      try {
        final response = await _client.post(
          url,
          headers: {'content-type': 'application/json', ...headers},
          body: jsonEncode({'logs': batch}),
        );
        if (response.statusCode < 200 || response.statusCode >= 300)
          throw StateError('Log delivery returned ${response.statusCode}');
      } catch (e) {
        lastFailure = e;
      }
    });
  }

  Future<void> flush() async {
    _dispatch();
    await _tail;
  }

  Future<void> close() async {
    _closed = true;
    await flush();
    if (_ownsClient) _client.close();
  }
}
