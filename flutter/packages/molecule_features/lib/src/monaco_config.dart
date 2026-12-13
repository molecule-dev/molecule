import 'code_editor.dart';

/// Maximum document character count forwarded over LSP (`250,000` chars).
const lspMaxDocumentChars = 250000;

/// Returns whether a document of [content] length should be synced over LSP.
bool lspCanCarry(String content) => content.length <= lspMaxDocumentChars;

/// Configuration options for the Monaco editor bond (`@molecule/app-code-editor-monaco`).
class MonacoConfig {
  const MonacoConfig({
    this.theme = 'molecule-dark',
    this.fontFamily = "'JetBrains Mono', 'Fira Code', monospace",
    this.fontSize = 13,
    this.tabSize = 2,
    this.wordWrap = false,
    this.minimap = false,
    this.scrollBeyondLastLine = false,
    this.folding = true,
    this.tsCompilerOptions = const {},
  });

  final String theme;
  final String fontFamily;
  final double fontSize;
  final int tabSize;
  final bool wordWrap, minimap, scrollBeyondLastLine, folding;
  final Map<String, Object?> tsCompilerOptions;

  EditorConfig toEditorConfig({bool readOnly = false}) => EditorConfig(
    theme: theme,
    fontFamily: fontFamily,
    fontSize: fontSize,
    tabSize: tabSize,
    wordWrap: wordWrap,
    readOnly: readOnly,
    minimap: minimap,
    scrollBeyondLastLine: scrollBeyondLastLine,
    folding: folding,
  );
}

/// VS Code Dark+ compatible `'molecule-dark'` Monaco theme definition.
const Map<String, Object?> moleculeDarkTheme = {
  'base': 'vs-dark',
  'inherit': true,
  'rules': [
    {'token': 'comment', 'foreground': '6A9955'},
    {'token': 'keyword', 'foreground': '569CD6'},
    {'token': 'keyword.control', 'foreground': 'C586C0'},
    {'token': 'type.identifier', 'foreground': '4EC9B0'},
    {'token': 'tag', 'foreground': '569CD6'},
    {'token': 'tag.component', 'foreground': '4EC9B0'},
    {'token': 'attribute.name', 'foreground': '9CDCFE'},
    {'token': 'string', 'foreground': 'CE9178'},
    {'token': 'number', 'foreground': 'B5CEA8'},
  ],
  'colors': {'editor.background': '#1e1e1e', 'editor.foreground': '#d4d4d4'},
};

/// JSX-aware Monarch tokenizer definition for TypeScript/JavaScript in Monaco.
const Map<String, Object?> tsxMonarchLanguageDef = {
  'defaultToken': 'invalid',
  'tokenPostfix': '.tsx',
  'keywords': [
    'abstract',
    'as',
    'async',
    'await',
    'break',
    'case',
    'catch',
    'class',
    'const',
    'continue',
    'debugger',
    'declare',
    'default',
    'delete',
    'do',
    'else',
    'enum',
    'export',
    'extends',
    'false',
    'finally',
    'for',
    'from',
    'function',
    'if',
    'implements',
    'import',
    'in',
    'infer',
    'instanceof',
    'interface',
    'is',
    'keyof',
    'let',
    'namespace',
    'never',
    'new',
    'null',
    'of',
    'override',
    'private',
    'protected',
    'public',
    'readonly',
    'return',
    'satisfies',
    'static',
    'super',
    'switch',
    'this',
    'throw',
    'true',
    'try',
    'type',
    'typeof',
    'undefined',
    'unknown',
    'var',
    'void',
    'while',
    'with',
    'yield',
  ],
  'typeKeywords': [
    'boolean',
    'number',
    'string',
    'symbol',
    'bigint',
    'object',
    'any',
  ],
  'operators': [
    '<=',
    '>=',
    '==',
    '!=',
    '===',
    '!==',
    '=>',
    '+',
    '-',
    '**',
    '*',
    '/',
    '%',
    '++',
    '--',
    '<<',
    '>>',
    '>>>',
    '&',
    '|',
    '^',
    '!',
    '~',
    '&&',
    '||',
    '??',
    '?',
    ':',
    '=',
    '+=',
    '-=',
    '*=',
    '**=',
    '/=',
    '%=',
    '<<=',
    '>>=',
    '>>>=',
    '&=',
    '|=',
    '^=',
    '@',
  ],
  'tokenizer': {
    'root': [
      [r'<([A-Z][\w.]*)', 'tag.component', '@jsxOpeningTag'],
      [r'<([a-z][\w-]*)', 'tag', '@jsxOpeningTag'],
      [r'</([A-Z][\w.]*)>', 'tag.component'],
      [r'</([a-z][\w-]*)>', 'tag'],
      [
        r'[a-zA-Z_$][\w$]*',
        {
          'cases': {
            '@keywords': 'keyword',
            '@typeKeywords': 'type.identifier',
            '@default': 'identifier',
          },
        },
      ],
      [r'//.*$', 'comment'],
      [r'"([^"\\]|\\.)*"', 'string'],
      [r"'([^'\\]|\\.)*'", 'string'],
      [r'\d+(?:\.\d+)?', 'number'],
    ],
    'jsxOpeningTag': [
      [r'\s+', ''],
      [r'[a-zA-Z_$][\w$-]*', 'attribute.name'],
      [r'=', 'delimiter'],
      [r'"[^"]*"', 'string'],
      [r"'[^']*'", 'string'],
      [r'/>', 'tag', '@pop'],
      [r'>', 'tag', '@pop'],
    ],
  },
};

/// Maps a file path to a Monaco language identifier.
String monacoLanguageForPath(String path) {
  final ext = path.split('.').last.toLowerCase();
  return switch (ext) {
    'ts' || 'mts' || 'cts' => 'typescript',
    'tsx' => 'typescript',
    'js' || 'mjs' || 'cjs' || 'jsx' => 'javascript',
    'json' || 'jsonc' => 'json',
    'css' => 'css',
    'scss' => 'scss',
    'html' || 'htm' => 'html',
    'md' || 'markdown' => 'markdown',
    'dart' => 'dart',
    'py' => 'python',
    'yaml' || 'yml' => 'yaml',
    _ => 'plaintext',
  };
}
