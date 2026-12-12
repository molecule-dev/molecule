import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:http/http.dart' as http;
import 'package:web/web.dart' as web;

import 'src/axios.dart';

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
class AxiosTransport extends http.BaseClient {
  AxiosTransport({this.withCredentials = false, this.keepalive = false});
  final bool withCredentials, keepalive;
  final _active = <web.AbortController>{};
  bool _closed = false;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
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
    try {
      final bytes = await request.finalize().toBytes();
      final options =
          axiosConfig(
                request,
                bytes,
                withCredentials: withCredentials,
                keepalive: keepalive,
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
