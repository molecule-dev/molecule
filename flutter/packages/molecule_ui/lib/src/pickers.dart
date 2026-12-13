import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

typedef DateSpan = ({DateTime startDate, DateTime endDate});
typedef DatePreset = ({String label, DateSpan range});
const dateRangePickerBond = Bond<DateRangePickerProvider>('date-range-picker');

abstract interface class DateRangePickerProvider {
  String get name;
  DateSpanController createPicker({
    DateTime? startDate,
    DateTime? endDate,
    DateTime? minDate,
    DateTime? maxDate,
    List<DatePreset> presets,
    bool? singleDate,
    ValueChanged<DateSpan>? onChange,
  });
}

class DefaultDatePicker implements DateRangePickerProvider {
  const DefaultDatePicker({this.singleDate = false});
  final bool singleDate;
  @override
  String get name => 'default';
  @override
  DateSpanController createPicker({
    DateTime? startDate,
    DateTime? endDate,
    DateTime? minDate,
    DateTime? maxDate,
    List<DatePreset> presets = const [],
    bool? singleDate,
    ValueChanged<DateSpan>? onChange,
  }) => DateSpanController(
    startDate: startDate,
    endDate: endDate,
    minDate: minDate,
    maxDate: maxDate,
    presets: presets,
    singleDate: singleDate ?? this.singleDate,
    onChange: onChange,
  );
}

class DateSpanController extends ChangeNotifier {
  DateSpanController({
    DateTime? startDate,
    DateTime? endDate,
    this.minDate,
    this.maxDate,
    this.presets = const [],
    this.singleDate = false,
    this.onChange,
  }) {
    if (minDate != null && maxDate != null && minDate!.isAfter(maxDate!))
      throw ArgumentError('Inverted bounds');
    if (startDate != null && (singleDate || endDate != null))
      _value = _normalize((
        startDate: startDate,
        endDate: endDate ?? startDate,
      ));
  }
  final List<DatePreset> presets;
  final DateTime? minDate, maxDate;
  final bool singleDate;
  final ValueChanged<DateSpan>? onChange;
  DateSpan? _value;
  bool _open = false;
  bool get isOpen => _open;
  DateTime _clamp(DateTime day) {
    if (minDate != null && day.isBefore(minDate!)) return minDate!;
    if (maxDate != null && day.isAfter(maxDate!)) return maxDate!;
    return day;
  }

  DateSpan _normalize(DateSpan span) => (
    startDate: _clamp(span.startDate),
    endDate: _clamp(singleDate ? span.startDate : span.endDate),
  );
  DateSpan? getValue() => _value;
  void setValue(DateSpan span) {
    final next = _normalize(span);
    _value = next;
    notifyListeners();
    onChange?.call(next);
  }

  void clear() {
    _value = null;
    notifyListeners();
  }

  void open() {
    _open = true;
    notifyListeners();
  }

  void close() {
    _open = false;
    notifyListeners();
  }

  void destroy() => dispose();
  @override
  void dispose() {
    _value = null;
    _open = false;
    super.dispose();
  }
}

enum ColorFormat { hex, rgb, hsl }

const colorPickerBond = Bond<ColorPickerProvider>('color-picker');

abstract interface class ColorPickerProvider {
  String get name;
  ColorController createPicker({
    String? value,
    ColorFormat? format,
    List<String> presets,
    bool showAlpha,
    bool showInput,
    ValueChanged<String>? onChange,
  });
}

class DefaultColorPicker implements ColorPickerProvider {
  const DefaultColorPicker({this.format = ColorFormat.hex});
  final ColorFormat format;
  @override
  String get name => 'default';
  @override
  ColorController createPicker({
    String? value,
    ColorFormat? format,
    List<String> presets = const [],
    bool showAlpha = false,
    bool showInput = true,
    ValueChanged<String>? onChange,
  }) => ColorController(
    value: value ?? rgbToHex((r: 0, g: 0, b: 0)),
    format: format ?? this.format,
    presets: presets,
    showAlpha: showAlpha,
    showInput: showInput,
    onChange: onChange,
  );
}

class ColorController extends ChangeNotifier {
  ColorController({
    required String value,
    required ColorFormat format,
    this.presets = const [],
    this.showAlpha = false,
    this.showInput = true,
    this.onChange,
  }) : _value = value,
       _format = format;
  final List<String> presets;
  final bool showAlpha, showInput;
  final ValueChanged<String>? onChange;
  String _value;
  ColorFormat _format;
  String getValue() => _value;
  void setValue(String value) {
    _value = value;
    notifyListeners();
    onChange?.call(value);
  }

  ColorFormat getFormat() => _format;
  void setFormat(ColorFormat format) {
    _format = format;
    notifyListeners();
  }

  void destroy() => dispose();
}

typedef Rgb = ({int r, int g, int b});
bool isValidHex(String value) =>
    RegExp(r'^#?(?:[a-fA-F0-9]{3}|[a-fA-F0-9]{6})$').hasMatch(value.trim());
Rgb hexToRgb(String value) {
  if (!isValidHex(value)) return (r: 0, g: 0, b: 0);
  var digits = value.trim().replaceFirst('#', '');
  if (digits.length == 3) digits = digits.split('').map((s) => s + s).join();
  final n = int.parse(digits, radix: 16);
  return (r: n >> 16, g: n >> 8 & 255, b: n & 255);
}

String rgbToHex(Rgb color) =>
    '#${[color.r, color.g, color.b].map((n) => n.clamp(0, 255).toRadixString(16).padLeft(2, '0')).join()}';
Color rgbColor(Rgb rgb) => Color.fromARGB(
  255,
  rgb.r.clamp(0, 255),
  rgb.g.clamp(0, 255),
  rgb.b.clamp(0, 255),
);
HSVColor rgbToHsv(Rgb rgb) => HSVColor.fromColor(rgbColor(rgb));
Rgb hsvToRgb(HSVColor value) {
  final c = value.toColor().toARGB32();
  return (r: c >> 16 & 255, g: c >> 8 & 255, b: c & 255);
}
