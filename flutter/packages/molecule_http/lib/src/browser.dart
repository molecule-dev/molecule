import 'package:http/browser_client.dart';

BrowserClient defaultClient(bool withCredentials) =>
    BrowserClient()..withCredentials = withCredentials;
