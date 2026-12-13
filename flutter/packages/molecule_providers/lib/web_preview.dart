import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:web/web.dart' as web;

import 'src/live_preview.dart';

/// Host-supplied frame sizes use logical pixels. In-page routes can be
/// reported with recordNavigation without reloading the document.
class WebPreview extends StatelessWidget {
  const WebPreview({
    super.key,
    required this.provider,
    required this.title,
    required this.sizes,
    this.interactive = true,
  });
  final IframePreviewProvider provider;
  final Map<DeviceFrame, Size> sizes;
  final String title;
  final bool interactive;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: provider,
    builder: (context, _) {
      final state = provider.state;
      if (state.currentUrl.isEmpty) return const SizedBox.shrink();
      final size = sizes[state.device];
      final key = provider.renderKey;
      return Center(
        child: SizedBox(
          width: size?.width,
          height: size?.height,
          child: IgnorePointer(
            ignoring: !interactive,
            child: HtmlElementView.fromTagName(
              key: ValueKey((provider, key, title, interactive)),
              tagName: 'iframe',
              onElementCreated: (element) {
                final frame = element as web.HTMLIFrameElement;
                frame.title = title;
                frame.style.boxSizing = 'border-box';
                frame.setAttribute('sandbox', 'allow-scripts allow-forms');
                frame.setAttribute('referrerpolicy', 'no-referrer');
                if (!interactive) frame.setAttribute('inert', '');
                frame.onLoad.first.then((_) {
                  if (context.mounted && provider.renderKey == key)
                    provider.notifyLoaded();
                });
                frame.onError.first.then((_) {
                  if (context.mounted && provider.renderKey == key)
                    provider.notifyError(
                      t(
                        'livePreview.error.loadFailed',
                        defaultValue: 'Preview failed to load',
                      ),
                    );
                });
                frame.src = withCacheBuster(state.currentUrl);
              },
            ),
          ),
        ),
      );
    },
  );
}
