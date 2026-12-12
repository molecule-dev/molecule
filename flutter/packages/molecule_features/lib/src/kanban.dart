import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

typedef BoardCard<T> = ({String id, T data});
typedef BoardChange = void Function(
  String id,
  String from,
  String to,
  int position,
);
typedef BoardSnapshot<T> = ({
  List<Lane<T>> columns,
  String? activeCardId,
  String? activeColumnId,
});

class Lane<T> {
  Lane(
    this.id,
    this.title, {
    this.limit,
    this.color,
    Iterable<BoardCard<T>>? cards,
  }) : cards = [...?cards];
  final String id;
  String title;
  String? color;
  int? limit;
  final List<BoardCard<T>> cards;
  Lane<T> copy([T Function(T)? clone]) => Lane<T>(
    id,
    title,
    limit: limit,
    color: color,
    cards: cards.map(
      (c) => (id: c.id, data: clone == null ? c.data : clone(c.data)),
    ),
  );
}

abstract interface class KanbanProvider {
  KanbanBoard<T> createBoard<T>(
    List<Lane<T>> columns, {
    required BoardChange onCardMove,
    ValueChanged<List<String>>? onColumnReorder,
    T Function(T)? clone,
  });
}

const kanban = Bond<KanbanProvider>('kanban');

class MemoryKanban implements KanbanProvider {
  const MemoryKanban();
  @override
  KanbanBoard<T> createBoard<T>(
    List<Lane<T>> columns, {
    required BoardChange onCardMove,
    ValueChanged<List<String>>? onColumnReorder,
    T Function(T)? clone,
  }) => KanbanBoard<T>(
    columns,
    onCardMove: onCardMove,
    onColumnReorder: onColumnReorder,
    clone: clone,
  );
}

class KanbanBoard<T> extends ChangeNotifier {
  KanbanBoard(
    List<Lane<T>> columns, {
    required this.onCardMove,
    this.onColumnReorder,
    this.clone,
  }) : _columns = [for (final c in columns) c.copy()];
  final BoardChange onCardMove;
  final ValueChanged<List<String>>? onColumnReorder;
  final T Function(T)? clone;
  final List<Lane<T>> _columns;
  String? _card, _lane;
  bool _closed = false;
  final _handlers = <ValueChanged<BoardSnapshot<T>>>{};
  void onUpdate(ValueChanged<BoardSnapshot<T>> handler) {
    if (!_closed) _handlers.add(handler);
  }

  void offUpdate(ValueChanged<BoardSnapshot<T>> handler) =>
      _handlers.remove(handler);
  void _emit() {
    if (_closed) return;
    notifyListeners();
    for (final handler in _handlers.toList()) {
      handler(getState());
    }
  }

  List<Lane<T>> getColumns() => [for (final c in _columns) c.copy(clone)];
  Lane<T>? _column(String id) => _columns.where((c) => c.id == id).firstOrNull;
  Lane<T>? getColumn(String id) => _column(id)?.copy(clone);
  BoardSnapshot<T> getState() =>
      (columns: getColumns(), activeCardId: _card, activeColumnId: _lane);
  (Lane<T>, int)? _locate(String id) {
    for (final c in _columns) {
      final i = c.cards.indexWhere((card) => card.id == id);
      if (i >= 0) return (c, i);
    }
    return null;
  }

  ({String columnId, BoardCard<T> card})? findCard(String id) {
    final p = _locate(id);
    if (p == null) return null;
    return (columnId: p.$1.id, card: p.$1.copy(clone).cards[p.$2]);
  }

  int _index(int? index, int length) => index == null
      ? length
      : (index < 0 ? length + index : index).clamp(0, length);
  void addCard(String columnId, BoardCard<T> card, [int? position]) {
    final cards = _column(columnId)?.cards;
    if (cards == null) return;
    cards.insert(_index(position, cards.length), card);
    _emit();
  }

  void removeCard(String id) {
    final p = _locate(id);
    if (p == null) return;
    p.$1.cards.removeAt(p.$2);
    _emit();
  }

  void updateCard(String id, T data) {
    final p = _locate(id);
    if (p == null) return;
    p.$1.cards[p.$2] = (id: id, data: data);
    _emit();
  }

  void moveCard(String id, String to, int position) {
    final p = _locate(id);
    final dest = _column(to);
    if (p == null || dest == null) return;
    final card = p.$1.cards.removeAt(p.$2);
    dest.cards.insert(_index(position, dest.cards.length), card);
    onCardMove(id, p.$1.id, to, position);
    _emit();
  }

  void addColumn(Lane<T> column, [int? position]) {
    if (_closed) return;
    _columns.insert(_index(position, _columns.length), column.copy());
    _emit();
  }

  void removeColumn(String id) {
    _columns.removeWhere((c) => c.id == id);
    _emit();
  }

  void reorderColumns(List<String> ids) {
    if (_closed) return;
    final byId = {for (final c in _columns) c.id: c};
    _columns
      ..clear()
      ..addAll(ids.map((id) => byId[id]).whereType<Lane<T>>());
    onColumnReorder?.call(ids);
    _emit();
  }

  void updateColumn(String id, {String? title, int? limit, String? color}) {
    final lane = _column(id);
    if (lane == null) return;
    lane.title = title ?? lane.title;
    lane.limit = limit ?? lane.limit;
    lane.color = color ?? lane.color;
    _emit();
  }

  void setActiveCard(String? id) {
    if (!_closed) {
      _card = id;
      _emit();
    }
  }

  void setActiveColumn(String? id) {
    if (!_closed) {
      _lane = id;
      _emit();
    }
  }

  void destroy() => dispose();
  @override
  void dispose() {
    if (_closed) return;
    _closed = true;
    _handlers.clear();
    _columns.clear();
    _card = null;
    _lane = null;
    super.dispose();
  }
}

/// Drag cards between columns or choose a destination with the keyboard.
class BoardView<T> extends StatelessWidget {
  const BoardView({super.key, required this.board, required this.label});
  final KanbanBoard<T> board;
  final String Function(T) label;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: board,
    builder: (context, _) {
      final lanes = board.getColumns();
      bool available(Lane<T> lane) =>
          lane.limit == null || lane.cards.length < lane.limit!;
      return ListView(
        scrollDirection: Axis.horizontal,
        children: [
          for (final lane in lanes)
            SizedBox(
              width: MoleculeTheme.of(context).formWidth,
              child: DragTarget<String>(
                onWillAcceptWithDetails: (d) =>
                    available(lane) &&
                    board.findCard(d.data)?.columnId != lane.id,
                onAcceptWithDetails: (d) =>
                    board.moveCard(d.data, lane.id, lane.cards.length),
                builder: (context, candidates, _) => Card(
                  elevation: candidates.isEmpty
                      ? null
                      : MoleculeTheme.of(context).smallGap,
                  child: ListView(
                    children: [
                      ListTile(
                        title: Text(lane.title),
                        trailing: Text(
                          lane.limit == null
                              ? '${lane.cards.length}'
                              : '${lane.cards.length}/${lane.limit}',
                        ),
                      ),
                      for (final card in lane.cards)
                        LongPressDraggable<String>(
                          data: card.id,
                          onDragStarted: () => board.setActiveCard(card.id),
                          onDragEnd: (_) => board.setActiveCard(null),
                          feedback: Material(child: Text(label(card.data))),
                          child: ListTile(
                            title: Text(label(card.data)),
                            trailing: PopupMenuButton<String>(
                              tooltip: t(
                                'kanban.move',
                                defaultValue: 'Move card',
                              ),
                              onSelected: (id) => board.moveCard(
                                card.id,
                                id,
                                board.getColumn(id)!.cards.length,
                              ),
                              itemBuilder: (_) => [
                                for (final dest in lanes)
                                  if (dest.id != lane.id)
                                    PopupMenuItem(
                                      value: dest.id,
                                      enabled: available(dest),
                                      child: Text(dest.title),
                                    ),
                              ],
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
        ],
      );
    },
  );
}
