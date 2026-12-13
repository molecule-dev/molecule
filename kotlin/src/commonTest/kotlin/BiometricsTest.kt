package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class BiometricsTest {
  private class FakeWebAuthnDriver(
    override val isSupported: Boolean = true,
    override val userAgent: String = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    override val rpId: String = "example.com",
    var platformAvailable: Boolean = true,
    var availabilityError: Throwable? = null,
    var assertionResult: String? = "cred-1",
    var assertionError: Throwable? = null,
  ) : WebAuthnDriver {
    val requests = mutableListOf<WebAuthnAssertionRequest>()

    override suspend fun isUserVerifyingPlatformAuthenticatorAvailable(): Boolean {
      availabilityError?.let { throw it }
      return platformAvailable
    }

    override suspend fun getAssertion(request: WebAuthnAssertionRequest): String? {
      requests.add(request)
      assertionError?.let { throw it }
      return assertionResult
    }
  }

  @Test
  fun registryAutoFallbacksToWebAuthnAndSupportsCustomBonding() =
    runTest {
      val registry = Registry()
      assertFalse(registry.hasBiometrics())

      val autoProvider = registry.getBiometrics()
      assertTrue(registry.hasBiometrics())
      assertTrue(autoProvider is WebAuthnBiometricsProvider)
      assertSame(autoProvider, registry.getBiometrics())

      val autoAvailability = autoProvider.checkAvailability()
      assertFalse(autoAvailability.available)
      assertEquals(BiometricType.None, autoAvailability.biometricType)
      assertEquals(BiometricUnavailableReason.NoHardware, autoAvailability.reason)
      assertFalse(autoProvider.isDeviceSecure())

      val custom =
        object : BiometricsProvider {
          override suspend fun checkAvailability() =
            BiometricAvailability(
              available = true,
              biometricType = BiometricType.Iris,
              description = "Iris Scanner",
              hasEnrolled = true,
            )

          override suspend fun authenticate(options: AuthenticateOptions) = AuthenticateResult(success = options.reason.isNotBlank())

          override suspend fun isDeviceSecure() = true

          override suspend fun getBiometricType() = BiometricType.Iris
        }

      registry.setBiometrics(custom)
      assertSame(custom, registry.getBiometrics())
      assertEquals(BiometricType.Iris, registry.getBiometrics().getBiometricType())
      assertTrue(
        registry
          .getBiometrics()
          .authenticate(
            AuthenticateOptions(
              reason = "Unlock vault",
              title = "Confirm",
              subtitle = "Verify identity",
              allowDeviceCredential = true,
              cancelTitle = "Cancel",
              fallbackTitle = "Use PIN",
              maxAttempts = 3,
            ),
          ).success,
      )
    }

  @Test
  fun webAuthnAvailabilityDetectsPlatformUserAgentHeuristics() =
    runTest {
      val iphoneFaceId =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (iPhone X; CPU iPhone OS 14_0 like Mac OS X)"),
        ).checkAvailability()
      assertTrue(iphoneFaceId.available)
      assertTrue(iphoneFaceId.hasEnrolled)
      assertEquals(BiometricType.Face, iphoneFaceId.biometricType)
      assertEquals("Face ID", iphoneFaceId.description)
      assertNull(iphoneFaceId.reason)

      val iphone15FaceId =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (iPhone 15; CPU iPhone OS 17_0 like Mac OS X)"),
        ).checkAvailability()
      assertEquals(BiometricType.Face, iphone15FaceId.biometricType)
      assertEquals("Face ID", iphone15FaceId.description)

      val iphoneTouchId =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X)"),
        ).checkAvailability()
      assertEquals(BiometricType.Fingerprint, iphoneTouchId.biometricType)
      assertEquals("Touch ID", iphoneTouchId.description)

      val ipadTouchId =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X)"),
        ).checkAvailability()
      assertEquals(BiometricType.Fingerprint, ipadTouchId.biometricType)
      assertEquals("Touch ID", ipadTouchId.description)

      val macTouchId =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)"),
        ).checkAvailability()
      assertEquals(BiometricType.Fingerprint, macTouchId.biometricType)
      assertEquals("Touch ID", macTouchId.description)

      val windowsHello =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (Windows NT 10.0; Windows Hello)"),
        ).checkAvailability()
      assertEquals(BiometricType.Face, windowsHello.biometricType)
      assertEquals("Windows Hello", windowsHello.description)

      val genericLinux =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(userAgent = "Mozilla/5.0 (X11; Linux x86_64)"),
        ).checkAvailability()
      assertEquals(BiometricType.Fingerprint, genericLinux.biometricType)
      assertEquals("Fingerprint", genericLinux.description)
    }

  @Test
  fun webAuthnAvailabilityHandlesUnsupportedUnavailableErrorAndTranslation() =
    runTest {
      val translated =
        WebAuthnBiometricsProvider(
          driver = FakeWebAuthnDriver(isSupported = false),
          translate = { key, fallback -> "$key:$fallback" },
        )
      val unsupported = translated.checkAvailability()
      assertFalse(unsupported.available)
      assertEquals(BiometricType.None, unsupported.biometricType)
      assertEquals(BiometricUnavailableReason.NoHardware, unsupported.reason)
      assertEquals("biometrics.error.notSupported:WebAuthn not supported", unsupported.description)
      assertFalse(translated.isDeviceSecure())

      val noAuth = WebAuthnBiometricsProvider(FakeWebAuthnDriver(platformAvailable = false))
      val noAuthStatus = noAuth.checkAvailability()
      assertFalse(noAuthStatus.available)
      assertEquals(BiometricUnavailableReason.NoHardware, noAuthStatus.reason)
      assertEquals("No platform authenticator", noAuthStatus.description)
      assertFalse(noAuth.isDeviceSecure())

      val warnings = mutableListOf<String>()
      val failing =
        WebAuthnBiometricsProvider(
          driver = FakeWebAuthnDriver(availabilityError = IllegalStateException("platform failure")),
          onWarn = { msg, _ -> warnings.add(msg) },
        )
      val failedStatus = failing.checkAvailability()
      assertFalse(failedStatus.available)
      assertEquals(BiometricUnavailableReason.NotAvailable, failedStatus.reason)
      assertEquals("Error checking availability", failedStatus.description)
      assertEquals(1, warnings.size)
      assertFalse(failing.isDeviceSecure())
      assertEquals(BiometricType.None, failing.getBiometricType())
    }

  @Test
  fun webAuthnAuthenticateUses32ByteChallengeAndMapsErrorCodes() =
    runTest {
      val driver = FakeWebAuthnDriver(rpId = "app.molecule.dev")
      val provider = WebAuthnBiometricsProvider(driver)

      val ok = provider.authenticate(AuthenticateOptions(reason = "Confirm payment"))
      assertTrue(ok.success)
      assertNull(ok.errorCode)
      assertEquals(1, driver.requests.size)
      val req = driver.requests.single()
      assertEquals(32, req.challenge.size)
      assertEquals("app.molecule.dev", req.rpId)
      assertEquals("required", req.userVerification)
      assertEquals(60_000L, req.timeoutMs)
      assertTrue(req.allowCredentials.isEmpty())
      assertTrue(provider.isDeviceSecure())
      assertEquals(BiometricType.Fingerprint, provider.getBiometricType())

      val unsupported = WebAuthnBiometricsProvider(FakeWebAuthnDriver(isSupported = false))
      val notAvailable = unsupported.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(notAvailable.success)
      assertEquals(BiometricErrorCode.BiometricNotAvailable, notAvailable.errorCode)

      val noCredential = WebAuthnBiometricsProvider(FakeWebAuthnDriver(assertionResult = null))
      val missing = noCredential.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(missing.success)
      assertEquals(BiometricErrorCode.Unknown, missing.errorCode)
      assertEquals("No credential returned", missing.errorMessage)

      val cancelProvider =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(assertionError = IllegalStateException("User cancelled the request")),
        )
      val cancelled = cancelProvider.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(cancelled.success)
      assertEquals(BiometricErrorCode.UserCancel, cancelled.errorCode)

      val abortProvider =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(assertionError = IllegalStateException("The operation was aborted")),
        )
      val aborted = abortProvider.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(aborted.success)
      assertEquals(BiometricErrorCode.UserCancel, aborted.errorCode)

      val deniedProvider =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(assertionError = IllegalStateException("NotAllowedError: blocked")),
        )
      val denied = deniedProvider.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(denied.success)
      assertEquals(BiometricErrorCode.PermissionDenied, denied.errorCode)
      assertEquals("Permission denied", denied.errorMessage)

      val unknownProvider =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(assertionError = IllegalStateException("Some unknown error")),
        )
      val unknown = unknownProvider.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(unknown.success)
      assertEquals(BiometricErrorCode.Unknown, unknown.errorCode)
      assertEquals("Some unknown error", unknown.errorMessage)

      val nullMsgProvider =
        WebAuthnBiometricsProvider(
          FakeWebAuthnDriver(assertionError = RuntimeException()),
        )
      val nullMsg = nullMsgProvider.authenticate(AuthenticateOptions(reason = "Test"))
      assertFalse(nullMsg.success)
      assertEquals(BiometricErrorCode.Unknown, nullMsg.errorCode)
      assertNotNull(nullMsg.errorMessage)
    }
}
