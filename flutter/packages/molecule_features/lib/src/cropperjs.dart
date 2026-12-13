import 'crop.dart';

/// Provider defaults for `@molecule/app-image-crop-cropperjs`.
class CropperJsConfig {
  const CropperJsConfig({
    this.guides = true,
    this.background = true,
    this.viewMode = 1,
  });
  final bool guides;
  final bool background;
  final int viewMode;
}

/// Export options for `getCroppedCanvas(...)` (intentionally omits encode-time `quality`).
class CropperCanvasOptions {
  const CropperCanvasOptions({
    this.width,
    this.height,
    this.fillColor,
    this.minWidth,
    this.minHeight,
    this.maxWidth,
    this.maxHeight,
    this.quality,
  });
  final int? width, height, minWidth, minHeight, maxWidth, maxHeight;
  final String? fillColor;
  final double? quality;
}

/// Maps [CropOptions] + [CropperJsConfig] into Cropper.js v1 constructor options.
Map<String, Object> toCropperJsOptions(
  CropOptions options, {
  CropperJsConfig config = const CropperJsConfig(),
}) => {
  'viewMode': config.viewMode,
  'guides': options.guides && config.guides,
  'background': config.background,
  'autoCrop': true,
  if (options.circular)
    'aspectRatio': 1.0
  else if (options.aspectRatio != null)
    'aspectRatio': options.aspectRatio!,
  if (options.minWidth > 1) 'minCropBoxWidth': options.minWidth,
  if (options.minHeight > 1) 'minCropBoxHeight': options.minHeight,
};

/// Maps [CropperCanvasOptions] into `cropper.getCroppedCanvas(...)` options without `quality`.
Map<String, Object> toGetCroppedCanvasOptions(CropperCanvasOptions options) => {
  if (options.width != null) 'width': options.width!,
  if (options.height != null) 'height': options.height!,
  if (options.fillColor != null) 'fillColor': options.fillColor!,
  if (options.minWidth != null) 'minWidth': options.minWidth!,
  if (options.minHeight != null) 'minHeight': options.minHeight!,
  if (options.maxWidth != null) 'maxWidth': options.maxWidth!,
  if (options.maxHeight != null) 'maxHeight': options.maxHeight!,
};
