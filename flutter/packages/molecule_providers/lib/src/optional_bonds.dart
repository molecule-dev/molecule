import 'package:molecule_core/molecule_core.dart';

import 'realtime.dart';
import 'search.dart';
import 'shortcuts.dart';

/// Descriptor registered when an optional bond is installed via its default setup
/// entrypoint without supplying a custom platform renderer instance.
class DefaultOptionalBondDescriptor {
  const DefaultOptionalBondDescriptor({
    required this.category,
    required this.packageName,
  });
  final String category;
  final String packageName;
}

const optionalChartsBond = Bond<Object>('charts');
const optionalCodeEditorBond = Bond<Object>('code-editor');
const optionalCommandPaletteBond = Bond<Object>('command-palette');
const optionalDragDropBond = Bond<Object>('drag-drop');
const optionalMapsBond = Bond<Object>('maps');
const optionalVideoBond = Bond<Object>('video');
const optionalVirtualScrollBond = Bond<Object>('virtual-scroll');

/// Wires `@molecule/app-charts-chartjs` (or [provider] override) to the charts bond.
void setupAppChartsChartjs([Object? provider]) {
  bond(
    optionalChartsBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'charts',
          packageName: '@molecule/app-charts-chartjs',
        ),
  );
}

/// Wires `@molecule/app-client-search-minisearch` (or native [MemorySearch]) to `clientSearchBond`.
void setupAppClientSearchMinisearch([ClientSearchProvider? provider]) {
  bond(clientSearchBond, provider ?? const MemorySearch());
}

/// Wires `@molecule/app-code-editor-monaco` (or [provider] override) to the code-editor bond.
void setupAppCodeEditorMonaco([Object? provider]) {
  bond(
    optionalCodeEditorBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'code-editor',
          packageName: '@molecule/app-code-editor-monaco',
        ),
  );
}

/// Wires `@molecule/app-command-palette-cmdk` (or [provider] override) to the command-palette bond.
void setupAppCommandPaletteCmdk([Object? provider]) {
  bond(
    optionalCommandPaletteBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'command-palette',
          packageName: '@molecule/app-command-palette-cmdk',
        ),
  );
}

/// Wires `@molecule/app-drag-drop-dndkit` (or [provider] override) to the drag-drop bond.
void setupAppDragDropDndkit([Object? provider]) {
  bond(
    optionalDragDropBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'drag-drop',
          packageName: '@molecule/app-drag-drop-dndkit',
        ),
  );
}

/// Wires `@molecule/app-keyboard-shortcuts-hotkeys` (`HardwareShortcuts`) to `shortcutsBond`.
void setupAppKeyboardShortcutsHotkeys([KeyboardShortcutsProvider? provider]) {
  bond(shortcutsBond, provider ?? HardwareShortcuts());
}

/// Wires `@molecule/app-maps-leaflet` (or [provider] override) to the maps bond.
void setupAppMapsLeaflet([Object? provider]) {
  bond(
    optionalMapsBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'maps',
          packageName: '@molecule/app-maps-leaflet',
        ),
  );
}

/// Wires `@molecule/app-realtime-socketio` (`SocketIoProvider`) to `realtimeBond`.
Future<void> setupAppRealtimeSocketio([RealtimeProvider? provider]) async {
  bond(realtimeBond, provider ?? const SocketIoProvider());
}

/// Wires `@molecule/app-video-hls` (or [provider] override) to the video bond.
void setupAppVideoHls([Object? provider]) {
  bond(
    optionalVideoBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'video',
          packageName: '@molecule/app-video-hls',
        ),
  );
}

/// Wires `@molecule/app-virtual-scroll-tanstack` (or [provider] override) to the virtual-scroll bond.
void setupAppVirtualScrollTanstack([Object? provider]) {
  bond(
    optionalVirtualScrollBond,
    provider ??
        const DefaultOptionalBondDescriptor(
          category: 'virtual-scroll',
          packageName: '@molecule/app-virtual-scroll-tanstack',
        ),
  );
}
