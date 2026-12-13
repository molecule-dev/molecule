import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import '../framework_bindings.dart';
import '../ide_picker.dart';
import '../live_preview.dart';
import '../search_ui.dart';
import '../workspace.dart';
import 'chat_controllers.dart';
import 'chat_utilities.dart';
import 'panels.dart';

// ---------------------------------------------------------------------------
// ResizeHandle & IdeWorkspaceLayout
// ---------------------------------------------------------------------------

class ResizeHandle extends StatelessWidget {
  const ResizeHandle({
    super.key,
    required this.onDelta,
    this.axis = Axis.horizontal,
    this.semanticsLabel,
  });

  final ValueChanged<double> onDelta;
  final Axis axis;
  final String? semanticsLabel;

  @override
  Widget build(BuildContext context) {
    final color = Theme.of(context).colorScheme.outlineVariant;
    final horizontal = axis == Axis.horizontal;
    return Semantics(
      label:
          semanticsLabel ??
          t('ide.layout.resizeHandle', defaultValue: 'Resize panel'),
      child: MouseRegion(
        cursor: horizontal
            ? SystemMouseCursors.resizeColumn
            : SystemMouseCursors.resizeRow,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onHorizontalDragUpdate: horizontal
              ? (details) => onDelta(details.delta.dx)
              : null,
          onVerticalDragUpdate: horizontal
              ? null
              : (details) => onDelta(details.delta.dy),
          child: SizedBox(
            width: horizontal ? 8 : double.infinity,
            height: horizontal ? double.infinity : 8,
            child: Center(
              child: Container(
                width: horizontal ? 2 : double.infinity,
                height: horizontal ? double.infinity : 2,
                color: color,
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Multi-panel resizable workspace layout driven by [WorkspaceProvider].
class IdeWorkspaceLayout extends StatelessWidget {
  const IdeWorkspaceLayout({
    super.key,
    required this.provider,
    required this.children,
  });

  final WorkspaceProvider provider;
  final List<Widget> children;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: provider,
    builder: (context, _) {
      final state = provider.state;
      final layout = state.layout;
      final visibleConfigs = [
        for (var i = 0; i < layout.panels.length && i < children.length; i++)
          if (layout.panels[i].visible &&
              !state.collapsedPanels.contains(layout.panels[i].id))
            (index: i, config: layout.panels[i], child: children[i]),
      ];
      if (visibleConfigs.isEmpty) return const SizedBox.shrink();
      final configs = [for (final item in visibleConfigs) item.config];
      return LayoutBuilder(
        builder: (context, constraints) {
          final totalWidth = constraints.maxWidth.isFinite
              ? constraints.maxWidth
              : 1000.0;
          return Row(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < visibleConfigs.length; i++) ...[
                Expanded(
                  flex: livePanelSize(layout, configs, i).round().clamp(1, 100),
                  child: KeyedSubtree(
                    key: ValueKey('ide-panel-${visibleConfigs[i].config.id}'),
                    child: visibleConfigs[i].child,
                  ),
                ),
                if (i < visibleConfigs.length - 1 &&
                    visibleConfigs[i].config.resizable)
                  ResizeHandle(
                    key: ValueKey('ide-resize-${visibleConfigs[i].config.id}'),
                    onDelta: (dx) {
                      final current = livePanelSize(layout, configs, i);
                      final next = clampPanelSize(
                        current,
                        dx,
                        totalWidth,
                        min: minPanelPercent,
                        max: maxPanelPercent,
                      );
                      provider.resizePanel(visibleConfigs[i].config.id, next);
                    },
                  ),
              ],
            ],
          );
        },
      );
    },
  );
}

// ---------------------------------------------------------------------------
// SidebarTabs
// ---------------------------------------------------------------------------

class SidebarTabItem {
  const SidebarTabItem({
    required this.id,
    required this.label,
    required this.icon,
    this.badge,
  });

  final String id;
  final String label;
  final IconData icon;
  final int? badge;
}

class SidebarTabs extends StatelessWidget {
  const SidebarTabs({
    super.key,
    required this.tabs,
    required this.activeTabId,
    required this.onSelect,
  });

  final List<SidebarTabItem> tabs;
  final String activeTabId;
  final ValueChanged<String> onSelect;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final tab in tabs)
          InkWell(
            key: ValueKey('sidebar-tab-${tab.id}'),
            onTap: () => onSelect(tab.id),
            child: Container(
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                border: Border(
                  bottom: BorderSide(
                    width: 2,
                    color: tab.id == activeTabId
                        ? colors.primary
                        : Colors.transparent,
                  ),
                ),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(
                    tab.icon,
                    size: 16,
                    color: tab.id == activeTabId
                        ? colors.primary
                        : colors.onSurfaceVariant,
                  ),
                  const SizedBox(width: 6),
                  Text(tab.label),
                  if (tab.badge != null && tab.badge! > 0) ...[
                    const SizedBox(width: 4),
                    Badge.count(count: tab.badge!),
                  ],
                ],
              ),
            ),
          ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// IdeTabBar
// ---------------------------------------------------------------------------

class IdeTabBar extends StatelessWidget {
  const IdeTabBar({
    super.key,
    required this.tabs,
    required this.activePath,
    required this.onSelect,
    required this.onClose,
    this.onPin,
  });

  final List<EditorTab> tabs;
  final String? activePath;
  final ValueChanged<String> onSelect;
  final ValueChanged<String> onClose;
  final ValueChanged<String>? onPin;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    if (tabs.isEmpty) return const SizedBox.shrink();
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: [
          for (final tab in tabs)
            GestureDetector(
              key: ValueKey('editor-tab-${tab.path}'),
              onTap: () => onSelect(tab.path),
              onDoubleTap: tab.isPreview && onPin != null
                  ? () => onPin!(tab.path)
                  : null,
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 10,
                  vertical: 6,
                ),
                decoration: BoxDecoration(
                  color: tab.path == activePath
                      ? colors.surfaceContainerHighest
                      : colors.surface,
                  border: Border(
                    bottom: BorderSide(
                      width: 2,
                      color: tab.path == activePath
                          ? colors.primary
                          : Colors.transparent,
                    ),
                  ),
                ),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(
                      pathBasename(tab.path),
                      style: TextStyle(
                        fontStyle: tab.isPreview
                            ? FontStyle.italic
                            : FontStyle.normal,
                      ),
                    ),
                    if (tab.isDirty) ...[
                      const SizedBox(width: 4),
                      Text(
                        '●',
                        style: TextStyle(fontSize: 10, color: colors.primary),
                      ),
                    ],
                    const SizedBox(width: 4),
                    InkWell(
                      key: ValueKey('editor-tab-close-${tab.path}'),
                      onTap: () => onClose(tab.path),
                      child: const Icon(Icons.close, size: 14),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }
}

// ---------------------------------------------------------------------------
// FileExplorer
// ---------------------------------------------------------------------------

class FileTreeNode {
  const FileTreeNode({
    required this.path,
    required this.name,
    this.isDirectory = false,
    this.children = const [],
  });

  final String path;
  final String name;
  final bool isDirectory;
  final List<FileTreeNode> children;
}

class FileExplorer extends StatelessWidget {
  const FileExplorer({
    super.key,
    required this.nodes,
    required this.folders,
    required this.onSelectFile,
    this.selectedPath,
    this.onCreateFile,
    this.onDeletePath,
  });

  final List<FileTreeNode> nodes;
  final ExplorerFolders folders;
  final ValueChanged<String> onSelectFile;
  final String? selectedPath;
  final ValueChanged<String>? onCreateFile;
  final ValueChanged<String>? onDeletePath;

  List<Widget> _buildNodes(
    BuildContext context,
    List<FileTreeNode> entries,
    int depth,
  ) {
    final rows = <Widget>[];
    for (final node in entries) {
      final isOpen = node.isDirectory
          ? folders.isOpen(node.path, root: depth == 0)
          : false;
      rows.add(
        ListTile(
          key: ValueKey('file-node-${node.path}'),
          dense: true,
          selected: node.path == selectedPath,
          contentPadding: EdgeInsets.only(left: 12.0 + depth * 16.0, right: 8),
          leading: Icon(
            node.isDirectory
                ? (isOpen ? Icons.folder_open : Icons.folder)
                : Icons.description_outlined,
            size: 16,
          ),
          title: Text(node.name, overflow: TextOverflow.ellipsis),
          trailing: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (node.isDirectory && onCreateFile != null)
                IconButton(
                  tooltip: t('ide.files.newFile', defaultValue: 'New file'),
                  icon: const Icon(Icons.add, size: 14),
                  onPressed: () => onCreateFile!(node.path),
                ),
              if (onDeletePath != null)
                IconButton(
                  tooltip: t('ide.files.delete', defaultValue: 'Delete'),
                  icon: const Icon(Icons.delete_outline, size: 14),
                  onPressed: () => onDeletePath!(node.path),
                ),
            ],
          ),
          onTap: () {
            if (node.isDirectory) {
              folders.setOpen(node.path, !isOpen);
            } else {
              onSelectFile(node.path);
            }
          },
        ),
      );
      if (node.isDirectory && isOpen) {
        rows.addAll(_buildNodes(context, node.children, depth + 1));
      }
    }
    return rows;
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: folders,
    builder: (context, _) =>
        ListView(shrinkWrap: true, children: _buildNodes(context, nodes, 0)),
  );
}

// ---------------------------------------------------------------------------
// IdeSearchPanel
// ---------------------------------------------------------------------------

class IdeSearchMatch {
  const IdeSearchMatch({
    required this.path,
    required this.line,
    required this.preview,
  });

  final String path;
  final int line;
  final String preview;
}

class IdeSearchPanel extends StatefulWidget {
  const IdeSearchPanel({
    super.key,
    required this.onSearch,
    required this.onSelectMatch,
    this.excludedDirs = defaultSearchExcludedDirs,
  });

  final Future<List<IdeSearchMatch>> Function(
    String query, {
    required bool caseSensitive,
    required bool useRegex,
    required List<String> excludedDirs,
  })
  onSearch;
  final ValueChanged<IdeSearchMatch> onSelectMatch;
  final List<String> excludedDirs;

  @override
  State<IdeSearchPanel> createState() => _IdeSearchPanelState();
}

class _IdeSearchPanelState extends State<IdeSearchPanel> {
  final _controller = TextEditingController();
  bool _caseSensitive = false;
  bool _useRegex = false;
  bool _loading = false;
  List<IdeSearchMatch> _matches = const [];

  Future<void> _runSearch() async {
    final q = _controller.text.trim();
    if (q.isEmpty) {
      setState(() => _matches = const []);
      return;
    }
    setState(() => _loading = true);
    try {
      final results = await widget.onSearch(
        q,
        caseSensitive: _caseSensitive,
        useRegex: _useRegex,
        excludedDirs: widget.excludedDirs,
      );
      if (mounted) {
        setState(() {
          _matches = results;
          _loading = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      Row(
        children: [
          Expanded(
            child: TextField(
              controller: _controller,
              onSubmitted: (_) => unawaited(_runSearch()),
              decoration: InputDecoration(
                hintText: t(
                  'ide.search.placeholder',
                  defaultValue: 'Search files…',
                ),
                prefixIcon: const Icon(Icons.search),
              ),
            ),
          ),
          FilterChip(
            label: const Text('Aa'),
            selected: _caseSensitive,
            onSelected: (v) {
              setState(() => _caseSensitive = v);
              unawaited(_runSearch());
            },
          ),
          const SizedBox(width: 4),
          FilterChip(
            label: const Text('.*'),
            selected: _useRegex,
            onSelected: (v) {
              setState(() => _useRegex = v);
              unawaited(_runSearch());
            },
          ),
        ],
      ),
      if (_loading) const LinearProgressIndicator(),
      Flexible(
        child: _matches.isEmpty
            ? Padding(
                padding: const EdgeInsets.all(12),
                child: Text(
                  t('ide.search.noMatches', defaultValue: 'No matches'),
                ),
              )
            : ListView.builder(
                shrinkWrap: true,
                itemCount: _matches.length,
                itemBuilder: (context, index) {
                  final m = _matches[index];
                  return ListTile(
                    dense: true,
                    title: Text('${m.path}:${m.line}'),
                    subtitle: Text(
                      m.preview,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                    onTap: () => widget.onSelectMatch(m),
                  );
                },
              ),
      ),
    ],
  );
}

// ---------------------------------------------------------------------------
// QuickOpen, CommandPalette, KeyboardShortcutsPanel
// ---------------------------------------------------------------------------

class QuickOpen extends StatelessWidget {
  const QuickOpen({
    super.key,
    required this.files,
    this.initialQuery = '',
    this.loading = false,
  });

  final List<String> files;
  final String initialQuery;
  final bool loading;

  Future<String?> open(BuildContext context) async {
    final chosen = await showDialog<QuickPickerItem>(
      context: context,
      builder: (_) => this,
    );
    return chosen?.id;
  }

  @override
  Widget build(BuildContext context) => QuickPicker(
    initialQuery: initialQuery,
    loading: loading,
    placeholder: t('ide.quickOpen.placeholder', defaultValue: 'Go to file…'),
    items: [
      for (final path in files)
        QuickPickerItem(
          path,
          pathBasename(path),
          detail: path,
          icon: const Icon(Icons.description_outlined, size: 16),
        ),
    ],
  );
}

class CommandPaletteItem {
  const CommandPaletteItem({
    required this.id,
    required this.label,
    this.description,
    this.shortcut,
    this.onExecute,
  });

  final String id;
  final String label;
  final String? description;
  final String? shortcut;
  final VoidCallback? onExecute;
}

class CommandPalette extends StatelessWidget {
  const CommandPalette({
    super.key,
    this.commands = const [],
    this.includeSlashCommands = true,
    this.initialQuery = '',
  });

  final List<CommandPaletteItem> commands;
  final bool includeSlashCommands;
  final String initialQuery;

  List<CommandPaletteItem> get _all => [
    ...commands,
    if (includeSlashCommands)
      for (final def in ideCommands)
        CommandPaletteItem(
          id: def.id,
          label: def.label,
          description: def.description,
        ),
  ];

  @override
  Widget build(BuildContext context) => QuickPicker(
    initialQuery: initialQuery,
    placeholder: t(
      'ide.commandPalette.placeholder',
      defaultValue: 'Type a command…',
    ),
    items: [
      for (final cmd in _all)
        QuickPickerItem(
          cmd.id,
          cmd.label,
          detail: cmd.description,
          icon: cmd.shortcut != null
              ? Kbd(formatShortcutForPlatform(cmd.shortcut!))
              : const Icon(Icons.terminal, size: 16),
        ),
    ],
  );
}

class KeyboardShortcutsPanel extends StatelessWidget {
  const KeyboardShortcutsPanel({
    super.key,
    required this.shortcuts,
    this.isMac,
  });

  final List<IdeKeyboardShortcut> shortcuts;
  final bool? isMac;

  @override
  Widget build(BuildContext context) {
    final grouped = <String, List<IdeKeyboardShortcut>>{};
    for (final s in shortcuts) {
      (grouped[s.category] ??= []).add(s);
    }
    return ListView(
      shrinkWrap: true,
      children: [
        for (final entry in grouped.entries) ...[
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 12, 12, 4),
            child: Text(
              entry.key,
              style: Theme.of(context).textTheme.titleSmall,
            ),
          ),
          for (final shortcut in entry.value)
            ListTile(
              dense: true,
              title: Text(shortcut.label),
              trailing: Kbd(
                formatShortcutForPlatform(shortcut.keys, isMac: isMac),
              ),
            ),
        ],
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// EditorPanel
// ---------------------------------------------------------------------------

class EditorPanel extends StatefulWidget {
  const EditorPanel({super.key, required this.provider, this.onFixWithAI});

  final EditorProvider provider;
  final ValueChanged<EditorFixRequest>? onFixWithAI;

  @override
  State<EditorPanel> createState() => _EditorPanelState();
}

class _EditorPanelState extends State<EditorPanel> {
  final _controller = TextEditingController();
  String? _syncedPath;

  void _syncText() {
    final active = widget.provider.activeTab;
    if (active == null) {
      if (_controller.text.isNotEmpty) _controller.clear();
      _syncedPath = null;
      return;
    }
    if (_syncedPath != active.path || _controller.text != active.content) {
      _syncedPath = active.path;
      _controller.value = TextEditingValue(
        text: active.content,
        selection: TextSelection.collapsed(offset: active.content.length),
      );
    }
  }

  @override
  void initState() {
    super.initState();
    _syncText();
    widget.provider.addListener(_onProviderUpdate);
  }

  void _onProviderUpdate() {
    _syncText();
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    widget.provider.removeListener(_onProviderUpdate);
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final active = widget.provider.activeTab;
    final diff = widget.provider.diffTab;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        IdeTabBar(
          tabs: widget.provider.tabs,
          activePath: active?.path,
          onSelect: widget.provider.setActiveTab,
          onClose: widget.provider.closeFile,
          onPin: widget.provider.pinTab,
        ),
        if (diff != null)
          MaterialBanner(
            content: Text(
              'Diff: ${diff.path} (+${fileDiffStats(diff.original, diff.modified).added}/-${fileDiffStats(diff.original, diff.modified).removed})',
            ),
            actions: [
              TextButton(
                onPressed: widget.provider.closeDiff,
                child: Text(t('ide.editor.closeDiff', defaultValue: 'Close')),
              ),
            ],
          ),
        Expanded(
          child: active == null
              ? Center(
                  child: Text(
                    t('ide.editor.empty', defaultValue: 'No file open'),
                  ),
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (widget.onFixWithAI != null)
                      Align(
                        alignment: Alignment.centerRight,
                        child: TextButton.icon(
                          onPressed: () => widget.onFixWithAI!(
                            EditorFixRequest(
                              path: active.path,
                              message: 'Fix issues in ${active.path}',
                            ),
                          ),
                          icon: const Icon(Icons.auto_fix_high, size: 16),
                          label: Text(
                            t(
                              'ide.editor.fixWithAi',
                              defaultValue: 'Fix with AI',
                            ),
                          ),
                        ),
                      ),
                    Expanded(
                      child: TextField(
                        controller: _controller,
                        maxLines: null,
                        expands: true,
                        style: const TextStyle(fontFamily: 'monospace'),
                        onChanged: (text) =>
                            widget.provider.setContent(text, path: active.path),
                        decoration: const InputDecoration(
                          border: InputBorder.none,
                          contentPadding: EdgeInsets.all(12),
                        ),
                      ),
                    ),
                  ],
                ),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// DeviceFrameSelector & PreviewPanel
// ---------------------------------------------------------------------------

class DeviceFrameSelector extends StatelessWidget {
  const DeviceFrameSelector({
    super.key,
    required this.device,
    required this.orientation,
    required this.onSelectDevice,
    required this.onToggleOrientation,
  });

  final DeviceFrame device;
  final PreviewOrientation orientation;
  final ValueChanged<DeviceFrame> onSelectDevice;
  final VoidCallback onToggleOrientation;

  IconData _iconFor(DeviceFrame frame) => switch (frame) {
    DeviceFrame.none => Icons.web_asset,
    DeviceFrame.desktop => Icons.desktop_windows,
    DeviceFrame.tablet => Icons.tablet_mac,
    DeviceFrame.mobile => Icons.phone_iphone,
  };

  @override
  Widget build(BuildContext context) => Row(
    mainAxisSize: MainAxisSize.min,
    children: [
      for (final frame in deviceFrames)
        IconButton(
          key: ValueKey('device-frame-${frame.name}'),
          tooltip: t(
            deviceMeta[frame]!.labelKey,
            defaultValue: deviceMeta[frame]!.label,
          ),
          isSelected: frame == device,
          icon: Icon(_iconFor(frame), size: 18),
          onPressed: () => onSelectDevice(frame),
        ),
      IconButton(
        key: const ValueKey('device-rotate'),
        tooltip: t('ide.device.rotate', defaultValue: 'Rotate device'),
        icon: const Icon(Icons.screen_rotation, size: 18),
        onPressed: isDeviceRotatable(device) ? onToggleOrientation : null,
      ),
    ],
  );
}

class PreviewPanel extends StatelessWidget {
  const PreviewPanel({super.key, required this.session, this.viewportBuilder});

  final PreviewPanelSession session;
  final Widget Function(BuildContext context, PreviewState state)?
  viewportBuilder;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: session,
    builder: (context, _) {
      final state = session.state;
      final size = session.resolvedSize;
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              IconButton(
                tooltip: t('ide.preview.back', defaultValue: 'Back'),
                icon: const Icon(Icons.arrow_back, size: 18),
                onPressed: state.canGoBack ? session.preview.back : null,
              ),
              IconButton(
                tooltip: t('ide.preview.forward', defaultValue: 'Forward'),
                icon: const Icon(Icons.arrow_forward, size: 18),
                onPressed: state.canGoForward ? session.preview.forward : null,
              ),
              IconButton(
                tooltip: t('ide.preview.refresh', defaultValue: 'Refresh'),
                icon: const Icon(Icons.refresh, size: 18),
                onPressed: session.preview.refresh,
              ),
              Expanded(
                child: Text(
                  state.currentUrl.isEmpty
                      ? t('ide.preview.noUrl', defaultValue: 'No preview URL')
                      : state.currentUrl,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              DeviceFrameSelector(
                device: state.device,
                orientation: session.orientation,
                onSelectDevice: session.setDevice,
                onToggleOrientation: session.toggleOrientation,
              ),
              IconButton(
                tooltip: t(
                  'ide.preview.openExternal',
                  defaultValue: 'Open in browser',
                ),
                icon: const Icon(Icons.open_in_new, size: 18),
                onPressed: () => unawaited(session.preview.openExternal()),
              ),
            ],
          ),
          if (state.isLoading) const LinearProgressIndicator(),
          if (state.error != null)
            Padding(
              padding: const EdgeInsets.all(8),
              child: Text(
                state.error!,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          Expanded(
            child: Center(
              child: SizedBox(
                width: size.width,
                height: size.height,
                child:
                    viewportBuilder?.call(context, state) ??
                    Container(
                      alignment: Alignment.center,
                      decoration: BoxDecoration(
                        border: Border.all(
                          color: Theme.of(context).colorScheme.outlineVariant,
                        ),
                      ),
                      child: Text(state.currentUrl),
                    ),
              ),
            ),
          ),
        ],
      );
    },
  );
}

// ---------------------------------------------------------------------------
// ReportModal, ShareModal, ShareLinkManager
// ---------------------------------------------------------------------------

class ReportModal extends StatefulWidget {
  const ReportModal({
    super.key,
    required this.onSubmit,
    required this.onClose,
    this.initialTitle = '',
    this.clientInfo,
  });

  final Future<ReportResult> Function(Map<String, Object?> payload) onSubmit;
  final VoidCallback onClose;
  final String initialTitle;
  final ReportClientInfo? clientInfo;

  @override
  State<ReportModal> createState() => _ReportModalState();
}

class _ReportModalState extends State<ReportModal> {
  late ReportFormState _form = emptyReportForm.copyWith(
    title: widget.initialTitle,
  );
  bool _submitting = false;
  String? _error;

  Future<void> _submit() async {
    if (!isReportFormValid(_form) || _submitting) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final result = await widget.onSubmit(
        buildReportPayload(_form, clientInfo: widget.clientInfo),
      );
      if (!mounted) return;
      if (result.ok) {
        widget.onClose();
      } else {
        final msg = formatReportConfirmation(result);
        setState(() {
          _submitting = false;
          _error = t(msg.key, defaultValue: msg.defaultValue);
        });
      }
    } catch (err) {
      if (mounted) {
        setState(() {
          _submitting = false;
          _error = err.toString();
        });
      }
    }
  }

  @override
  Widget build(BuildContext context) => Dialog(
    child: Padding(
      padding: const EdgeInsets.all(16),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            t('ide.chat.report.heading', defaultValue: 'Report an issue'),
            style: Theme.of(context).textTheme.titleMedium,
          ),
          const SizedBox(height: 12),
          TextFormField(
            initialValue: _form.title,
            decoration: InputDecoration(
              labelText: t('ide.chat.report.title', defaultValue: 'Title'),
            ),
            onChanged: (v) => setState(() => _form = _form.copyWith(title: v)),
          ),
          const SizedBox(height: 8),
          TextFormField(
            decoration: InputDecoration(
              labelText: t(
                'ide.chat.report.description',
                defaultValue: 'Description',
              ),
            ),
            maxLines: 3,
            onChanged: (v) =>
                setState(() => _form = _form.copyWith(description: v)),
          ),
          const SizedBox(height: 8),
          TextFormField(
            decoration: InputDecoration(
              labelText: t(
                'ide.chat.report.steps',
                defaultValue: 'Steps to reproduce (optional)',
              ),
            ),
            onChanged: (v) => setState(() => _form = _form.copyWith(steps: v)),
          ),
          CheckboxListTile(
            value: _form.includeChat,
            contentPadding: EdgeInsets.zero,
            title: Text(
              t(
                'ide.chat.report.includeChat',
                defaultValue: 'Include recent chat',
              ),
            ),
            onChanged: (v) =>
                setState(() => _form = _form.copyWith(includeChat: v ?? true)),
          ),
          if (_error != null)
            Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          const SizedBox(height: 8),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: widget.onClose,
                child: Text(t('ide.common.cancel', defaultValue: 'Cancel')),
              ),
              const SizedBox(width: 8),
              FilledButton(
                onPressed: isReportFormValid(_form) && !_submitting
                    ? () => unawaited(_submit())
                    : null,
                child: Text(
                  t('ide.chat.report.submit', defaultValue: 'Submit'),
                ),
              ),
            ],
          ),
        ],
      ),
    ),
  );
}

class ShareModal extends StatefulWidget {
  const ShareModal({
    super.key,
    required this.onCreateLink,
    required this.onClose,
    this.origin = 'https://molecule.dev',
    this.availableRoles = shareRoles,
    this.initialRole = defaultShareRole,
  });

  final Future<ShareLinkResult> Function(ShareRole role) onCreateLink;
  final VoidCallback onClose;
  final String origin;
  final List<ShareRole> availableRoles;
  final ShareRole initialRole;

  @override
  State<ShareModal> createState() => _ShareModalState();
}

class _ShareModalState extends State<ShareModal> {
  late ShareRole _role = widget.initialRole;
  ShareLinkResult? _created;
  bool _creating = false;

  Future<void> _create() async {
    if (_creating) return;
    setState(() => _creating = true);
    try {
      final res = await widget.onCreateLink(_role);
      if (mounted) {
        setState(() {
          _created = res;
          _creating = false;
        });
      }
    } catch (_) {
      if (mounted) setState(() => _creating = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final created = _created;
    return Dialog(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              t('ide.chat.share.heading', defaultValue: 'Share project'),
              style: Theme.of(context).textTheme.titleMedium,
            ),
            const SizedBox(height: 8),
            Text(shareSubheading(_role)),
            const SizedBox(height: 12),
            if (widget.availableRoles.length > 1)
              Wrap(
                spacing: 8,
                children: [
                  for (final role in widget.availableRoles)
                    ChoiceChip(
                      label: Text(shareRoleLabel(role)),
                      selected: _role == role,
                      onSelected: (_) => setState(() => _role = role),
                    ),
                ],
              ),
            if (created != null) ...[
              const SizedBox(height: 12),
              SelectableText(buildShareUrl(created, widget.origin)),
            ],
            const SizedBox(height: 12),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                TextButton(
                  onPressed: widget.onClose,
                  child: Text(t('ide.common.close', defaultValue: 'Close')),
                ),
                const SizedBox(width: 8),
                FilledButton(
                  onPressed: _creating ? null : () => unawaited(_create()),
                  child: Text(
                    t('ide.chat.share.create', defaultValue: 'Create link'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class ShareLinkManager extends StatelessWidget {
  const ShareLinkManager({
    super.key,
    required this.links,
    required this.onRevoke,
    this.origin = 'https://molecule.dev',
  });

  final List<ShareLinkResult> links;
  final ValueChanged<ShareLinkResult> onRevoke;
  final String origin;

  @override
  Widget build(BuildContext context) {
    final active = links.where((l) => l.revokedAt == null).toList();
    if (active.isEmpty) {
      return Text(
        t('ide.chat.share.noLinks', defaultValue: 'No active share links'),
      );
    }
    return ListView.builder(
      shrinkWrap: true,
      itemCount: active.length,
      itemBuilder: (context, index) {
        final link = active[index];
        return ListTile(
          dense: true,
          title: Text(buildShareUrl(link, origin)),
          subtitle: Text(shareGrantsText(link.role)),
          trailing: TextButton(
            onPressed: () => onRevoke(link),
            child: Text(t('ide.chat.share.revoke', defaultValue: 'Revoke')),
          ),
        );
      },
    );
  }
}
