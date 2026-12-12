import 'dart:async';

import 'package:intl/date_symbol_data_local.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

class ExifData {
  const ExifData({
    this.make,
    this.model,
    this.lensModel,
    this.fNumber,
    this.exposureTime,
    this.iso,
    this.focalLength,
    this.focalLength35mm,
    this.dateTimeOriginal,
    this.gpsLatitude,
    this.gpsLongitude,
    this.orientation,
    this.software,
    this.copyright,
  });
  final String? make, model, lensModel, software, copyright;
  final num? fNumber,
      exposureTime,
      iso,
      focalLength,
      focalLength35mm,
      gpsLatitude,
      gpsLongitude;
  final int? orientation;
  final Object? dateTimeOriginal;
}

String? formatCamera(String? make, String? model) {
  final brand = make?.trim() ?? '', name = model?.trim() ?? '';
  if (name.isEmpty) return brand.isEmpty ? null : brand;
  return name.toLowerCase().startsWith(brand.toLowerCase())
      ? name
      : '$brand $name';
}

String? _digits(num? n) {
  if (n == null || !n.isFinite || n <= 0) return null;
  return ((n * 10).round() / 10)
      .toStringAsFixed(1)
      .replaceFirst(RegExp(r'\.0$'), '');
}

String? formatApertureNumber(num? value) => _digits(value);
String? formatFocalLengthNumber(num? value) => _digits(value);
String? formatIsoNumber(num? value) =>
    value == null || !value.isFinite || value <= 0
    ? null
    : value.round().toString();
String? formatShutterNumber(num? seconds) {
  if (seconds == null || !seconds.isFinite || seconds <= 0) return null;
  return seconds < 1 ? '1/${(1 / seconds).round()}' : _digits(seconds);
}

String? _notation(String key, String? digits, String fallback) => digits == null
    ? null
    : t(
        'exifPanel.value.$key',
        values: {'value': digits},
        defaultValue: fallback,
      );
String? formatAperture(num? n) =>
    _notation('aperture', formatApertureNumber(n), 'f/{{value}}');
String? formatIso(num? n) =>
    _notation('iso', formatIsoNumber(n), 'ISO {{value}}');
String? formatShutter(num? n) =>
    _notation('shutter', formatShutterNumber(n), '{{value}} s');
String? formatFocalLength(num? n) =>
    _notation('focalLength', formatFocalLengthNumber(n), '{{value}} mm');

String? formatDms(num? value, {required bool latitude}) {
  if (value == null || !value.isFinite) return null;
  final direction = latitude
      ? (value < 0 ? 'S' : 'N')
      : (value < 0 ? 'W' : 'E');
  final degrees = value.abs().floor();
  final fractional = (value.abs() - degrees) * 60;
  final minutes = fractional.floor();
  final seconds = ((fractional - minutes) * 6000).round() / 100;
  return """$degrees° $minutes' ${seconds.toStringAsFixed(2)}" $direction""";
}

String? formatGps(num? latitude, num? longitude) {
  final lat = formatDms(latitude, latitude: true),
      lon = formatDms(longitude, latitude: false);
  return lat == null || lon == null ? null : '$lat, $lon';
}

Uri? buildMapLink(num? latitude, num? longitude) {
  if (latitude == null ||
      longitude == null ||
      !latitude.isFinite ||
      !longitude.isFinite)
    return null;
  final lat = latitude.toStringAsFixed(6), lon = longitude.toStringAsFixed(6);
  return Uri.https('www.openstreetmap.org', '/', {
    'mlat': lat,
    'mlon': lon,
  }).replace(fragment: 'map=15/$lat/$lon');
}

String? formatExifTimestamp(Object? value, {String? locale}) {
  final date = switch (value) {
    DateTime d => d,
    String s => DateTime.tryParse(s),
    num n when n.isFinite && n.abs() <= 8640000000000000 =>
      DateTime.fromMillisecondsSinceEpoch(n.toInt()),
    _ => null,
  };
  if (date == null) return null;
  unawaited(initializeDateFormatting());
  return DateFormat.yMd(dateLocale(locale ?? translations.locale))
      .add_jms()
      .format(date.toLocal());
}

class ExifPanel extends StatelessWidget {
  const ExifPanel({
    super.key,
    required this.exif,
    this.compact = false,
    this.showGps = true,
    this.heading,
    this.openMap,
  });
  final ExifData exif;
  final bool compact, showGps;
  final String? heading;
  final ValueChanged<Uri>? openMap;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final style = Theme.of(context).textTheme,
          theme = MoleculeTheme.of(context);
      final camera = formatCamera(exif.make, exif.model);
      final exposure = [
        ?formatAperture(exif.fNumber),
        ?formatShutter(exif.exposureTime),
        ?formatIso(exif.iso),
        ?formatFocalLength(exif.focalLength),
      ].join(' · ');
      final url = showGps
          ? buildMapLink(exif.gpsLatitude, exif.gpsLongitude)
          : null;
      final rows = <({String key, String label, String? value})>[
        (key: 'camera', label: 'Camera', value: camera),
        (key: 'lens', label: 'Lens', value: exif.lensModel),
        (key: 'exposure', label: 'Exposure', value: exposure),
        if (exif.focalLength35mm != exif.focalLength)
          (
            key: 'focalLength35mm',
            label: '35 mm equivalent',
            value: formatFocalLength(exif.focalLength35mm),
          ),
        if (url != null)
          (
            key: 'gps',
            label: 'GPS',
            value: formatGps(exif.gpsLatitude, exif.gpsLongitude),
          ),
        (
          key: 'timestamp',
          label: 'Captured',
          value: formatExifTimestamp(exif.dateTimeOriginal),
        ),
        (key: 'software', label: 'Software', value: exif.software),
        (key: 'copyright', label: 'Copyright', value: exif.copyright),
      ];
      return Semantics(
        container: true,
        label: t('exifPanel.aria.region', defaultValue: 'EXIF metadata'),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: compact ? theme.smallGap : theme.gap,
          children: [
            Text(
              t('exifPanel.eyebrow', defaultValue: 'Frame metadata'),
              style: style.labelSmall,
            ),
            Semantics(
              header: true,
              child: Text(
                heading ?? t('exifPanel.heading', defaultValue: 'EXIF'),
                style: compact ? style.titleSmall : style.titleMedium,
              ),
            ),
            for (final row in rows)
              if (row.value?.trim().isNotEmpty == true)
                Wrap(
                  spacing: theme.gap,
                  crossAxisAlignment: WrapCrossAlignment.center,
                  children: [
                    Text(
                      t('exifPanel.${row.key}', defaultValue: row.label),
                      style: compact ? style.labelSmall : style.labelMedium,
                    ),
                    if (row.key == 'gps' && url != null)
                      TextButton(
                        onPressed: () {
                          if (openMap != null) {
                            openMap!(url);
                          } else {
                            unawaited(launchUrl(url));
                          }
                        },
                        child: Text(row.value!),
                      )
                    else
                      Text(
                        row.value!.trim(),
                        style: compact ? style.bodySmall : style.bodyMedium,
                      ),
                  ],
                ),
          ],
        ),
      );
    },
  );
}
