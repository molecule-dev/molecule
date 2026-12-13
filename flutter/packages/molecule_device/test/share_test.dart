import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';
import 'package:share_plus/share_plus.dart' as native;

void main() {
  test('share provider maps text, URL and named files and distinguishes cancellation from errors', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    addTearDown(() {
      debugDefaultTargetPlatformOverride = null;
      reset();
    });
    final sent = <native.ShareParams>[];
    var result = native.ShareResultStatus.success;
    bond(
      shareBond,
      NativeShare(
        send: (p) async {
          sent.add(p);
          return native.ShareResult('activity', result);
        },
      ),
    );
    final share = getProvider(shareBond);
    expect((await share.share(const ShareOptions())).completed, isFalse);
    expect(sent, isEmpty);
    final link = Uri.parse('https://example.test/a?x=a%20b');
    expect((await share.shareUrl(link)).activityType, 'activity');
    expect(sent.single.uri, link);
    expect(sent.single.text, isNull);
    result = native.ShareResultStatus.dismissed;
    final cancelled = await share.shareText('Invite', title: 'Title');
    expect(cancelled.completed, isFalse);
    expect(cancelled.error, isNull);
    expect(sent.last.subject, 'Title');
    result = native.ShareResultStatus.unavailable;
    final response = await share.shareFiles(
      const [ShareFile('a.PNG', name: 'cover.png'), ShareFile('path/b.pdf')],
      url: link,
      text: 'Visit',
      dialogTitle: 'Send',
    );
    expect(response.error, isNotNull);
    expect(sent.last.text, 'Visit\n$link');
    expect(sent.last.fileNameOverrides, ['cover.png', 'b.pdf']);
    expect(sent.last.files!.map((file) => file.mimeType), [
      'image/png',
      'application/pdf',
    ]);
    debugDefaultTargetPlatformOverride = TargetPlatform.linux;
    expect(share.capabilities.fileSharing, isFalse);
    expect(
      (await share.shareFiles(const [ShareFile('a.txt')])).completed,
      isFalse,
    );
    expect(sent, hasLength(3));
  });
  test(
    'share destinations encode query values without injecting parameters',
    () {
      const url = 'https://example.test/?x=1&b=2';
      for (final platform in SocialDestination.values) {
        final uri = socialUrl(
          platform,
          url: url,
          text: 'A & B',
          subject: 'subject',
        );
        expect(
          uri.scheme,
          platform == SocialDestination.email ? 'mailto' : 'https',
        );
        expect(
          uri.queryParameters.values,
          anyOf(contains('A & B'), contains(url)),
        );
        expect(uri.queryParameters, isNot(contains('b')));
      }
      expect(shareMimeType('DATA.XML'), 'application/xml');
      expect(shareMimeType('blob.noformat'), 'application/octet-stream');
    },
  );
}
