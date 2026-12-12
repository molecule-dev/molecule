import 'dart:convert';

import "package:flutter/foundation.dart";

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

import 'binding_cases.dart';

void main() {
  for (final spec
      in (jsonDecode(bindingCases)["chat"] as List).cast<AiJson>()) {
    test('${spec["hook"]} — ${spec["name"]}', () {
      final args = (spec['args'] as List)
          .cast<List>()
          .map(
            (group) =>
                group.cast<AiJson>().map(ChatMessage.fromBinding).toList(),
          )
          .toList();
      final merge = switch (spec['hook']) {
        'convergeHistory' => convergeHistory,
        'localOnlyMessages' => localOnlyMessages,
        _ => throw UnsupportedError(spec['hook']),
      };
      final result = merge(args.first, args.last);
      expect(result.map((m) => m.toBinding()).toList(), spec['expected']);
    });
  }
  for (final provider in const <String, StateProvider>{
    'ValueNotifier': ValueNotifierStateProvider(),
    'Riverpod': RiverpodStateProvider(),
  }.entries) {
    for (final spec
        in (jsonDecode(bindingCases)['stores'] as List).cast<AiJson>()) {
      test('useStore ${provider.key} — ${spec["name"]}', () {
        final stores = <String, Store<AiJson>>{};
        final initial = spec['context']['areas']['core']['stores'] as AiJson;
        for (final entry in initial.entries) {
          final store = provider.value.createStore<AiJson>(
            entry.value['initialState'],
          );
          stores['core.${entry.key}'] = store;
          addTearDown(store.dispose);
        }
        final args = spec['args'] as List;
        final options = args.length == 1
            ? <String, dynamic>{}
            : args[1] as AiJson;
        final selector = options['selector']?[r'$ref'];
        var reads = 0;
        Object select(AiJson value) {
          reads++;
          return switch (selector) {
            'core.selectCount' => value['count'] as int,
            'core.selectSlice' => {'n': value['count']},
            null => value,
            _ => throw UnsupportedError(selector),
          };
        }

        final binding = StoreSelection<AiJson, Object>(
          stores[args.first[r'$ref']]!,
          select,
          equals: options['equalityFn'] == null
              ? null
              : (a, b) => mapEquals(a as Map, b as Map),
        );
        var mounted = true;
        addTearDown(() {
          if (mounted) binding.dispose();
        });
        Object? snapshot() {
          if (!mounted) return null;
          final value = binding.value;
          // The framework's object shape includes missing fields as null.
          if (selector == null)
            return {'count': (value as Map)['count'], 'name': value['name']};
          return value;
        }

        final snapshots = [snapshot()];
        for (final step in spec['steps'] ?? []) {
          final before = reads;
          final last = binding.value;
          switch (step['type']) {
            case 'args':
              binding.bind(stores[step['args'][0][r'$ref']]!);
            case 'control':
              final key = (step['name'] as String).replaceFirst(
                RegExp(r'\.set$'),
                '',
              );
              stores[key]!.update(
                (old) => {...old, ...step['args'][0] as AiJson},
              );
            case 'unmount':
              binding.dispose();
              mounted = false;
            default:
              throw UnsupportedError(step['type']);
          }
          if (!mounted) expect(reads, before);
          if (selector == 'core.selectSlice' &&
              mapEquals(last as Map, binding.value as Map))
            expect(binding.value, same(last));
          snapshots.add(snapshot());
        }
        expect(snapshots, spec['expected']);
      });
    }
  }
}
