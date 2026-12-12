import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:image/image.dart' as image;
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  test(
    'Filepond removal aborts the HTTP request and suppresses late errors',
    () async {
      final transport = AbortObserver();
      bond(fileUpload, FilepondProvider(transport));
      addTearDown(reset);
      final outcomes = <String>[];
      final queue = createUploader(
        FileUploadOptions(
          UploadDestination(Uri.parse('https://example.org/files')),
          autoUpload: true,
          events: FileUploadEvents(
            onError: (_, e) => outcomes.add(e),
            onComplete: (f) => outcomes.add(f.id),
          ),
        ),
      );
      addTearDown(queue.destroy);
      final f = queue.addFiles([
        UploadSource.bytes('data.txt', Uint8List(4)),
      ]).single;
      await transport.started.future;
      queue.removeFile(f.id);
      await transport.aborted.future.timeout(const Duration(seconds: 2));
      await Future<void>.delayed(Duration.zero);
      expect(outcomes, isEmpty);
      expect(f.status, FileUploadStatus.cancelled);
      expect(queue.getFiles(), isEmpty);
    },
  );
  final target = Uri.parse('https://example.org/files');
  UploadSource text(String name) => UploadSource.bytes(
    name,
    Uint8List.fromList(utf8.encode('body')),
    type: 'text/plain',
  );
  test('Filepond streams multipart fields, method and headers to a live HTTP destination', () async {
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final request = Completer<({String method, String? token, String body})>();
    server.listen((r) async {
      request.complete((
        method: r.method,
        token: r.headers.value('X-Test'),
        body: await utf8.decoder.bind(r).join(),
      ));
      r.response.headers.contentType = ContentType.json;
      r.response.write(jsonEncode({'id': 'doc-23'}));
      await r.response.close();
    });
    final client = http.Client();
    addTearDown(client.close);
    final done = Completer<List<UploadFile>>();
    final events = <String>[];
    final provider = FilepondProvider(client);
    bond(fileUpload, provider);
    addTearDown(reset);
    final queue = (getProvider(fileUpload) as FileUploadProvider)
        .createUploader(
          FileUploadOptions(
            UploadDestination(
              Uri.parse('http://127.0.0.1:${server.port}/upload'),
              method: UploadMethod.patch,
              headers: {'X-Test': 'ok'},
              fieldName: 'document',
              additionalData: {'album': 'one'},
              parseResponse: (body) => (body as Map)['id'],
            ),
            autoUpload: true,
            events: FileUploadEvents(
              onFilesAdded: (f) => events.add(f.single.name),
              onProgress: (_, p) => events.add('$p'),
              onComplete: (f) => events.add(f.result!),
              onAllComplete: done.complete,
            ),
          ),
        );
    addTearDown(queue.destroy);
    final file = queue.addFiles([
      UploadSource(
        'note.txt',
        4,
        'text/plain',
        () => Stream.fromIterable([
          [98, 111],
          [100, 121],
        ]),
      ),
    ]).single;
    expect((await done.future).single, same(file));
    final received = await request.future;
    expect(received.method, 'PATCH');
    expect(received.token, 'ok');
    for (final part in [
      'name="document"; filename="note.txt"',
      'name="album"',
      'one',
      'body',
      'text/plain',
    ]) {
      expect(received.body, contains(part));
    }
    expect(events, ['note.txt', '50', '100', 'doc-23']);
    expect(file.status, FileUploadStatus.complete);
    expect(queue.totalProgress, 100);
    expect(queue.isUploading, isFalse);
  });
  test('Filepond cancellation frees one slot and late responses cannot overwrite retries', () async {
    final pending = <Completer<http.Response>>[];
    final client = MockClient((_) async {
      final next = Completer<http.Response>();
      pending.add(next);
      return next.future;
    });
    addTearDown(client.close);
    final completed = <String>[], errors = <String>[], removed = <String>[];
    final queue = FilepondProvider(client).createUploader(
      FileUploadOptions(
        UploadDestination(target),
        maxConcurrent: 2,
        events: FileUploadEvents(
          onComplete: (f) => completed.add(f.name),
          onError: (f, e) => errors.add(f.name),
          onFileRemoved: (f) => removed.add(f.name),
        ),
      ),
    );
    addTearDown(queue.destroy);
    final files = queue.addFiles(['a', 'b', 'c'].map(text));
    expect(queue.totalProgress, 0);
    queue.upload();
    await Future<void>.delayed(Duration.zero);
    expect(pending, hasLength(2));
    expect(files.last.status, FileUploadStatus.idle);
    queue.cancelUpload(files.first.id);
    await Future<void>.delayed(Duration.zero);
    expect(files.first.status, FileUploadStatus.cancelled);
    expect(pending, hasLength(3));
    pending[1].complete(http.Response('failed', 500));
    pending[2].complete(http.Response('ok', 200));
    await Future<void>.delayed(Duration.zero);
    expect(errors, ['b']);
    expect(completed, ['c']);
    queue.retryAll();
    queue.upload();
    await Future<void>.delayed(Duration.zero);
    expect(pending, hasLength(5));
    pending[0].complete(http.Response('stale', 200));
    await Future<void>.delayed(Duration.zero);
    expect(files.first.status, FileUploadStatus.uploading);
    pending[3].complete(http.Response('fresh', 200));
    pending[4].complete(http.Response('second', 200));
    await Future<void>.delayed(Duration.zero);
    expect(files.first.result, 'fresh');
    expect(completed, ['c', 'a', 'b']);
    expect(files[1].error, isNull);
    queue.removeFile(files.last.id);
    expect(removed, ['c']);
    expect(queue.getFile(files.last.id), isNull);
    queue.clearFiles();
    expect(queue.getFiles(), isEmpty);
    queue.destroy();
    expect(() => queue.addFiles([text('d')]), throwsStateError);
  });
  test('Filepond validates size, extension, MIME wildcard, custom policy and count before making a scaled preview', () async {
    final client = MockClient(
      (_) async => fail('Manual queue cannot start itself'),
    );
    addTearDown(client.close);
    final preview = Completer<UploadFile>(), errors = <List<String>>[];
    final queue = FilepondProvider(client).createUploader(
      FileUploadOptions(
        UploadDestination(target),
        imagePreview: true,
        imagePreviewMaxSize: 10,
        validation: FileValidation(
          minSize: 5,
          maxSize: 1000,
          maxFiles: 1,
          acceptedTypes: ['image/*'],
          acceptedExtensions: ['.png'],
          custom: (f) => f.name == 'bad' ? 'custom' : null,
        ),
        events: FileUploadEvents(
          onValidationError: (f, e) => errors.add(e),
          onPreview: preview.complete,
        ),
      ),
    );
    addTearDown(queue.destroy);
    final png = UploadSource.bytes(
      'picture.PNG',
      image.encodePng(image.Image(width: 20, height: 10)),
      type: 'image/png',
    );
    final files = queue.addFiles([
      text('bad'),
      png,
      png,
      UploadSource.bytes('large.png', Uint8List(1100), type: 'image/png'),
    ]);
    expect(files.single.name, 'picture.PNG');
    expect(errors.map((e) => e.length), [4, 1, 2]);
    expect(errors.first.last, 'custom');
    final scaled = image.decodePng(
      base64Decode((await preview.future).preview!.split(',').last),
    )!;
    expect([scaled.width, scaled.height], [10, 5]);
  });
  test('Filepond times out, retries one file and aborts in-flight requests on teardown', () async {
    final client = MockClient((_) => Completer<http.Response>().future);
    addTearDown(client.close);
    final done = Completer<List<UploadFile>>();
    final q =
        FilepondProvider(
          client,
          timeout: const Duration(milliseconds: 40),
        ).createUploader(
          FileUploadOptions(
            UploadDestination(target),
            autoUpload: true,
            multiple: false,
            events: FileUploadEvents(onAllComplete: done.complete),
          ),
        );
    final f = q.addFiles([text('a'), text('b')]).single;
    expect((await done.future).single.status, FileUploadStatus.error);
    q.retry(f.id);
    expect(q.isUploading, isTrue);
    q.cancelAll();
    expect(f.status, FileUploadStatus.cancelled);
    q.retry(f.id);
    q.destroy();
    expect(f.status, FileUploadStatus.cancelled);
    expect(q.isUploading, isFalse);
  });
}

class AbortObserver extends http.BaseClient {
  final started = Completer<void>();
  final aborted = Completer<void>();
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final trigger = (request as http.AbortableMultipartRequest).abortTrigger!;
    started.complete();
    await trigger;
    aborted.complete();
    throw http.RequestAbortedException(request.url);
  }
}
