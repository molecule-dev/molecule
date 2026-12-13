package dev.molecule

import io.ktor.client.HttpClient
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.contentType
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

class RequestFailure(
  val status: Int,
) : Exception("HTTP $status")

class Reply(
  val data: JsonObject,
  val token: String? = null,
  val payload: JsonElement = data,
)

fun interface Transport {
  suspend fun send(
    method: String,
    path: String,
    data: JsonObject?,
    token: String?,
  ): Reply
}

class KtorTransport(
  private val client: HttpClient,
  private val base: String,
) : Transport {
  override suspend fun send(
    method: String,
    path: String,
    data: JsonObject?,
    token: String?,
  ): Reply {
    val response =
      client.request("${base.trimEnd('/')}/$path") {
        this.method = HttpMethod.parse(method)
        if (token != null) bearerAuth(token)
        if (data != null) {
          contentType(ContentType.Application.Json)
          setBody(data.toString())
        }
      }
    if (response.status.value !in 200..299) throw RequestFailure(response.status.value)
    val payload = Json.parseToJsonElement(response.bodyAsText().ifBlank { "{}" })
    val body = if (payload is kotlinx.serialization.json.JsonArray) JsonObject(emptyMap()) else payload.jsonObject
    val bearer = response.headers[HttpHeaders.Authorization]?.takeIf { it.startsWith("Bearer ", true) }?.substringAfter(' ')
    return Reply(body, bearer ?: body.string("accessToken"), payload)
  }
}

private fun JsonObject.string(key: String) = this[key]?.jsonPrimitive?.contentOrNull

private fun fields(vararg values: Pair<String, String?>) =
  buildJsonObject {
    values.forEach { (key, value) -> if (value != null) put(key, value) }
  }

data class Account(
  val id: String,
  val email: String,
  val name: String,
  val twoFactorEnabled: Boolean = false,
)

/** A separate encrypted store, scoped to a single API base. Never use UI preferences here. */
class NativeSession(
  private val encrypted: Storage,
  base: String,
) {
  private val key = "session:" + base.trimEnd('/')

  fun save(value: String) = encrypted.put(key, value)

  fun load() = encrypted.get(key)

  fun clear() = encrypted.remove(key)
}

enum class AuthStatus { Loading, Authenticated, Unauthenticated, Unavailable }

enum class AuthEventKind { Login, Register, Logout, Refresh, Error }

data class AuthSnapshot(
  val status: AuthStatus = AuthStatus.Loading,
  val initialized: Boolean = false,
  val user: Account? = null,
  val loading: Boolean = true,
  val error: String? = null,
  val sessionRevision: Long = 0,
) {
  val authenticated get() = status == AuthStatus.Authenticated
}

data class AuthEvent(
  val kind: AuthEventKind,
  val revision: Long,
  val error: String? = null,
)

class AuthClient(
  private val http: Transport,
  private val cookies: Boolean,
  private val session: NativeSession? = null,
) {
  init {
    require(!cookies || session == null)
  }

  private var jwt: String? = null
  private val lock = Mutex()
  private val account = MutableStateFlow<Account?>(null)
  val user: StateFlow<Account?> = account.asStateFlow()
  private val snapshots = MutableStateFlow(AuthSnapshot())
  val state = snapshots.asStateFlow()
  private val changes =
    MutableSharedFlow<AuthEvent>(extraBufferCapacity = 32, onBufferOverflow = kotlinx.coroutines.channels.BufferOverflow.DROP_OLDEST)
  val events = changes.asSharedFlow()
  private var revision = 0L
  private var destroyed = false

  private suspend fun <T> operation(
    event: AuthEventKind? = null,
    validating: Boolean = false,
    block: suspend () -> T,
  ): T =
    lock.withLock {
      check(!destroyed)
      val previous = snapshots.value
      snapshots.value = previous.copy(loading = true, error = null)

      fun publish(
        error: String? = null,
        unavailable: Boolean = false,
      ) {
        val status =
          when {
            unavailable -> AuthStatus.Unavailable
            account.value == null -> AuthStatus.Unauthenticated
            else -> AuthStatus.Authenticated
          }
        snapshots.value = AuthSnapshot(status, true, account.value, false, error, revision)
      }
      try {
        val result = block()
        publish()
        if (event != null && (event == AuthEventKind.Refresh || event == AuthEventKind.Logout || previous.sessionRevision != revision)) {
          changes.tryEmit(AuthEvent(event, revision))
        } else if (previous.user != null && account.value == null) {
          changes.tryEmit(AuthEvent(AuthEventKind.Logout, revision))
        }
        result
      } catch (cancelled: CancellationException) {
        if (revision == previous.sessionRevision) snapshots.value = previous else publish()
        throw cancelled
      } catch (failure: Exception) {
        val status = (failure as? RequestFailure)?.status
        val rejected = status == 401 || status == 403
        val error = if (status == null) "auth.error.requestFailed" else "HTTP " + status
        if (validating && rejected && account.value != null) clear()
        publish(error, validating && !rejected)
        if (event == AuthEventKind.Logout || (previous.user != null && account.value == null)) {
          changes.tryEmit(AuthEvent(AuthEventKind.Logout, revision))
        }
        changes.tryEmit(AuthEvent(AuthEventKind.Error, revision, error))
        throw failure
      }
    }

  suspend fun setSession(
    profile: Account,
    accessToken: String? = null,
  ) = operation(AuthEventKind.Login) {
    require(profile.id.isNotBlank())
    val credential =
      if (cookies) {
        require(accessToken == null)
        null
      } else {
        validateToken(requireNotNull(accessToken))
      }
    if (credential != null) session?.save(credential)
    jwt = credential
    revision++
    account.value = profile
  }

  suspend fun refresh(): Account =
    operation(AuthEventKind.Refresh, validating = true) {
      check(cookies || jwt != null)
      adopt(request("GET", "/me", authenticated = true))
      requireNotNull(account.value)
    }

  suspend fun destroy() =
    lock.withLock {
      if (!destroyed) {
        destroyed = true
        jwt = null
        account.value = null
        revision++
        snapshots.value = AuthSnapshot(AuthStatus.Unauthenticated, true, loading = false, sessionRevision = revision)
      }
    }

  fun devices(): RegisteredDevices = HttpDevices(http) { jwt }

  internal fun billingProvider(): BillingProvider = HttpBilling(http) { jwt }

  private fun clear() {
    if (jwt != null || account.value != null) revision++
    jwt = null
    account.value = null
    session?.clear()
  }

  private suspend fun request(
    method: String,
    path: String,
    body: JsonObject? = null,
    authenticated: Boolean = false,
  ): JsonObject {
    val reply =
      try {
        http.send(method, "users$path", body, if (authenticated) jwt else null)
      } catch (failure: RequestFailure) {
        if (authenticated && failure.status == 401) clear()
        throw failure
      }
    if (!cookies && authenticated && reply.token != null) {
      val next = validateToken(reply.token)
      session?.save(next)
      jwt = next
    }
    return reply.data
  }

  private fun validateToken(token: String): String {
    require(token.isNotBlank() && token.none { it.isWhitespace() || it.isISOControl() })
    return token
  }

  private suspend fun establish(
    path: String,
    data: JsonObject,
  ): Boolean {
    val reply = http.send("POST", "users$path", data, null)
    if (reply.data.string("twoFactorRequired") == "true") {
      require(path == "/log-in")
      return false
    }
    val token = if (cookies) null else validateToken(requireNotNull(reply.token))
    val profile = decode(reply.data)
    if (token != null) session?.save(token)
    jwt = token
    revision++
    account.value = profile
    return true
  }

  private fun adopt(response: JsonObject) {
    val next = decode(response)
    if (account.value?.id != next.id) revision++
    account.value = next
  }

  private fun decode(response: JsonObject): Account {
    val data = (response["user"] ?: response["props"] ?: response).jsonObject
    val id = requireNotNull(data.string("id")).also { require(it.isNotBlank()) }
    return Account(
      id,
      data.string("email").orEmpty(),
      data.string("name").orEmpty(),
      (response.string("twoFactorEnabled") ?: data.string("twoFactorEnabled")) == "true",
    )
  }

  suspend fun restore() =
    operation(validating = true) {
      if (!cookies && jwt == null && session != null) {
        jwt =
          try {
            val existing = session.load() ?: return@operation
            validateToken(existing)
          } catch (failure: Exception) {
            clear()
            throw failure
          }
      }
      try {
        adopt(request("GET", "/me", authenticated = true))
      } catch (failure: RequestFailure) {
        if (failure.status !in listOf(401, 403)) throw failure
        clear()
      }
    }

  suspend fun signup(
    username: String,
    email: String,
    password: String,
  ) = operation(AuthEventKind.Register) {
    establish("", fields("username" to username, "email" to email, "password" to password))
  }

  suspend fun login(
    identifier: String,
    password: String,
    code: String? = null,
  ): Boolean =
    operation(AuthEventKind.Login) {
      val field = if ('@' in identifier) "email" else "username"
      establish("/log-in", fields(field to identifier, "password" to password, "twoFactorToken" to code))
    }

  suspend fun logout() =
    operation(AuthEventKind.Logout) {
      try {
        request("POST", "/logout", authenticated = true)
      } finally {
        clear()
      }
    }

  private fun self() = "/" + requireNotNull(user.value).id.encodeURLParameter()

  suspend fun update(name: String) =
    operation {
      request("PATCH", self(), fields("name" to name), true)
      adopt(request("GET", "/me", authenticated = true))
    }

  suspend fun changePassword(
    current: String,
    next: String,
  ) = operation {
    request("PATCH", self() + "/password", fields("currentPassword" to current, "newPassword" to next), true)
  }

  suspend fun twoFactor(
    action: String,
    token: String? = null,
  ) = operation {
    require(action in setOf("setup", "enable", "disable"))
    val profile = requireNotNull(account.value)
    val result = request("POST", self() + "/verify-two-factor", fields("action" to action, "token" to token), true)
    if (action != "setup") {
      result.string("twoFactorEnabled")?.toBooleanStrictOrNull()?.let { enabled ->
        account.value = profile.copy(twoFactorEnabled = enabled)
      }
    }
    result
  }

  fun oauthPath(
    provider: String,
    redirect: String,
  ): String {
    require(provider.matches(Regex("[a-zA-Z0-9_-]+")))
    require(redirect.startsWith("/") && !redirect.startsWith("//") && '\\' !in redirect)
    return "/api/users/oauth/$provider?redirect_to=" + redirect.encodeURLParameter()
  }

  suspend fun oauth(
    provider: String,
    code: String,
    state: String,
    verifier: String? = null,
  ) = operation(AuthEventKind.Login) {
    establish("/log-in/oauth", fields("server" to provider, "code" to code, "state" to state, "codeVerifier" to verifier))
  }

  suspend fun forgot(email: String) =
    operation {
      request("POST", "/forgot-password", fields("email" to email))
    }

  suspend fun reset(
    token: String,
    password: String,
  ) = operation {
    request("POST", "/reset-password", fields("token" to token, "password" to password))
  }
}
