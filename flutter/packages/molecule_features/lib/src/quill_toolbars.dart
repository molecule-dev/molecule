import 'rich_text.dart';

/// Named formatting types matching `@molecule/app-rich-text`'s `FormatType`.
enum FormatType {
  bold('bold'),
  italic('italic'),
  underline('underline'),
  strike('strike'),
  link('link'),
  image('image'),
  video('video'),
  blockquote('blockquote'),
  codeBlock('code-block'),
  header('header'),
  list('list'),
  indent('indent'),
  align('align'),
  color('color'),
  background('background'),
  font('font'),
  size('size'),
  script('script'),
  direction('direction'),
  clean('clean');

  const FormatType(this.key);
  final String key;
}

class FormatButton {
  const FormatButton(this.type, {this.options});
  final FormatType type;
  final Object? options;
}

class ToolbarConfig {
  const ToolbarConfig({required this.name, required this.groups});
  final String name;
  final List<List<FormatButton>> groups;
}

const Map<RichToolbar, ToolbarConfig> defaultRichTextToolbars = {
  RichToolbar.minimal: ToolbarConfig(
    name: 'minimal',
    groups: [
      [
        FormatButton(FormatType.bold),
        FormatButton(FormatType.italic),
        FormatButton(FormatType.underline),
      ],
      [FormatButton(FormatType.link)],
    ],
  ),
  RichToolbar.standard: ToolbarConfig(
    name: 'standard',
    groups: [
      [
        FormatButton(FormatType.header, options: [1, 2, 3, false]),
      ],
      [
        FormatButton(FormatType.bold),
        FormatButton(FormatType.italic),
        FormatButton(FormatType.underline),
        FormatButton(FormatType.strike),
      ],
      [
        FormatButton(FormatType.list, options: 'ordered'),
        FormatButton(FormatType.list, options: 'bullet'),
      ],
      [
        FormatButton(FormatType.blockquote),
        FormatButton(FormatType.codeBlock),
        FormatButton(FormatType.link),
      ],
      [FormatButton(FormatType.clean)],
    ],
  ),
  RichToolbar.full: ToolbarConfig(
    name: 'full',
    groups: [
      [
        FormatButton(FormatType.font, options: <Object>[]),
        FormatButton(
          FormatType.size,
          options: ['small', false, 'large', 'huge'],
        ),
      ],
      [
        FormatButton(FormatType.bold),
        FormatButton(FormatType.italic),
        FormatButton(FormatType.underline),
        FormatButton(FormatType.strike),
      ],
      [
        FormatButton(FormatType.color, options: <Object>[]),
        FormatButton(FormatType.background, options: <Object>[]),
      ],
      [
        FormatButton(FormatType.header, options: [1, 2, 3, 4, 5, 6, false]),
      ],
      [
        FormatButton(FormatType.list, options: 'ordered'),
        FormatButton(FormatType.list, options: 'bullet'),
        FormatButton(FormatType.indent, options: '-1'),
        FormatButton(FormatType.indent, options: '+1'),
      ],
      [
        FormatButton(FormatType.align, options: <Object>[]),
        FormatButton(FormatType.direction, options: 'rtl'),
      ],
      [
        FormatButton(FormatType.blockquote),
        FormatButton(FormatType.codeBlock),
        FormatButton(FormatType.link),
        FormatButton(FormatType.image),
        FormatButton(FormatType.video),
      ],
      [FormatButton(FormatType.clean)],
    ],
  ),
  RichToolbar.none: ToolbarConfig(name: 'none', groups: []),
};

/// Converts a Molecule [ToolbarConfig] into Quill's nested toolbar module array.
List<List<Object>> toolbarConfigToQuill(ToolbarConfig config) => [
  for (final group in config.groups)
    [
      for (final button in group)
        if (button.options != null)
          <String, Object>{button.type.key: button.options!}
        else
          button.type.key,
    ],
];

/// Prebuilt Quill toolbar definitions for `minimal`, `standard`, and `full`.
Map<RichToolbar, List<List<Object>>> get quillToolbars => {
  for (final entry in defaultRichTextToolbars.entries)
    if (entry.key != RichToolbar.none)
      entry.key: toolbarConfigToQuill(entry.value),
};

/// Merges caller-supplied Quill `modules` under the resolved toolbar without clobbering.
Map<String, Object?> mergeQuillModules({
  required Object toolbar,
  Map<String, Object?>? modules,
}) => {...?modules, 'toolbar': toolbar};
