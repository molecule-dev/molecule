import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_http/molecule_http.dart';

void main() {
  const root = String.fromEnvironment('HTTP_ORIGIN');

  test('Browser Fetch transport enforces keepalive budget, rejects 302 redirects, toggles withCredentials, aborts via Cancellation, decodes UTF-8 streams and redacts 401 failures', () async {
    final client = HttpClient(baseUrl: Uri.parse(root), withCredentials: false);
    addTearDown(client.close);

    // Keepalive budget reserves and releases on completion.
    final keepaliveRes = await client.json(
      const RequestConfig(
        HttpMethod.post,
        'echo',
        keepalive: true,
        data: {'kind': 'beacon'},
      ),
    );
    expect(keepaliveRes.status, 200);
    expect((keepaliveRes.data as Map)['method'], 'POST');
    expect(keepaliveBytesInFlight(), 0);

    // redirect: 'error' rejects 302 redirects without following them.
    await expectLater(
      client.json(
        const RequestConfig(
          HttpMethod.get,
          'redirect',
          keepalive: true,
          retry: RetryPolicy.never,
        ),
      ),
      throwsA(
        isA<HttpError>().having((e) => e.kind, 'kind', HttpFailure.network),
      ),
    );
    expect(keepaliveBytesInFlight(), 0);

    // withCredentials controls browser cookie transmission on cross-port loopback.
    final cookieSet = await client.json(
      const RequestConfig(HttpMethod.get, 'set-cookie', withCredentials: true),
    );
    expect((cookieSet.data as Map)['set'], isTrue);

    final withCreds = await client.json(
      const RequestConfig(HttpMethod.get, 'echo', withCredentials: true),
    );
    expect((withCreds.data as Map)['cookie'], contains('mol_chrome=present'));

    final withoutCreds = await client.json(
      const RequestConfig(HttpMethod.get, 'echo', withCredentials: false),
    );
    expect((withoutCreds.data as Map)['cookie'], isNull);

    // Cancellation aborts an in-flight browser Fetch request cleanly.
    final cancel = Cancellation();
    final pending = client.json(
      RequestConfig(
        HttpMethod.get,
        'pending',
        keepalive: true,
        cancellation: cancel,
        retry: RetryPolicy.never,
      ),
    );
    await Future<void>.delayed(const Duration(milliseconds: 60));
    cancel.abort();
    await expectLater(
      pending,
      throwsA(
        isA<HttpError>()
            .having((e) => isAborted(e), 'aborted', isTrue)
            .having((e) => e.code, 'code', 'http.error.aborted'),
      ),
    );
    expect(keepaliveBytesInFlight(), 0);

    // Streaming UTF-8 chunks across multibyte character boundaries.
    final streamed = await client
        .utf8Stream(const RequestConfig(HttpMethod.get, 'stream'))
        .join();
    expect(streamed, 'héllo 🌍');

    // 401 fires richer AuthFailure with redacted URL and redacted error body.
    final authEvents = <AuthFailure>[];
    client.onAuthError(authEvents.add);
    client.authToken = 'secret-bearer';
    HttpError? unauthError;
    try {
      await client.json(
        const RequestConfig(
          HttpMethod.get,
          'unauth?token=query-secret&view=1',
          retry: RetryPolicy.never,
        ),
      );
    } on HttpError catch (error) {
      unauthError = error;
    }
    expect(unauthError, isNotNull);
    expect(unauthError!.status, 401);
    expect(unauthError.code, 'TOKEN_EXPIRED');
    expect((unauthError.data as Map)['token'], '[REDACTED]');
    expect(authEvents, hasLength(1));
    expect(authEvents.single.status, 401);
    expect(authEvents.single.method, HttpMethod.get);
    expect(authEvents.single.sentCredentials, isTrue);
    expect(authEvents.single.code, 'TOKEN_EXPIRED');
    expect(authEvents.single.url, contains('token=[REDACTED]'));
    expect(authEvents.single.url, contains('view=1'));
    expect(authEvents.single.url, isNot(contains('query-secret')));

    // MultipartBody preserves multipart boundary Content-Type in Chrome.
    final upload = await client.json(
      RequestConfig(
        HttpMethod.post,
        'echo',
        data: MultipartBody(
          fields: {'label': 'avatar'},
          files: [
            MultipartFile(
              field: 'doc',
              filename: 'note.txt',
              contentType: 'text/plain',
              bytes: Uint8List.fromList(utf8.encode('chrome-upload')),
            ),
          ],
        ),
      ),
    );
    final uploadData = upload.data as Map;
    expect(
      uploadData['contentType'] as String,
      startsWith('multipart/form-data; boundary='),
    );
    expect(uploadData['body'] as String, contains('chrome-upload'));
  });
}
