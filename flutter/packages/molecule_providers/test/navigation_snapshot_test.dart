import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  Map<String, dynamic> stack(List<String> keys, {int? index}) => {
    'index': ?index,
    'routes': [
      for (final k in keys) {'key': k},
    ],
  };
  NavigationSnapshot snapshot(List<String> keys) =>
      NavigationSnapshot.fromState(stack(keys), focusedKey: keys.last);
  test('Navigation snapshots distinguish pushes, replacements and returns to a retained key', () {
    final initial = snapshot(['root', 'a']);
    expect(classifyRouteChange(null, initial), NavigationAction.push);
    expect(classifyRouteChange(initial, initial), NavigationAction.push);
    expect(
      classifyRouteChange(initial, snapshot(['root', 'a', 'b'])),
      NavigationAction.push,
    );
    expect(
      classifyRouteChange(initial, snapshot(['root', 'b'])),
      NavigationAction.replace,
    );
    expect(
      classifyRouteChange(initial, snapshot(['root'])),
      NavigationAction.pop,
    );
    expect(
      classifyRouteChange(initial, snapshot(['other', 'b'])),
      NavigationAction.push,
    );
    expect(
      classifyRouteChange(
        initial,
        NavigationSnapshot.fromState(stack(['root', 'b']), focusedKey: null),
      ),
      NavigationAction.push,
    );
  });
  test('Navigation snapshots retain inactive tab keys and classify nested stack changes', () {
    NavigationSnapshot tabs(int index, String detail) =>
        NavigationSnapshot.fromState({
          'index': index,
          'routes': [
            {
              'key': 'a',
              'state': stack(['one', detail]),
            },
            {
              'key': 'b',
              'state': stack(['two']),
            },
          ],
        }, focusedKey: index == 0 ? detail : 'two');
    final first = tabs(0, 'detail');
    expect(first.stacks.last.focusedIndex, 1);
    expect(classifyRouteChange(first, tabs(1, 'detail')), NavigationAction.pop);
    expect(
      classifyRouteChange(first, tabs(0, 'edited')),
      NavigationAction.replace,
    );
    expect(
      classifyRouteChange(
        first,
        NavigationSnapshot.fromState(
          stack(['a', 'b'], index: 0),
          focusedKey: 'a',
        ),
      ),
      NavigationAction.push,
    );
    expect(() => first.routeKeys.clear(), throwsUnsupportedError);
  });
}
