import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test(
    'themeToTailwind maps colors, spacing, typography, transitions and zIndex',
    () {
      final light = createLightTheme();
      final tw = themeToTailwind(light);
      final colors = tw['colors']!;
      expect(
        (colors['primary'] as Map)['DEFAULT'],
        light.tokens['colors']['primary'],
      );
      expect(
        (colors['foreground'] as Map)['inverse'],
        light.tokens['colors']['textInverse'],
      );
      expect(tw['spacing']!['2xl'], light.tokens['spacing']['xxl']);
      expect(tw['spacing']!['3xl'], light.tokens['spacing']['xxxl']);
      expect(tw['transitionDuration']!['fast'], isNot(contains(' ')));
      expect(tw['zIndex']!['modal'], '${light.tokens['zIndex']['modal']}');
      expect(
        tw['fontWeight']!['bold'],
        '${light.tokens['typography']['fontWeight']['bold']}',
      );
      expect(
        tw['lineHeight']!['normal'],
        '${light.tokens['typography']['lineHeight']['normal']}',
      );
    },
  );

  test('responsive helpers, CVA presets, tailwindClassMerger and mode marker work together', () {
    expect(
      responsive(['text-sm', false, null, 'md:text-base']),
      'text-sm md:text-base',
    );
    expect(showAt('md'), 'hidden md:block');
    expect(hideAt('lg'), 'block lg:hidden');
    expect(
      darkClasses(['bg-gray-900', 'text-white']),
      'dark:bg-gray-900 dark:text-white',
    );
    expect(hoverClasses(['bg-gray-100']), 'hover:bg-gray-100');
    expect(focusClasses(['ring-2']), 'focus:ring-2');
    expect(activeClasses(['scale-95']), 'active:scale-95');
    expect(disabledClasses(['opacity-50']), 'disabled:opacity-50');
    expect(groupHoverClasses(['underline']), 'group-hover:underline');

    expect(tailwindClassMerger('p-2 p-4 text-sm text-lg'), 'p-4 text-lg');
    expect(
      tailwindClassMerger('bg-red-500 hover:bg-blue-500 bg-green-500'),
      'hover:bg-blue-500 bg-green-500',
    );

    final custom = registerTailwindClassMerger(
      Styling<Set<String>>(modeMarker: tailwindModeMarker),
    );
    expect(custom.cn(['px-2', 'px-4']), 'px-4');
    final classes = <String>{'light'};
    custom.applyMode(classes, 'dark');
    expect(classes, {'dark'});
    custom.applyMode(classes, 'light');
    expect(classes, {'light'});

    expect(buttonClasses(), contains('bg-primary'));
    expect(
      buttonClasses({'variant': 'danger', 'size': 'lg'}),
      contains('bg-error'),
    );
    expect(inputClasses({'variant': 'error'}), contains('border-error'));
    expect(
      cardClasses({'variant': 'elevated', 'padding': 'lg'}),
      contains('p-6'),
    );
    expect(
      badgeClasses({'variant': 'success', 'size': 'sm'}),
      contains('text-success'),
    );
  });

  test('nativewind variant splitting, device rewrites and splitForNative match web rules', () {
    final parsed = splitVariants('sm:hover:!bg-[url(https://a:b)]');
    expect(parsed.variants, ['sm', 'hover']);
    expect(parsed.utility, 'bg-[url(https://a:b)]');
    expect(parsed.important, isTrue);
    expect(
      joinClass(parsed.variants, parsed.utility, parsed.important),
      'sm:hover:!bg-[url(https://a:b)]',
    );

    final desc = descendantRule('dark:[&_tr:last-child]:border-0');
    expect(desc?.tag, 'tr:last-child');
    expect(desc?.cls, 'dark:!border-0');

    final st = stateRule('data-[state=checked]:data-[disabled]:bg-primary');
    expect(st?.attributes.length, 2);
    expect(st?.attributes.first.name, 'state');
    expect(st?.attributes.first.value, 'checked');
    expect(st?.attributes.last.name, 'disabled');
    expect(st?.attributes.last.value, isNull);
    expect(st?.cls, '!bg-primary');

    expect(
      forDevice(
        'group peer space-y-4 divide-y fade-in-0 border before:content-none p-2',
      ),
      'gap-y-4 border p-2 border-foreground',
    );
    expect(lineHeightClass('sm'), 'leading-[1.4285714285714286]');
    expect(nativeBreakpoints['md'], 768);

    final split = splitForNative(
      'grid grid-cols-2 md:grid-cols-4 gap-4 items-center text-[15px] font-semibold truncate [&_p]:leading-relaxed data-[state=open]:bg-surface',
      inheritedText: 'text-sm text-foreground',
      data: {'state': 'open'},
    );
    expect(split.display, 'grid');
    expect(split.grid?.columns, {'': 2, 'md': 4});
    expect(split.grid?.columnGap[''], 16);
    expect(split.grid?.alignItems[''], 'center');
    expect(split.lines, 1);
    expect(split.weight, 600);
    expect(split.text, contains('leading-[1.4285714285714286]'));
    expect(split.text, contains('text-foreground'));
    expect(split.text, contains('text-[15px]'));
    expect(split.view, contains('!bg-surface'));
    expect(split.descendants['p'], 'leading-relaxed');
    expect(split.lineHeight[''], closeTo(15 * (1.25 / 0.875), 1e-6));
  });
}
