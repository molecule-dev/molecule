import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';

import 'telemetry.dart';

enum AuthAction { login, register, logout, error, refresh }

typedef AnalyticsIdentity = ({String userId, Properties traits});
typedef AuthActivity = ({
  AuthAction action,
  AnalyticsIdentity? identity,
  String? error,
});
typedef HttpFailure = ({int status, String method, Uri uri, String message});
typedef AppTransition = ({String previous, String current});
typedef PushActivity = ({
  String id,
  String title,
  bool foreground,
  bool tapped,
  String? actionId,
});

/// Projects the auth provider's user changes without exposing access tokens or
/// account fields. Applications can opt in to additional traits via [identify].
Stream<AuthActivity> authChanges(
  AuthProvider auth, {
  AnalyticsIdentity? Function(User user)? identify,
}) {
  String? previous = auth.user?.id;
  late StreamController<AuthActivity> stream;
  void publish() {
    final user = auth.user;
    if (previous == user?.id) return;
    previous = user?.id;
    final identity = user == null
        ? null
        : identify == null
        ? (userId: user.id, traits: const <String, Object?>{})
        : identify(user);
    stream.add((
      action: user == null ? AuthAction.logout : AuthAction.login,
      identity: identity,
      error: null,
    ));
  }

  stream = StreamController(
    onListen: () => auth.addListener(publish),
    onCancel: () => auth.removeListener(publish),
  );
  return stream.stream;
}

/// Event listeners resolve the provider at dispatch time, so early setup,
/// late bonding and runtime replacement all use the current destination.
class AutoTracking {
  AutoTracking({
    Stream<AuthActivity>? auth,
    Stream<Uri>? routes,
    Stream<HttpFailure>? httpErrors,
    Stream<AppTransition>? lifecycle,
    Stream<Uri>? deepLinks,
    Stream<PushActivity>? push,
    this.onError,
  }) {
    _listen(auth, (provider, event) async {
      switch (event.action) {
        case AuthAction.login:
        case AuthAction.register:
          final identity = event.identity;
          if (identity != null) {
            await _try(
              () => provider.identify(identity.userId, traits: identity.traits),
            );
          }
          await provider.track(
            'auth.${event.action.name}',
            properties: {if (identity != null) 'userId': identity.userId},
          );
        case AuthAction.logout:
          try {
            await provider.track('auth.logout');
          } finally {
            await provider.reset();
          }
        case AuthAction.error:
          await provider.track(
            'auth.error',
            properties: {'error': event.error},
          );
        case AuthAction.refresh:
          break;
      }
    });
    _listen(routes, (provider, uri) => provider.page(uri.path));
    _listen(
      httpErrors,
      (provider, event) => provider.track(
        'http.error',
        properties: {
          'status': event.status,
          'method': event.method,
          'url': event.uri.path,
          'message': event.message,
        },
      ),
    );
    _listen(lifecycle, (provider, event) async {
      if (event.previous == event.current) return;
      if (event.current == 'active' || event.current == 'background') {
        await provider.track(
          event.current == 'active' ? 'app.foreground' : 'app.background',
          properties: {'previous': event.previous},
        );
      }
    });
    _listen(
      deepLinks,
      (provider, uri) =>
          provider.track('deeplink.open', properties: {'url': uri.path}),
    );
    _listen(
      push,
      (provider, event) => provider.track(
        event.tapped ? 'push.tapped' : 'push.received',
        properties: {
          'id': event.id,
          'title': event.title,
          if (event.tapped)
            'actionId': event.actionId
          else
            'foreground': event.foreground,
        },
      ),
    );
  }
  final void Function(Object error, StackTrace stack)? onError;
  final _subscriptions = <StreamSubscription<Object?>>[];
  Future<void> _tail = Future.value();
  Future<void> _try(Future<void> Function() action) async {
    try {
      await action();
    } catch (error, stack) {
      _report(error, stack);
    }
  }

  void _report(Object error, StackTrace stack) {
    if (onError != null) {
      onError!(error, stack);
      return;
    }
    debugPrint('Analytics dispatch failed (${error.runtimeType})');
  }

  void _listen<T>(
    Stream<T>? stream,
    Future<void> Function(AnalyticsProvider provider, T event) dispatch,
  ) {
    if (stream == null) return;
    _subscriptions.add(
      stream.listen((event) {
        final provider = get(analyticsBond);
        if (provider == null) return;
        _tail = _tail.then((_) => _try(() => dispatch(provider, event)));
      }, onError: _report),
    );
  }

  Future<void> flush() async {
    await _tail;
    await get(analyticsBond)?.flush();
  }

  Future<void> dispose() async {
    await Future.wait(
      _subscriptions.map((subscription) => subscription.cancel()),
    );
    _subscriptions.clear();
    await flush();
  }
}
