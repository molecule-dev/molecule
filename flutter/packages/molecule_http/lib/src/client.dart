import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:http/http.dart' as http;
import 'package:http_parser/http_parser.dart';

import 'axios.dart';
import 'contract.dart';
import 'gate.dart';
import 'messages.dart';
import 'native.dart' if (dart.library.js_interop) 'browser.dart' as platform;
import 'retry.dart';

/// Origin-bound transport. Construct a second client for a different origin;
/// the default headers and auth resolver are never forwarded across origins.
final class HttpClient implements HttpProvider {
  HttpClient({
    required Uri baseUrl,
    this.defaultHeaders = const {},
    this.timeout = const Duration(seconds: 30),
    this.retry = const RetryPolicy(),
    this.authScheme = 'Bearer',
    String? Function()? tokenResolver,
    Future<void> Function()? authGate,
    this.gateTimeout = const Duration(seconds: 3),
    this.onGateFailure,
    this.withCredentials = false,
    http.Client? transport,
    bool closeTransport = false,
    Future<void> Function(Duration)? delay,
  }) : baseUrl = baseUrl.path.endsWith('/')
           ? baseUrl
           : baseUrl.replace(path: '${baseUrl.path}/'),
       _transport = transport ?? platform.defaultClient(withCredentials),
       _owned = transport == null,
       _closeTransport = transport == null || closeTransport,
       tokenResolver = tokenResolver ?? currentAuthTokenSource,
       _delay = delay ?? Future<void>.delayed {
    this.authGate = authGate ?? currentAuthGate;
    if (!{'http', 'https'}.contains(baseUrl.scheme) ||
        baseUrl.host.isEmpty ||
        baseUrl.userInfo.isNotEmpty ||
        baseUrl.hasQuery ||
        baseUrl.hasFragment) {
      throw ArgumentError('Expected absolute HTTP(S) base URL');
    }
  }

  @override
  final Uri baseUrl;
  @override
  final Map<String, String> defaultHeaders;
  final Duration timeout;
  final RetryPolicy retry;
  final String authScheme;
  final bool withCredentials;
  final http.Client _transport;
  final bool _owned;
  final bool _closeTransport;
  final Future<void> Function(Duration) _delay;
  final Duration gateTimeout;
  final void Function(Object)? onGateFailure;
  AuthGate? _gate;
  @override
  set authGate(Future<void> Function()? gate) {
    _gate = gate == null
        ? null
        : AuthGate(gate, timeout: gateTimeout, onFailure: onGateFailure);
  }

  http.Client? _other;
  @override
  String? Function()? tokenResolver;
  String? _authToken;
  @override
  String? get authToken =>
      tokenResolver == null ? _authToken : tokenResolver!();
  @override
  set authToken(String? value) => _authToken = value;

  final _requests = <RequestInterceptor>[];
  final _responses = <ResponseInterceptor>[];
  final _errors = <ErrorInterceptor>[];
  final _failures = <void Function(AuthFailure)>[];
  bool _closed = false;

  @override
  void close() {
    _closed = true;
    _authToken = null;
    tokenResolver = null;
    authGate = null;
    _requests.clear();
    _responses.clear();
    _errors.clear();
    _failures.clear();
    if (_closeTransport) _transport.close();
    _other?.close();
  }

  Remove _add<T>(List<T> list, T handler) {
    list.add(handler);
    return () => list.remove(handler);
  }

  @override
  Remove addRequestInterceptor(RequestInterceptor handler) =>
      _add(_requests, handler);
  @override
  Remove addResponseInterceptor(ResponseInterceptor handler) =>
      _add(_responses, handler);
  @override
  Remove addErrorInterceptor(ErrorInterceptor handler) =>
      _add(_errors, handler);
  @override
  Remove onAuthError(void Function(AuthFailure) handler) =>
      _add(_failures, handler);

  Uri _uri(RequestConfig config) {
    final uri = joinAxiosBaseUrl(baseUrl, config.path);
    if (config.params.isEmpty) return uri;
    return uri.replace(
      queryParameters: {
        ...uri.queryParametersAll,
        for (final entry in config.params.entries)
          if (entry.value != null) entry.key: entry.value.toString(),
      },
    );
  }

  void _check(RequestConfig config) {
    if (_closed || config.cancellation?.isCancelled == true) {
      throw HttpError(
        HttpFailure.aborted,
        config.method,
        code: 'http.error.aborted',
      );
    }
  }

  Future<T> _untilAbort<T>(RequestConfig request, Future<T> task) {
    final signal = request.cancellation;
    if (signal == null) return task;
    return Future.any([
      task,
      signal.cancelled.then<T>(
        (_) => throw HttpError(
          HttpFailure.aborted,
          request.method,
          code: 'http.error.aborted',
        ),
      ),
    ]);
  }

  Future<HttpResponse<T>> _send<T>(
    RequestConfig original,
    Future<T> Function(Stream<List<int>>) consume,
  ) async {
    try {
      var config = original;
      _check(config);
      if (!config.skipAuthGate && _gate != null) {
        await _untilAbort(config, _gate!.wait());
      }
      for (final interceptor in _requests.toList()) {
        config = await interceptor(config);
      }
      final method = config.method;
      final uri = _uri(config);
      final policy = config.retry ?? retry;
      final credentials = config.withCredentials ?? withCredentials;
      final effectiveKeepalive =
          config.keepalive ?? (config.data is MultipartBody ? false : null);
      final transport = _owned && credentials != withCredentials
          ? (_other ??= platform.defaultClient(credentials))
          : _transport;
      final headers = normalizeHeaders(defaultHeaders, config.headers);
      final token = tokenResolver == null ? _authToken : tokenResolver!();
      if (token != null && token.isNotEmpty) {
        headers.putIfAbsent('authorization', () => '$authScheme $token');
      }

      Uint8List? body;
      if (config.data is MultipartBody) {
        final multipart = config.data as MultipartBody;
        headers.remove('content-type');
        final form = http.MultipartRequest(method.name.toUpperCase(), uri)
          ..fields.addAll(multipart.fields);
        for (final file in multipart.files) {
          form.files.add(
            http.MultipartFile.fromBytes(
              file.field,
              file.bytes,
              filename: file.filename,
              contentType: file.contentType == null
                  ? null
                  : MediaType.parse(file.contentType!),
            ),
          );
        }
        final encodedStream = form.finalize();
        body = await encodedStream.toBytes();
        final boundaryType = form.headers['content-type'];
        if (boundaryType != null) {
          headers['content-type'] = boundaryType;
        }
      } else {
        body = switch (config.data) {
          null => null,
          Uint8List bytes => Uint8List.fromList(bytes),
          String text => utf8.encode(text),
          final data => utf8.encode(jsonEncode(data)),
        };
        if (body != null) {
          headers.putIfAbsent(
            'content-type',
            () => switch (config.data) {
              Uint8List _ => 'application/octet-stream',
              String _ => 'text/plain; charset=utf-8',
              _ => 'application/json; charset=utf-8',
            },
          );
        }
      }
      for (var attempt = 0; ; attempt++) {
        _check(config);
        final abort = Completer<void>();
        final signal = config.cancellation;
        final request =
            http.AbortableRequest(
                method.name.toUpperCase(),
                uri,
                abortTrigger: signal == null
                    ? abort.future
                    : Future.any([abort.future, signal.cancelled]),
              )
              ..followRedirects = false
              ..headers.addAll(headers);
        if (body != null) request.bodyBytes = body;
        final repeatable = policy.allows(method, headers, attempt);
        String? retryAfter;
        Future<HttpResponse<T>?> attemptRequest() async {
          final response = await (_owned
              ? platform.send(
                  transport,
                  request,
                  withCredentials: credentials,
                  keepalive: effectiveKeepalive,
                )
              : transport is MoleculeTransport
              ? transport.sendConfigured(
                  request,
                  withCredentials: credentials,
                  keepalive: effectiveKeepalive,
                )
              : transport.send(request));
          final status = response.statusCode;
          final normalizedHeaders = {
            for (final entry in response.headers.entries)
              entry.key.toLowerCase(): entry.value,
          };
          if (status >= 200 && status < 300) {
            final result = await consume(response.stream);
            return HttpResponse<T>(
              result,
              status,
              Map.unmodifiable(normalizedHeaders),
              response.reasonPhrase ?? '',
            );
          }
          final serverError = await readServerError(
            response.stream,
            uri,
            headers,
            config.data,
          );
          if (abort.isCompleted) _checkTimedOut(method);
          _check(config);
          if (status == 401) {
            final failureEvent = (
              status: status,
              url: redactUrlCredentials(uri.toString()),
              method: method,
              sentCredentials:
                  headers.containsKey('authorization') ||
                  headers.containsKey('cookie') ||
                  credentials,
              code: serverError.code,
            );
            for (final handler in _failures.toList()) {
              handler(failureEvent);
            }
          }
          if (!repeatable || !policy.statuses.contains(status)) {
            throw HttpError(
              HttpFailure.response,
              method,
              status: status,
              message: serverError.message,
              data: serverError.data,
              code: serverError.code ?? 'http.error.requestFailed',
            );
          }
          retryAfter = normalizedHeaders['retry-after'];
          return null;
        }

        try {
          final response = await _untilAbort(
            config,
            attemptRequest().timeout(config.timeout ?? timeout),
          );
          if (response != null) return response;
        } on TimeoutException {
          abort.complete();
          if (!repeatable) _checkTimedOut(method);
        } on http.RequestAbortedException {
          throw HttpError(
            HttpFailure.aborted,
            method,
            code: 'http.error.aborted',
          );
        } on http.ClientException catch (error) {
          final transient = RegExp(
            r'connection (reset|refused|closed)|timed? out|socket hang up|load failed|fetch failed|failed to fetch|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|network ?error',
            caseSensitive: false,
          ).hasMatch(error.message);
          if (!repeatable || !transient) {
            throw HttpError(
              HttpFailure.network,
              method,
              code: 'http.error.networkError',
            );
          }
        }
        _check(config);
        await _untilAbort(config, _delay(policy.delay(attempt, retryAfter)));
      }
    } on HttpError catch (error) {
      var failure = error;
      for (final interceptor in _errors.toList()) {
        failure = await interceptor(failure);
      }
      throw failure;
    }
  }

  Never _checkTimedOut(HttpMethod method) =>
      throw HttpError(HttpFailure.timeout, method, code: 'http.error.timeout');

  @override
  Future<HttpResponse<Uint8List>> request(RequestConfig request) async {
    var response = await _send(
      request,
      (stream) => http.ByteStream(stream).toBytes(),
    );
    for (final interceptor in _responses.toList()) {
      response = await interceptor(response);
    }
    return response;
  }

  /// Stream timeout governs headers only. Cancel the subscription to stop
  /// reading. Streaming data is not buffered for response interceptors.
  @override
  Future<HttpResponse<Stream<List<int>>>> stream(RequestConfig request) =>
      _send(request, (body) async => body);
}
