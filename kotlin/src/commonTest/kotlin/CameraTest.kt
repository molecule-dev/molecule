package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertSame
import kotlin.test.assertTrue

class CameraTest {
  private class FakeCameraStream(
    override val videoWidth: Int = 1280,
    override val videoHeight: Int = 720,
    override val hasVideoTrack: Boolean = true,
    override val supportsTorch: Boolean = false,
  ) : CameraStreamHandle {
    var stopped = false
    val capturedRequests = mutableListOf<CameraFrameRequest>()
    val torchStates = mutableListOf<Boolean>()

    override suspend fun captureFrame(request: CameraFrameRequest): String {
      capturedRequests.add(request)
      return "data:image/${request.format.wire};base64,FRAME_${request.width}x${request.height}_${request.mirrored}"
    }

    override suspend fun setTorch(enabled: Boolean) {
      torchStates.add(enabled)
    }

    override fun stop() {
      stopped = true
    }
  }

  private class FakePreviewSurface(
    override var hasParent: Boolean = true,
  ) : CameraPreviewSurface {
    override var mirrored: Boolean = false
    var attachedStream: CameraStreamHandle? = null
    var attachedOptions: CameraPreviewOptions? = null
    var rebindCount = 0
    var detached = false

    override fun attach(
      stream: CameraStreamHandle,
      options: CameraPreviewOptions,
    ) {
      attachedStream = stream
      attachedOptions = options
    }

    override fun rebind(
      stream: CameraStreamHandle,
      mirrored: Boolean,
    ) {
      attachedStream = stream
      this.mirrored = mirrored
      rebindCount++
    }

    override fun detach() {
      detached = true
    }
  }

  private class FakeCameraMediaDriver(
    override var supportsPermissionsApi: Boolean = true,
    var permissionResult: CameraPermission = CameraPermission.Granted,
    var permissionError: Throwable? = null,
    var probeError: Throwable? = null,
    var pickedDataUrls: List<String> = emptyList(),
    var nextStreamFactory: (CameraMediaConstraints) -> FakeCameraStream = { FakeCameraStream() },
  ) : CameraMediaDriver {
    val openedConstraints = mutableListOf<CameraMediaConstraints>()
    val createdStreams = mutableListOf<FakeCameraStream>()
    val createdSurfaces = mutableListOf<FakePreviewSurface>()
    var lastPickerMultiple: Boolean? = null
    var surfaceHasParent = true

    override suspend fun queryCameraPermission(): CameraPermission {
      permissionError?.let { throw it }
      return permissionResult
    }

    override suspend fun openStream(constraints: CameraMediaConstraints): CameraStreamHandle {
      openedConstraints.add(constraints)
      val stream = nextStreamFactory(constraints)
      createdStreams.add(stream)
      return stream
    }

    override suspend fun openPermissionProbeStream(): CameraStreamHandle {
      probeError?.let { throw it }
      val stream = FakeCameraStream()
      createdStreams.add(stream)
      return stream
    }

    override fun createPreviewSurface(options: CameraPreviewOptions): CameraPreviewSurface {
      val surface = FakePreviewSurface(hasParent = surfaceHasParent)
      createdSurfaces.add(surface)
      return surface
    }

    override suspend fun pickImageDataUrls(multiple: Boolean): List<String> {
      lastPickerMultiple = multiple
      return pickedDataUrls
    }
  }

  @Test
  fun registryAutoFallbacksToWebCameraAndSupportsCustomBonding() =
    runTest {
      val registry = Registry()
      assertFalse(registry.hasCamera())

      val auto = registry.getCamera()
      assertTrue(registry.hasCamera())
      assertTrue(auto is WebCameraProvider)
      assertSame(auto, registry.getCamera())
      assertEquals(CameraPermission.Prompt, auto.checkPermission())

      val driver = FakeCameraMediaDriver()
      val custom = WebCameraProvider(driver)
      registry.setCamera(custom)
      assertSame(custom, registry.getCamera())
      assertEquals(CameraPermission.Granted, registry.getCamera().checkPermission())
    }

  @Test
  fun webCameraPermissionsHandleApiMissingErrorsDeniedAndGranted() =
    runTest {
      val driver = FakeCameraMediaDriver(supportsPermissionsApi = true, permissionResult = CameraPermission.Granted)
      val provider = WebCameraProvider(driver)
      assertEquals(CameraPermission.Granted, provider.checkPermission())

      driver.supportsPermissionsApi = false
      assertEquals(CameraPermission.Prompt, provider.checkPermission())

      driver.supportsPermissionsApi = true
      driver.permissionError = IllegalStateException("unsupported permission")
      assertEquals(CameraPermission.Prompt, provider.checkPermission())

      assertEquals(CameraPermission.Granted, provider.requestPermission())
      assertTrue(driver.createdStreams.last().stopped)

      driver.probeError = CameraPermissionDeniedException()
      assertEquals(CameraPermission.Denied, provider.requestPermission())

      driver.probeError = IllegalStateException("NotAllowedError: user denied")
      assertEquals(CameraPermission.Denied, provider.requestPermission())

      driver.probeError = IllegalStateException("hardware busy")
      assertEquals(CameraPermission.Prompt, provider.requestPermission())
    }

  @Test
  fun webCameraGetPhotoGalleryPickPhotosAndGetVideoEnforceContracts() =
    runTest {
      val driver =
        FakeCameraMediaDriver(
          pickedDataUrls =
            listOf(
              "data:image/jpeg;base64,AAA",
              "data:image/jpeg;base64,BBB",
              "data:image/jpeg;base64,CCC",
            ),
        )
      val provider = WebCameraProvider(driver)

      // Camera capture (front camera mirrored, custom size/format/quality)
      val captured =
        provider.getPhoto(
          PhotoOptions(
            source = CameraSource.Camera,
            direction = CameraDirection.Front,
            width = 640,
            height = 480,
            format = CameraImageFormat.Webp,
            quality = 75,
          ),
        )
      assertEquals(CameraImageFormat.Webp, captured.format)
      assertEquals("FRAME_640x480_true", captured.base64)
      assertEquals("user", driver.openedConstraints.single().facingMode)
      assertTrue(driver.createdStreams.single().stopped)
      assertEquals(
        0.75,
        driver.createdStreams
          .single()
          .capturedRequests
          .single()
          .quality,
      )

      // Single gallery photo
      val gallery = provider.getPhoto(PhotoOptions(source = CameraSource.Photos))
      assertEquals("AAA", gallery.base64)
      assertEquals("data:image/jpeg;base64,AAA", gallery.dataUrl)
      assertEquals(CameraImageFormat.Jpeg, gallery.format)
      assertEquals(false, driver.lastPickerMultiple)

      // Multiple gallery photos with limit, and single-limit picker
      val picked = provider.pickPhotos(PickPhotosOptions(limit = 2))
      assertEquals(true, driver.lastPickerMultiple)
      assertEquals(listOf("AAA", "BBB"), picked.map { it.base64 })

      val singlePick = provider.pickPhotos(PickPhotosOptions(limit = 1))
      assertEquals(false, driver.lastPickerMultiple)
      assertEquals(listOf("AAA"), singlePick.map { it.base64 })

      // Default Prompt source uses rear camera
      val defaultCapture = provider.getPhoto(PhotoOptions(source = CameraSource.Prompt))
      assertEquals(CameraImageFormat.Jpeg, defaultCapture.format)
      assertEquals("environment", driver.openedConstraints.last().facingMode)

      // Empty gallery selection errors
      driver.pickedDataUrls = emptyList()
      assertFailsWith<IllegalStateException> { provider.getPhoto(PhotoOptions(source = CameraSource.Photos)) }
      assertFailsWith<IllegalStateException> { provider.pickPhotos(PickPhotosOptions(limit = 3)) }

      // Video unsupported in web provider
      assertFailsWith<UnsupportedOperationException> {
        provider.getVideo(VideoCaptureOptions(duration = 30, quality = VideoCaptureQuality.High, direction = CameraDirection.Rear))
      }
    }

  @Test
  fun webCameraPreviewFlipTorchDestroyAndErrorStatesWork() =
    runTest {
      var torchSupported = true
      var videoTrackPresent = true
      val driver =
        FakeCameraMediaDriver(
          nextStreamFactory = {
            FakeCameraStream(
              hasVideoTrack = videoTrackPresent,
              supportsTorch = torchSupported,
            )
          },
        )
      val provider = WebCameraProvider(driver)

      // Before preview starts
      assertFalse(provider.hasTorch())
      assertFailsWith<IllegalStateException> { provider.capturePreview() }
      assertFailsWith<IllegalStateException> { provider.flipCamera() }
      assertFailsWith<IllegalStateException> { provider.toggleTorch(true) }

      // Start rear preview
      val previewOptions =
        CameraPreviewOptions(
          parentId = "preview-root",
          direction = CameraDirection.Rear,
          width = 800,
          height = 600,
          position = CameraPreviewPosition(x = 10, y = 20),
        )
      provider.startPreview(previewOptions)
      val firstStream = driver.createdStreams.last()
      val surface = driver.createdSurfaces.last()
      assertEquals(previewOptions, surface.attachedOptions)
      assertEquals("environment", driver.openedConstraints.last().facingMode)
      assertFalse(surface.mirrored)
      assertTrue(provider.hasTorch())

      provider.toggleTorch(true)
      provider.toggleTorch(false)
      assertEquals(listOf(true, false), firstStream.torchStates)

      val snap = provider.capturePreview(CapturePreviewOptions(quality = 80))
      assertEquals(CameraImageFormat.Jpeg, snap.format)
      assertEquals(0.8, firstStream.capturedRequests.last().quality)

      // Flip from rear to front
      provider.flipCamera()
      assertTrue(firstStream.stopped)
      val secondStream = driver.createdStreams.last()
      assertEquals("user", driver.openedConstraints.last().facingMode)
      assertTrue(surface.mirrored)
      assertEquals(1, surface.rebindCount)
      assertSame(secondStream, surface.attachedStream)

      // Missing parent on flip throws
      surface.hasParent = false
      assertFailsWith<IllegalStateException> { provider.flipCamera() }
      surface.hasParent = true

      // Stream without video track reports no torch and fails toggleTorch
      videoTrackPresent = false
      torchSupported = false
      provider.startPreview(CameraPreviewOptions(parentId = "preview-root"))
      val tracklessStream = driver.createdStreams.last()
      assertFalse(provider.hasTorch())
      assertFailsWith<IllegalStateException> { provider.toggleTorch(true) }

      // Stop preview cleans up
      provider.stopPreview()
      assertTrue(tracklessStream.stopped)
      assertTrue(driver.createdSurfaces.last().detached)
      assertFalse(provider.hasTorch())

      // Destroy is idempotent and cleans up active preview
      videoTrackPresent = true
      provider.startPreview(CameraPreviewOptions(parentId = "preview-root"))
      val activeBeforeDestroy = driver.createdStreams.last()
      val surfaceBeforeDestroy = driver.createdSurfaces.last()
      provider.destroy()
      assertTrue(activeBeforeDestroy.stopped)
      assertTrue(surfaceBeforeDestroy.detached)
      provider.destroy()
    }
}
