import 'package:flutter/foundation.dart';

import 'routes.dart';

typedef NavigatorStack = ({List<String?> keys, int focusedIndex});

/// Immutable view of nested navigator state, including inactive tab histories.
/// A stack without an explicit index focuses its last route.
class NavigationSnapshot {
  NavigationSnapshot._(this.focusedKey, this.stacks, this.routeKeys);
  final String? focusedKey;
  final List<NavigatorStack> stacks;
  final Set<String> routeKeys;
  factory NavigationSnapshot.fromState(
    Map<String, dynamic> state, {
    required String? focusedKey,
  }) {
    final stacks = <NavigatorStack>[];
    final keys = <String>{};
    void collect(Map<String, dynamic> node, bool active) {
      final routes = (node['routes'] as List).cast<Map<String, dynamic>>();
      final index = node['index'] as int? ?? routes.length - 1;
      if (active)
        stacks.add((
          keys: List<String?>.unmodifiable(
            routes.map((r) => r['key'] as String?),
          ),
          focusedIndex: index,
        ));
      for (final (i, route) in routes.indexed) {
        if (route['key'] case final String key) keys.add(key);
        if (route['state'] case final Map<String, dynamic> child)
          collect(child, active && i == index);
      }
    }

    collect(state, true);
    return NavigationSnapshot._(
      focusedKey,
      List.unmodifiable(stacks),
      Set.unmodifiable(keys),
    );
  }
}

NavigationAction classifyRouteChange(
  NavigationSnapshot? previous,
  NavigationSnapshot? next,
) {
  if (previous == null ||
      next == null ||
      next.focusedKey == null ||
      previous.focusedKey == next.focusedKey)
    return NavigationAction.push;
  final before = previous.stacks, after = next.stacks;
  int depth = 0;
  while (depth < before.length &&
      depth < after.length &&
      before[depth].focusedIndex == after[depth].focusedIndex &&
      listEquals(before[depth].keys, after[depth].keys)) {
    depth++;
  }
  if (depth == after.length && depth < before.length)
    return NavigationAction.push;
  if (previous.routeKeys.contains(next.focusedKey)) return NavigationAction.pop;
  if (depth < before.length && depth < after.length) {
    final left = before[depth], right = after[depth];
    if (left.keys.length == right.keys.length) {
      final changed = [
        for (final (i, key) in left.keys.indexed)
          if (key != right.keys[i]) i,
      ];
      if (changed.length == 1 && changed.single == left.focusedIndex)
        return NavigationAction.replace;
    }
  }
  return NavigationAction.push;
}
