import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  const home = 'https://example.test/app';
  test('Preview tracks app navigations, cache keys, replace redirects and branching history', () {
    final p = IframePreviewProvider();
    addTearDown(p.dispose);
    final states = <PreviewState>[];
    final detach = p.subscribe(states.add);
    expect(p.state.canGoBack, isFalse);
    p.setUrl(home);
    p.setUrl(home);
    expect(states.length, 1);
    expect(p.state.isLoading, isTrue);
    p.notifyLoaded();
    expect(p.state.isConnected, isTrue);
    final url = withCacheBuster('$home/feed?a=1&a=2#header', timestamp: 45);
    expect(url, '$home/feed?a=1&a=2&_r=45#header');
    p.recordNavigation(url);
    expect(p.state.currentUrl, '$home/feed?a=1&a=2#header');
    expect(p.state.url, home);
    p.recordNavigation('$home/news');
    p.back();
    p.recordNavigation('$home/redirect', replace: true);
    expect(p.state.canGoForward, isTrue);
    p.forward();
    expect(p.state.currentUrl, '$home/news');
    p.back();
    expect(p.state.currentUrl, '$home/redirect');
    p.recordNavigation('$home/new');
    expect(p.state.canGoForward, isFalse);
    expect(p.state.loadNonce, 1);
    p.notifyError('unavailable');
    expect(p.state.error, 'unavailable');
    p.refresh();
    expect(p.state.url, '$home/new');
    expect(p.state.error, isNull);
    expect(p.state.loadNonce, 2);
    expect(p.refreshKey, 1);
    detach();
    final count = states.length;
    p.refresh();
    expect(states.length, count);
  });
  test('Preview frame selection, relative paths and external opening use the validated current location', () async {
    final opened = <Uri>[];
    final p = IframePreviewProvider(
      defaultUrl: '$home/',
      defaultDevice: DeviceFrame.mobile,
      launch: (uri) async {
        opened.add(uri);
        return true;
      },
    );
    addTearDown(p.dispose);
    expect(p.state.device, DeviceFrame.mobile);
    p.setDevice(DeviceFrame.tablet);
    p.navigateTo('/settings');
    expect(p.state.device, DeviceFrame.tablet);
    expect(p.state.currentUrl, '$home/settings');
    for (final path in [
      'data:text/plain,example',
      'file:///tmp',
      'javascript:void(0)',
      '//example.test',
      'invalid',
      'https://user@example.test/',
    ]) {
      p.recordNavigation(path);
      p.setUrl(path);
    }
    expect(p.state.currentUrl, '$home/settings');
    p.recordNavigation('$home/current?_r=123');
    expect(await p.openExternal(), isTrue);
    expect(opened.single, Uri.parse('$home/current'));
    expect(stripCacheBuster('relative?_r=3'), 'relative?_r=3');
  });
}
