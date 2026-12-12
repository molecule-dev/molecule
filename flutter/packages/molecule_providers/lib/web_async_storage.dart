import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'src/async_storage.dart';

/// Accept a direct AsyncStorage object, a module namespace or a wrapped default.
AsyncStorageCall asyncStorageModule(JSObject module) {
  const methods = {
    'getItem',
    'setItem',
    'removeItem',
    'getAllKeys',
    'multiGet',
    'multiSet',
    'multiRemove',
    'clear',
  };
  var candidate = module;
  for (var depth = 0; depth < 3; depth++) {
    if (methods.every((key) => candidate[key].typeofEquals('function'))) {
      return (method, args) async {
        if (!methods.contains(method)) throw ArgumentError.value(method);
        final promise = candidate.callMethodVarArgs<JSPromise<JSAny?>>(
          method.toJS,
          args.map((a) => a.jsify()).toList(),
        );
        return (await promise.toDart).dartify();
      };
    }
    final next = candidate['default'];
    if (next == null || !next.typeofEquals('object')) break;
    candidate = next as JSObject;
  }
  throw ArgumentError('The module does not expose AsyncStorage');
}
