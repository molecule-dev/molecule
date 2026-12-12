# SQLite for Molecule Flutter

Install this optional package in an application that needs SQL. Create one
provider per application and keep the same instance for all handles.

```dart
bond(sqlDatabaseBond, SQLiteProvider());
final database = await getProvider(sqlDatabaseBond).open(
  accountId,
  migrations: const [
    (
      version: 1,
      name: 'notes',
      statements: ['create table notes(id integer primary key, title text)'],
    ),
  ],
);
try {
  await database.transaction((tx) async {
    await tx.exec('insert into notes(title) values(?)', ['First note']);
    await tx.exec('insert into notes(title) values(:title)', {':title': 'Second'});
  });
} finally {
  await database.close();
}
```

Each logical name has an independent queue. Use the supplied executor inside
a transaction. The provider rejects a nested operation on the parent handle.
Closing a handle preserves the data. Calling `destroy()` deletes it and
invalidates other handles to that name in this provider.

Native apps use SQLite in the application support directory. The web adapter
requires the matching `sqlite3.wasm` from the sqlite3 package release served
by the application. Set `SQLiteProvider(wasmUri: ...)` to override the
default location beside the web entry point. The web adapter uses an
IndexedDB-backed file system. Coordinate ownership externally when multiple
browser tabs might write the same account database. The automated persistence
and rollback tests exercise native SQLite.
