import 'package:sembast_web/sembast_web.dart';

Future<(DatabaseFactory, String)> databaseTarget(
  String file,
  Uri? root,
) async => (databaseFactoryWeb, file);
