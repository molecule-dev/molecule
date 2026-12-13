import 'dart:ui' show ImageFilter;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

/// Surface roles receiving frosted-glass backdrop treatment in
/// `@molecule/app-ui-tailwind-glass`.
enum GlassSurfaceRole {
  card,
  modal,
  toast,
  tooltip,
  headerBar,
  drawer,
  dropdownContent,
  tabsList,
  actionSheet,
  dialogOverlay,
}

/// Backdrop blur sigma, saturation factor, and Tailwind class specification for
/// a [GlassSurfaceRole].
class GlassSurfaceSpec {
  const GlassSurfaceSpec({
    required this.role,
    required this.blurSigma,
    required this.saturation,
    required this.tailwindClasses,
  });

  final GlassSurfaceRole role;
  final double blurSigma;
  final double saturation;
  final String tailwindClasses;
}

const Map<GlassSurfaceRole, GlassSurfaceSpec> _glassSpecs = {
  GlassSurfaceRole.card: GlassSurfaceSpec(
    role: GlassSurfaceRole.card,
    blurSigma: 24.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-xl backdrop-saturate-150',
  ),
  GlassSurfaceRole.modal: GlassSurfaceSpec(
    role: GlassSurfaceRole.modal,
    blurSigma: 40.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-2xl backdrop-saturate-150',
  ),
  GlassSurfaceRole.toast: GlassSurfaceSpec(
    role: GlassSurfaceRole.toast,
    blurSigma: 24.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-xl backdrop-saturate-150',
  ),
  GlassSurfaceRole.tooltip: GlassSurfaceSpec(
    role: GlassSurfaceRole.tooltip,
    blurSigma: 16.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-lg backdrop-saturate-150',
  ),
  GlassSurfaceRole.headerBar: GlassSurfaceSpec(
    role: GlassSurfaceRole.headerBar,
    blurSigma: 24.0,
    saturation: 1.8,
    tailwindClasses: 'backdrop-blur-xl backdrop-saturate-[1.8]',
  ),
  GlassSurfaceRole.drawer: GlassSurfaceSpec(
    role: GlassSurfaceRole.drawer,
    blurSigma: 40.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-2xl backdrop-saturate-150',
  ),
  GlassSurfaceRole.dropdownContent: GlassSurfaceSpec(
    role: GlassSurfaceRole.dropdownContent,
    blurSigma: 24.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-xl backdrop-saturate-150',
  ),
  GlassSurfaceRole.tabsList: GlassSurfaceSpec(
    role: GlassSurfaceRole.tabsList,
    blurSigma: 16.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-lg backdrop-saturate-150',
  ),
  GlassSurfaceRole.actionSheet: GlassSurfaceSpec(
    role: GlassSurfaceRole.actionSheet,
    blurSigma: 40.0,
    saturation: 1.5,
    tailwindClasses: 'backdrop-blur-2xl backdrop-saturate-150',
  ),
  GlassSurfaceRole.dialogOverlay: GlassSurfaceSpec(
    role: GlassSurfaceRole.dialogOverlay,
    blurSigma: 12.0,
    saturation: 1.0,
    tailwindClasses: 'backdrop-blur-md',
  ),
};

/// Returns the blur sigma, saturation boost, and Tailwind classes for [role],
/// matching `packages/app/bonds/ui/tailwind-glass/src/classMap.ts`.
GlassSurfaceSpec glassSurfaceSpec(GlassSurfaceRole role) => _glassSpecs[role]!;

/// Builds a W3C CSS `saturate(s)` 4x5 color matrix filter using sRGB luminance
/// coefficients `(0.2126, 0.7152, 0.0722)`.
ColorFilter saturationColorFilter(double saturation) {
  final s = saturation;
  final inv = 1.0 - s;
  const r = 0.2126;
  const g = 0.7152;
  const b = 0.0722;
  return ColorFilter.matrix(<double>[
    r * inv + s,
    g * inv,
    b * inv,
    0,
    0,
    r * inv,
    g * inv + s,
    b * inv,
    0,
    0,
    r * inv,
    g * inv,
    b * inv + s,
    0,
    0,
    0,
    0,
    0,
    1,
    0,
  ]);
}

/// Extends a base [UiStyleMap] with the 10 liquid-glass backdrop overrides.
UiStyleMap extendGlassClassMap(UiStyleMap base) => extendClassMap(
  base,
  tokenOverrides: (b) => {
    'headerBar': b.cn([
      b.token('headerBar'),
      glassSurfaceSpec(GlassSurfaceRole.headerBar).tailwindClasses,
    ]),
    'drawer': b.cn([
      b.token('drawer'),
      glassSurfaceSpec(GlassSurfaceRole.drawer).tailwindClasses,
    ]),
    'dropdownContent': b.cn([
      b.token('dropdownContent'),
      glassSurfaceSpec(GlassSurfaceRole.dropdownContent).tailwindClasses,
    ]),
    'actionSheet': b.cn([
      b.token('actionSheet'),
      glassSurfaceSpec(GlassSurfaceRole.actionSheet).tailwindClasses,
    ]),
    'dialogOverlay': b.cn([
      b.token('dialogOverlay'),
      glassSurfaceSpec(GlassSurfaceRole.dialogOverlay).tailwindClasses,
    ]),
  },
  resolverOverrides: (b) => {
    'card': ([opts]) => b.cn([
      b.resolve('card', opts),
      glassSurfaceSpec(GlassSurfaceRole.card).tailwindClasses,
    ]),
    'modal': ([opts]) => b.cn([
      b.resolve('modal', opts),
      glassSurfaceSpec(GlassSurfaceRole.modal).tailwindClasses,
    ]),
    'toast': ([opts]) => b.cn([
      b.resolve('toast', opts),
      glassSurfaceSpec(GlassSurfaceRole.toast).tailwindClasses,
    ]),
    'tooltip': ([opts]) => b.cn([
      b.resolve('tooltip', opts),
      glassSurfaceSpec(GlassSurfaceRole.tooltip).tailwindClasses,
    ]),
    'tabsList': ([opts]) => b.cn([
      b.resolve('tabsList', opts),
      glassSurfaceSpec(GlassSurfaceRole.tabsList).tailwindClasses,
    ]),
  },
);

/// Applies frosted-glass [BackdropFilter] blur and saturation matching [role]
/// when `MoleculeTheme.of(context).glass` is enabled; passes [child] through
/// unchanged otherwise.
class GlassSurface extends StatelessWidget {
  const GlassSurface({
    super.key,
    required this.role,
    required this.child,
    this.borderRadius,
    this.enabled,
  });

  final GlassSurfaceRole role;
  final Widget child;
  final BorderRadiusGeometry? borderRadius;
  final bool? enabled;

  @override
  Widget build(BuildContext context) {
    final active = enabled ?? MoleculeTheme.of(context).glass;
    if (!active) return child;
    final spec = glassSurfaceSpec(role);
    final blur = ImageFilter.blur(
      sigmaX: spec.blurSigma,
      sigmaY: spec.blurSigma,
    );
    final filter = spec.saturation == 1.0
        ? blur
        : ImageFilter.compose(
            outer: saturationColorFilter(spec.saturation),
            inner: blur,
          );
    final filtered = BackdropFilter(filter: filter, child: child);
    if (borderRadius != null) {
      return ClipRRect(borderRadius: borderRadius!, child: filtered);
    }
    return ClipRect(child: filtered);
  }
}
