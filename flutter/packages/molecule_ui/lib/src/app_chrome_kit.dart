import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'feedback.dart';
import 'glass.dart';
import 'summary.dart';
import 'transient.dart';

double _controlGap(ControlSize size) => switch (size) {
  ControlSize.xs => 4,
  ControlSize.sm => 8,
  ControlSize.md => 16,
  ControlSize.lg => 24,
  ControlSize.xl => 32,
};

/// Named max-width presets for [ContainerBox].
enum ContainerWidth { xs, sm, md, lg, xl, xxl, full }

double _containerMaxWidth(ContainerWidth width) => switch (width) {
  ContainerWidth.xs => 480,
  ContainerWidth.sm => 640,
  ContainerWidth.md => 768,
  ContainerWidth.lg => 1024,
  ContainerWidth.xl => 1280,
  ContainerWidth.xxl => 1536,
  ContainerWidth.full => double.infinity,
};

/// Centered max-width layout container mirroring `@molecule/app-ui` `Container`.
class ContainerBox extends StatelessWidget {
  const ContainerBox({
    super.key,
    required this.child,
    this.maxWidth = ContainerWidth.lg,
    this.maxWidthPx,
    this.centered = true,
    this.padding,
  });

  final Widget child;
  final ContainerWidth maxWidth;
  final double? maxWidthPx;
  final bool centered;
  final EdgeInsetsGeometry? padding;

  @override
  Widget build(BuildContext context) {
    final limit = maxWidthPx ?? _containerMaxWidth(maxWidth);
    Widget content = ConstrainedBox(
      constraints: BoxConstraints(maxWidth: limit),
      child: child,
    );
    if (padding != null) {
      content = Padding(padding: padding!, child: content);
    }
    if (centered) {
      content = Align(alignment: Alignment.topCenter, child: content);
    }
    return content;
  }
}

typedef LayoutContainer = ContainerBox;

/// Flexible box layout mirroring `@molecule/app-ui` `Flex`.
class FlexBox extends StatelessWidget {
  const FlexBox({
    super.key,
    required this.children,
    this.direction = Axis.horizontal,
    this.reverse = false,
    this.mainAxisAlignment = MainAxisAlignment.start,
    this.crossAxisAlignment = CrossAxisAlignment.center,
    this.mainAxisSize = MainAxisSize.min,
    this.wrap = false,
    this.gap,
    this.gapSize,
  });

  final List<Widget> children;
  final Axis direction;
  final bool reverse;
  final MainAxisAlignment mainAxisAlignment;
  final CrossAxisAlignment crossAxisAlignment;
  final MainAxisSize mainAxisSize;
  final bool wrap;
  final double? gap;
  final ControlSize? gapSize;

  @override
  Widget build(BuildContext context) {
    final spacing = gap ?? (gapSize != null ? _controlGap(gapSize!) : 0.0);
    final ordered = reverse ? children.reversed.toList() : children;
    if (wrap) {
      return Wrap(
        direction: direction,
        spacing: spacing,
        runSpacing: spacing,
        alignment: switch (mainAxisAlignment) {
          MainAxisAlignment.start => WrapAlignment.start,
          MainAxisAlignment.end => WrapAlignment.end,
          MainAxisAlignment.center => WrapAlignment.center,
          MainAxisAlignment.spaceBetween => WrapAlignment.spaceBetween,
          MainAxisAlignment.spaceAround => WrapAlignment.spaceAround,
          MainAxisAlignment.spaceEvenly => WrapAlignment.spaceEvenly,
        },
        crossAxisAlignment: switch (crossAxisAlignment) {
          CrossAxisAlignment.start => WrapCrossAlignment.start,
          CrossAxisAlignment.end => WrapCrossAlignment.end,
          CrossAxisAlignment.center ||
          CrossAxisAlignment.stretch ||
          CrossAxisAlignment.baseline => WrapCrossAlignment.center,
        },
        children: ordered,
      );
    }
    return Flex(
      direction: direction,
      mainAxisAlignment: mainAxisAlignment,
      crossAxisAlignment: crossAxisAlignment,
      mainAxisSize: mainAxisSize,
      spacing: spacing,
      children: ordered,
    );
  }
}

/// Multi-column CSS-grid-like layout mirroring `@molecule/app-ui` `Grid`.
class GridBox extends StatelessWidget {
  const GridBox({
    super.key,
    required this.children,
    this.columns = 2,
    this.gap,
    this.gapSize,
    this.columnGap,
    this.rowGap,
  }) : assert(columns > 0);

  final List<Widget> children;
  final int columns;
  final double? gap;
  final ControlSize? gapSize;
  final double? columnGap;
  final double? rowGap;

  @override
  Widget build(BuildContext context) {
    final baseGap = gap ?? (gapSize != null ? _controlGap(gapSize!) : 0.0);
    final colSpacing = columnGap ?? baseGap;
    final rowSpacing = rowGap ?? baseGap;
    final rows = <Widget>[];
    for (var i = 0; i < children.length; i += columns) {
      final slice = children.sublist(
        i,
        i + columns > children.length ? children.length : i + columns,
      );
      rows.add(
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: colSpacing,
          children: [
            for (final item in slice) Expanded(child: item),
            for (var pad = slice.length; pad < columns; pad++)
              const Expanded(child: SizedBox.shrink()),
          ],
        ),
      );
    }
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: rowSpacing,
      children: rows,
    );
  }
}

/// Fixed spacing box mirroring `@molecule/app-ui` `Spacer`.
class SpacerBox extends StatelessWidget {
  const SpacerBox({
    super.key,
    this.size = ControlSize.md,
    this.extent,
    this.horizontal = false,
  });

  final ControlSize size;
  final double? extent;
  final bool horizontal;

  @override
  Widget build(BuildContext context) {
    final value = extent ?? _controlGap(size);
    return horizontal ? SizedBox(width: value) : SizedBox(height: value);
  }
}

/// Authenticated page wrapper with optional collapsible sidebar, top bar, and
/// scrollable main content area.
class PageShell extends StatelessWidget {
  const PageShell({
    super.key,
    required this.child,
    this.sidebar,
    this.topbar,
    this.sidebarCollapsed = false,
    this.onSidebarToggle,
    this.sidebarWidth = 240,
    this.collapsedWidth = 64,
  });

  final Widget child;
  final Widget? sidebar;
  final Widget? topbar;
  final bool sidebarCollapsed;
  final VoidCallback? onSidebarToggle;
  final double sidebarWidth;
  final double collapsedWidth;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final colors = Theme.of(context).colorScheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final toggleLabel = sidebarCollapsed
            ? i18n.translate(
                'ui.pageShell.expandSidebar',
                defaultValue: 'Expand sidebar',
              )
            : i18n.translate(
                'ui.pageShell.collapseSidebar',
                defaultValue: 'Collapse sidebar',
              );

        return Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (sidebar != null)
              SizedBox(
                width: sidebarCollapsed ? collapsedWidth : sidebarWidth,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    border: Border(
                      right: BorderSide(color: colors.outlineVariant),
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (onSidebarToggle != null)
                        Align(
                          alignment: AlignmentDirectional.centerEnd,
                          child: IconButton(
                            key: const ValueKey('page-shell-sidebar-toggle'),
                            tooltip: toggleLabel,
                            onPressed: onSidebarToggle,
                            icon: Text(sidebarCollapsed ? '\u25B6' : '\u25C0'),
                          ),
                        ),
                      Expanded(child: sidebar!),
                    ],
                  ),
                ),
              ),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  if (topbar != null)
                    GlassSurface(
                      role: GlassSurfaceRole.headerBar,
                      child: topbar!,
                    ),
                  Expanded(child: child),
                ],
              ),
            ),
          ],
        );
      },
    );
  }
}

void _noopPanelClose() {}

/// Provides the close callback for a drawer or modal panel to descendants.
/// [PanelCloseScope.of] safely returns a no-op when called outside any drawer.
class PanelCloseScope extends InheritedWidget {
  const PanelCloseScope({super.key, required this.close, required super.child});

  final VoidCallback close;

  static VoidCallback? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<PanelCloseScope>()?.close;

  static VoidCallback of(BuildContext context) =>
      maybeOf(context) ?? _noopPanelClose;

  @override
  bool updateShouldNotify(PanelCloseScope oldWidget) =>
      oldWidget.close != close;
}

/// Default responsive breakpoint (`768px`) matching `@molecule/app-ui-react`.
const double defaultDesktopBreakpoint = 768;

/// Returns `true` when [width] meets or exceeds the desktop [breakpoint].
bool isDesktopWidth(
  double width, {
  double breakpoint = defaultDesktopBreakpoint,
}) => width >= breakpoint;

/// Returns `true` when the ambient viewport meets or exceeds [breakpoint].
bool isDesktop(
  BuildContext context, {
  double breakpoint = defaultDesktopBreakpoint,
}) => isDesktopWidth(MediaQuery.sizeOf(context).width, breakpoint: breakpoint);

/// Preset widths for [ResponsiveAppShell] sidebar and drawer.
enum ShellSidebarWidth {
  sm(208),
  md(240),
  lg(256);

  const ShellSidebarWidth(this.pixels);
  final double pixels;
}

class _ResponsiveShellScope extends InheritedWidget {
  const _ResponsiveShellScope({
    required this.desktop,
    required this.sidebarWidth,
    required this.drawerOpen,
    required this.hasDrawer,
    required this.openDrawer,
    required this.closeDrawer,
    required super.child,
  });

  final bool desktop;
  final double sidebarWidth;
  final bool drawerOpen;
  final bool hasDrawer;
  final VoidCallback openDrawer;
  final VoidCallback closeDrawer;

  static _ResponsiveShellScope of(BuildContext context, String caller) {
    final scope = context
        .dependOnInheritedWidgetOfExactType<_ResponsiveShellScope>();
    if (scope == null) {
      throw StateError('$caller must be rendered inside ResponsiveAppShell');
    }
    return scope;
  }

  @override
  bool updateShouldNotify(_ResponsiveShellScope oldWidget) =>
      oldWidget.desktop != desktop ||
      oldWidget.sidebarWidth != sidebarWidth ||
      oldWidget.drawerOpen != drawerOpen ||
      oldWidget.hasDrawer != hasDrawer;
}

/// Top bar slot for [ResponsiveAppShell]. Renders the mobile drawer trigger
/// only on mobile viewports when a drawer is present.
class ResponsiveAppShellTopBar extends StatelessWidget {
  const ResponsiveAppShellTopBar({
    super.key,
    this.brand,
    this.actions,
    this.menuLabel,
  });

  final Widget? brand;
  final Widget? actions;
  final String? menuLabel;

  @override
  Widget build(BuildContext context) {
    final shell = _ResponsiveShellScope.of(context, 'ResponsiveAppShellTopBar');
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => GlassSurface(
        role: GlassSurfaceRole.headerBar,
        child: Material(
          color: colors.surface,
          child: Container(
            padding: EdgeInsets.symmetric(
              horizontal: tokens.gap,
              vertical: tokens.smallGap,
            ),
            decoration: BoxDecoration(
              border: Border(bottom: BorderSide(color: colors.outlineVariant)),
            ),
            child: Row(
              spacing: tokens.smallGap,
              children: [
                if (!shell.desktop && shell.hasDrawer)
                  Semantics(
                    expanded: shell.drawerOpen,
                    child: IconButton(
                      key: const ValueKey('shell-drawer-open'),
                      tooltip:
                          menuLabel ??
                          i18n.translate(
                            'shell.openMenu',
                            defaultValue: 'Open menu',
                          ),
                      onPressed: shell.openDrawer,
                      icon: const Icon(Icons.menu),
                    ),
                  ),
                if (brand != null) Expanded(child: brand!) else const Spacer(),
                if (actions != null) actions!,
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Desktop-only sidebar slot for [ResponsiveAppShell]. Mounts only when the
/// shell width is at least the desktop breakpoint (`>= 768px`).
class ResponsiveAppShellSidebar extends StatelessWidget {
  const ResponsiveAppShellSidebar({
    super.key,
    required this.child,
    this.ariaLabel,
  });

  final Widget child;
  final String? ariaLabel;

  @override
  Widget build(BuildContext context) {
    final shell = _ResponsiveShellScope.of(
      context,
      'ResponsiveAppShellSidebar',
    );
    if (!shell.desktop) return const SizedBox.shrink();
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final colors = Theme.of(context).colorScheme;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => SizedBox(
        width: shell.sidebarWidth,
        child: Semantics(
          container: true,
          explicitChildNodes: true,
          label:
              ariaLabel ??
              i18n.translate('shell.navigation', defaultValue: 'Navigation'),
          child: DecoratedBox(
            decoration: BoxDecoration(
              border: Border(right: BorderSide(color: colors.outlineVariant)),
            ),
            child: child,
          ),
        ),
      ),
    );
  }
}

/// Mobile-only navigation drawer slot for [ResponsiveAppShell]. Mounts only on
/// mobile viewports while open, supports Escape and backdrop dismissal, and
/// wraps its body in [PanelCloseScope].
class ResponsiveAppShellDrawer extends StatelessWidget {
  const ResponsiveAppShellDrawer({
    super.key,
    required this.child,
    this.ariaLabel,
    this.closeLabel,
  });

  final Widget child;
  final String? ariaLabel;
  final String? closeLabel;

  @override
  Widget build(BuildContext context) {
    final shell = _ResponsiveShellScope.of(context, 'ResponsiveAppShellDrawer');
    if (shell.desktop || !shell.drawerOpen) return const SizedBox.shrink();
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final colors = Theme.of(context).colorScheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => FocusScope(
        autofocus: true,
        onKeyEvent: (node, event) {
          if (event is KeyDownEvent &&
              event.logicalKey == LogicalKeyboardKey.escape) {
            shell.closeDrawer();
            return KeyEventResult.handled;
          }
          return KeyEventResult.ignored;
        },
        child: Stack(
          children: [
            Positioned.fill(
              child: GestureDetector(
                key: const ValueKey('shell-drawer-backdrop'),
                behavior: HitTestBehavior.opaque,
                onTap: shell.closeDrawer,
                child: ColoredBox(color: colors.scrim.withValues(alpha: 0.45)),
              ),
            ),
            Align(
              alignment: AlignmentDirectional.centerStart,
              child: SizedBox(
                width: shell.sidebarWidth,
                child: Semantics(
                  scopesRoute: true,
                  namesRoute: true,
                  explicitChildNodes: true,
                  label:
                      ariaLabel ??
                      i18n.translate(
                        'shell.navigation',
                        defaultValue: 'Navigation',
                      ),
                  child: GlassSurface(
                    role: GlassSurfaceRole.drawer,
                    child: Material(
                      elevation: 6,
                      color: colors.surface,
                      child: SafeArea(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          children: [
                            Align(
                              alignment: AlignmentDirectional.centerEnd,
                              child: IconButton(
                                key: const ValueKey('shell-drawer-close'),
                                tooltip:
                                    closeLabel ??
                                    i18n.translate(
                                      'shell.closeMenu',
                                      defaultValue: 'Close menu',
                                    ),
                                onPressed: shell.closeDrawer,
                                icon: const Icon(Icons.close),
                              ),
                            ),
                            Expanded(
                              child: PanelCloseScope(
                                close: shell.closeDrawer,
                                child: SingleChildScrollView(
                                  padding: EdgeInsets.all(tokens.smallGap),
                                  child: child,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// Main content landmark slot for [ResponsiveAppShell].
class ResponsiveAppShellContent extends StatelessWidget {
  const ResponsiveAppShellContent({super.key, required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    _ResponsiveShellScope.of(context, 'ResponsiveAppShellContent');
    return Semantics(container: true, explicitChildNodes: true, child: child);
  }
}

/// Responsive authenticated app shell mounting a desktop sidebar at `>= 768px`
/// or a mobile navigation drawer at `< 768px`, never duplicating nav landmarks.
class ResponsiveAppShell extends StatefulWidget {
  const ResponsiveAppShell({
    super.key,
    required this.content,
    this.topBar,
    this.sidebar,
    this.drawer,
    this.sidebarWidth = ShellSidebarWidth.md,
    this.sidebarWidthPx,
    this.breakpoint = defaultDesktopBreakpoint,
    this.routeKey,
  });

  final Widget content;
  final Widget? topBar;
  final Widget? sidebar;
  final Widget? drawer;
  final ShellSidebarWidth sidebarWidth;
  final double? sidebarWidthPx;
  final double breakpoint;
  final Object? routeKey;

  @override
  State<ResponsiveAppShell> createState() => _ResponsiveAppShellState();
}

class _ResponsiveAppShellState extends State<ResponsiveAppShell> {
  bool _drawerOpen = false;
  bool? _wasDesktop;

  @override
  void didUpdateWidget(ResponsiveAppShell oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.routeKey != widget.routeKey && _drawerOpen) {
      _drawerOpen = false;
    }
  }

  void _openDrawer() {
    if (!_drawerOpen) setState(() => _drawerOpen = true);
  }

  void _closeDrawer() {
    if (_drawerOpen) setState(() => _drawerOpen = false);
  }

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final width = constraints.hasBoundedWidth
          ? constraints.maxWidth
          : MediaQuery.sizeOf(context).width;
      final desktop = isDesktopWidth(width, breakpoint: widget.breakpoint);
      if (_wasDesktop == false && desktop && _drawerOpen) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _drawerOpen) setState(() => _drawerOpen = false);
        });
      }
      _wasDesktop = desktop;
      final resolvedSidebarWidth =
          widget.sidebarWidthPx ?? widget.sidebarWidth.pixels;

      return _ResponsiveShellScope(
        desktop: desktop,
        sidebarWidth: resolvedSidebarWidth,
        drawerOpen: _drawerOpen,
        hasDrawer: widget.drawer != null,
        openDrawer: _openDrawer,
        closeDrawer: _closeDrawer,
        child: Stack(
          children: [
            Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (desktop && widget.sidebar != null) widget.sidebar!,
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (widget.topBar != null) widget.topBar!,
                      Expanded(child: widget.content),
                    ],
                  ),
                ),
              ],
            ),
            if (!desktop && widget.drawer != null && _drawerOpen)
              Positioned.fill(child: widget.drawer!),
          ],
        ),
      );
    },
  );
}

/// Account identity shape shared by [SidebarUserCard] and [UserMenuPopover].
class AccountUserIdentity {
  const AccountUserIdentity({this.name, this.email, this.avatarUrl});
  final String? name;
  final String? email;
  final String? avatarUrl;
}

/// Sidebar-resident user account card: avatar + initials + name + secondary
/// line, opening a settings drawer wrapped in [PanelCloseScope].
class SidebarUserCard extends StatefulWidget {
  const SidebarUserCard({
    super.key,
    required this.child,
    this.name,
    this.secondaryLine,
    this.avatarImage,
    this.authUser,
    this.routeKey,
    this.ariaLabelKey = 'sidebarUserCard.open',
    this.ariaLabelDefault = 'Open account menu',
  });

  final Widget child;
  final String? name;
  final String? secondaryLine;
  final ImageProvider? avatarImage;
  final AccountUserIdentity? authUser;
  final Object? routeKey;
  final String ariaLabelKey;
  final String ariaLabelDefault;

  @override
  State<SidebarUserCard> createState() => _SidebarUserCardState();
}

class _SidebarUserCardState extends State<SidebarUserCard> {
  bool _open = false;

  @override
  void didUpdateWidget(SidebarUserCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.routeKey != widget.routeKey && _open) {
      _open = false;
    }
  }

  void _close() {
    if (_open && mounted) setState(() => _open = false);
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final styles = Theme.of(context);

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final guest = i18n.translate(
          'sidebarUserCard.guest',
          defaultValue: 'Guest',
        );
        final displayName =
            widget.name ??
            widget.authUser?.name ??
            widget.authUser?.email ??
            guest;
        final displaySecondary = widget.secondaryLine ?? widget.authUser?.email;
        final triggerLabel = i18n.translate(
          widget.ariaLabelKey,
          defaultValue: widget.ariaLabelDefault,
        );
        final drawerLabel = i18n.translate(
          'sidebarUserCard.drawer',
          defaultValue: 'Account',
        );

        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Semantics(
              button: true,
              label: triggerLabel,
              child: InkWell(
                key: const ValueKey('sidebar-user-card'),
                onTap: () => setState(() => _open = true),
                child: Padding(
                  padding: EdgeInsets.all(tokens.smallGap),
                  child: Row(
                    spacing: tokens.smallGap,
                    children: [
                      Avatar(
                        name: displayName,
                        image: widget.avatarImage,
                        size: ControlSize.md,
                      ),
                      Expanded(
                        child: Column(
                          mainAxisSize: MainAxisSize.min,
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              displayName,
                              overflow: TextOverflow.ellipsis,
                              style: styles.textTheme.bodyMedium?.copyWith(
                                fontWeight: FontWeight.w600,
                              ),
                            ),
                            if (displaySecondary != null &&
                                displaySecondary.isNotEmpty)
                              Text(
                                displaySecondary,
                                overflow: TextOverflow.ellipsis,
                                style: styles.textTheme.bodySmall?.copyWith(
                                  color: styles.colorScheme.onSurfaceVariant,
                                ),
                              ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            Modal(
              open: _open,
              onClose: _close,
              semanticLabel: drawerLabel,
              size: ModalSize.sm,
              child: PanelCloseScope(close: _close, child: widget.child),
            ),
          ],
        );
      },
    );
  }
}

class _UserMenuPopoverScope extends InheritedWidget {
  const _UserMenuPopoverScope({
    required this.open,
    required this.setOpen,
    required this.displayName,
    required this.email,
    required this.onSignOut,
    required super.child,
  });

  final bool open;
  final ValueChanged<bool> setOpen;
  final String displayName;
  final String? email;
  final FutureOr<void> Function()? onSignOut;

  static _UserMenuPopoverScope of(BuildContext context, String caller) {
    final scope = context
        .dependOnInheritedWidgetOfExactType<_UserMenuPopoverScope>();
    if (scope == null) {
      throw StateError('$caller must be rendered inside UserMenuPopover');
    }
    return scope;
  }

  static _UserMenuPopoverScope? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<_UserMenuPopoverScope>();

  @override
  bool updateShouldNotify(_UserMenuPopoverScope oldWidget) =>
      oldWidget.open != open ||
      oldWidget.displayName != displayName ||
      oldWidget.email != email;
}

/// Inline (non-modal) account popover menu with Escape, outside-tap, and
/// route-change auto-dismiss.
class UserMenuPopover extends StatefulWidget {
  const UserMenuPopover({
    super.key,
    required this.child,
    this.authUser,
    this.guestName,
    this.routeKey,
    this.onSignOut,
  });

  final Widget child;
  final AccountUserIdentity? authUser;
  final String? guestName;
  final Object? routeKey;
  final FutureOr<void> Function()? onSignOut;

  /// Returns a callback that closes the enclosing [UserMenuPopover], or a
  /// safe no-op outside one.
  static VoidCallback closeOf(BuildContext context) {
    final scope = _UserMenuPopoverScope.maybeOf(context);
    if (scope == null) return _noopPanelClose;
    return () => scope.setOpen(false);
  }

  @override
  State<UserMenuPopover> createState() => _UserMenuPopoverState();
}

class _UserMenuPopoverState extends State<UserMenuPopover> {
  bool _open = false;

  @override
  void didUpdateWidget(UserMenuPopover oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.routeKey != widget.routeKey && _open) {
      _open = false;
    }
  }

  void _setOpen(bool next) {
    if (_open != next && mounted) setState(() => _open = next);
  }

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) {
        final resolvedGuest =
            widget.guestName ??
            i18n.translate('userMenuPopover.guest', defaultValue: 'Account');
        final displayName =
            widget.authUser?.name ?? widget.authUser?.email ?? resolvedGuest;
        final email = widget.authUser?.email;

        return TapRegion(
          onTapOutside: (_) {
            if (_open) _setOpen(false);
          },
          child: Focus(
            canRequestFocus: false,
            onKeyEvent: (node, event) {
              if (_open &&
                  event is KeyDownEvent &&
                  event.logicalKey == LogicalKeyboardKey.escape) {
                _setOpen(false);
                return KeyEventResult.handled;
              }
              return KeyEventResult.ignored;
            },
            child: _UserMenuPopoverScope(
              open: _open,
              setOpen: _setOpen,
              displayName: displayName,
              email: email,
              onSignOut: widget.onSignOut,
              child: widget.child,
            ),
          ),
        );
      },
    );
  }
}

/// Trigger button inside [UserMenuPopover].
class UserMenuPopoverTrigger extends StatelessWidget {
  const UserMenuPopoverTrigger({
    super.key,
    this.ariaLabelKey = 'userMenu.open',
    this.ariaLabelDefault = 'Open user menu',
  });

  final String ariaLabelKey;
  final String ariaLabelDefault;

  @override
  Widget build(BuildContext context) {
    final scope = _UserMenuPopoverScope.of(context, 'UserMenuPopoverTrigger');
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final styles = Theme.of(context);

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Semantics(
        button: true,
        expanded: scope.open,
        label: i18n.translate(ariaLabelKey, defaultValue: ariaLabelDefault),
        child: InkWell(
          key: const ValueKey('user-menu'),
          onTap: () => scope.setOpen(!scope.open),
          child: Padding(
            padding: EdgeInsets.all(tokens.smallGap),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              spacing: tokens.smallGap,
              children: [
                Avatar(name: scope.displayName, size: ControlSize.sm),
                Flexible(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        scope.displayName,
                        overflow: TextOverflow.ellipsis,
                        style: styles.textTheme.bodyMedium?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      if (scope.email != null && scope.email!.isNotEmpty)
                        Text(
                          scope.email!,
                          overflow: TextOverflow.ellipsis,
                          style: styles.textTheme.bodySmall?.copyWith(
                            color: styles.colorScheme.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Disclosure panel inside [UserMenuPopover]. Renders nothing while closed.
class UserMenuPopoverPanel extends StatelessWidget {
  const UserMenuPopoverPanel({
    super.key,
    required this.child,
    this.ariaLabelKey = 'userMenu.panelLabel',
    this.ariaLabelDefault = 'Account menu',
  });

  final Widget child;
  final String ariaLabelKey;
  final String ariaLabelDefault;

  @override
  Widget build(BuildContext context) {
    final scope = _UserMenuPopoverScope.of(context, 'UserMenuPopoverPanel');
    if (!scope.open) return const SizedBox.shrink();
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final tokens = MoleculeTheme.of(context);
    final styles = Theme.of(context);
    final radius = BorderRadius.circular(tokens.radius);

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Semantics(
        container: true,
        explicitChildNodes: true,
        label: i18n.translate(ariaLabelKey, defaultValue: ariaLabelDefault),
        child: GlassSurface(
          role: GlassSurfaceRole.dropdownContent,
          borderRadius: radius,
          child: Material(
            key: const ValueKey('user-menu-panel'),
            elevation: 4,
            color: styles.colorScheme.surface,
            borderRadius: radius,
            child: Padding(
              padding: EdgeInsets.all(tokens.gap),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                spacing: tokens.smallGap,
                children: [
                  Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        scope.displayName,
                        style: styles.textTheme.bodyMedium?.copyWith(
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                      if (scope.email != null && scope.email!.isNotEmpty)
                        Text(
                          scope.email!,
                          style: styles.textTheme.bodySmall?.copyWith(
                            color: styles.colorScheme.onSurfaceVariant,
                          ),
                        ),
                    ],
                  ),
                  const Divider(height: 1),
                  child,
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Sign-out action inside [UserMenuPopoverPanel]: closes the popover and
/// invokes `onSignOut` (swallowing logout failures so the UI never crashes).
class UserMenuPopoverSignOut extends StatelessWidget {
  const UserMenuPopoverSignOut({
    super.key,
    this.labelKey = 'userMenu.signOut',
    this.labelDefault = 'Sign out',
    this.onSignOut,
  });

  final String labelKey;
  final String labelDefault;
  final FutureOr<void> Function()? onSignOut;

  Future<void> _handleSignOut(_UserMenuPopoverScope scope) async {
    scope.setOpen(false);
    final handler = onSignOut ?? scope.onSignOut;
    if (handler == null) return;
    try {
      await handler();
    } catch (_) {
      // Logout failure never crashes the popover.
    }
  }

  @override
  Widget build(BuildContext context) {
    final scope = _UserMenuPopoverScope.of(context, 'UserMenuPopoverSignOut');
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final colors = Theme.of(context).colorScheme;

    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => TextButton(
        key: const ValueKey('user-menu-sign-out'),
        style: TextButton.styleFrom(
          foregroundColor: colors.error,
          alignment: AlignmentDirectional.centerStart,
        ),
        onPressed: () {
          unawaited(_handleSignOut(scope));
        },
        child: Text(i18n.translate(labelKey, defaultValue: labelDefault)),
      ),
    );
  }
}
