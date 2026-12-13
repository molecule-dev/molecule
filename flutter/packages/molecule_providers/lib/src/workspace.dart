import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

import 'storage.dart';

enum PanelPosition { left, center, right, bottom }

class PanelConfig {
  const PanelConfig(
    this.id,
    this.position, {
    this.defaultSize,
    this.minWidth,
    this.minHeight,
    this.resizable = true,
    this.collapsible = true,
    this.visible = true,
  });
  final String id;
  final PanelPosition position;
  final double? defaultSize, minWidth, minHeight;
  final bool resizable, collapsible, visible;
  Map<String, Object?> toJson() => {
    'id': id,
    'position': position.name,
    'defaultSize': ?defaultSize,
    'minWidth': ?minWidth,
    'minHeight': ?minHeight,
    'resizable': resizable,
    'collapsible': collapsible,
    'visible': visible,
  };
  factory PanelConfig.fromJson(Map<String, dynamic> data) => PanelConfig(
    data['id'],
    PanelPosition.values.byName(data['position']),
    defaultSize: (data['defaultSize'] as num?)?.toDouble(),
    minWidth: (data['minWidth'] as num?)?.toDouble(),
    minHeight: (data['minHeight'] as num?)?.toDouble(),
    resizable: data['resizable'] ?? true,
    collapsible: data['collapsible'] ?? true,
    visible: data['visible'] ?? true,
  );
}

double clampPanelSize(
  double size,
  double delta,
  double width, {
  double min = 10,
  double max = 80,
}) => (size + delta / (width > 0 ? width : 1) * 100).clamp(min, max).toDouble();

class WorkspaceLayout {
  WorkspaceLayout(
    List<PanelConfig> panels, {
    Map<PanelPosition, List<double>> sizes = const {},
  }) : panels = List.unmodifiable(panels),
       sizes = Map.unmodifiable({
         for (final e in sizes.entries)
           e.key: List<double>.unmodifiable(e.value),
       }) {
    if (panels.any((p) => p.id.isEmpty) ||
        panels.map((p) => p.id).toSet().length != panels.length)
      throw ArgumentError('Panel IDs must be unique and nonempty');
    if (sizes.values
        .expand((values) => values)
        .any((n) => !n.isFinite || n < 0))
      throw ArgumentError('Invalid panel size');
  }
  final List<PanelConfig> panels;
  final Map<PanelPosition, List<double>> sizes;
  double sizeOf(PanelConfig panel) {
    final index = panels
        .where((p) => p.position == panel.position)
        .toList()
        .indexWhere((p) => p.id == panel.id);
    final group = sizes[panel.position];
    if (group != null && index >= 0 && index < group.length)
      return group[index];
    return panel.defaultSize ??
        (100 / (panels.isEmpty ? 1 : panels.length)).floorToDouble();
  }

  Map<String, Object?> toJson() => {
    'panels': panels.map((p) => p.toJson()).toList(),
    'sizes': {for (final e in sizes.entries) e.key.name: e.value},
  };
  factory WorkspaceLayout.fromJson(
    Map<String, dynamic> data,
  ) => WorkspaceLayout(
    [for (final panel in data['panels'] as List) PanelConfig.fromJson(panel)],
    sizes: {
      for (final e in (data['sizes'] as Map).entries)
        PanelPosition.values.byName(e.key): [
          for (final size in e.value as List) (size as num).toDouble(),
        ],
    },
  );
}

final defaultWorkspaceLayout = WorkspaceLayout(
  const [
    PanelConfig('chat', PanelPosition.left, defaultSize: 25),
    PanelConfig(
      'editor',
      PanelPosition.center,
      defaultSize: 50,
      collapsible: false,
    ),
    PanelConfig('preview', PanelPosition.right, defaultSize: 25),
  ],
  sizes: const {
    PanelPosition.left: [25],
    PanelPosition.center: [50],
    PanelPosition.right: [25],
    PanelPosition.bottom: [],
  },
);
typedef WorkspaceState = ({
  WorkspaceLayout layout,
  String? activePanel,
  Set<String> collapsedPanels,
  bool isFullscreen,
});

abstract interface class WorkspaceProvider implements Listenable {
  WorkspaceState get state;
  void setLayout(WorkspaceLayout layout);
  void togglePanel(String id);
  void resizePanel(String id, double size);
  void setActivePanel(String id);
  void resetLayout();
  VoidCallback subscribe(ValueChanged<WorkspaceState> listener);
}

const workspaceBond = Bond<WorkspaceProvider>('ide');

class DefaultWorkspaceProvider extends ChangeNotifier
    implements WorkspaceProvider {
  DefaultWorkspaceProvider({
    WorkspaceLayout? initial,
    this.storage,
    this.storageKey = 'molecule-workspace-layout',
  }) : _initial = initial ?? defaultWorkspaceLayout,
       _layout = initial ?? defaultWorkspaceLayout;
  final StorageProvider? storage;
  final String storageKey;
  final WorkspaceLayout _initial;
  WorkspaceLayout _layout;
  final _collapsed = <String>{};
  String? _active;
  bool _fullscreen = false;
  int _revision = 0;
  Future<void> _tail = Future.value();
  Object? persistenceError;
  WorkspaceState get state => (
    layout: _layout,
    activePanel: _active,
    collapsedPanels: Set.unmodifiable(_collapsed),
    isFullscreen: _fullscreen,
  );
  Future<void> restore() async {
    final revision = _revision;
    try {
      final raw = await storage?.read(storageKey);
      if (raw == null || revision != _revision) return;
      final data = jsonDecode(raw);
      final layout = WorkspaceLayout.fromJson(data['layout']);
      final collapsed = List<String>.from(data['collapsedPanels'] ?? []);
      _layout = layout;
      _collapsed
        ..clear()
        ..addAll(collapsed.where(_known));
      _changed(save: false);
    } catch (e) {
      persistenceError = e;
    }
  }

  void _changed({bool save = true}) {
    _revision++;
    if (save && storage != null) {
      final raw = jsonEncode({
        'layout': _layout.toJson(),
        'collapsedPanels': _collapsed.toList(),
      });
      _tail = _tail.then((_) => storage!.write(storageKey, raw)).catchError((
        Object error,
      ) {
        persistenceError = error;
      });
    }
    notifyListeners();
  }

  Future<void> flush() => _tail;
  bool _known(String id) => _layout.panels.any((p) => p.id == id);
  void setLayout(WorkspaceLayout layout) {
    _layout = layout;
    _collapsed.removeWhere((id) => !_known(id));
    if (_active != null && !_known(_active!)) {
      _active = null;
      _fullscreen = false;
    }
    _changed();
  }

  void togglePanel(String id) {
    if (!_known(id)) return;
    if (!_collapsed.remove(id)) _collapsed.add(id);
    if (_active == id && _collapsed.contains(id)) {
      _active = null;
      _fullscreen = false;
    }
    _changed();
  }

  void resizePanel(String id, double size) {
    final panel = _layout.panels.where((p) => p.id == id).firstOrNull;
    if (panel == null || !size.isFinite || size < 0) return;
    final group = [
      for (final p in _layout.panels)
        if (p.position == panel.position) p.id == id ? size : _layout.sizeOf(p),
    ];
    setLayout(
      WorkspaceLayout(
        _layout.panels,
        sizes: {..._layout.sizes, panel.position: group},
      ),
    );
  }

  void setActivePanel(String id) {
    if (!_known(id)) return;
    _active = id;
    _changed(save: _collapsed.remove(id));
  }

  void fullscreen(String id) {
    if (!_known(id)) return;
    _fullscreen = !_fullscreen || _active != id;
    setActivePanel(id);
  }

  void resetLayout() {
    _active = null;
    _fullscreen = false;
    _collapsed.clear();
    _layout = _initial;
    _changed();
  }

  VoidCallback subscribe(ValueChanged<WorkspaceState> listener) {
    void emit() => listener(state);
    addListener(emit);
    return () => removeListener(emit);
  }

  @override
  void dispose() {
    _revision++;
    super.dispose();
  }
}
