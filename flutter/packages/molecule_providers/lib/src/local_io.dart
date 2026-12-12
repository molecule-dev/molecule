import 'package:path_provider/path_provider.dart';
import 'package:sembast/sembast_io.dart';

Future<(DatabaseFactory, String)> databaseTarget(String file) async {
  final directory = await getApplicationSupportDirectory();
  return (databaseFactoryIo, directory.uri.resolve(file).toFilePath());
}
