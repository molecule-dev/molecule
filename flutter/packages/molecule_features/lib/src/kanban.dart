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
    final snapshot = getState();
    notifyListeners();
    for (final handler in _handlers.toList()) {
      if (_handlers.contains(handler)) handler(snapshot);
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

class BoardColumnHeader extends StatelessWidget {
  const BoardColumnHeader({
    super.key,
    required this.title,
    this.count,
    this.actions,
    this.accent,
  });
  final Widget title;
  final String? count;
  final Widget? actions;
  final Color? accent;
  @override
  Widget build(BuildContext context) => ListTile(
    leading: accent == null
        ? null
        : Icon(
            Icons.circle,
            color: accent,
            size: MoleculeTheme.of(context).gap,
          ),
    title: Semantics(header: true, child: title),
    trailing: Row(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [if (count != null) Text(count!), ?actions],
    ),
  );
}

class BoardTile extends StatelessWidget {
  const BoardTile({
    super.key,
    required this.title,
    this.body,
    this.footer,
    this.actions,
    this.onTap,
  });
  final Widget title;
  final Widget? body, footer, actions;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) => ListTile(
    title: title,
    subtitle: body == null && footer == null
        ? null
        : Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [?body, ?footer],
          ),
    trailing: actions,
    onTap: onTap,
  );
}

typedef _Transfer<T> = ({KanbanBoard<T> board, String id});

/// Drag cards between columns or choose a destination with the keyboard.
class BoardView<T> extends StatelessWidget {
  const BoardView({
    super.key,
    required this.board,
    required this.label,
    this.cardTitle,
    this.columnTitle,
    this.body,
    this.cardFooter,
    this.headerActions,
    this.footer,
    this.onCardClick,
    this.onCardDragStart,
    this.canMove = true,
    this.accent,
  });
  final KanbanBoard<T> board;
  final String Function(T) label;
  final Widget Function(T)? body, cardFooter, cardTitle;
  final Widget Function(Lane<T>)? headerActions, footer, columnTitle;
  final Color? Function(Lane<T>)? accent;
  final void Function(BoardCard<T>, Lane<T>)? onCardClick, onCardDragStart;
  final bool canMove;
  bool _available(Lane<T> lane) =>
      lane.limit == null || lane.cards.length < lane.limit!;
  void _move(String cardId, String laneId) {
    final destination = board.getColumn(laneId);
    final card = board.findCard(cardId);
    if (!canMove ||
        card == null ||
        destination == null ||
        card.columnId == laneId ||
        !_available(destination))
      return;
    board.moveCard(cardId, laneId, destination.cards.length);
  }

  Widget _tile(BoardCard<T> card, Lane<T> lane, List<Lane<T>> lanes) {
    final name = label(card.data);
    final tile = BoardTile(
      title: cardTitle?.call(card.data) ?? Text(name),
      body: body?.call(card.data),
      footer: cardFooter?.call(card.data),
      onTap: onCardClick == null ? null : () => onCardClick!(card, lane),
      actions: !canMove
          ? null
          : PopupMenuButton<String>(
              tooltip: t(
                'ui.dragDrop.moveItem',
                values: {'item': name},
                defaultValue: 'Move {{item}}',
              ),
              onSelected: (id) => _move(card.id, id),
              itemBuilder: (_) => [
                for (final dest in lanes)
                  if (dest.id != lane.id)
                    PopupMenuItem(
                      value: dest.id,
                      enabled: _available(dest),
                      child: Text(
                        t(
                          'ui.dragDrop.moveItemTo',
                          values: {'item': name, 'destination': dest.title},
                          defaultValue: 'Move {{item}} to {{destination}}',
                        ),
                      ),
                    ),
              ],
            ),
    );
    if (!canMove) return tile;
    return LongPressDraggable<_Transfer<T>>(
      data: (board: board, id: card.id),
      onDragStarted: () {
        board.setActiveCard(card.id);
        onCardDragStart?.call(card, lane);
      },
      onDragEnd: (_) => board.setActiveCard(null),
      feedback: Material(child: Text(name)),
      child: tile,
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: board,
    builder: (context, _) {
      final lanes = board.getColumns();
      return ListView(
        scrollDirection: Axis.horizontal,
        children: [
          for (final lane in lanes)
            SizedBox(
              key: ValueKey(lane.id),
              width: MoleculeTheme.of(context).formWidth,
              child: DragTarget<_Transfer<T>>(
                onWillAcceptWithDetails: (d) =>
                    canMove &&
                    identical(d.data.board, board) &&
                    _available(lane) &&
                    board.findCard(d.data.id)?.columnId != lane.id,
                onAcceptWithDetails: (d) => _move(d.data.id, lane.id),
                builder: (context, candidates, _) => Card(
                  elevation: candidates.isEmpty
                      ? null
                      : MoleculeTheme.of(context).smallGap,
                  child: ListView(
                    children: [
                      BoardColumnHeader(
                        title: columnTitle?.call(lane) ?? Text(lane.title),
                        count: lane.limit == null
                            ? '${lane.cards.length}'
                            : '${lane.cards.length}/${lane.limit}',
                        actions: headerActions?.call(lane),
                        accent: accent?.call(lane),
                      ),
                      for (final card in lane.cards)
                        KeyedSubtree(
                          key: ValueKey(card.id),
                          child: _tile(card, lane, lanes),
                        ),
                      ?footer?.call(lane),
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
