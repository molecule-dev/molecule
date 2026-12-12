import 'package:sqlite3/common.dart';

class Connection {
  Connection(this.db, this.backend, {this.flush, this.release});
  final CommonDatabase db;
  final String backend;
  final Future<void> Function()? flush, release;

  Future<void> close() async {
    try {
      db.close();
      await flush?.call();
    } finally {
      await release?.call();
    }
  }
}
