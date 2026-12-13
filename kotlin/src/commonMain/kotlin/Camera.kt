package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.JsonElement

enum class CameraPermission(
  val wire: String,
) {
  Granted("granted"),
  Denied("denied"),
  Prompt("prompt"),
}

enum class CameraSource(
  val wire: String,
) {
  Camera("camera"),
  Photos("photos"),
  Prompt("prompt"),
}

enum class CameraDirection(
  val wire: String,
) {
  Front("front"),
  Rear("rear"),
}

enum class CameraImageFormat(
  val wire: String,
) {
  Jpeg("jpeg"),
  Png("png"),
  Webp("webp"),
}

enum class CameraResultType(
  val wire: String,
) {
  Base64("base64"),
  DataUrl("dataUrl"),
  Uri("uri"),
}

enum class VideoCaptureQuality(
  val wire: String,
) {
  Low("low"),
  Medium("medium"),
  High("high"),
}

data class PhotoOptions(
  val source: CameraSource? = null,
  val direction: CameraDirection? = null,
  val quality: Int? = null,
  val allowEditing: Boolean? = null,
  val resultType: CameraResultType? = null,
  val saveToGallery: Boolean? = null,
  val width: Int? = null,
  val height: Int? = null,
  val format: CameraImageFormat? = null,
  val promptLabelHeader: String? = null,
  val promptLabelPhoto: String? = null,
  val promptLabelPicture: String? = null,
  val promptLabelCancel: String? = null,
)

data class PickPhotosOptions(
  val direction: CameraDirection? = null,
  val quality: Int? = null,
  val allowEditing: Boolean? = null,
  val resultType: CameraResultType? = null,
  val saveToGallery: Boolean? = null,
  val width: Int? = null,
  val height: Int? = null,
  val format: CameraImageFormat? = null,
  val limit: Int? = null,
)

data class CapturedPhoto(
  val base64: String? = null,
  val dataUrl: String? = null,
  val uri: String? = null,
  val webPath: String? = null,
  val format: CameraImageFormat,
  val savedToGallery: Boolean? = null,
  val exifData: Map<String, JsonElement>? = null,
)

data class VideoCaptureOptions(
  val duration: Int? = null,
  val quality: VideoCaptureQuality? = null,
  val direction: CameraDirection? = null,
)

data class CapturedVideo(
  val uri: String,
  val webPath: String? = null,
  val duration: Double? = null,
  val mimeType: String? = null,
)

data class CameraPreviewPosition(
  val x: Int,
  val y: Int,
)

data class CameraPreviewOptions(
  val parentId: String,
  val direction: CameraDirection? = null,
  val width: Int? = null,
  val height: Int? = null,
  val position: CameraPreviewPosition? = null,
)

data class CapturePreviewOptions(
  val quality: Int? = null,
)

interface CameraProvider {
  suspend fun checkPermission(): CameraPermission

  suspend fun requestPermission(): CameraPermission

  suspend fun getPhoto(options: PhotoOptions? = null): CapturedPhoto

  suspend fun getVideo(options: VideoCaptureOptions? = null): CapturedVideo

  suspend fun pickPhotos(options: PickPhotosOptions? = null): List<CapturedPhoto>

  suspend fun startPreview(options: CameraPreviewOptions)

  suspend fun stopPreview()

  suspend fun capturePreview(options: CapturePreviewOptions? = null): CapturedPhoto

  suspend fun flipCamera()

  suspend fun hasTorch(): Boolean

  suspend fun toggleTorch(enabled: Boolean)

  fun destroy()
}

val cameraKey = Key<CameraProvider>("camera")

fun Registry.setCamera(provider: CameraProvider) {
  bond(cameraKey, provider)
}

fun Registry.hasCamera(): Boolean = isBonded(cameraKey)

fun Registry.getCamera(): CameraProvider = get(cameraKey) ?: WebCameraProvider().also { bond(cameraKey, it) }

class CameraPermissionDeniedException(
  message: String = "NotAllowedError",
) : IllegalStateException(message)

data class CameraMediaConstraints(
  val facingMode: String,
  val idealWidth: Int = 1920,
  val idealHeight: Int = 1080,
  val audio: Boolean = false,
)

data class CameraFrameRequest(
  val width: Int,
  val height: Int,
  val format: CameraImageFormat,
  val quality: Double,
  val mirrored: Boolean,
)

interface CameraStreamHandle {
  val videoWidth: Int
  val videoHeight: Int
  val hasVideoTrack: Boolean
  val supportsTorch: Boolean

  suspend fun captureFrame(request: CameraFrameRequest): String

  suspend fun setTorch(enabled: Boolean)

  fun stop()
}

interface CameraPreviewSurface {
  val hasParent: Boolean
  var mirrored: Boolean

  fun attach(
    stream: CameraStreamHandle,
    options: CameraPreviewOptions,
  )

  fun rebind(
    stream: CameraStreamHandle,
    mirrored: Boolean,
  )

  fun detach()
}

interface CameraMediaDriver {
  val supportsPermissionsApi: Boolean
    get() = false

  suspend fun queryCameraPermission(): CameraPermission

  suspend fun openStream(constraints: CameraMediaConstraints): CameraStreamHandle

  suspend fun openPermissionProbeStream(): CameraStreamHandle = openStream(CameraMediaConstraints("environment"))

  fun createPreviewSurface(options: CameraPreviewOptions): CameraPreviewSurface

  suspend fun pickImageDataUrls(multiple: Boolean): List<String>
}

object UnsupportedCameraMediaDriver : CameraMediaDriver {
  override val supportsPermissionsApi: Boolean = false

  override suspend fun queryCameraPermission(): CameraPermission = CameraPermission.Prompt

  override suspend fun openStream(constraints: CameraMediaConstraints): CameraStreamHandle =
    throw UnsupportedOperationException("Camera media driver not configured")

  override fun createPreviewSurface(options: CameraPreviewOptions): CameraPreviewSurface =
    throw UnsupportedOperationException("Camera preview surface not configured")

  override suspend fun pickImageDataUrls(multiple: Boolean): List<String> = emptyList()
}

class WebCameraProvider(
  private val driver: CameraMediaDriver = UnsupportedCameraMediaDriver,
  private val translate: ((key: String, defaultValue: String) -> String)? = null,
) : CameraProvider {
  private var currentStream: CameraStreamHandle? = null
  private var previewSurface: CameraPreviewSurface? = null
  private var currentDirection: CameraDirection = CameraDirection.Rear

  private fun msg(
    key: String,
    defaultValue: String,
  ): String = translate?.invoke(key, defaultValue) ?: defaultValue

  private fun constraintsFor(direction: CameraDirection): CameraMediaConstraints =
    CameraMediaConstraints(
      facingMode = if (direction == CameraDirection.Front) "user" else "environment",
      idealWidth = 1920,
      idealHeight = 1080,
      audio = false,
    )

  private fun stopStream() {
    currentStream?.stop()
    currentStream = null
  }

  private fun extractBase64(dataUrl: String): String? = if (',' in dataUrl) dataUrl.substringAfter(',') else null

  private suspend fun captureFromStream(
    stream: CameraStreamHandle,
    width: Int?,
    height: Int?,
    format: CameraImageFormat?,
    quality: Int?,
  ): CapturedPhoto {
    val resolvedFormat = format ?: CameraImageFormat.Jpeg
    val resolvedQuality = (quality ?: 90) / 100.0
    val dataUrl =
      stream.captureFrame(
        CameraFrameRequest(
          width = width ?: stream.videoWidth,
          height = height ?: stream.videoHeight,
          format = resolvedFormat,
          quality = resolvedQuality,
          mirrored = currentDirection == CameraDirection.Front,
        ),
      )
    return CapturedPhoto(
      base64 = extractBase64(dataUrl),
      dataUrl = dataUrl,
      format = resolvedFormat,
    )
  }

  override suspend fun checkPermission(): CameraPermission {
    if (!driver.supportsPermissionsApi) return CameraPermission.Prompt
    return try {
      driver.queryCameraPermission()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Throwable) {
      CameraPermission.Prompt
    }
  }

  override suspend fun requestPermission(): CameraPermission =
    try {
      val stream = driver.openPermissionProbeStream()
      stream.stop()
      CameraPermission.Granted
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Throwable) {
      if (error is CameraPermissionDeniedException || error.message?.contains("NotAllowedError") == true) {
        CameraPermission.Denied
      } else {
        CameraPermission.Prompt
      }
    }

  override suspend fun getPhoto(options: PhotoOptions?): CapturedPhoto {
    val source = options?.source ?: CameraSource.Prompt
    if (source == CameraSource.Photos) {
      val urls = driver.pickImageDataUrls(multiple = false)
      val dataUrl =
        urls.firstOrNull()
          ?: throw IllegalStateException(msg("camera.error.noFileSelected", "No file selected"))
      return CapturedPhoto(
        base64 = extractBase64(dataUrl),
        dataUrl = dataUrl,
        format = CameraImageFormat.Jpeg,
      )
    }

    val direction = options?.direction ?: CameraDirection.Rear
    val stream = driver.openStream(constraintsFor(direction))
    currentDirection = direction
    return try {
      captureFromStream(
        stream = stream,
        width = options?.width,
        height = options?.height,
        format = options?.format,
        quality = options?.quality,
      )
    } finally {
      stream.stop()
    }
  }

  override suspend fun getVideo(options: VideoCaptureOptions?): CapturedVideo =
    throw UnsupportedOperationException(
      msg(
        "camera.error.videoNotSupported",
        "Video recording not supported in web provider. Use native provider.",
      ),
    )

  override suspend fun pickPhotos(options: PickPhotosOptions?): List<CapturedPhoto> {
    val limit = options?.limit
    val multiple = (limit ?: 1) > 1
    val urls = driver.pickImageDataUrls(multiple = multiple)
    if (urls.isEmpty()) {
      throw IllegalStateException(msg("camera.error.noFilesSelected", "No files selected"))
    }
    val selected = if (limit != null && limit > 0) urls.take(limit) else urls
    return selected.map { dataUrl ->
      CapturedPhoto(
        base64 = extractBase64(dataUrl),
        dataUrl = dataUrl,
        format = CameraImageFormat.Jpeg,
      )
    }
  }

  override suspend fun startPreview(options: CameraPreviewOptions) {
    stopStream()
    previewSurface?.detach()
    previewSurface = null

    val direction = options.direction ?: CameraDirection.Rear
    currentDirection = direction

    val stream = driver.openStream(constraintsFor(direction))
    currentStream = stream

    val surface = driver.createPreviewSurface(options)
    surface.mirrored = direction == CameraDirection.Front
    surface.attach(stream, options)
    previewSurface = surface
  }

  override suspend fun stopPreview() {
    stopStream()
    previewSurface?.detach()
    previewSurface = null
  }

  override suspend fun capturePreview(options: CapturePreviewOptions?): CapturedPhoto {
    val stream = currentStream
    if (previewSurface == null || stream == null) {
      throw IllegalStateException(msg("camera.error.previewNotStarted", "Preview not started"))
    }
    return captureFromStream(
      stream = stream,
      width = null,
      height = null,
      format = null,
      quality = options?.quality,
    )
  }

  override suspend fun flipCamera() {
    val surface = previewSurface
    if (surface == null || currentStream == null) {
      throw IllegalStateException(msg("camera.error.previewNotStarted", "Preview not started"))
    }
    if (!surface.hasParent) {
      throw IllegalStateException(msg("camera.error.previewNoParent", "Preview has no parent"))
    }

    val newDirection = if (currentDirection == CameraDirection.Front) CameraDirection.Rear else CameraDirection.Front
    stopStream()

    val newStream = driver.openStream(constraintsFor(newDirection))
    currentStream = newStream
    currentDirection = newDirection
    val mirrored = newDirection == CameraDirection.Front
    surface.mirrored = mirrored
    surface.rebind(newStream, mirrored)
  }

  override suspend fun hasTorch(): Boolean {
    val stream = currentStream ?: return false
    if (!stream.hasVideoTrack) return false
    return stream.supportsTorch
  }

  override suspend fun toggleTorch(enabled: Boolean) {
    val stream =
      currentStream
        ?: throw IllegalStateException(msg("camera.error.previewNotStarted", "Preview not started"))
    if (!stream.hasVideoTrack) {
      throw IllegalStateException(msg("camera.error.noVideoTrack", "No video track"))
    }
    stream.setTorch(enabled)
  }

  override fun destroy() {
    stopStream()
    previewSurface?.detach()
    previewSurface = null
  }
}
