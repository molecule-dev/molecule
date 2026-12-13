package dev.molecule

import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Crop region data describing the selected area and transformations. */
data class CropData(
  val x: Double,
  val y: Double,
  val width: Double,
  val height: Double,
  val rotate: Double = 0.0,
  val scaleX: Double = 1.0,
  val scaleY: Double = 1.0,
)

/** Output options for generating the cropped image export specification. */
data class CropOutputOptions(
  val width: Int? = null,
  val height: Int? = null,
  val fillColor: String = "transparent",
  val quality: Double = 1.0,
)

/** Configuration options for creating an image cropper. */
data class CropperOptions(
  val src: String,
  val imageWidth: Double = 1000.0,
  val imageHeight: Double = 1000.0,
  val aspectRatio: Double? = null,
  val minWidth: Double? = null,
  val minHeight: Double? = null,
  val maxWidth: Double? = null,
  val maxHeight: Double? = null,
  val circular: Boolean = false,
  val guides: Boolean? = null,
)

/** Portable crop export specification describing source crop box, output size, and transforms. */
data class CroppedImageSpec(
  val src: String,
  val sourceX: Double,
  val sourceY: Double,
  val sourceWidth: Double,
  val sourceHeight: Double,
  val outputWidth: Int,
  val outputHeight: Int,
  val rotate: Double,
  val scaleX: Double,
  val scaleY: Double,
  val fillColor: String,
  val quality: Double,
  val circular: Boolean,
)

/** Live cropper instance contract (`@molecule/app-image-crop`). */
interface CropperInstance {
  fun getCroppedSpec(options: CropOutputOptions? = null): CroppedImageSpec

  fun getCropData(): CropData

  fun setCropData(data: CropData)

  fun reset()

  fun rotate(degrees: Double)

  fun zoom(ratio: Double)

  fun flipHorizontal()

  fun flipVertical()

  fun setScaleX(value: Double)

  fun setScaleY(value: Double)

  fun getZoom(): Double

  fun isDestroyed(): Boolean

  fun destroy()
}

/** Image crop provider contract (`@molecule/app-image-crop`). */
interface ImageCropProvider {
  val name: String

  fun createCropper(options: CropperOptions): CropperInstance
}

/** Registry bond key for `@molecule/app-image-crop`. */
val imageCropKey = Key<ImageCropProvider>("image-crop")

/** Returns the bonded image crop provider or throws the standard contract error. */
fun Registry.requireImageCropProvider(): ImageCropProvider =
  get(imageCropKey)
    ?: error("ImageCrop provider not configured. Bond an image-crop provider first.")

/** Provider-level configuration defaults for `@molecule/app-image-crop-cropperjs`. */
data class CropperjsConfig(
  val guides: Boolean = true,
  val background: Boolean = true,
  val viewMode: Int = 1,
) {
  init {
    require(viewMode in 0..3) { "viewMode must be between 0 and 3, got $viewMode" }
  }
}

/** Resolved effective cropperjs options (per-cropper `guides` overrides provider config). */
data class ResolvedCropperjsOptions(
  val viewMode: Int,
  val guides: Boolean,
  val background: Boolean,
  val autoCrop: Boolean = true,
  val aspectRatio: Double? = null,
  val minCropBoxWidth: Double? = null,
  val minCropBoxHeight: Double? = null,
)

/** Resolves effective cropperjs constructor options from core options and provider defaults. */
fun resolveCropperjsOptions(
  options: CropperOptions,
  config: CropperjsConfig = CropperjsConfig(),
): ResolvedCropperjsOptions =
  ResolvedCropperjsOptions(
    viewMode = config.viewMode,
    guides = options.guides ?: config.guides,
    background = config.background,
    autoCrop = true,
    aspectRatio = options.aspectRatio?.takeIf { it.isFinite() && it > 0.0 },
    minCropBoxWidth = options.minWidth?.takeIf { it.isFinite() && it > 0.0 },
    minCropBoxHeight = options.minHeight?.takeIf { it.isFinite() && it > 0.0 },
  )

/** Normalizes an angle in degrees to `[0.0, 360.0)`. */
fun normalizeCropRotation(degrees: Double): Double {
  if (!degrees.isFinite()) return 0.0
  val wrapped = ((degrees % 360.0) + 360.0) % 360.0
  return if (wrapped == 360.0) 0.0 else wrapped
}

/**
 * Clamps crop box geometry to optional image bounds while preserving aspect ratio locking
 * and minimum crop dimensions.
 */
fun clampCropData(
  data: CropData,
  imageWidth: Double,
  imageHeight: Double,
  aspectRatio: Double? = null,
  minWidth: Double? = null,
  minHeight: Double? = null,
  clampToBounds: Boolean = true,
): CropData {
  val safeImgW = if (imageWidth.isFinite() && imageWidth > 0.0) imageWidth else 1.0
  val safeImgH = if (imageHeight.isFinite() && imageHeight > 0.0) imageHeight else 1.0
  val ratio = aspectRatio?.takeIf { it.isFinite() && it > 0.0 }
  val minW = minWidth?.takeIf { it.isFinite() && it > 0.0 } ?: 1.0
  val minH = minHeight?.takeIf { it.isFinite() && it > 0.0 } ?: 1.0

  var w = if (data.width.isFinite() && data.width > 0.0) data.width else minW
  var h = if (data.height.isFinite() && data.height > 0.0) data.height else minH

  if (ratio != null) {
    h = w / ratio
    if (w < minW) {
      w = minW
      h = w / ratio
    }
    if (h < minH) {
      h = minH
      w = h * ratio
    }
    if (clampToBounds) {
      if (w > safeImgW) {
        w = safeImgW
        h = w / ratio
      }
      if (h > safeImgH) {
        h = safeImgH
        w = h * ratio
      }
    }
  } else {
    w = max(w, minW)
    h = max(h, minH)
    if (clampToBounds) {
      w = min(w, safeImgW)
      h = min(h, safeImgH)
    }
  }

  var x = if (data.x.isFinite()) data.x else 0.0
  var y = if (data.y.isFinite()) data.y else 0.0
  if (clampToBounds) {
    x = x.coerceIn(0.0, max(0.0, safeImgW - w))
    y = y.coerceIn(0.0, max(0.0, safeImgH - h))
  }

  val sx = if (data.scaleX.isFinite() && data.scaleX != 0.0) data.scaleX else 1.0
  val sy = if (data.scaleY.isFinite() && data.scaleY != 0.0) data.scaleY else 1.0

  return CropData(
    x = x,
    y = y,
    width = w,
    height = h,
    rotate = normalizeCropRotation(data.rotate),
    scaleX = sx,
    scaleY = sy,
  )
}

/** Computes the initial centered auto-crop region for an image. */
fun computeInitialCropData(
  imageWidth: Double,
  imageHeight: Double,
  aspectRatio: Double? = null,
  autoCropArea: Double = 0.8,
  minWidth: Double? = null,
  minHeight: Double? = null,
): CropData {
  val safeW = if (imageWidth.isFinite() && imageWidth > 0.0) imageWidth else 1.0
  val safeH = if (imageHeight.isFinite() && imageHeight > 0.0) imageHeight else 1.0
  val area = autoCropArea.coerceIn(0.1, 1.0)
  val ratio = aspectRatio?.takeIf { it.isFinite() && it > 0.0 }

  val targetW: Double
  val targetH: Double
  if (ratio != null) {
    val maxW = safeW * area
    val maxH = safeH * area
    if (maxW / ratio <= maxH) {
      targetW = maxW
      targetH = maxW / ratio
    } else {
      targetH = maxH
      targetW = maxH * ratio
    }
  } else {
    targetW = safeW * area
    targetH = safeH * area
  }

  val x = (safeW - targetW) / 2.0
  val y = (safeH - targetH) / 2.0
  return clampCropData(
    data = CropData(x = x, y = y, width = targetW, height = targetH),
    imageWidth = safeW,
    imageHeight = safeH,
    aspectRatio = ratio,
    minWidth = minWidth,
    minHeight = minHeight,
    clampToBounds = true,
  )
}

/**
 * Resolves output pixel dimensions enforcing explicit output overrides, aspect ratio preservation
 * when only one output dimension is requested, and min/max output bounds (`maxWidth`/`maxHeight`
 * are enforced at export time as in Cropper.js).
 */
fun resolveCroppedOutputDimensions(
  cropWidth: Double,
  cropHeight: Double,
  output: CropOutputOptions? = null,
  minWidth: Double? = null,
  minHeight: Double? = null,
  maxWidth: Double? = null,
  maxHeight: Double? = null,
): Pair<Int, Int> {
  val srcW = if (cropWidth.isFinite() && cropWidth > 0.0) cropWidth else 1.0
  val srcH = if (cropHeight.isFinite() && cropHeight > 0.0) cropHeight else 1.0
  val ratio = srcW / srcH

  var outW: Double
  var outH: Double
  when {
    output?.width != null && output.height != null -> {
      outW = output.width.coerceAtLeast(1).toDouble()
      outH = output.height.coerceAtLeast(1).toDouble()
    }
    output?.width != null -> {
      outW = output.width.coerceAtLeast(1).toDouble()
      outH = outW / ratio
    }
    output?.height != null -> {
      outH = output.height.coerceAtLeast(1).toDouble()
      outW = outH * ratio
    }
    else -> {
      outW = srcW
      outH = srcH
    }
  }

  val effMinW = minWidth?.takeIf { it.isFinite() && it > 0.0 }
  val effMinH = minHeight?.takeIf { it.isFinite() && it > 0.0 }
  val effMaxW = maxWidth?.takeIf { it.isFinite() && it > 0.0 }
  val effMaxH = maxHeight?.takeIf { it.isFinite() && it > 0.0 }

  if (effMinW != null && outW < effMinW) {
    val scale = effMinW / outW
    outW = effMinW
    outH *= scale
  }
  if (effMinH != null && outH < effMinH) {
    val scale = effMinH / outH
    outH = effMinH
    outW *= scale
  }
  if (effMaxW != null && outW > effMaxW) {
    val scale = effMaxW / outW
    outW = effMaxW
    outH *= scale
  }
  if (effMaxH != null && outH > effMaxH) {
    val scale = effMaxH / outH
    outH = effMaxH
    outW *= scale
  }

  return outW.roundToInt().coerceAtLeast(1) to outH.roundToInt().coerceAtLeast(1)
}

/** Cropper.js-compatible image cropper instance (`@molecule/app-image-crop-cropperjs`). */
class CropperJsInstance(
  val options: CropperOptions,
  val resolvedConfig: ResolvedCropperjsOptions,
) : CropperInstance {
  private val clampToBounds = resolvedConfig.viewMode >= 1
  private val initialData =
    computeInitialCropData(
      imageWidth = options.imageWidth,
      imageHeight = options.imageHeight,
      aspectRatio = resolvedConfig.aspectRatio,
      minWidth = resolvedConfig.minCropBoxWidth,
      minHeight = resolvedConfig.minCropBoxHeight,
    )
  private var currentData: CropData = initialData
  private var zoomLevel: Double = 1.0
  private var destroyed: Boolean = false

  private fun requireActive() {
    check(!destroyed) { "Cropper instance has been destroyed." }
  }

  override fun getCroppedSpec(options: CropOutputOptions?): CroppedImageSpec {
    requireActive()
    val effective = options ?: CropOutputOptions()
    val (outW, outH) =
      resolveCroppedOutputDimensions(
        cropWidth = currentData.width,
        cropHeight = currentData.height,
        output = effective,
        minWidth = this.options.minWidth,
        minHeight = this.options.minHeight,
        maxWidth = this.options.maxWidth,
        maxHeight = this.options.maxHeight,
      )
    return CroppedImageSpec(
      src = this.options.src,
      sourceX = currentData.x,
      sourceY = currentData.y,
      sourceWidth = currentData.width,
      sourceHeight = currentData.height,
      outputWidth = outW,
      outputHeight = outH,
      rotate = currentData.rotate,
      scaleX = currentData.scaleX,
      scaleY = currentData.scaleY,
      fillColor = effective.fillColor,
      quality = effective.quality.coerceIn(0.0, 1.0),
      circular = this.options.circular,
    )
  }

  override fun getCropData(): CropData {
    requireActive()
    return currentData
  }

  override fun setCropData(data: CropData) {
    requireActive()
    currentData =
      clampCropData(
        data = data,
        imageWidth = options.imageWidth,
        imageHeight = options.imageHeight,
        aspectRatio = resolvedConfig.aspectRatio,
        minWidth = resolvedConfig.minCropBoxWidth,
        minHeight = resolvedConfig.minCropBoxHeight,
        clampToBounds = clampToBounds,
      )
  }

  override fun reset() {
    requireActive()
    currentData = initialData
    zoomLevel = 1.0
  }

  override fun rotate(degrees: Double) {
    requireActive()
    if (!degrees.isFinite()) return
    currentData = currentData.copy(rotate = normalizeCropRotation(currentData.rotate + degrees))
  }

  override fun zoom(ratio: Double) {
    requireActive()
    if (!ratio.isFinite()) return
    val factor = (1.0 + ratio).coerceIn(0.1, 10.0)
    val nextZoom = (zoomLevel * factor).coerceIn(0.1, 10.0)
    val effectiveScale = zoomLevel / nextZoom
    zoomLevel = nextZoom

    val centerX = currentData.x + currentData.width / 2.0
    val centerY = currentData.y + currentData.height / 2.0
    val nextW = currentData.width * effectiveScale
    val nextH = currentData.height * effectiveScale
    currentData =
      clampCropData(
        data =
          currentData.copy(
            x = centerX - nextW / 2.0,
            y = centerY - nextH / 2.0,
            width = nextW,
            height = nextH,
          ),
        imageWidth = options.imageWidth,
        imageHeight = options.imageHeight,
        aspectRatio = resolvedConfig.aspectRatio,
        minWidth = resolvedConfig.minCropBoxWidth,
        minHeight = resolvedConfig.minCropBoxHeight,
        clampToBounds = clampToBounds,
      )
  }

  override fun flipHorizontal() {
    requireActive()
    currentData = currentData.copy(scaleX = -currentData.scaleX)
  }

  override fun flipVertical() {
    requireActive()
    currentData = currentData.copy(scaleY = -currentData.scaleY)
  }

  override fun setScaleX(value: Double) {
    requireActive()
    if (!value.isFinite() || value == 0.0) return
    currentData = currentData.copy(scaleX = value)
  }

  override fun setScaleY(value: Double) {
    requireActive()
    if (!value.isFinite() || value == 0.0) return
    currentData = currentData.copy(scaleY = value)
  }

  override fun getZoom(): Double {
    requireActive()
    return zoomLevel
  }

  override fun isDestroyed(): Boolean = destroyed

  override fun destroy() {
    destroyed = true
  }
}

/** Cropper.js image crop provider (`@molecule/app-image-crop-cropperjs`). */
class CropperJsImageCropProvider(
  val config: CropperjsConfig = CropperjsConfig(),
) : ImageCropProvider {
  override val name: String = "cropperjs"

  override fun createCropper(options: CropperOptions): CropperInstance =
    CropperJsInstance(
      options = options,
      resolvedConfig = resolveCropperjsOptions(options, config),
    )
}

/** Creates a Cropper.js image crop provider with optional defaults. */
fun createCropperJsProvider(config: CropperjsConfig = CropperjsConfig()): ImageCropProvider = CropperJsImageCropProvider(config)
