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
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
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
    val body = Json.parseToJsonElement(response.bodyAsText().ifBlank { "{}" }).jsonObject
    val bearer = response.headers[HttpHeaders.Authorization]?.takeIf { it.startsWith("Bearer ", true) }?.substringAfter(' ')
    return Reply(body, bearer ?: body.string("accessToken"))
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
  val user: StateFlow<Account?> = account

  private fun clear() {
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
    account.value = profile
    return true
  }

  private fun adopt(response: JsonObject) {
    account.value = decode(response)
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
    lock.withLock {
      if (!cookies && jwt == null && session != null) {
        jwt =
          try {
            val existing = session.load() ?: return@withLock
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
  ) = lock.withLock {
    establish("", fields("username" to username, "email" to email, "password" to password))
  }

  suspend fun login(
    identifier: String,
    password: String,
    code: String? = null,
  ): Boolean =
    lock.withLock {
      val field = if ('@' in identifier) "email" else "username"
      establish("/log-in", fields(field to identifier, "password" to password, "twoFactorToken" to code))
    }

  suspend fun logout() =
    lock.withLock {
      try {
        request("POST", "/logout", authenticated = true)
      } finally {
        clear()
      }
    }

  private fun self() = "/" + requireNotNull(user.value).id.encodeURLParameter()

  suspend fun update(name: String) =
    lock.withLock {
      request("PATCH", self(), fields("name" to name), true)
      adopt(request("GET", "/me", authenticated = true))
    }

  suspend fun changePassword(
    current: String,
    next: String,
  ) = lock.withLock {
    request("PATCH", self() + "/password", fields("currentPassword" to current, "newPassword" to next), true)
  }

  suspend fun twoFactor(
    action: String,
    token: String? = null,
  ) = lock.withLock {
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
  ) = lock.withLock {
    establish("/log-in/oauth", fields("server" to provider, "code" to code, "state" to state, "codeVerifier" to verifier))
  }

  suspend fun forgot(email: String) =
    lock.withLock {
      request("POST", "/forgot-password", fields("email" to email))
    }

  suspend fun reset(
    token: String,
    password: String,
  ) = lock.withLock {
    request("POST", "/reset-password", fields("token" to token, "password" to password))
  }
}
