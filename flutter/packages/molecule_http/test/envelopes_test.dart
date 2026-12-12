import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_http/molecule_http.dart';

void main() {
  test(
    'request failure classification distinguishes rejection, abort and outage',
    () {
      const rejected = HttpError(
        HttpFailure.response,
        HttpMethod.post,
        status: 403,
        message: 'Refused',
      );
      const aborted = HttpError(HttpFailure.aborted, HttpMethod.get);
      const offline = HttpError(HttpFailure.network, HttpMethod.get);
      expect(isHttpError(rejected), isTrue);
      expect(isHttpError(StateError('other')), isFalse);
      expect(isAuthFailure(rejected), isTrue);
      expect(serverErrorMessage(rejected), 'Refused');
      expect(isNoResponse(aborted), isTrue);
      expect(isAborted(aborted), isTrue);
      expect(isNoResponse(offline), isTrue);
      expect(isAborted(offline), isFalse);
      expect(isAuthFailure(offline), isFalse);
    },
  );

  test('list unwrapping accepts bare and named pagination but rejects ambiguous resources', () {
    expect(unwrapList<int>([1, 2]), [1, 2]);
    expect(
      unwrapList<int>({
        'data': {
          'items': [3],
          'itemsCount': 1,
          'links': [],
        },
        'status': 200,
      }),
      [3],
    );
    expect(
      unwrapList<int>(
        const HttpResponse(
          {
            'data': [4],
            'unreadCount': 2,
            'next_cursor': 'next',
          },
          200,
          {},
          'OK',
        ),
      ),
      [4],
    );
    expect(
      unwrapList<int>({
        'links': [1],
      }),
      isEmpty,
    );
    expect(
      unwrapList<int>({
        'data': [1],
        'items': [2],
      }),
      isEmpty,
    );
    expect(
      unwrapList<int>({
        'items': [1],
        'itemsCount': '1',
      }),
      isEmpty,
    );
    expect(
      unwrapList<int>({
        'data': [1],
        'subtotal': 10,
      }),
      isEmpty,
    );
  });

  test(
    'single unwrapping preserves resource fields and handles missing rows',
    () {
      final record = {
        'id': 1,
        'data': [2],
      };
      expect(unwrapSingle<Map>(record), same(record));
      expect(unwrapSingle<Map>({'data': record, 'page': 2}), same(record));
      expect(
        unwrapSingle<Map>(HttpResponse({'data': record}, 200, {}, 'OK')),
        same(record),
      );
      expect(unwrapSingle<Map>({'data': []}), isNull);
      expect(unwrapSingle<Map>({'data': {}}), isNull);
      expect(unwrapSingle<Map>({'record': record}), {'record': record});
    },
  );

  test(
    'server messages exclude malformed bodies and echoed credentials',
    () async {
      final answers = [
        '{"error":"Email taken"}',
        '{"message":"echo private"}',
        '{"error":"echo abc"}',
        '{"error":"echo nonce"}',
        'bad json',
      ];
      final client = HttpClient(
        baseUrl: Uri.parse('https://api.example/'),
        transport: MockClient(
          (_) async => http.Response(answers.removeAt(0), 403),
        ),
      )..authToken = 'abc';
      addTearDown(client.close);
      for (final expected in ['Email taken', null, null, null, null]) {
        await expectLater(
          client.post('users?token=nonce', {
            'account': {'password': 'private'},
          }),
          throwsA(
            isA<HttpError>().having((e) => e.message, 'safe message', expected),
          ),
        );
      }
    },
  );
}
