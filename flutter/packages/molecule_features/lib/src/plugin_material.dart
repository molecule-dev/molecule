// flutter_code_editor and flutter_quill still look up the SDK Material types.
// Keep the compatibility boundary here until both use material_ui.
// ignore: deprecated_member_use
import 'package:flutter/material.dart' as sdk;
import 'package:flutter_quill/flutter_quill.dart'
    show FlutterQuillLocalizations;
import 'package:material_ui/material_ui.dart';

class PluginMaterial extends StatelessWidget {
  const PluginMaterial({super.key, required this.child});
  final Widget child;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Localizations.override(
      context: context,
      delegates: const [
        sdk.DefaultMaterialLocalizations.delegate,
        FlutterQuillLocalizations.delegate,
      ],
      child: sdk.Theme(
        data: sdk.ThemeData(
          colorScheme: sdk.ColorScheme.fromSeed(
            seedColor: theme.colorScheme.primary,
            brightness: theme.brightness,
          ),
        ),
        child: sdk.Material(color: theme.colorScheme.surface, child: child),
      ),
    );
  }
}
