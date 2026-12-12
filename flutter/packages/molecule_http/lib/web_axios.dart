import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:http/http.dart' as http;
import 'package:web/web.dart' as web;

import 'src/axios.dart';
import 'src/client.dart';
import 'src/contract.dart';
import 'src/keepalive.dart';

export 'src/axios.dart';

@JS('axios.request')
external JSPromise<_Response> _request(JSObject config);

extension type _Response._(JSObject _) implements JSObject {
  external int get status;
  external String get statusText;
  external JSArrayBuffer get data;
  external _Headers get headers;
}

extension type _Headers._(JSObject _) implements JSObject {
  external JSObject toJSON();
}

/// Supply to the Molecule HTTP client as its transport. The host must load
/// Axios before sending requests. Close the transport to cancel outstanding IO.
class AxiosTransport extends http.BaseClient implements MoleculeTransport {
  AxiosTransport({
    this.withCredentials = false,
    this.keepalive = false,
    KeepaliveBudget? keepaliveBudget,
  }) : _budget = keepaliveBudget ?? KeepaliveBudget.shared;

  final bool withCredentials, keepalive;
  final KeepaliveBudget _budget;
  final _active = <web.AbortController>{};
  bool _closed = false;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) =>
      sendConfigured(
        request,
        withCredentials: withCredentials,
        keepalive: keepalive ? true : null,
      );

  @override
  Future<http.StreamedResponse> sendConfigured(
    http.BaseRequest request, {
    required bool withCredentials,
    required bool? keepalive,
  }) async {
    if (_closed) throw http.ClientException('Transport closed', request.url);
    final controller = web.AbortController();
    _active.add(controller);
    if (request is http.AbortableRequest) {
      unawaited(
        request.abortTrigger?.then((_) {
          if (_active.contains(controller)) controller.abort();
        }),
      );
    }
    void Function()? releaseKeepalive;
    try {
      final bytes = await request.finalize().toBytes();
      final method = HttpMethod.values.byName(request.method.toLowerCase());
      final keepaliveChoice = keepalive ?? (this.keepalive ? true : null);
      releaseKeepalive = _budget.reserve(
        method: method,
        sameOrigin: Uri.base.origin == request.url.origin,
        bytes: bytes.length,
        enabled: keepaliveChoice,
      );
      final options =
          axiosConfig(
                request,
                bytes,
                withCredentials: withCredentials,
                keepalive: releaseKeepalive != null,
              ).jsify()
              as JSObject;
      options['signal'] = controller.signal;
      final response = await _request(options).toDart;
      final headers = response.headers.toJSON().dartify() as Map;
      final body = response.data.toDart.asUint8List();
      return http.StreamedResponse(
        Stream.value(body),
        response.status,
        reasonPhrase: response.statusText,
        request: request,
        contentLength: body.length,
        headers: {
          for (final entry in headers.entries)
            entry.key.toString().toLowerCase(): entry.value.toString(),
        },
      );
    } catch (e) {
      if (controller.signal.aborted)
        throw http.RequestAbortedException(request.url);
      throw http.ClientException('Axios request failed', request.url);
    } finally {
      releaseKeepalive?.call();
      _active.remove(controller);
    }
  }

  @override
  void close() {
    _closed = true;
    for (final controller in _active) {
      controller.abort();
    }
  }
}

/// Creates a Molecule [HttpClient] backed by [AxiosTransport] with full
/// retry, auth-gate, live token resolver, keepalive budget, and credential-
/// redacting error parity.
HttpClient createAxiosClient(
  AxiosHttpClientConfig config, {
  KeepaliveBudget? keepaliveBudget,
}) => HttpClient(
  baseUrl: config.baseUrl,
  defaultHeaders: config.defaultHeaders,
  timeout: config.timeout,
  retry: config.retry,
  authScheme: config.authScheme,
  tokenResolver: config.tokenResolver,
  authGate: config.authGate,
  gateTimeout: config.gateTimeout,
  onGateFailure: config.onGateFailure,
  withCredentials: config.withCredentials,
  transport: AxiosTransport(
    withCredentials: config.withCredentials,
    keepalive: config.keepalive,
    keepaliveBudget: keepaliveBudget,
  ),
  closeTransport: true,
  delay: config.delay,
);
