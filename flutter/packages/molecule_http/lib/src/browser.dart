import 'dart:async';
import 'dart:js_interop';

import 'package:http/browser_client.dart';
import 'package:http/http.dart' as http;
import 'package:web/web.dart' as web;

import 'contract.dart';
import 'keepalive.dart';

BrowserClient defaultClient(bool withCredentials) =>
    BrowserClient()..withCredentials = withCredentials;

extension type _Headers(web.Headers _) implements JSObject {
  external void forEach(JSFunction callback);
}

/// BrowserClient does not expose Fetch's keepalive flag. Use the same fetch
/// contract for small writes and let BrowserClient stream ordinary requests.
Future<http.StreamedResponse> send(
  http.Client client,
  http.AbortableRequest request, {
  required bool withCredentials,
  required bool? keepalive,
}) async {
  final release = KeepaliveBudget.shared.reserve(
    method: HttpMethod.values.byName(request.method.toLowerCase()),
    sameOrigin: Uri.base.origin == request.url.origin,
    bytes: request.bodyBytes.length,
    enabled: keepalive,
  );
  if (release == null) return client.send(request);
  final abort = web.AbortController();
  if (request.abortTrigger case final trigger?) {
    unawaited(trigger.then((_) => abort.abort()));
  }
  try {
    final body = await request.finalize().toBytes();
    final response = await web.window
        .fetch(
          request.url.toString().toJS,
          web.RequestInit(
            method: request.method,
            body: body.isEmpty ? null : body.toJS,
            headers: request.headers.jsify()! as web.HeadersInit,
            credentials: withCredentials ? 'include' : 'same-origin',
            signal: abort.signal,
            redirect: request.followRedirects ? 'follow' : 'error',
            keepalive: true,
          ),
        )
        .toDart;
    final headers = <String, String>{};
    _Headers(response.headers).forEach(
      ((JSString value, JSString name) {
        headers[name.toDart] = value.toDart;
      }).toJS,
    );
    final bytes = (await response.arrayBuffer().toDart).toDart.asUint8List();
    return http.StreamedResponse(
      Stream.value(bytes),
      response.status,
      headers: headers,
      request: request,
      contentLength: bytes.length,
      reasonPhrase: response.statusText,
    );
  } catch (_) {
    if (abort.signal.aborted) throw http.RequestAbortedException(request.url);
    throw http.ClientException('Failed to fetch', request.url);
  } finally {
    release();
  }
}
