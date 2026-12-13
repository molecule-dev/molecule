import 'package:path_provider/path_provider.dart';
import 'package:sembast/sembast_io.dart';

Future<(DatabaseFactory, String)> databaseTarget(String file, Uri? root) async {
  final directory = root ?? (await getApplicationSupportDirectory()).uri;
  return (databaseFactoryIo, directory.resolve(file).toFilePath());
}
