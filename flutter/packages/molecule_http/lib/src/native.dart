import 'package:http/http.dart' as http;

http.Client defaultClient(bool withCredentials) => http.Client();

Future<http.StreamedResponse> send(
  http.Client client,
  http.AbortableRequest request, {
  required bool withCredentials,
  required bool? keepalive,
}) => client.send(request);
