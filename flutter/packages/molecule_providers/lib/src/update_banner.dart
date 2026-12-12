import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'version.dart';

/// Place above the application navigation bar to announce a pending update.
class UpdateBanner extends StatefulWidget {
  const UpdateBanner({super.key, required this.provider, this.summary});
  final VersionProvider provider;
  final ({String text, String compact})? summary;
  @override
  State<UpdateBanner> createState() => _UpdateBannerState();
}

class _UpdateBannerState extends State<UpdateBanner> {
  bool busy = false;
  @override
  void didUpdateWidget(UpdateBanner oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.provider != widget.provider) busy = false;
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([widget.provider, translations]),
    builder: (context, _) {
      if (!widget.provider.waiting && widget.provider.available == null)
        return const SizedBox.shrink();
      final theme = MoleculeTheme.of(context);
      final summary = widget.summary;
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
                        return Text(
                          compact ? summary.compact : summary.text,
                          semanticsLabel: summary.text,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        );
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
