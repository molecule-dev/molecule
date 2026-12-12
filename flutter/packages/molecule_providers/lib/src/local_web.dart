import 'package:sembast_web/sembast_web.dart';

Future<(DatabaseFactory, String)> databaseTarget(String file) async =>
    (databaseFactoryWeb, file);
