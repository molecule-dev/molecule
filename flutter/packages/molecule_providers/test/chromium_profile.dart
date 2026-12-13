import 'dart:io';

/// The browser can return while its storage subprocess finishes writing.
/// Retry ENOTEMPTY only, and fail if the temporary profile persists.
Future<void> removeChromiumProfile(Directory profile) async {
  for (var attempt = 0; ; attempt++) {
    try {
      await profile.delete(recursive: true);
      return;
    } on FileSystemException catch (error) {
      if (!await profile.exists()) return;
      if (attempt >= 6 || error.osError?.errorCode != 39) rethrow;
      await Future<void>.delayed(Duration(milliseconds: 25 << attempt));
    }
  }
}
