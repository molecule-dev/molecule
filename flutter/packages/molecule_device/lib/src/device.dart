import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:device_info_plus/device_info_plus.dart';
import 'package:flutter/services.dart';
import 'package:geolocator/geolocator.dart';
import 'package:image_picker/image_picker.dart';
import 'package:molecule_core/molecule_core.dart';

enum Impact { light, medium, heavy, selection }

enum Transport { wifi, mobile, ethernet, vpn, bluetooth, satellite, other }

typedef Coordinates = ({double latitude, double longitude, double accuracy});

abstract interface class DeviceProvider {
  Future<Map<String, Object?>> info();
  Future<Set<Transport>> network();
  Stream<Set<Transport>> get changes;
  Future<Coordinates> location();
  Future<Uint8List?> capture({bool selfie});
  Future<void> impact(Impact strength);
  Future<void> copy(String text);
  Future<String?> paste();
}

const device = Bond<DeviceProvider>('device');

class PlatformDevice implements DeviceProvider {
  @override
  Future<Map<String, Object?>> info() async =>
      Map.unmodifiable((await DeviceInfoPlugin().deviceInfo).data);
  Set<Transport> _types(List<ConnectivityResult> status) => {
    for (final r in status)
      if (r != ConnectivityResult.none)
        Transport.values.asNameMap()[r.name] ?? Transport.other,
  };
  @override
  Future<Set<Transport>> network() async =>
      _types(await Connectivity().checkConnectivity());
  @override
  Stream<Set<Transport>> get changes =>
      Connectivity().onConnectivityChanged.map(_types);
  @override
  Future<Coordinates> location() async {
    if (!await Geolocator.isLocationServiceEnabled())
      throw StateError('Location services unavailable');
    var permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied)
      permission = await Geolocator.requestPermission();
    if (permission == LocationPermission.denied ||
        permission == LocationPermission.deniedForever)
      throw StateError('Location permission denied');
    final p = await Geolocator.getCurrentPosition();
    return (latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy);
  }

  @override
  Future<Uint8List?> capture({bool selfie = false}) async {
    final file = await ImagePicker().pickImage(
      source: ImageSource.camera,
      preferredCameraDevice: selfie ? CameraDevice.front : CameraDevice.rear,
    );
    return file?.readAsBytes();
  }

  @override
  Future<void> impact(Impact strength) => switch (strength) {
    Impact.light => HapticFeedback.lightImpact(),
    Impact.medium => HapticFeedback.mediumImpact(),
    Impact.heavy => HapticFeedback.heavyImpact(),
    Impact.selection => HapticFeedback.selectionClick(),
  };
  @override
  Future<void> copy(String text) =>
      Clipboard.setData(ClipboardData(text: text));
  @override
  Future<String?> paste() async =>
      (await Clipboard.getData(Clipboard.kTextPlain))?.text;
}
