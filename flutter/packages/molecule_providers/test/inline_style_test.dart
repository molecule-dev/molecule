import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Style implements CssProperties {
  final data = <String, (String, String)>{};
  (String, String) read(String name) => data[name] ?? ('', '');
  void write(String name, String value, String priority) {
    if (value == 'invalid') return;
    if (value.isEmpty) {
      data.remove(name);
    } else {
      data[name] = (value, priority);
    }
  }
}

void main() {
  test('Inline styles preserve custom properties, unitless numbers, spacing and escaped image URLs', () {
    expect(
      reactStyleText({
        'msFlex': 2,
        '--myKey': 8,
        'lineHeight': 1.5,
        'width': 4.0,
        'left': 0,
        'hidden': false,
        'empty': '',
      }, spaced: true),
      '-ms-flex: 2; --myKey: 8; line-height: 1.5; width: 4px; left: 0',
    );
    expect(toStyleProps({'coverImage': 'a"b\nc', 'WebkitFlex': 1}), {
      'background-image': r'url("a\22 b\a c")',
      'background-size': 'cover',
      'background-position': 'center',
      '-webkit-flex': '1',
    });
    expect(reactStyleText({}), isNull);
    expect(toStyleProps(null), isNull);
    expect(
      reactStyleText({'coverImage': null}),
      'background-size:cover;background-position:center',
    );
  });
  test('Inline styles release owned declarations and preserve external edits and invalid writes', () {
    final css = _Style()..write('width', '30px', '');
    final binding = InlineStyleBinding(css, {
      'opacity': '0.5 ! Important',
      'width': 'invalid',
      'top': 1,
    });
    expect(css.read('opacity'), ('0.5', 'important'));
    css.write('top', '9px', 'important');
    binding.update({'top': 1});
    expect(css.read('top'), ('9px', 'important'));
    expect(css.read('opacity'), ('', ''));
    binding.destroy();
    expect(css.data, {'width': ('30px', ''), 'top': ('9px', 'important')});
    binding.update({'top': 4});
    expect(css.read('top'), ('4px', ''));
    binding.destroy();
    expect(css.data.keys, ['width']);
  });
}
