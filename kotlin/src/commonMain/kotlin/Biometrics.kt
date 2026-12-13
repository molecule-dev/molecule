package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlin.random.Random

enum class BiometricType(
  val wire: String,
) {
  Fingerprint("fingerprint"),
  Face("face"),
  Iris("iris"),
  None("none"),
}

enum class BiometricUnavailableReason(
  val wire: String,
) {
  NoHardware("no_hardware"),
  NotEnrolled("not_enrolled"),
  NotAvailable("not_available"),
  PermissionDenied("permission_denied"),
}

data class BiometricAvailability(
  val available: Boolean,
  val biometricType: BiometricType,
  val description: String,
  val hasEnrolled: Boolean,
  val reason: BiometricUnavailableReason? = null,
)

data class AuthenticateOptions(
  val reason: String,
  val title: String? = null,
  val subtitle: String? = null,
  val allowDeviceCredential: Boolean? = null,
  val cancelTitle: String? = null,
  val fallbackTitle: String? = null,
  val maxAttempts: Int? = null,
)

enum class BiometricErrorCode(
  val wire: String,
) {
  UserCancel("user_cancel"),
  UserFallback("user_fallback"),
  SystemCancel("system_cancel"),
  Lockout("lockout"),
  BiometricNotEnrolled("biometric_not_enrolled"),
  BiometricNotAvailable("biometric_not_available"),
  PermissionDenied("permission_denied"),
  Unknown("unknown"),
}

data class AuthenticateResult(
  val success: Boolean,
  val errorCode: BiometricErrorCode? = null,
  val errorMessage: String? = null,
)

interface BiometricsProvider {
  suspend fun checkAvailability(): BiometricAvailability

  suspend fun authenticate(options: AuthenticateOptions): AuthenticateResult

  suspend fun isDeviceSecure(): Boolean

  suspend fun getBiometricType(): BiometricType
}

val biometricsKey = Key<BiometricsProvider>("biometrics")

fun Registry.setBiometrics(provider: BiometricsProvider) {
  bond(biometricsKey, provider)
}

fun Registry.hasBiometrics(): Boolean = isBonded(biometricsKey)

fun Registry.getBiometrics(): BiometricsProvider = get(biometricsKey) ?: WebAuthnBiometricsProvider().also { bond(biometricsKey, it) }

data class WebAuthnAssertionRequest(
  val challenge: ByteArray,
  val rpId: String,
  val userVerification: String = "required",
  val timeoutMs: Long = 60_000L,
  val allowCredentials: List<String> = emptyList(),
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is WebAuthnAssertionRequest) return false
    return challenge.contentEquals(other.challenge) &&
      rpId == other.rpId &&
      userVerification == other.userVerification &&
      timeoutMs == other.timeoutMs &&
      allowCredentials == other.allowCredentials
  }

  override fun hashCode(): Int {
    var result = challenge.contentHashCode()
    result = 31 * result + rpId.hashCode()
    result = 31 * result + userVerification.hashCode()
    result = 31 * result + timeoutMs.hashCode()
    result = 31 * result + allowCredentials.hashCode()
    return result
  }
}

interface WebAuthnDriver {
  val isSupported: Boolean
  val userAgent: String
  val rpId: String

  suspend fun isUserVerifyingPlatformAuthenticatorAvailable(): Boolean

  suspend fun getAssertion(request: WebAuthnAssertionRequest): String?

  fun randomBytes(size: Int): ByteArray = Random.nextBytes(size)
}

object UnsupportedWebAuthnDriver : WebAuthnDriver {
  override val isSupported: Boolean = false
  override val userAgent: String = ""
  override val rpId: String = "localhost"

  override suspend fun isUserVerifyingPlatformAuthenticatorAvailable(): Boolean = false

  override suspend fun getAssertion(request: WebAuthnAssertionRequest): String? = null
}

class WebAuthnBiometricsProvider(
  private val driver: WebAuthnDriver = UnsupportedWebAuthnDriver,
  private val translate: ((key: String, defaultValue: String) -> String)? = null,
  private val onWarn: ((message: String, cause: Throwable) -> Unit)? = null,
) : BiometricsProvider {
  private fun msg(
    key: String,
    defaultValue: String,
  ): String = translate?.invoke(key, defaultValue) ?: defaultValue

  override suspend fun checkAvailability(): BiometricAvailability {
    if (!driver.isSupported) {
      return BiometricAvailability(
        available = false,
        biometricType = BiometricType.None,
        description = msg("biometrics.error.notSupported", "WebAuthn not supported"),
        hasEnrolled = false,
        reason = BiometricUnavailableReason.NoHardware,
      )
    }

    return try {
      val available = driver.isUserVerifyingPlatformAuthenticatorAvailable()
      if (!available) {
        return BiometricAvailability(
          available = false,
          biometricType = BiometricType.None,
          description = msg("biometrics.error.noPlatformAuth", "No platform authenticator"),
          hasEnrolled = false,
          reason = BiometricUnavailableReason.NoHardware,
        )
      }

      val ua = driver.userAgent.lowercase()
      val (biometricType, description) =
        when {
          "iphone" in ua || "ipad" in ua -> {
            if ("iphone x" in ua || "iphone 1" in ua) {
              BiometricType.Face to msg("biometrics.device.faceId", "Face ID")
            } else {
              BiometricType.Fingerprint to msg("biometrics.device.touchId", "Touch ID")
            }
          }
          "mac" in ua -> BiometricType.Fingerprint to msg("biometrics.device.touchId", "Touch ID")
          "windows hello" in ua -> BiometricType.Face to msg("biometrics.device.windowsHello", "Windows Hello")
          else -> BiometricType.Fingerprint to msg("biometrics.device.fingerprint", "Fingerprint")
        }

      BiometricAvailability(
        available = true,
        biometricType = biometricType,
        description = description,
        hasEnrolled = true,
      )
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Throwable) {
      onWarn?.invoke("checkAvailability: platform authenticator check failed", error)
      BiometricAvailability(
        available = false,
        biometricType = BiometricType.None,
        description = msg("biometrics.error.checkFailed", "Error checking availability"),
        hasEnrolled = false,
        reason = BiometricUnavailableReason.NotAvailable,
      )
    }
  }

  override suspend fun authenticate(options: AuthenticateOptions): AuthenticateResult {
    if (!driver.isSupported) {
      return AuthenticateResult(
        success = false,
        errorCode = BiometricErrorCode.BiometricNotAvailable,
        errorMessage = msg("biometrics.error.notSupported", "WebAuthn not supported"),
      )
    }

    return try {
      val challenge = driver.randomBytes(32)
      val credential =
        driver.getAssertion(
          WebAuthnAssertionRequest(
            challenge = challenge,
            rpId = driver.rpId,
            userVerification = "required",
            timeoutMs = 60_000L,
            allowCredentials = emptyList(),
          ),
        )
      if (credential != null) {
        AuthenticateResult(success = true)
      } else {
        AuthenticateResult(
          success = false,
          errorCode = BiometricErrorCode.Unknown,
          errorMessage = msg("biometrics.error.noCredential", "No credential returned"),
        )
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (error: Throwable) {
      val errorMessage = error.message ?: msg("biometrics.error.unknown", "Unknown error")
      when {
        "cancel" in errorMessage || "abort" in errorMessage ->
          AuthenticateResult(
            success = false,
            errorCode = BiometricErrorCode.UserCancel,
            errorMessage = msg("biometrics.error.userCancel", "User cancelled authentication"),
          )
        "NotAllowedError" in errorMessage ->
          AuthenticateResult(
            success = false,
            errorCode = BiometricErrorCode.PermissionDenied,
            errorMessage = msg("biometrics.error.permissionDenied", "Permission denied"),
          )
        else ->
          AuthenticateResult(
            success = false,
            errorCode = BiometricErrorCode.Unknown,
            errorMessage = errorMessage,
          )
      }
    }
  }

  override suspend fun isDeviceSecure(): Boolean {
    if (!driver.isSupported) return false
    return try {
      driver.isUserVerifyingPlatformAuthenticatorAvailable()
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Throwable) {
      false
    }
  }

  override suspend fun getBiometricType(): BiometricType = checkAvailability().biometricType
}
