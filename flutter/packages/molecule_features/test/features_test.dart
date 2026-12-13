import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:fl_chart/fl_chart.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

final class Selection extends PlatformFile {
  @override
  String get name => 'demo.txt';
  @override
  Uri get uri => Uri.parse('file:///demo.txt');
  @override
  int lengthSync() => 3;
  @override
  Future<int> length() async => 3;
  @override
  Future<Uint8List> readAsBytes() async => Uint8List.fromList('abc'.codeUnits);
  @override
  Stream<Uint8List> readAsByteStream() async* {
    yield await readAsBytes();
  }

  @override
  Never get xFile => throw UnsupportedError('stream-only selection');
}

void main() {
  tearDown(reset);
  test(
    'board snapshots, insertion, event order, subscription and teardown',
    () {
      bond(kanban, const MemoryKanban());
      final events = <String>[];
      final board = getProvider(kanban).createBoard<List<int>>(
        [Lane('a', 'Queue'), Lane('b', 'Done')],
        onCardMove: (id, from, to, index) => events.add('$id $from $to $index'),
        onColumnReorder: (ids) => events.add(ids.join()),
        clone: List.of,
      );
      void listener(BoardSnapshot<List<int>> state) =>
          events.add(state.columns.first.id);
      board.onUpdate(listener);
      board.addCard('a', (id: '1', data: [1]));
      board.addCard('a', (id: '2', data: [2]), 0);
      expect(board.getColumn('a')!.cards.first.id, '2');
      board.moveCard('1', 'b', 0);
      expect(events, ['a', 'a', '1 a b 0', 'a']);
      board.offUpdate(listener);
      board.updateCard('1', [3]);
      board.findCard('1')!.card.data.clear();
      expect(board.findCard('1')!.card.data, [3]);
      board.removeCard('2');
      expect(board.findCard('2'), isNull);
      board.addColumn(Lane('c', 'Next'), 0);
      board.updateColumn('c', title: 'Review', limit: 1, color: 'accent');
      expect(board.getColumn('c')!.limit, 1);
      board.reorderColumns(['b', 'a', 'c']);
      expect(events.last, 'bac');
      expect(board.getColumns().last.title, 'Review');
      board.removeColumn('c');
      board.setActiveCard('1');
      board.setActiveColumn('b');
      expect(board.getState().activeCardId, '1');
      expect(board.getState().activeColumnId, 'b');
      board.destroy();
      board.addColumn(Lane('d', 'After'));
      expect(board.getColumns(), isEmpty);
      expect(board.getState().activeColumnId, isNull);
    },
  );
  test(
    'upload streams native selection, reports bytes and rejects excess size',
    () async {
      final uri = Uri.https('example.org', '/upload');
      final client = MockClient((request) async {
        expect(request.url, uri);
        expect(
          request.headers['content-type'],
          contains('multipart/form-data'),
        );
        expect(request.body, contains('filename="demo.txt"'));
        expect(request.body, contains('abc'));
        return http.Response('created', 201);
      });
      final progress = <int>[];
      final file = Selection();
      final reply = await MultipartUpload(
        client,
        maxBytes: 3,
      ).send(uri, file, onProgress: (sent, total) => progress.add(sent));
      expect(reply.statusCode, 201);
      expect(progress, [3]);
      await expectLater(
        MultipartUpload(client, maxBytes: 2).send(uri, file),
        throwsArgumentError,
      );
    },
  );
  testWidgets('calendar selection, markdown content and chart data', (
    tester,
  ) async {
    const views = FlutterContent();
    Future<void> render(Widget child) =>
        tester.pumpWidget(MaterialApp(home: Scaffold(body: child)));
    DateTime? day;
    await render(
      views.calendar(
        first: DateTime(2026),
        last: DateTime(2027),
        selected: DateTime(2026, 1, 1),
        onChanged: (d) => day = d,
      ),
    );
    await tester.tap(find.text('15'));
    expect(day, DateTime(2026, 1, 15));
    await render(views.markdown('# Schedule'));
    await tester.pumpAndSettle();
    expect(find.text('Schedule', findRichText: true), findsWidgets);
    await render(views.lineChart([4, 8, 2], label: 'Readings'));
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<LineChart>(find.byType(LineChart))
          .data
          .lineBarsData
          .single
          .spots
          .last
          .y,
      2,
    );
  });
}
