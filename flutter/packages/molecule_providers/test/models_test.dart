import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_http/molecule_http.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('catalog filters retired and disabled models, preserving defaults, price metadata and project scope', () async {
    final client = HttpClient(
      baseUrl: Uri.parse('https://example.org/api/'),
      transport: MockClient((request) async {
        expect(request.url.path, '/api/ai/models');
        expect(request.url.queryParameters, {'projectId': 'A/B & C'});
        return http.Response(
          jsonEncode({
            'models': [
              {'id': 'old', 'supersededBy': 'new', 'freeTier': true},
              {'id': 'disabled', 'disabled': true, 'freeTier': true},
              {'id': 'dated', 'deprecatedAt': '2026-01-01'},
              {
                'id': 'new',
                'freeTier': true,
                'provider': 'openai',
                'regionPricing': {
                  'local': {'inputPricePerMTok': 1},
                },
              },
            ],
            'defaults': {'plan': 'new'},
          }),
          200,
        );
      }),
    );
    addTearDown(client.close);
    final catalog = await loadAIModelCatalog(client, projectId: 'A/B & C');
    expect(catalog.defaults!['plan'], 'new');
    expect(catalog.freeTier!.id, 'new');
    expect(catalog.freeTier!.brandColor.toARGB32(), 0xff10b981);
    expect(
      catalog.freeTier!.data['regionPricing']['local']['inputPricePerMTok'],
      1,
    );
    final split = catalog.partition(DateTime.utc(2026));
    expect(split.current.single.id, 'new');
    expect(split.deprecated.single.id, 'dated');
    expect(catalog.partition(DateTime.utc(2025)).deprecated, isEmpty);
  });
  test('catalog maps legacy effort levels, nearest ranks, off policy and empty options', () {
    AppModelDefinition model(List<String> levels) =>
        AppModelDefinition({'supportedEffortLevels': levels});
    final m = model(['low', 'medium', 'high', 'max']);
    expect(m.defaultEffort, 'medium');
    expect(m.nativeEffortName('L'), 'high');
    expect(m.nativeEffortName('XL'), 'max');
    expect(m.nativeEffortName('xhigh'), 'high');
    expect(m.nativeEffortName('low'), 'low');
    expect(model(['off', 'on']).nativeEffortName('XL'), 'off');
    expect(model([]).nativeEffortName('low'), isNull);
    expect(
      [double.infinity, 50, 1500, 1250000, 2000000].map(formatTokenCount),
      ['0', '50', '2K', '1.3M', '2M'],
    );
  });
}
