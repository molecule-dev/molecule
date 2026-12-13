import 'package:material_ui/material_ui.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:molecule_providers/web_preview.dart';
import 'package:web/web.dart' as web;

void main() {
  final provider = IframePreviewProvider(defaultDevice: DeviceFrame.mobile);
  provider.setUrl(Uri.base.resolve('/target.html').toString());
  runApp(
    MaterialApp(
      home: Scaffold(
        body: WebPreview(
          provider: provider,
          title: 'Live app',
          interactive: false,
          sizes: const {DeviceFrame.mobile: Size(250, 400)},
        ),
      ),
    ),
  );
  web.window.onMessage.listen((event) {
    provider.refresh();
  });
}
