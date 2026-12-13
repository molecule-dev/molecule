import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

class _FakeLspTransport implements LspTransport {
  final _incoming = StreamController<String>.broadcast();
  final _done = StreamController<void>.broadcast();
  final sent = <Map<String, Object?>>[];
  bool closed = false;

  @override
  Stream<String> get messages => _incoming.stream;

  @override
  Stream<void> get done => _done.stream;

  @override
  void send(String data) {
    sent.add((jsonDecode(data) as Map).cast<String, Object?>());
  }

  void deliver(Map<String, Object?> payload) {
    _incoming.add(jsonEncode(payload));
  }

  void triggerDisconnect() => _done.add(null);

  @override
  Future<void> close() async {
    closed = true;
    await _incoming.close();
    await _done.close();
  }
}

void main() {
  test('Monaco config maps defaults, dark theme, TSX Monarch grammar, language detection and LSP cap', () {
    const cfg = MonacoConfig(fontSize: 15, wordWrap: true, minimap: true);
    final editorCfg = cfg.toEditorConfig(readOnly: true);
    expect(editorCfg.theme, 'molecule-dark');
    expect(editorCfg.fontSize, 15);
    expect(editorCfg.wordWrap, isTrue);
    expect(editorCfg.readOnly, isTrue);
    expect(moleculeDarkTheme['base'], 'vs-dark');
    expect(
      (tsxMonarchLanguageDef['tokenizer'] as Map).containsKey('jsxOpeningTag'),
      isTrue,
    );
    expect(monacoLanguageForPath('src/app.tsx'), 'typescript');
    expect(monacoLanguageForPath('styles/site.scss'), 'scss');
    expect(monacoLanguageForPath('README.md'), 'markdown');
    expect(monacoLanguageForPath('unknown.xyz'), 'plaintext');
    expect(lspCanCarry('a' * lspMaxDocumentChars), isTrue);
    expect(lspCanCarry('a' * (lspMaxDocumentChars + 1)), isFalse);
  });

  test('LspClient handles initialize, document sync cap, diagnostics, completion and disconnect', () async {
    final transport = _FakeLspTransport();
    final client = LspClient(transport, rootUri: 'file:///project');
    final diagnostics = <(String, List<EditorDiagnostic>)>[];
    var disconnected = 0;
    client.onDiagnostics((path, items) => diagnostics.add((path, items)));
    client.onDisconnect(() => disconnected++);

    final initFuture = client.initialize();
    final initReq = transport.sent.single;
    expect(initReq['method'], 'initialize');
    transport.deliver({
      'jsonrpc': '2.0',
      'id': initReq['id'],
      'result': {
        'capabilities': {'hoverProvider': true},
      },
    });
    final caps = await initFuture;
    expect(caps['capabilities'], {'hoverProvider': true});
    expect(transport.sent.last['method'], 'initialized');

    expect(client.didOpen('src/main.ts', 'typescript', 'const x = 1;'), isTrue);
    expect(
      client.didOpen('big.json', 'json', 'x' * (lspMaxDocumentChars + 1)),
      isFalse,
    );
    expect(client.didChange('src/main.ts', 'const x = 2;'), isTrue);

    transport.deliver({
      'jsonrpc': '2.0',
      'method': 'textDocument/publishDiagnostics',
      'params': {
        'uri': 'file:///project/src/main.ts',
        'diagnostics': [
          {
            'message': 'Unused variable',
            'severity': 2,
            'source': 'ts',
            'range': {
              'start': {'line': 0, 'character': 6},
              'end': {'line': 0, 'character': 7},
            },
          },
        ],
      },
    });
    await Future<void>.delayed(Duration.zero);
    expect(diagnostics.single.$1, 'src/main.ts');
    expect(
      diagnostics.single.$2.single.severity,
      EditorDiagnosticSeverity.warning,
    );
    expect(diagnostics.single.$2.single.startLine, 1);
    expect(diagnostics.single.$2.single.startColumn, 7);

    final pendingHover = client.hover('src/main.ts', (line: 1, column: 7));
    expect(transport.sent.last['method'], 'textDocument/hover');
    transport.triggerDisconnect();
    await expectLater(pendingHover, throwsStateError);
    expect(disconnected, 1);
    expect(client.isClosed, isTrue);
    await client.disconnect();
  });
}
