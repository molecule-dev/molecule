import 'dart:async';
import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:molecule_features/web_monaco.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('WEB_BONDS_ORIGIN');
    final ready = Completer<void>();
    late final JSFunction onReady;
    onReady = ((web.Event _) {
      web.window.removeEventListener('monaco-ready', onReady);
      if (!ready.isCompleted) ready.complete();
    }).toJS;
    web.window.addEventListener('monaco-ready', onReady);

    final script = web.HTMLScriptElement()
      ..type = 'module'
      ..textContent =
          '''
window.MonacoEnvironment = {
  globalAPI: true,
  getWorker() {
    const blob = new Blob(['self.onmessage = () => {};'], { type: 'application/javascript' });
    return new Worker(URL.createObjectURL(blob));
  }
};
import * as monaco from '$root/monaco-esm/vs/editor/editor.api.js';
window.monaco = monaco;
window.dispatchEvent(new Event('monaco-ready'));
''';
    web.document.head!.appendChild(script);
    await ready.future.timeout(const Duration(seconds: 20));
    script.remove();
  });

  test('Monaco mounts a real editor, manages models/tabs, silent updates, diff and markers in Chrome', () {
    final host = web.HTMLDivElement()
      ..style.width = '640px'
      ..style.height = '320px';
    web.document.body!.appendChild(host);
    addTearDown(() => host.remove());

    final editor = MonacoWebEditor();
    addTearDown(editor.dispose);
    final changes = <EditorChange>[];
    editor.onChange(changes.add);

    editor.mount(host);
    editor.openFile(
      const EditorFile(
        path: '/src/app.tsx',
        content: 'export const App = () => <div>Hi</div>;\n',
        isPreview: true,
      ),
    );
    expect(editor.getTabs().single.isPreview, isTrue);
    expect(editor.getContent(), contains('<div>Hi</div>'));

    editor.pinTab('/src/app.tsx');
    expect(editor.getTabs().single.isPreview, isFalse);

    editor.openFile(
      const EditorFile(path: '/src/util.ts', content: 'export const n = 1;\n'),
    );
    expect(editor.getTabs(), hasLength(2));

    editor.setCursorPosition((line: 1, column: 8));
    expect(editor.getCursorPosition(), (line: 1, column: 8));

    final beforeSilent = changes.length;
    editor.setContentSilent('/src/util.ts', 'export const n = 2;\n');
    expect(changes, hasLength(beforeSilent));
    expect(editor.getContent(), 'export const n = 2;\n');

    editor.setDiagnostics('/src/util.ts', const [
      EditorDiagnostic(
        message: 'Check type',
        severity: EditorDiagnosticSeverity.error,
        startLine: 1,
        startColumn: 14,
        endLine: 1,
        endColumn: 15,
        source: 'lsp',
      ),
    ]);
    final markers = editor.getDiagnostics('/src/util.ts');
    expect(markers.single.message, 'Check type');
    expect(markers.single.severity, EditorDiagnosticSeverity.error);

    editor.openDiff((
      path: '/src/util.ts',
      originalContent: 'export const n = 1;\n',
      modifiedContent: 'export const n = 2;\n',
    ));
    editor.closeDiff();

    editor.setActiveTab('/src/app.tsx');
    expect(editor.getContent(), contains('<div>Hi</div>'));
    editor.closeFile('/src/app.tsx');
    expect(editor.getTabs().single.path, '/src/util.ts');
  });
}
