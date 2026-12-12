import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/e2e_preview.dart';

void main() {
  test('Preview prioritizes explicit pages then recent visible tabs and rejects invalid settings', () {
    final pages = [
      {'id': 'hidden', 'lastSeen': 10, 'hidden': true},
      {'id': 'older', 'lastSeen': 1},
      {'id': 'recent', 'lastSeen': 9},
    ];
    expect(selectPreviewPage(pages), 'recent');
    expect(selectPreviewPage(pages, preferred: 'hidden'), 'hidden');
    expect(selectPreviewPage(pages, preferred: 'missing'), 'recent');
    expect(selectPreviewPage([pages.first]), 'hidden');
    expect(selectPreviewPage([]), isNull);
    expect(() => PreviewProvider(port: 0, token: 'value'), throwsArgumentError);
    expect(() => PreviewProvider(port: 3000, token: ''), throwsArgumentError);
  });
}
