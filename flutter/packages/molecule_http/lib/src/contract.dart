import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:molecule_core/molecule_core.dart';

import 'retry.dart';

const httpBond = Bond<HttpProvider>('http');

enum HttpMethod { get, post, put, patch, delete, head, options }

enum HttpFailure { response, network, timeout, aborted, decode }

/// Deliberately excludes URLs, headers, request bodies and server echoes.
final class HttpError implements Exception {
  const HttpError(this.kind, this.method, {this.status = 0});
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
  Future<HttpResponse<Uint8List>> request(RequestConfig request);
  Future<HttpResponse<Stream<List<int>>>> stream(RequestConfig request);
  Remove addRequestInterceptor(RequestInterceptor handler);
  Remove addResponseInterceptor(ResponseInterceptor handler);
  Remove addErrorInterceptor(ErrorInterceptor handler);
  Remove onAuthError(void Function(AuthFailure) handler);
  void close();
}

extension ResourceRequests on HttpProvider {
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
