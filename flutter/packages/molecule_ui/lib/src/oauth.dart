import 'dart:async';
import 'dart:convert';

import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'oauth_tokens.dart';

final _brands = jsonDecode(oauthTokens) as Map<String, dynamic>;

enum OAuthLayout { horizontal, vertical, grid }

String oauthProviderLabel(String id) {
  final brand = _brands[id];
  if (brand != null) return t(brand['key'], defaultValue: brand['default']);
  return t(
    'oauthButtons.provider.fallback',
    values: {
      'provider': id.isEmpty ? '' : id[0].toUpperCase() + id.substring(1),
    },
    defaultValue: '{{provider}}',
  );
}

Color _brandColor(String value) =>
    Color(int.parse('ff${value.substring(1)}', radix: 16));

class OAuthProviderLogo extends StatelessWidget {
  const OAuthProviderLogo(
    this.provider, {
    super.key,
    this.size,
    this.mono = false,
    this.fallback,
    this.semanticLabel,
    this.title,
  });
  final String provider;
  final double? size;
  final bool mono;
  final Widget? fallback;
  final String? semanticLabel, title;
  @override
  Widget build(BuildContext context) {
    final data = _brands[provider];
    if (data == null) return fallback ?? const SizedBox.shrink();
    final label = semanticLabel ?? oauthProviderLabel(provider);
    final side =
        size ??
        IconTheme.of(context).size ??
        MoleculeTheme.of(context).largeGap;
    final picture = SvgPicture.string(
      data[mono ? 'mono' : 'brand'],
      width: side,
      height: side,
      semanticsLabel: label,
      excludeFromSemantics: label.isEmpty,
      theme: SvgTheme(
        currentColor:
            IconTheme.of(context).color ??
            Theme.of(context).colorScheme.onSurface,
      ),
    );
    return title == null ? picture : Tooltip(message: title!, child: picture);
  }
}

class OAuthDivider extends StatelessWidget {
  const OAuthDivider({
    super.key,
    this.labelKey = 'oauth.orContinueWith',
    this.labelDefault = 'or continue with',
  });
  final String labelKey, labelDefault;
  @override
  Widget build(BuildContext context) => Row(
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      const Expanded(child: Divider()),
      Flexible(flex: 3, child: Text(t(labelKey, defaultValue: labelDefault))),
      const Expanded(child: Divider()),
    ],
  );
}

typedef OAuthSelect = FutureOr<void> Function(String);

class OAuthButtons extends StatefulWidget {
  const OAuthButtons(
    this.providers, {
    super.key,
    this.onSelect,
    this.onSuccess,
    this.onError,
    this.layout = OAuthLayout.horizontal,
    this.columns,
    this.iconSize,
    this.mono = false,
    this.brandButtons = false,
    this.showLabels = false,
  });
  final List<String> providers;
  final OAuthSelect? onSelect;
  final ValueChanged<String>? onSuccess;
  final ValueChanged<Object>? onError;
  final OAuthLayout layout;
  final int? columns;
  final double? iconSize;
  final bool mono, brandButtons, showLabels;
  @override
  State<OAuthButtons> createState() => _OAuthButtonsState();
}

class _OAuthButtonsState extends State<OAuthButtons> {
  String? active;
  Future<void> _select(String id) async {
    if (active != null || widget.onSelect == null) return;
    setState(() => active = id);
    try {
      await widget.onSelect!(id);
    } catch (error) {
      if (mounted) widget.onError?.call(error);
      return;
    } finally {
      if (mounted) setState(() => active = null);
    }
    if (mounted) widget.onSuccess?.call(id);
  }

  Widget _button(String id) {
    final data = widget.brandButtons ? _brands[id] : null;
    final name = oauthProviderLabel(id);
    final label = t(
      'oauthButtons.continueWith',
      values: {'provider': name},
      defaultValue: 'Continue with {{provider}}',
    );
    final theme = MoleculeTheme.of(context);
    final side = widget.iconSize ?? theme.largeGap;
    final enabled = widget.onSelect != null && active == null;
    final style = data == null
        ? null
        : OutlinedButton.styleFrom(
            backgroundColor: _brandColor(data['background']),
            foregroundColor: _brandColor(data['color']),
            iconColor: _brandColor(data['color']),
            side: BorderSide(
              color: _brandColor(data['borderColor'] ?? data['background']),
            ),
          );
    final button = OutlinedButton(
      style: style,
      onPressed: enabled ? () => _select(id) : null,
      child: Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: theme.smallGap,
        children: [
          if (active == id)
            SizedBox.square(
              dimension: side,
              child: const CircularProgressIndicator(),
            )
          else
            OAuthProviderLogo(
              id,
              size: side,
              mono: widget.mono,
              semanticLabel: '',
              fallback: const Icon(Icons.login),
            ),
          if (widget.showLabels) Text(name),
        ],
      ),
    );
    return Semantics(
      key: ValueKey(id),
      label: label,
      button: true,
      enabled: enabled,
      excludeSemantics: true,
      onTap: enabled ? () => _select(id) : null,
      child: button,
    );
  }

  @override
  Widget build(BuildContext context) {
    final providers = widget.providers.toSet();
    if (providers.isEmpty) return const SizedBox.shrink();
    final gap = MoleculeTheme.of(context).smallGap;
    final items = providers.map(_button).toList();
    final columns =
        (widget.columns != null && widget.columns! > 0
                ? widget.columns!
                : widget.showLabels
                ? 2
                : 4)
            .clamp(1, items.length);
    final Widget child;
    if (widget.layout == OAuthLayout.vertical) {
      child = Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: gap,
        children: items,
      );
    } else if (widget.layout == OAuthLayout.grid || items.length > 4) {
      child = Column(
        mainAxisSize: MainAxisSize.min,
        spacing: gap,
        children: [
          for (var start = 0; start < items.length; start += columns)
            Row(
              spacing: gap,
              children: [
                for (var i = 0; i < columns; i++)
                  Expanded(
                    child: start + i < items.length
                        ? items[start + i]
                        : const SizedBox.shrink(),
                  ),
              ],
            ),
        ],
      );
    } else {
      child = Wrap(spacing: gap, runSpacing: gap, children: items);
    }
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label: t(
        'oauthButtons.groupLabel',
        defaultValue: 'Continue with another account',
      ),
      child: child,
    );
  }
}

class AuthOAuthButtons extends StatefulWidget {
  const AuthOAuthButtons({
    super.key,
    required this.providers,
    required this.redirect,
    this.onSuccess,
    this.onError,
    this.describeError,
    this.iconSize,
    this.mono = false,
    this.showLabels = false,
    this.divider = const OAuthDivider(),
  });
  final List<String> providers;
  final OAuthSelect redirect;
  final VoidCallback? onSuccess;
  final String Function(Object)? describeError;
  final ValueChanged<String>? onError;
  final double? iconSize;
  final bool mono, showLabels;
  final OAuthDivider divider;
  @override
  State<AuthOAuthButtons> createState() => _AuthOAuthButtonsState();
}

class _AuthOAuthButtonsState extends State<AuthOAuthButtons> {
  String? message;
  @override
  Widget build(BuildContext context) {
    if (widget.providers.isEmpty) return const SizedBox.shrink();
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        widget.divider,
        if (message != null)
          Semantics(
            liveRegion: true,
            child: Text(
              message!,
              style: Theme.of(context).textTheme.bodyMedium
                  ?.copyWith(color: Theme.of(context).colorScheme.error),
            ),
          ),
        OAuthButtons(
          widget.providers,
          onSelect: widget.redirect,
          iconSize: widget.iconSize,
          mono: widget.mono,
          showLabels: widget.showLabels,
          onSuccess: (_) {
            setState(() => message = null);
            widget.onSuccess?.call();
          },
          onError: (error) {
            final text =
                widget.describeError?.call(error) ??
                t(
                  'oauth.error',
                  defaultValue: 'Sign-in failed. Please try again.',
                );
            setState(() => message = text);
            widget.onError?.call(text);
          },
        ),
      ],
    );
  }
}
