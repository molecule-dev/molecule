import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

enum DeviceFrame { none, mobile, tablet, desktop }

typedef PreviewState = ({
  String url,
  String currentUrl,
  bool isLoading,
  DeviceFrame device,
  String? error,
  bool isConnected,
  bool canGoBack,
  bool canGoForward,
  int loadNonce,
});
Uri? _valid(String text) {
  final uri = Uri.tryParse(text);
  if (uri == null ||
      !['https', 'http'].contains(uri.scheme) ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty)
    return null;
  return uri;
}

String stripCacheBuster(String url) {
  final uri = _valid(url);
  if (uri == null || !uri.queryParameters.containsKey('_r')) return url;
  final parts = uri.query
      .split('&')
      .where((part) => Uri.decodeQueryComponent(part.split('=').first) != '_r')
      .join('&');
  final base = url.split(RegExp('[?#]')).first;
  return '$base${parts.isEmpty ? "" : "?$parts"}${uri.hasFragment ? "#${uri.fragment}" : ""}';
}

String withCacheBuster(String url, {int? timestamp}) {
  final clean = stripCacheBuster(url);
  final split = clean.indexOf('#');
  final path = split < 0 ? clean : clean.substring(0, split);
  return '$path${path.contains("?") ? "&" : "?"}_r=${timestamp ?? DateTime.now().millisecondsSinceEpoch}${split < 0 ? "" : clean.substring(split)}';
}

abstract interface class PreviewProvider implements Listenable {
  PreviewState get state;
  void setUrl(String url);
  void refresh();
  void setDevice(DeviceFrame device);
  void navigateTo(String path);
  void recordNavigation(String url, {bool replace});
  void back();
  void forward();
  Future<bool> openExternal();
  VoidCallback subscribe(ValueChanged<PreviewState> listener);
}

const previewBond = Bond<PreviewProvider>('live-preview');

class IframePreviewProvider extends ChangeNotifier implements PreviewProvider {
  IframePreviewProvider({
    String defaultUrl = '',
    DeviceFrame defaultDevice = DeviceFrame.none,
    Future<bool> Function(Uri)? launch,
  }) : _url = defaultUrl,
       _current = defaultUrl,
       _device = defaultDevice,
       _launch =
           launch ??
           ((uri) => launchUrl(
             uri,
             mode: LaunchMode.externalApplication,
             webOnlyWindowName: '_blank',
           )) {
    if (defaultUrl.isNotEmpty && _valid(defaultUrl) == null)
      throw ArgumentError.value(defaultUrl);
  }
  final Future<bool> Function(Uri) _launch;
  String _url, _current;
  String? _lastSet, _error;
  DeviceFrame _device;
  int _nonce = 0, _index = -1, _refresh = 0, _render = 0;
  bool _loading = false, _connected = false;
  final _history = <String>[];
  String get name => 'iframe';
  int get refreshKey => _refresh;
  int get renderKey => _render;
  PreviewState get state => (
    url: _url,
    currentUrl: _current,
    isLoading: _loading,
    device: _device,
    error: _error,
    isConnected: _connected,
    canGoBack: _index > 0,
    canGoForward: _index < _history.length - 1,
    loadNonce: _nonce,
  );
  void _push(String url, bool replace) {
    if (replace && _index >= 0) {
      _history[_index] = url;
      return;
    }
    _history.removeRange(_index + 1, _history.length);
    if (_index >= 0 && _history[_index] == url) return;
    _history.add(url);
    _index++;
  }

  void _load(String url) {
    _current = _url = url;
    _nonce++;
    _render++;
    _loading = true;
    _error = null;
    notifyListeners();
  }

  void setUrl(String url) {
    if (_valid(url) == null || url == _lastSet) return;
    _lastSet = url;
    _push(url, false);
    _load(url);
  }

  void recordNavigation(String url, {bool replace = false}) {
    if (_valid(url) == null) return;
    final clean = stripCacheBuster(url);
    if (clean == _current) return;
    _push(clean, replace);
    _current = clean;
    notifyListeners();
  }

  void refresh() {
    _refresh++;
    _load(_current);
  }

  void setDevice(DeviceFrame device) {
    _device = device;
    notifyListeners();
  }

  void navigateTo(String path) {
    final base = _url
        .split(RegExp('[?#]'))
        .first
        .replaceFirst(RegExp(r'/+$'), '');
    setUrl('$base/${path.replaceFirst(RegExp(r"^/+"), "")}');
  }

  void _step(int delta) {
    final next = _index + delta;
    if (next < 0 || next >= _history.length) return;
    _index = next;
    _current = _history[next];
    _render++;
    notifyListeners();
  }

  void back() => _step(-1);
  void forward() => _step(1);
  void notifyLoaded() {
    _loading = false;
    _connected = true;
    _error = null;
    notifyListeners();
  }

  void notifyError(String error) {
    _loading = false;
    _error = error;
    notifyListeners();
  }

  Future<bool> openExternal() async {
    final uri = _valid(_current);
    return uri != null && await _launch(uri);
  }

  VoidCallback subscribe(ValueChanged<PreviewState> listener) {
    void emit() => listener(state);
    addListener(emit);
    return () => removeListener(emit);
  }
}
