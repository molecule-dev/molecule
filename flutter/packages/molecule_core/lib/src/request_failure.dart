/// Transport-independent failure details shared by authentication and HTTP.
abstract interface class RequestFailure implements Exception {
  int get statusCode;
  String? get message;
  bool get aborted;
}
