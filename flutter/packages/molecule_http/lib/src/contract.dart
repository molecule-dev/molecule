import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:molecule_core/molecule_core.dart';

import 'retry.dart';

const httpBond = Bond<HttpProvider>('http');

enum HttpMethod { get, post, put, patch, delete, head, options }

enum HttpFailure { response, network, timeout, aborted, decode }

/// Diagnostics exclude URLs, request bodies and headers.
final class HttpError implements RequestFailure {
  const HttpError(this.kind, this.method, {this.status = 0, this.message});
  @override
  final String? message;
  @override
  bool get aborted => kind == HttpFailure.aborted;
  @override
  int get statusCode => status;
  final HttpFailure kind;
  final HttpMethod method;
  final int status;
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
    data: data,
    retry: retry,
    cancellation: cancellation,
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
typedef AuthFailure = ({HttpMethod method, bool sentCredentials});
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

extension ResourceRequests on HttpProvider {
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
      );
    } on TypeError {
      throw HttpError(
        HttpFailure.decode,
        config.method,
        status: response.status,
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
String? serverErrorMessage(Object? error) =>
    error is RequestFailure ? error.message : null;
