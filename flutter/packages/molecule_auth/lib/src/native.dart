import 'contracts.dart';
import 'token.dart';

import 'package:http/http.dart' as http;

http.Client defaultClient() => http.Client();

bool hasSessionHint() => true;

SignOutMarker signOutMarker(String prefix) => MemorySignOutMarker();

KeyValueStorage? webStorage(
  BrowserStorageKind kind, {
  void Function(String message, Object error)? onWarning,
}) => null;
