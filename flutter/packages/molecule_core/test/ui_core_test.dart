import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  tearDown(reset);

  test(
    'molId, selectors and UI provider/classMap bonds work deterministically',
    () {
      expect(molId('button', 'login'), 'button-login');
      expect(molId('button', 'login', 'submit'), 'button-login-submit');
      expect(molIdProps('card-1'), {'data-mol-id': 'card-1'});
      expect(molSelector('card-1'), '[data-mol-id="card-1"]');
      expect(
        molSelectorPrefix('button-login'),
        '[data-mol-id^="button-login"]',
      );

      expect(hasUiProvider(), isFalse);
      expect(hasClassMap(), isFalse);
      expect(getClassMap, throwsStateError);

      setUiProvider(const UiProvider(name: 'flutter'));
      expect(hasUiProvider(), isTrue);
      expect(getUiProvider()?.name, 'flutter');

      final echo = createEchoClassMap();
      expect(echo.token('surface'), 'surface');
      expect(
        echo.resolve('bgColor', {'tone': 'primary', 'alpha': 10}),
        'bgColor(alpha=10,tone=primary)',
      );
      expect(
        echo.when({'on': 'hover'}).resolve('textColor', {'tone': 'primary'}),
        'when(on=hover):textColor(tone=primary)',
      );
      expect(
        echo.cn([
          'a',
          {'b': true, 'c': false},
          ['d'],
        ]),
        'a b d',
      );

      final extended = extendClassMap(
        echo,
        tokens: {'page': 'custom-page'},
        resolverOverrides: (base) => {
          'button': ([opts]) =>
              base.cn([base.resolve('button', opts), 'rounded']),
        },
      );
      setClassMap(extended);
      expect(hasClassMap(), isTrue);
      expect(getClassMap().token('page'), 'custom-page');
      expect(
        getClassMap().resolve('button', {'size': 'sm'}),
        'button(size=sm) rounded',
      );
      expect(defaultTypingPulse.peakAt, 0.4);
      expect(defaultTypingPulse.restAt, 0.8);
    },
  );

  test('moleculeSpinnerMarkSvg handles gradient, mono, custom ids and mutually exclusive a11y', () {
    final gradient = moleculeSpinnerMarkSvg(
      size: 24,
      gradientId: 'spin-1',
      ariaLabel: 'Loading <data> & "items"',
    );
    expect(gradient, contains('width="24" height="24"'));
    expect(gradient, contains('id="spin-1"'));
    expect(gradient, contains('url(#spin-1-a0)'));
    expect(
      gradient,
      contains(
        'role="status" aria-label="Loading &lt;data&gt; &amp; &quot;items&quot;"',
      ),
    );
    expect(gradient, isNot(contains('aria-hidden')));

    final mono = moleculeSpinnerMarkSvg(
      paint: MoleculeSpinnerPaint.mono,
      className: 'mol-spin',
    );
    expect(mono, contains('stroke="currentColor"'));
    expect(mono, isNot(contains('<defs>')));
    expect(mono, contains('aria-hidden="true"'));
    expect(mono, isNot(contains('role="status"')));
    expect(mono, contains('class="mol-spin"'));
  });
}
