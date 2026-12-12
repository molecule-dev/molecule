import 'dart:ui';

import 'package:molecule_http/molecule_http.dart';

import 'model_colors.dart';

class AppModelDefinition {
  AppModelDefinition(Map<String, dynamic> source)
    : data = Map.unmodifiable(source);
  final Map<String, dynamic> data;
  String get id => data['id'];
  String get provider => data['provider'];
  String get label => data['label'];
  int get contextWindow => data['contextWindow'];
  int get maxOutputTokens => data['maxOutputTokens'];
  Color get brandColor =>
      Color(modelColors[provider] ?? modelColors['custom']!);
  bool get selectable =>
      data['disabled'] != true &&
      (data['supersededBy'] as String? ?? '').isEmpty;
  bool get freeTier => data['freeTier'] == true;
  bool deprecated([DateTime? at]) {
    final today = (at ?? DateTime.now()).toUtc().toIso8601String().substring(
      0,
      10,
    );
    final date = data['deprecatedAt'];
    return date is String && date.compareTo(today) <= 0;
  }

  List<String> get effortOptions =>
      List<String>.unmodifiable(data['supportedEffortLevels'] ?? []);
  String? get defaultEffort {
    final levels = effortOptions;
    if (levels.isEmpty) return null;
    return data['defaultEffortLevel'] ?? levels[(levels.length - 1) ~/ 2];
  }

  String? nativeEffortName(String? value) {
    final levels = effortOptions;
    if (levels.isEmpty || value == null || value.isEmpty) return defaultEffort;
    if (levels.contains(value)) return value;
    if (levels.contains('off')) return defaultEffort;
    final legacy = const ['S', 'M', 'L', 'XL'].indexOf(value);
    if (legacy >= 0) return levels[(legacy * (levels.length - 1) / 3).round()];
    const ranks = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    final rank = ranks.indexOf(value);
    if (rank < 0) return defaultEffort;
    int best = ranks.length;
    String? nearest;
    for (final level in levels) {
      final i = ranks.indexOf(level);
      if (i >= 0 && (i - rank).abs() < best) {
        nearest = level;
        best = (i - rank).abs();
      }
    }
    return nearest ?? defaultEffort;
  }
}

class AIModelCatalog {
  const AIModelCatalog(this.models, {this.defaults});
  final List<AppModelDefinition> models;
  final Map<String, String>? defaults;
  AppModelDefinition? get freeTier =>
      models.where((m) => m.freeTier && m.selectable).firstOrNull;
  ({List<AppModelDefinition> current, List<AppModelDefinition> deprecated})
  partition([DateTime? at]) {
    final current = <AppModelDefinition>[], deprecated = <AppModelDefinition>[];
    for (final m in models.where((m) => m.selectable)) {
      (m.deprecated(at) ? deprecated : current).add(m);
    }
    return (current: current, deprecated: deprecated);
  }
}

Future<AIModelCatalog> loadAIModelCatalog(
  HttpProvider http, {
  String path = 'ai/models',
  String? projectId,
}) => http
    .decode(
      RequestConfig(
        HttpMethod.get,
        path,
        params: {
          if (projectId != null && projectId.isNotEmpty) 'projectId': projectId,
        },
      ),
      (data) {
        final body = data as Map;
        return AIModelCatalog([
          for (final row in body['models'] as List) AppModelDefinition(row),
        ], defaults: (body['defaults'] as Map?)?.cast<String, String>());
      },
    )
    .then((r) => r.data);

String formatTokenCount(num n) {
  if (!n.isFinite) return '0';
  if (n >= 1000000)
    return '${(n / 1000000).toStringAsFixed(1).replaceFirst(RegExp(r'\.0$'), '')}M';
  if (n >= 1000) return '${(n / 1000).round()}K';
  return n.toString().replaceFirst(RegExp(r'\.0$'), '');
}
