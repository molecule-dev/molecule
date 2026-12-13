# Molecule HTTP

Bind a transport for each API origin. The client joins request paths onto the
configured base path, blocks redirects and cross-origin URLs, and sends a
bearer resolved after session initialization. A browser using an HttpOnly
cookie can return null from the token resolver.

```dart
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

Future<Object?> loadItems(Uri base, AuthProvider auth) async {
  final client = HttpClient(
    baseUrl: base,
    authGate: auth.initialize,
    tokenResolver: () => auth.accessToken,
    withCredentials: true,
  );
  bond(httpBond, client);
  try {
    final result = await getProvider(httpBond).get('items', params: {'page': 1});
    return result.data;
  } finally {
    unbond(httpBond);
    client.close();
  }
}
```

The verb helpers decode JSON. For text use `text`, for bytes use `request`, and
for incremental delivery use `stream`. Stream timeouts cover headers, and
streamed responses bypass buffered response interceptors. Pass a
`Cancellation` in the request config and call its `abort()` to cancel.
An injected transport is owned by its caller.

By default GET, HEAD, PUT, DELETE and OPTIONS can retry twice after transient
network errors, timeouts or 502/503/504 responses. POST and PATCH require a
nonempty `Idempotency-Key` for retries. Only set that header if the endpoint
deduplicates requests. Use `RetryPolicy.never` to disable retries. Server
`Retry-After` overrides backoff up to the configured maximum.

Interceptors can transform requests and responses. Do not log request
credentials or bodies. Transport errors expose method, status and failure kind
without including a URL, response body or headers.

## Typed decoding and browser requests

`decode<T>(config, parse)` converts a JSON payload into an application model.
`unwrapList<T>` and `unwrapSingle<T>` distinguish pagination envelopes from
resources with their own data fields. `utf8Stream` decodes multibyte characters
across byte chunks. `isAuthFailure`, `isAborted`, `isNoResponse` and
`serverErrorMessage` classify failures implementing the core `RequestFailure`
interface.

Concurrent calls share the in-flight auth gate. Calls issued by the restore
itself bypass the gate. If restore fails or exceeds the three-second default
wait, public requests proceed. Supply `onGateFailure` to report the failure.
The API remains responsible for authorization.

The default web transport uses Fetch keepalive for same-origin writes of up
to 8 KiB while their shared in-flight bodies stay within 48 KiB. Override
`keepalive` per request to explicitly opt in or out. Injected transports manage
their own browser credentials and keepalive behavior.
