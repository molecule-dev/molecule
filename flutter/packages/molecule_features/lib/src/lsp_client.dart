import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart' show ValueChanged, VoidCallback;

import 'code_editor.dart';
import 'monaco_config.dart';

/// Injectable JSON-RPC transport (WebSocket on web/native or fake in tests).
abstract interface class LspTransport {
  Stream<String> get messages;
  Stream<void> get done;
  void send(String data);
  Future<void> close();
}

/// JSON-RPC 2.0 Language Server Protocol client matching `packages/app/bonds/code-editor/monaco/src/lsp-client.ts`.
class LspClient {
  LspClient(this._transport, {this.rootUri = 'file:///workspace'}) {
    _msgSub = _transport.messages.listen(_onRawMessage);
    _doneSub = _transport.done.listen((_) => _handleDisconnect());
  }

  final LspTransport _transport;
  final String rootUri;
  late final StreamSubscription<String> _msgSub;
  late final StreamSubscription<void> _doneSub;

  int _nextId = 1;
  bool _closed = false;
  final _pending = <int, Completer<Object?>>{};
  final _openVersions = <String, int>{};
  final _diagnosticListeners =
      <void Function(String path, List<EditorDiagnostic>)>{};
  final _disconnectListeners = <VoidCallback>{};

  bool get isClosed => _closed;

  String toUri(String path) {
    final normalized = path.startsWith('/') ? path : '/$path';
    return '$rootUri$normalized';
  }

  String fromUri(String uri) {
    if (uri.startsWith('$rootUri/')) return uri.substring(rootUri.length + 1);
    if (uri.startsWith(rootUri)) return uri.substring(rootUri.length);
    return uri;
  }

  VoidCallback onDiagnostics(
    void Function(String path, List<EditorDiagnostic> diagnostics) listener,
  ) {
    _diagnosticListeners.add(listener);
    return () => _diagnosticListeners.remove(listener);
  }

  VoidCallback onDisconnect(VoidCallback listener) {
    _disconnectListeners.add(listener);
    return () => _disconnectListeners.remove(listener);
  }

  Future<Map<String, Object?>> initialize() async {
    final result = await request('initialize', {
      'processId': null,
      'rootUri': rootUri,
      'capabilities': {
        'textDocument': {
          'synchronization': {'didSave': true},
          'completion': {
            'completionItem': {'snippetSupport': false},
          },
          'hover': {
            'contentFormat': ['markdown', 'plaintext'],
          },
        },
      },
    });
    notify('initialized', const {});
    return result is Map<String, Object?>
        ? result
        : result is Map
        ? Map<String, Object?>.from(result)
        : const {};
  }

  bool didOpen(String path, String languageId, String content) {
    if (_closed || !lspCanCarry(content)) return false;
    _openVersions[path] = 1;
    notify('textDocument/didOpen', {
      'textDocument': {
        'uri': toUri(path),
        'languageId': languageId,
        'version': 1,
        'text': content,
      },
    });
    return true;
  }

  bool didChange(String path, String content) {
    if (_closed || !lspCanCarry(content)) return false;
    final nextVersion = (_openVersions[path] ?? 0) + 1;
    _openVersions[path] = nextVersion;
    notify('textDocument/didChange', {
      'textDocument': {'uri': toUri(path), 'version': nextVersion},
      'contentChanges': [
        {'text': content},
      ],
    });
    return true;
  }

  void didClose(String path) {
    if (_closed || _openVersions.remove(path) == null) return;
    notify('textDocument/didClose', {
      'textDocument': {'uri': toUri(path)},
    });
  }

  Future<Object?> completion(String path, EditorPosition position) => request(
    'textDocument/completion',
    {
      'textDocument': {'uri': toUri(path)},
      'position': {'line': position.line - 1, 'character': position.column - 1},
    },
  );

  Future<Object?> hover(String path, EditorPosition position) => request(
    'textDocument/hover',
    {
      'textDocument': {'uri': toUri(path)},
      'position': {'line': position.line - 1, 'character': position.column - 1},
    },
  );

  Future<Object?> definition(String path, EditorPosition position) => request(
    'textDocument/definition',
    {
      'textDocument': {'uri': toUri(path)},
      'position': {'line': position.line - 1, 'character': position.column - 1},
    },
  );

  Future<Object?> request(String method, Object? params) {
    if (_closed) return Future.error(StateError('LSP client is closed'));
    final id = _nextId++;
    final completer = Completer<Object?>();
    _pending[id] = completer;
    _transport.send(
      jsonEncode({
        'jsonrpc': '2.0',
        'id': id,
        'method': method,
        'params': params,
      }),
    );
    return completer.future;
  }

  void notify(String method, Object? params) {
    if (_closed) return;
    _transport.send(
      jsonEncode({'jsonrpc': '2.0', 'method': method, 'params': params}),
    );
  }

  void _onRawMessage(String raw) {
    final decoded = jsonDecode(raw);
    if (decoded is! Map) return;
    final id = decoded['id'];
    if (id is int) {
      final completer = _pending.remove(id);
      if (completer == null) return;
      if (decoded.containsKey('error')) {
        completer.completeError(StateError('LSP error: ${decoded['error']}'));
      } else {
        completer.complete(decoded['result']);
      }
      return;
    }
    if (decoded['method'] == 'textDocument/publishDiagnostics') {
      final params = decoded['params'];
      if (params is! Map) return;
      final uri = params['uri'] as String? ?? '';
      final rawItems = params['diagnostics'] as List? ?? const [];
      final items = <EditorDiagnostic>[];
      for (final item in rawItems) {
        if (item is! Map) continue;
        final range = item['range'] as Map? ?? const {};
        final start = range['start'] as Map? ?? const {};
        final end = range['end'] as Map? ?? const {};
        final sev = switch (item['severity']) {
          1 => EditorDiagnosticSeverity.error,
          2 => EditorDiagnosticSeverity.warning,
          3 => EditorDiagnosticSeverity.info,
          _ => EditorDiagnosticSeverity.hint,
        };
        items.add(
          EditorDiagnostic(
            message: item['message']?.toString() ?? '',
            severity: sev,
            startLine: ((start['line'] as num?)?.toInt() ?? 0) + 1,
            startColumn: ((start['character'] as num?)?.toInt() ?? 0) + 1,
            endLine: ((end['line'] as num?)?.toInt() ?? 0) + 1,
            endColumn: ((end['character'] as num?)?.toInt() ?? 0) + 1,
            source: item['source']?.toString(),
          ),
        );
      }
      final path = fromUri(uri);
      for (final listener in _diagnosticListeners.toList()) {
        listener(path, List.unmodifiable(items));
      }
    }
  }

  void _handleDisconnect() {
    if (_closed) return;
    _closed = true;
    for (final completer in _pending.values) {
      if (!completer.isCompleted) {
        completer.completeError(StateError('LSP connection closed'));
      }
    }
    _pending.clear();
    for (final listener in _disconnectListeners.toList()) {
      listener();
    }
  }

  Future<void> disconnect() async {
    _handleDisconnect();
    await _msgSub.cancel();
    await _doneSub.cancel();
    await _transport.close();
  }
}

/// Optional diagnostic & AI-fix extension contract implemented by Monaco and host editors.
abstract interface class DiagnosticEditorSupport {
  List<EditorDiagnostic> getDiagnostics([String? path]);
  VoidCallback onFixWithAI(ValueChanged<FixWithAIRequest> callback);
  void addExtraLib(String content, String filePath);
  void clearExtraLibs();
}
