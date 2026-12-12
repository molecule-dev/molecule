import 'package:http/browser_client.dart';
import 'package:web/web.dart' as web;

BrowserClient defaultClient() => BrowserClient()..withCredentials = true;

bool hasSessionHint() =>
    web.document.cookie.split(';').any((entry) => entry.trim() == 'mol_auth=1');
