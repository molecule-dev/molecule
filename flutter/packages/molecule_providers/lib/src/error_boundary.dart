import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'telemetry.dart';

/// Replaces a failed route tree after Flutter reports a descendant build error.
/// The framework's FlutterError.onError pipeline remains intact.
class RootErrorBoundary extends StatefulWidget {
  const RootErrorBoundary({super.key, required this.child});
  final Widget child;
  @override
  State<RootErrorBoundary> createState() => _BoundaryState();
}

class _BoundaryState extends State<RootErrorBoundary> {
  static int active = 0;
  static ErrorWidgetBuilder? installed, previous;
  bool failed = false;
  @override
  void initState() {
    super.initState();
    if (active++ != 0) return;
    final original = previous = ErrorWidget.builder;
    // Flutter's builder has no context. Resolve the nearest boundary when
    // the replacement widget mounts, delegating unrelated trees unchanged.
    ErrorWidget.builder = installed = (details) => Builder(
      builder: (context) {
        final owner = context.findAncestorStateOfType<_BoundaryState>();
        if (owner == null) return original(details);
        owner.report(details);
        return const SizedBox.shrink();
      },
    );
  }

  @override
  void dispose() {
    if (--active == 0) {
      if (identical(ErrorWidget.builder, installed))
        ErrorWidget.builder = previous!;
      previous = installed = null;
    }
    super.dispose();
  }

  void report(FlutterErrorDetails details) {
    if (failed) return;
    failed = true;
    final logger = get(loggerBond);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) setState(() {});
      if (logger != null)
        unawaited(
          logger.createLogger('render').error(details.exception, [
            if (details.stack != null) details.stack.toString(),
          ]),
        );
    });
  }

  @override
  Widget build(BuildContext context) =>
      failed ? const RootErrorFallback() : widget.child;
}

class RootErrorFallback extends StatelessWidget {
  const RootErrorFallback({super.key});
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => Semantics(
      liveRegion: true,
      container: true,
      child: Center(
        child: Padding(
          padding: EdgeInsets.all(MoleculeTheme.of(context).largeGap),
          child: Text(
            t('error.unknown', defaultValue: 'An unexpected error occurred.'),
            style: Theme.of(context).textTheme.bodyMedium,
          ),
        ),
      ),
    ),
  );
}
