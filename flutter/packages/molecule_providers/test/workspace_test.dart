import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('Workspace updates one position-relative size without mutating earlier snapshots', () {
    final original = WorkspaceLayout(const [
      PanelConfig('chat', PanelPosition.left, defaultSize: 20),
      PanelConfig('editor', PanelPosition.center),
      PanelConfig('files', PanelPosition.left, defaultSize: 35),
    ]);
    final p = DefaultWorkspaceProvider(initial: original);
    addTearDown(p.dispose);
    final history = <WorkspaceState>[];
    final detach = p.subscribe(history.add);
    p.setActivePanel('editor');
    p.resizePanel('files', 42);
    expect(p.state.layout.sizes[PanelPosition.left], [20, 42]);
    expect(history.first.layout.sizes, isEmpty);
    expect(history.first.layout.sizeOf(original.panels[1]), 33);
    expect(clampPanelSize(40, 100, 500), 60);
    expect(clampPanelSize(50, -200, 0), 10);
    expect(clampPanelSize(70, 50, 100), 80);
    p.togglePanel('files');
    p.fullscreen('chat');
    expect(p.state.activePanel, 'chat');
    expect(p.state.isFullscreen, isTrue);
    expect(p.state.collapsedPanels, {'files'});
    expect(history.first.collapsedPanels, isEmpty);
    detach();
    final before = history.length;
    p.resetLayout();
    expect(p.state.layout, same(original));
    expect(p.state.activePanel, isNull);
    expect(p.state.collapsedPanels, isEmpty);
    expect(p.state.isFullscreen, isFalse);
    expect(history.length, before);
  });
  test('Workspace restores persisted panels, rejects invalid layouts and retains newer edits during hydration', () async {
    final storage = MemoryStorage();
    final p = DefaultWorkspaceProvider(storage: storage);
    addTearDown(p.dispose);
    p.resizePanel('editor', 45);
    p.togglePanel('preview');
    await p.flush();
    final reopened = DefaultWorkspaceProvider(storage: storage);
    addTearDown(reopened.dispose);
    await reopened.restore();
    expect(reopened.state.layout.sizes[PanelPosition.center], [45]);
    expect(reopened.state.collapsedPanels, {'preview'});
    final pending = reopened.restore();
    reopened.resizePanel('editor', 60);
    await pending;
    expect(reopened.state.layout.sizes[PanelPosition.center], [60]);
    await reopened.flush();
    await storage.write(reopened.storageKey, '{}');
    await reopened.restore();
    expect(reopened.persistenceError, isNotNull);
    expect(reopened.state.layout.sizes[PanelPosition.center], [60]);
    expect(
      () => WorkspaceLayout(const [
        PanelConfig('a', PanelPosition.left),
        PanelConfig('a', PanelPosition.right),
      ]),
      throwsArgumentError,
    );
  });
}
