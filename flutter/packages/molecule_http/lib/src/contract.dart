import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

import 'messages.dart' as messages;
import 'retry.dart';

const httpBond = Bond<HttpProvider>('http');

enum HttpMethod { get, post, put, patch, delete, head, options }

enum HttpFailure { response, network, timeout, aborted, decode }

/// Desired response decoding mode for a [RequestConfig].
enum ResponseType { json, text, bytes, stream }

/// One binary file part attached to a [MultipartBody].
final class MultipartFile {
  const MultipartFile({
    required this.field,
    required this.bytes,
    this.filename,
    this.contentType,
  });

  final String field;
  final Uint8List bytes;
  final String? filename;
  final String? contentType;
}

/// Multipart form-data payload encoded with a fresh boundary header so caller
/// default `Content-Type` headers never clobber the multipart boundary.
final class MultipartBody {
  const MultipartBody({this.fields = const {}, this.files = const []});

  final Map<String, String> fields;
  final List<MultipartFile> files;
}

/// Extended HTTP transport that accepts per-request credentials and keepalive
/// controls from [HttpClient] (e.g. `AxiosTransport`).
abstract interface class MoleculeTransport implements http.Client {
  Future<http.StreamedResponse> sendConfigured(
    http.BaseRequest request, {
    required bool withCredentials,
    required bool? keepalive,
  });
}

/// Diagnostics exclude URLs, request bodies and headers.
final class HttpError implements RequestFailure {
  const HttpError(
    this.kind,
    this.method, {
    this.status = 0,
    this.message,
    this.data,
    this.code,
  });

  /// Redacts URL userinfo and credential query/fragment values while keeping
  /// scheme, host, path, and non-secret parameters intact.
  static String redactUrlCredentials(String value) =>
      messages.redactUrlCredentials(value);

  @override
  final String? message;
  @override
  bool get aborted => kind == HttpFailure.aborted;
  @override
  int get statusCode => status;
  final HttpFailure kind;
  final HttpMethod method;
  final int status;

  /// Redacted response payload snapshot when the server answered, else `null`.
  final Object? data;

  /// Optional server error code or translation key (`http.error.*`).
  final String? code;

  @override
  String toString() => 'HttpError(${method.name}, ${kind.name}, $status)';
}

final class Cancellation {
  final _abort = Completer<void>();
  Future<void> get cancelled => _abort.future;
  bool get isCancelled => _abort.isCompleted;
  void abort() {
    if (!isCancelled) _abort.complete();
  }
}

final class RequestConfig {
  const RequestConfig(
    this.method,
    this.path, {
    this.headers = const {},
    this.params = const {},
    this.timeout,
    this.skipAuthGate = false,
    this.withCredentials,
    this.keepalive,
    this.responseType,
    this.data,
    this.retry,
    this.cancellation,
  });
  final HttpMethod method;
  final String path;
  final Map<String, String> headers;
  final Map<String, Object?> params;
  final Duration? timeout;
  final bool skipAuthGate;
  final bool? withCredentials, keepalive;
  final ResponseType? responseType;
  final Object? data;
  final RetryPolicy? retry;
  final Cancellation? cancellation;

  RequestConfig withHeaders(Map<String, String> additions) => RequestConfig(
    method,
    path,
    headers: {...headers, ...additions},
    params: params,
    timeout: timeout,
    skipAuthGate: skipAuthGate,
    withCredentials: withCredentials,
    keepalive: keepalive,
    responseType: responseType,
    data: data,
    retry: retry,
    cancellation: cancellation,
  );

  RequestConfig copyWith({
    HttpMethod? method,
    String? path,
    Map<String, String>? headers,
    Map<String, Object?>? params,
    Duration? timeout,
    bool? skipAuthGate,
    bool? withCredentials,
    bool? keepalive,
    ResponseType? responseType,
    Object? data,
    RetryPolicy? retry,
    Cancellation? cancellation,
  }) => RequestConfig(
    method ?? this.method,
    path ?? this.path,
    headers: headers ?? this.headers,
    params: params ?? this.params,
    timeout: timeout ?? this.timeout,
    skipAuthGate: skipAuthGate ?? this.skipAuthGate,
    withCredentials: withCredentials ?? this.withCredentials,
    keepalive: keepalive ?? this.keepalive,
    responseType: responseType ?? this.responseType,
    data: data ?? this.data,
    retry: retry ?? this.retry,
    cancellation: cancellation ?? this.cancellation,
  );
}

final class HttpResponse<T> {
  const HttpResponse(this.data, this.status, this.headers, this.statusText);
  final T data;
  final int status;
  final Map<String, String> headers;
  final String statusText;

  HttpResponse<R> map<R>(R Function(T) transform) =>
      HttpResponse(transform(data), status, headers, statusText);
}

typedef RequestInterceptor = FutureOr<RequestConfig> Function(RequestConfig);
typedef ResponseInterceptor = FutureOr<HttpResponse<Uint8List>> Function(
  HttpResponse<Uint8List>,
);
typedef ErrorInterceptor = FutureOr<HttpError> Function(HttpError);
typedef AuthFailure = ({
  int status,
  String url,
  HttpMethod method,
  bool sentCredentials,
  String? code,
});
typedef Remove = void Function();

abstract interface class HttpProvider {
  Uri get baseUrl;
  Map<String, String> get defaultHeaders;
  String? get authToken;
  set authToken(String? value);
  set tokenResolver(String? Function()? resolve);
  set authGate(Future<void> Function()? gate);
  Future<HttpResponse<Uint8List>> request(RequestConfig request);
  Future<HttpResponse<Stream<List<int>>>> stream(RequestConfig request);
  Remove addRequestInterceptor(RequestInterceptor handler);
  Remove addResponseInterceptor(ResponseInterceptor handler);
  Remove addErrorInterceptor(ErrorInterceptor handler);
  Remove onAuthError(void Function(AuthFailure) handler);
  void close();
}

String? Function()? _globalAuthTokenSource;
Future<void> Function()? _globalAuthGate;

/// Active global live token source registered via [setAuthTokenSource].
String? Function()? get currentAuthTokenSource => _globalAuthTokenSource;

/// Active global auth gate registered via [setAuthGate].
Future<void> Function()? get currentAuthGate => _globalAuthGate;

/// Registers the live token source applied to the currently bonded HTTP client
/// and to every HTTP client created or bonded afterward.
void setAuthTokenSource(String? Function()? source) {
  final previous = _globalAuthTokenSource;
  _globalAuthTokenSource = source;
  final bonded = get(httpBond);
  if (bonded != null) {
    bonded.tokenResolver = source;
    final settled = source ?? previous;
    if (settled != null) {
      bonded.authToken = settled();
    }
  }
}

/// Registers the session-restore gate applied to the currently bonded HTTP
/// client and to every HTTP client created or bonded afterward.
void setAuthGate(Future<void> Function()? gate) {
  _globalAuthGate = gate;
  final bonded = get(httpBond);
  if (bonded != null) {
    bonded.authGate = gate;
  }
}

/// Bonds [client] as the active application HTTP client and applies any
/// registered [setAuthTokenSource] and [setAuthGate].
void setHttpClient(HttpProvider client) {
  bond(httpBond, client);
  final source = _globalAuthTokenSource;
  if (source != null) {
    client.tokenResolver = source;
    client.authToken = source();
  }
  final gate = _globalAuthGate;
  if (gate != null) {
    client.authGate = gate;
  }
}

/// Returns the bonded [HttpProvider], throwing [StateError] when none is set.
HttpProvider getHttpClient() => getProvider(httpBond);

/// Returns `true` when an [HttpProvider] is currently bonded.
bool hasHttpClient() => isBonded(httpBond);

/// Performs a GET request through the bonded HTTP client.
Future<HttpResponse<Object?>> httpGet(
  String path, {
  Map<String, Object?> params = const {},
  Map<String, String> headers = const {},
  Duration? timeout,
  bool skipAuthGate = false,
  bool? withCredentials,
  bool? keepalive,
  ResponseType? responseType,
  RetryPolicy? retry,
  Cancellation? cancellation,
}) => getHttpClient().execute(
  RequestConfig(
    HttpMethod.get,
    path,
    params: params,
    headers: headers,
    timeout: timeout,
    skipAuthGate: skipAuthGate,
    withCredentials: withCredentials,
    keepalive: keepalive,
    responseType: responseType ?? ResponseType.json,
    retry: retry,
    cancellation: cancellation,
  ),
);

/// Performs a POST request through the bonded HTTP client.
Future<HttpResponse<Object?>> httpPost(
  String path,
  Object? data, {
  Map<String, Object?> params = const {},
  Map<String, String> headers = const {},
  Duration? timeout,
  bool skipAuthGate = false,
  bool? withCredentials,
  bool? keepalive,
  ResponseType? responseType,
  RetryPolicy? retry,
  Cancellation? cancellation,
}) => getHttpClient().execute(
  RequestConfig(
    HttpMethod.post,
    path,
    params: params,
    headers: headers,
    timeout: timeout,
    skipAuthGate: skipAuthGate,
    withCredentials: withCredentials,
    keepalive: keepalive,
    responseType: responseType ?? ResponseType.json,
    data: data,
    retry: retry,
    cancellation: cancellation,
  ),
);

/// Performs a PUT request through the bonded HTTP client.
Future<HttpResponse<Object?>> httpPut(
  String path,
  Object? data, {
  Map<String, Object?> params = const {},
  Map<String, String> headers = const {},
  Duration? timeout,
  bool skipAuthGate = false,
  bool? withCredentials,
  bool? keepalive,
  ResponseType? responseType,
  RetryPolicy? retry,
  Cancellation? cancellation,
}) => getHttpClient().execute(
  RequestConfig(
    HttpMethod.put,
    path,
    params: params,
    headers: headers,
    timeout: timeout,
    skipAuthGate: skipAuthGate,
    withCredentials: withCredentials,
    keepalive: keepalive,
    responseType: responseType ?? ResponseType.json,
    data: data,
    retry: retry,
    cancellation: cancellation,
  ),
);

/// Performs a PATCH request through the bonded HTTP client.
Future<HttpResponse<Object?>> httpPatch(
  String path,
  Object? data, {
  Map<String, Object?> params = const {},
  Map<String, String> headers = const {},
  Duration? timeout,
  bool skipAuthGate = false,
  bool? withCredentials,
  bool? keepalive,
  ResponseType? responseType,
  RetryPolicy? retry,
  Cancellation? cancellation,
}) => getHttpClient().execute(
  RequestConfig(
    HttpMethod.patch,
    path,
    params: params,
    headers: headers,
    timeout: timeout,
    skipAuthGate: skipAuthGate,
    withCredentials: withCredentials,
    keepalive: keepalive,
    responseType: responseType ?? ResponseType.json,
    data: data,
    retry: retry,
    cancellation: cancellation,
  ),
);

/// Performs a DELETE request through the bonded HTTP client.
Future<HttpResponse<Object?>> httpDelete(
  String path, {
  Object? data,
  Map<String, Object?> params = const {},
  Map<String, String> headers = const {},
  Duration? timeout,
  bool skipAuthGate = false,
  bool? withCredentials,
  bool? keepalive,
  ResponseType? responseType,
  RetryPolicy? retry,
  Cancellation? cancellation,
}) => getHttpClient().execute(
  RequestConfig(
    HttpMethod.delete,
    path,
    params: params,
    headers: headers,
    timeout: timeout,
    skipAuthGate: skipAuthGate,
    withCredentials: withCredentials,
    keepalive: keepalive,
    responseType: responseType ?? ResponseType.json,
    data: data,
    retry: retry,
    cancellation: cancellation,
  ),
);

extension ResourceRequests on HttpProvider {
  /// Executes [config] using its configured [RequestConfig.responseType]
  /// (defaulting to [ResponseType.json]).
  Future<HttpResponse<Object?>> execute(RequestConfig config) async {
    return switch (config.responseType ?? ResponseType.json) {
      ResponseType.json => await json(config),
      ResponseType.text => await text(config),
      ResponseType.bytes => await request(config),
      ResponseType.stream => await stream(config),
    };
  }

  Future<HttpResponse<T>> decode<T>(
    RequestConfig config,
    T Function(Object?) parse,
  ) async {
    final response = await json(config);
    try {
      return response.map(parse);
    } on FormatException {
      throw HttpError(
        HttpFailure.decode,
        config.method,
        status: response.status,
        code: 'http.error.decode',
      );
    } on TypeError {
      throw HttpError(
        HttpFailure.decode,
        config.method,
        status: response.status,
        code: 'http.error.decode',
      );
    }
  }

  Stream<String> utf8Stream(RequestConfig config) async* {
    final response = await stream(config);
    try {
      yield* response.data.transform(utf8.decoder);
    } on FormatException {
      throw HttpError(
        HttpFailure.decode,
        config.method,
        status: response.status,
        code: 'http.error.decode',
      );
    }
  }

  Future<HttpResponse<Object?>> json(RequestConfig config) async {
    final response = await request(config);
    try {
      return response.map(
        (bytes) => bytes.isEmpty ? null : jsonDecode(utf8.decode(bytes)),
      );
    } on FormatException {
      throw HttpError(
        HttpFailure.decode,
        config.method,
        status: response.status,
        code: 'http.error.decode',
      );
    }
  }

  Future<HttpResponse<String>> text(RequestConfig config) async {
    final response = await request(config);
    try {
      return response.map(utf8.decode);
    } on FormatException {
      throw HttpError(
        HttpFailure.decode,
        config.method,
        status: response.status,
        code: 'http.error.decode',
      );
    }
  }

  Future<HttpResponse<Object?>> get(
    String path, {
    Map<String, Object?> params = const {},
  }) => json(RequestConfig(HttpMethod.get, path, params: params));
  Future<HttpResponse<Object?>> post(String path, Object? data) =>
      json(RequestConfig(HttpMethod.post, path, data: data));
  Future<HttpResponse<Object?>> put(String path, Object? data) =>
      json(RequestConfig(HttpMethod.put, path, data: data));
  Future<HttpResponse<Object?>> patch(String path, Object? data) =>
      json(RequestConfig(HttpMethod.patch, path, data: data));
  Future<HttpResponse<Object?>> delete(String path, {Object? data}) =>
      json(RequestConfig(HttpMethod.delete, path, data: data));
}

bool isHttpError(Object? error) => error is RequestFailure;
bool isAuthFailure(Object? error) =>
    error is RequestFailure &&
    (error.statusCode == 401 || error.statusCode == 403);
bool isNoResponse(Object? error) =>
    error is RequestFailure && error.statusCode == 0;
bool isAborted(Object? error) => error is RequestFailure && error.aborted;
String? serverErrorMessage(Object? error) {
  if (error is! RequestFailure) return null;
  final direct = error.message;
  if (direct != null && direct.trim().isNotEmpty) return direct;
  if (error is HttpError && error.data is Map) {
    final map = error.data as Map;
    for (final candidate in [map['error'], map['message']]) {
      if (candidate is String && candidate.trim().isNotEmpty) return candidate;
    }
  }
  return null;
}
