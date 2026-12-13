import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'release_notes_builder.dart';
import 'version.dart';

/// Place above the application navigation bar to announce a pending update.
class UpdateBanner extends StatefulWidget {
  const UpdateBanner({
    super.key,
    required this.provider,
    this.summary,
    this.summaryLoader,
  });

  final VersionProvider provider;
  final UpdateSummary? summary;

  /// Optional asynchronous loader invoked once when an update becomes visible
  /// and [summary] is `null`. The banner renders immediately without waiting.
  final Future<UpdateSummary?> Function()? summaryLoader;

  @override
  State<UpdateBanner> createState() => _UpdateBannerState();
}

class _UpdateBannerState extends State<UpdateBanner> {
  bool busy = false;
  bool _wasVisible = false;
  bool _loadingSummary = false;
  UpdateSummary? _loadedSummary;

  @override
  void initState() {
    super.initState();
    widget.provider.addListener(_onProviderChanged);
    _syncVisibility();
  }

  @override
  void didUpdateWidget(UpdateBanner oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.provider != widget.provider) {
      oldWidget.provider.removeListener(_onProviderChanged);
      widget.provider.addListener(_onProviderChanged);
      busy = false;
      _loadedSummary = null;
      _loadingSummary = false;
      _syncVisibility();
    }
  }

  @override
  void dispose() {
    widget.provider.removeListener(_onProviderChanged);
    super.dispose();
  }

  void _onProviderChanged() {
    _syncVisibility();
  }

  void _syncVisibility() {
    final visible =
        widget.provider.waiting || widget.provider.available != null;
    if (!visible && _wasVisible) {
      busy = false;
      _loadedSummary = null;
      _loadingSummary = false;
    } else if (visible &&
        widget.summary == null &&
        _loadedSummary == null &&
        !_loadingSummary &&
        widget.summaryLoader != null) {
      _loadingSummary = true;
      widget.summaryLoader!().then(
        (loaded) {
          if (!mounted) return;
          setState(() {
            _loadingSummary = false;
            _loadedSummary = loaded;
          });
        },
        onError: (_) {
          if (!mounted) return;
          setState(() {
            _loadingSummary = false;
          });
        },
      );
    }
    _wasVisible = visible;
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([widget.provider, translations]),
    builder: (context, _) {
      if (!widget.provider.waiting && widget.provider.available == null) {
        return const SizedBox.shrink();
      }
      final theme = MoleculeTheme.of(context);
      final summary = widget.summary ?? _loadedSummary;
      return Semantics(
        liveRegion: true,
        container: true,
        child: Material(
          color: Theme.of(context).colorScheme.surface,
          child: SafeArea(
            top: false,
            child: Padding(
              padding: EdgeInsets.all(theme.gap),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    spacing: theme.gap,
                    children: [
                      Expanded(
                        child: Text(
                          busy
                              ? t('pwa.updating', defaultValue: 'Updating…')
                              : t(
                                  'pwa.updateAvailable',
                                  defaultValue: 'Update available',
                                ),
                        ),
                      ),
                      FilledButton(
                        onPressed: busy
                            ? null
                            : () {
                                setState(() => busy = true);
                                widget.provider.applyUpdate();
                              },
                        child: Text(t('pwa.update', defaultValue: 'Update')),
                      ),
                    ],
                  ),
                  if (summary != null)
                    LayoutBuilder(
                      builder: (context, bounds) {
                        final painter = TextPainter(
                          text: TextSpan(
                            text: summary.text,
                            style: DefaultTextStyle.of(context).style,
                          ),
                          maxLines: 1,
                          textDirection: Directionality.of(context),
                          textScaler: MediaQuery.textScalerOf(context),
                        )..layout(maxWidth: bounds.maxWidth);
                        final compact = painter.didExceedMaxLines;
                        painter.dispose();
                        final label = Text(
                          compact ? summary.compact : summary.text,
                          semanticsLabel: summary.text,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        );
                        return compact
                            ? Tooltip(message: summary.text, child: label)
                            : label;
                      },
                    ),
                ],
              ),
            ),
          ),
        ),
      );
    },
  );
}
