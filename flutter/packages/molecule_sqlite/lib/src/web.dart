import 'package:sqlite3/wasm.dart';

import 'connection.dart';

Future<Connection> connect(String name, Uri? root, Uri? wasm) async {
  final sqlite = await WasmSqlite3.loadFromUrl(
    wasm ?? Uri.base.resolve('sqlite3.wasm'),
  );
  final fs = await IndexedDbFileSystem.open(
    dbName: name,
    writeAutomatically: false,
  );
  try {
    sqlite.registerVirtualFileSystem(fs, makeDefault: true);
    return Connection(
      sqlite.open('/database'),
      'indexeddb',
      flush: fs.flush,
      release: fs.close,
    );
  } catch (_) {
    await fs.close();
    rethrow;
  }
}

Future<void> remove(String name, Uri? root) =>
    IndexedDbFileSystem.deleteDatabase(name);
