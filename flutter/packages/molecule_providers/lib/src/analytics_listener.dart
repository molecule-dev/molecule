import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:go_router/go_router.dart';
import 'package:molecule_core/molecule_core.dart';

import 'telemetry.dart';

/// Place inside a GoRouter route or pass a route source explicitly.
/// Query changes are significant, but credentials never reach the provider.
class AnalyticsRouteListener extends StatefulWidget {
  const AnalyticsRouteListener({
    super.key,
    this.source,
    this.origin,
    this.onError,
  });
  final RouteInformationProvider? source;
  final Uri? origin;
  final void Function(Object, StackTrace)? onError;
  @override
  State<AnalyticsRouteListener> createState() => _AnalyticsRouteListenerState();
}

class _AnalyticsRouteListenerState extends State<AnalyticsRouteListener> {
  RouteInformationProvider? _source;
  (String, String)? _last;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _bind();
  }

  @override
  void didUpdateWidget(AnalyticsRouteListener oldWidget) {
    super.didUpdateWidget(oldWidget);
    _bind();
  }

  void _bind() {
    final next = widget.source ?? GoRouter.of(context).routeInformationProvider;
    if (identical(_source, next)) return;
    _source?.removeListener(_changed);
    _source = next..addListener(_changed);
    _changed();
  }

  void _changed() {
    final uri = _source!.value.uri;
    final key = (uri.path, uri.query);
    if (_last == key) return;
    _last = key;
    final provider = get(analyticsBond);
    if (provider == null) return;
    final origin = widget.origin ?? Uri.base;
    final path = uri.path;
    final url = origin.hasAuthority
        ? origin.replace(userInfo: '', path: path, query: '', fragment: '')
        : null;
    final report = widget.onError;
    unawaited(
      Future.sync(() => provider.page(path, name: path, url: url)).catchError((
        Object error,
        StackTrace stack,
      ) {
        if (report != null) {
          report(error, stack);
        } else {
          debugPrint('Analytics page dispatch failed (${error.runtimeType})');
        }
      }),
    );
  }

  @override
  void dispose() {
    _source?.removeListener(_changed);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => const SizedBox.shrink();
}
