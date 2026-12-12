import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_style.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Browser preserves priority changes and normalized CSS during style disposal', () {
    final node = web.HTMLDivElement();
    final binding = bindInlineStyle(node, {
      'width': 20,
      'opacity': '0.5 !important',
      '--scale': 3,
    });
    expect(node.style.width, '20px');
    expect(node.style.getPropertyPriority('opacity'), 'important');
    expect(node.style.getPropertyValue('--scale'), '3');
    node.style.setProperty('width', '20px', 'important');
    binding.update({'width': 20, 'opacity': 0.75});
    expect(node.style.getPropertyPriority('width'), 'important');
    expect(node.style.opacity, '0.75');
    expect(node.style.getPropertyValue('--scale'), '');
    binding.destroy();
    expect(node.style.opacity, '');
    expect(node.style.width, '20px');
  });
}
