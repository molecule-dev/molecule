import 'contracts.dart';

import 'package:http/http.dart' as http;

http.Client defaultClient() => http.Client();

bool hasSessionHint() => true;

SignOutMarker signOutMarker(String prefix) => MemorySignOutMarker();
