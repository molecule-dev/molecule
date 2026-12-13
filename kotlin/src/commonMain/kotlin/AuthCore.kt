@file:OptIn(kotlin.time.ExperimentalTime::class)

package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlin.time.Clock

// --- JWT & Token Storage ---

fun parseJwt(token: String): JsonObject? {
  val parts = token.split('.')
  if (parts.size < 2) return null
  return try {
    val payloadBytes = urlBase64ToByteArray(parts[1])
    Json.parseToJsonElement(payloadBytes.decodeToString()).jsonObject
  } catch (_: Throwable) {
    null
  }
}

fun getTokenExpiration(token: String): Long? {
  val payload = parseJwt(token) ?: return null
  val exp = payload["exp"]?.jsonPrimitive?.longOrNull ?: return null
  return exp * 1_000L
}

fun isTokenExpired(
  token: String,
  bufferSeconds: Long = 0L,
  nowMillis: Long = Clock.System.now().toEpochMilliseconds(),
): Boolean {
  val expMs = getTokenExpiration(token) ?: return true
  return nowMillis + bufferSeconds * 1_000L >= expMs
}

interface AuthStorageAdapter {
  fun getItem(key: String): String?

  fun setItem(
    key: String,
    value: String,
  )

  fun removeItem(key: String)
}

class BrowserStorageAdapter(
  val kind: String = "local",
  private val backing: AuthStorageAdapter? = null,
) : AuthStorageAdapter {
  private val memory = mutableMapOf<String, String>()
  private val usableBacking: AuthStorageAdapter?

  init {
    usableBacking =
      if (backing != null) {
        try {
          val probe = "__mol_storage_probe__"
          backing.setItem(probe, "1")
          backing.removeItem(probe)
          backing
        } catch (_: Throwable) {
          null
        }
      } else {
        null
      }
  }

  override fun getItem(key: String): String? =
    try {
      usableBacking?.getItem(key) ?: memory[key]
    } catch (_: Throwable) {
      memory[key]
    }

  override fun setItem(
    key: String,
    value: String,
  ) {
    memory[key] = value
    try {
      usableBacking?.setItem(key, value)
    } catch (_: Throwable) {
      // Fallback to in-memory storage on quota/blocked browser environments.
    }
  }

  override fun removeItem(key: String) {
    memory.remove(key)
    try {
      usableBacking?.removeItem(key)
    } catch (_: Throwable) {
      // Best-effort removal.
    }
  }
}

fun createBrowserStorageAdapter(
  kind: String = "local",
  backing: AuthStorageAdapter? = null,
): AuthStorageAdapter = BrowserStorageAdapter(kind, backing)

class TokenStorage(
  private val adapter: AuthStorageAdapter,
  private val prefix: String = "mol_auth_",
  private val tokenKey: String? = null,
) {
  private val accessKey: String get() = tokenKey ?: "${prefix}access_token"
  private val refreshKey: String get() = "${prefix}refresh_token"
  private val userKey: String get() = "${prefix}user"

  fun getAccessToken(): String? = adapter.getItem(accessKey)

  fun setAccessToken(token: String?) {
    if (token == null) adapter.removeItem(accessKey) else adapter.setItem(accessKey, token)
  }

  fun getRefreshToken(): String? = adapter.getItem(refreshKey)

  fun setRefreshToken(token: String?) {
    if (token == null) adapter.removeItem(refreshKey) else adapter.setItem(refreshKey, token)
  }

  fun getUserJson(): JsonObject? {
    val raw = adapter.getItem(userKey) ?: return null
    return try {
      Json.parseToJsonElement(raw).jsonObject
    } catch (_: Throwable) {
      null
    }
  }

  fun setUserJson(user: JsonObject?) {
    if (user == null) adapter.removeItem(userKey) else adapter.setItem(userKey, user.toString())
  }

  fun clear() {
    adapter.removeItem(accessKey)
    adapter.removeItem(refreshKey)
    adapter.removeItem(userKey)
  }
}

fun createTokenStorage(
  adapter: AuthStorageAdapter,
  prefix: String = "mol_auth_",
  tokenKey: String? = null,
): TokenStorage = TokenStorage(adapter, prefix, tokenKey)

// --- AuthError & Diagnostics ---

class AuthError(
  message: String,
  val status: Int = 0,
  val body: JsonObject = buildJsonObject {},
  val response: HttpResponse<JsonElement?>? = null,
  val errorKey: String? = null,
  val aborted: Boolean = false,
  val fieldsSentButReportedMissing: List<String> = emptyList(),
  cause: Throwable? = null,
) : RuntimeException(message, cause)

enum class CookieRestoreMode { Hint, Always }

data class AuthChallenge(
  val type: String,
  val data: JsonObject = buildJsonObject {},
)

data class AuthResult<T>(
  val user: T? = null,
  val accessToken: String? = null,
  val refreshToken: String? = null,
  val challenge: AuthChallenge? = null,
)

data class ConfigurableAuthState<T>(
  val status: AuthStatus = AuthStatus.Loading,
  val initialized: Boolean = false,
  val authenticated: Boolean = false,
  val user: T? = null,
  val loading: Boolean = false,
  val error: String? = null,
  val sessionRevision: Long = 0L,
)

data class AuthClientConfig<T>(
  val baseURL: String = "",
  val loginEndpoint: String = "/auth/login",
  val logoutEndpoint: String? = "/auth/logout",
  val registerEndpoint: String = "/auth/register",
  val refreshEndpoint: String = "/auth/refresh",
  val profileEndpoint: (T) -> String = { "/auth/profile" },
  val profileUpdateMethod: String = "PATCH",
  val currentUserEndpoint: String = "/auth/me",
  val currentUserRejectionStatuses: Set<Int> = setOf(401, 403),
  val cookieRestore: CookieRestoreMode = CookieRestoreMode.Hint,
  val requestTimeoutMs: Long = 10_000L,
  val storagePrefix: String = "mol_auth_",
  val tokenKey: String? = null,
  val authScheme: String = "Bearer",
  val requestEnvelope: String? = null,
  val mapRequestBody: ((JsonObject) -> JsonObject)? = null,
  val profileRequestBody: ((JsonObject) -> JsonObject)? = null,
  val mapAuthResponse: (JsonObject) -> AuthResult<T>,
  val encodeUser: (T) -> JsonObject,
  val decodeUser: (JsonObject) -> T?,
  val storage: AuthStorageAdapter = BrowserStorageAdapter(),
  val shouldRestoreUser: (T) -> Boolean = { true },
  val autoRefresh: Boolean = false,
  val refreshBufferSeconds: Long = 60L,
  val forgotPasswordEndpoint: String = "/auth/forgot-password",
  val resetPasswordEndpoint: String = "/auth/reset-password",
  val changePasswordEndpoint: (T) -> String = { "/auth/password" },
  val changePasswordMethod: String = "POST",
)

interface ConfigurableAuthClient<T> {
  fun getState(): ConfigurableAuthState<T>

  fun isAuthenticated(): Boolean

  fun getUser(): T?

  fun getAccessToken(): String?

  fun getRefreshToken(): String?

  fun setAccessToken(token: String?)

  fun setUser(user: T?)

  suspend fun initialize(): ConfigurableAuthState<T>

  suspend fun whenRestored(): ConfigurableAuthState<T>

  suspend fun validateSession(): ConfigurableAuthState<T>

  suspend fun login(credentials: JsonObject): AuthResult<T>

  suspend fun register(payload: JsonObject): AuthResult<T>

  suspend fun logout()

  suspend fun refresh(): AuthResult<T>

  suspend fun updateProfile(patch: JsonObject): T

  fun subscribe(listener: (ConfigurableAuthState<T>) -> Unit): () -> Unit

  fun destroy()
}

class JwtAuthClient<T>(
  private val config: AuthClientConfig<T>,
  private val httpClient: AppHttpClient,
  private val scope: CoroutineScope? = null,
  private val clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
) : ConfigurableAuthClient<T> {
  private val tokens = createTokenStorage(config.storage, config.storagePrefix, config.tokenKey)
  private val listeners = mutableListOf<(ConfigurableAuthState<T>) -> Unit>()
  private var state = ConfigurableAuthState<T>()
  private var initDeferred: CompletableDeferred<ConfigurableAuthState<T>>? = null
  private var refreshJob: Job? = null
  private var revision = 0L

  init {
    val cachedToken = tokens.getAccessToken()
    val cachedUser = tokens.getUserJson()?.let { config.decodeUser(it) }
    if (cachedToken != null && cachedUser != null && config.shouldRestoreUser(cachedUser)) {
      state =
        ConfigurableAuthState(
          status = AuthStatus.Authenticated,
          initialized = true,
          authenticated = true,
          user = cachedUser,
          loading = false,
          sessionRevision = ++revision,
        )
    }
  }

  override fun getState(): ConfigurableAuthState<T> = state

  override fun isAuthenticated(): Boolean = state.authenticated

  override fun getUser(): T? = state.user

  override fun getAccessToken(): String? = tokens.getAccessToken()

  override fun getRefreshToken(): String? = tokens.getRefreshToken()

  override fun setAccessToken(token: String?) {
    tokens.setAccessToken(token)
    if (token != null && state.user != null) {
      updateState(
        state.copy(
          status = AuthStatus.Authenticated,
          initialized = true,
          authenticated = true,
          sessionRevision = ++revision,
        ),
      )
    }
  }

  override fun setUser(user: T?) {
    if (user == null) {
      stopAutoRefresh()
      tokens.clear()
      updateState(
        ConfigurableAuthState(
          status = AuthStatus.Unauthenticated,
          initialized = true,
          authenticated = false,
          user = null,
          loading = false,
          sessionRevision = ++revision,
        ),
      )
      return
    }
    tokens.setUserJson(config.encodeUser(user))
    val unchanged = state.user == user && state.status == AuthStatus.Authenticated
    val next =
      state.copy(
        status = AuthStatus.Authenticated,
        initialized = true,
        authenticated = true,
        user = user,
        loading = false,
        error = null,
        sessionRevision = if (unchanged) state.sessionRevision else ++revision,
      )
    if (!unchanged) updateState(next)
  }

  override suspend fun initialize(): ConfigurableAuthState<T> {
    val existing = initDeferred
    if (existing != null) return existing.await()
    val created = CompletableDeferred<ConfigurableAuthState<T>>()
    initDeferred = created
    val hasToken = !tokens.getAccessToken().isNullOrBlank()
    val shouldCheck = hasToken || config.cookieRestore == CookieRestoreMode.Always
    val result =
      if (shouldCheck) {
        validateSession()
      } else {
        val next =
          ConfigurableAuthState<T>(
            status = AuthStatus.Unauthenticated,
            initialized = true,
            authenticated = false,
            user = null,
            loading = false,
            sessionRevision = state.sessionRevision,
          )
        updateState(next)
        next
      }
    created.complete(result)
    return result
  }

  override suspend fun whenRestored(): ConfigurableAuthState<T> = initialize()

  override suspend fun validateSession(): ConfigurableAuthState<T> {
    val startRev = revision
    return try {
      val resp = sendRequest("GET", config.currentUserEndpoint, body = null, authenticated = true)
      if (revision != startRev) return state
      val parsed = config.mapAuthResponse(resp.data as? JsonObject ?: buildJsonObject {})
      val user = parsed.user
      if (user == null || !config.shouldRestoreUser(user)) {
        tokens.clear()
        val unauth =
          ConfigurableAuthState<T>(
            status = AuthStatus.Unauthenticated,
            initialized = true,
            authenticated = false,
            user = null,
            loading = false,
            sessionRevision = ++revision,
          )
        updateState(unauth)
        return unauth
      }
      parsed.accessToken?.let { tokens.setAccessToken(it) }
      parsed.refreshToken?.let { tokens.setRefreshToken(it) }
      tokens.setUserJson(config.encodeUser(user))
      scheduleAutoRefresh()
      val unchanged = state.status == AuthStatus.Authenticated && state.initialized && state.user == user
      val next =
        ConfigurableAuthState<T>(
          status = AuthStatus.Authenticated,
          initialized = true,
          authenticated = true,
          user = user,
          loading = false,
          sessionRevision = if (unchanged) state.sessionRevision else ++revision,
        )
      if (!unchanged) updateState(next)
      state
    } catch (e: AuthError) {
      if (revision != startRev) return state
      if (e.status in config.currentUserRejectionStatuses) {
        tokens.clear()
        val unauth =
          ConfigurableAuthState<T>(
            status = AuthStatus.Unauthenticated,
            initialized = true,
            authenticated = false,
            user = null,
            loading = false,
            error = e.message,
            sessionRevision = ++revision,
          )
        updateState(unauth)
        unauth
      } else {
        val unavail =
          state.copy(
            status = AuthStatus.Unavailable,
            initialized = true,
            loading = false,
            error = e.message,
          )
        updateState(unavail)
        unavail
      }
    }
  }

  override suspend fun login(credentials: JsonObject): AuthResult<T> {
    val startRev = revision
    val payload = wrapPayload(credentials, config.mapRequestBody)
    val resp = sendRequest("POST", config.loginEndpoint, payload, authenticated = false)
    val result = config.mapAuthResponse(resp.data as? JsonObject ?: buildJsonObject {})
    if (revision != startRev) return result
    if (result.challenge == null && result.user != null) {
      adoptResult(result)
    }
    return result
  }

  override suspend fun register(payload: JsonObject): AuthResult<T> {
    val startRev = revision
    val body = wrapPayload(payload, config.mapRequestBody)
    val resp = sendRequest("POST", config.registerEndpoint, body, authenticated = false)
    val result = config.mapAuthResponse(resp.data as? JsonObject ?: buildJsonObject {})
    if (revision != startRev) return result
    if (result.challenge == null && result.user != null) {
      adoptResult(result)
    }
    return result
  }

  override suspend fun logout() {
    stopAutoRefresh()
    revision++
    val endpoint = config.logoutEndpoint
    if (!endpoint.isNullOrBlank()) {
      try {
        sendRequest("POST", endpoint, body = null, authenticated = true)
      } catch (c: CancellationException) {
        throw c
      } catch (_: Throwable) {
        // Upstream contract: logout() NEVER rejects on server/network failures.
      }
    }
    tokens.clear()
    updateState(
      ConfigurableAuthState(
        status = AuthStatus.Unauthenticated,
        initialized = true,
        authenticated = false,
        user = null,
        loading = false,
        sessionRevision = revision,
      ),
    )
  }

  override suspend fun refresh(): AuthResult<T> {
    val startRev = revision
    val refreshToken = tokens.getRefreshToken()
    val payload = if (refreshToken != null) buildJsonObject { put("refreshToken", JsonPrimitive(refreshToken)) } else null
    val resp = sendRequest("POST", config.refreshEndpoint, payload, authenticated = true)
    val result = config.mapAuthResponse(resp.data as? JsonObject ?: buildJsonObject {})
    if (revision != startRev) return result
    if (result.user != null || result.accessToken != null) {
      adoptResult(result)
    }
    return result
  }

  override suspend fun updateProfile(patch: JsonObject): T {
    val currentUser = state.user ?: throw AuthError("Not authenticated", status = 401, errorKey = "auth.error.notAuthenticated")
    val startRev = revision
    val body = wrapPayload(patch, config.profileRequestBody ?: config.mapRequestBody)
    val endpoint = config.profileEndpoint(currentUser)
    val resp = sendRequest(config.profileUpdateMethod, endpoint, body, authenticated = true)
    val respObj = resp.data as? JsonObject ?: buildJsonObject {}
    val mapped = config.mapAuthResponse(respObj).user
    val mergedUser: T =
      if (mapped != null) {
        val currentMap = config.encodeUser(currentUser).toMutableMap()
        val returnedMap = config.encodeUser(mapped)
        for ((k, v) in patch) {
          if (v is JsonNull) currentMap.remove(k) else currentMap[k] = v
        }
        for ((k, v) in returnedMap) {
          if (v !is JsonNull) currentMap[k] = v
        }
        config.decodeUser(JsonObject(currentMap)) ?: mapped
      } else {
        val currentMap = config.encodeUser(currentUser).toMutableMap()
        for ((k, v) in patch) {
          if (v is JsonNull) currentMap.remove(k) else currentMap[k] = v
        }
        config.decodeUser(JsonObject(currentMap)) ?: currentUser
      }
    if (revision != startRev) return mergedUser
    tokens.setUserJson(config.encodeUser(mergedUser))
    updateState(state.copy(user = mergedUser, sessionRevision = ++revision))
    return mergedUser
  }

  override fun subscribe(listener: (ConfigurableAuthState<T>) -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  override fun destroy() {
    stopAutoRefresh()
    listeners.clear()
  }

  private fun adoptResult(result: AuthResult<T>) {
    result.accessToken?.let { tokens.setAccessToken(it) }
    result.refreshToken?.let { tokens.setRefreshToken(it) }
    val nextUser = result.user ?: state.user
    if (nextUser != null) {
      tokens.setUserJson(config.encodeUser(nextUser))
    }
    scheduleAutoRefresh()
    updateState(
      ConfigurableAuthState(
        status = if (nextUser != null) AuthStatus.Authenticated else state.status,
        initialized = true,
        authenticated = nextUser != null,
        user = nextUser,
        loading = false,
        error = null,
        sessionRevision = ++revision,
      ),
    )
  }

  private fun scheduleAutoRefresh() {
    stopAutoRefresh()
    if (!config.autoRefresh) return
    val refreshToken = tokens.getRefreshToken() ?: return
    val accessToken = tokens.getAccessToken() ?: return
    val expMs = getTokenExpiration(accessToken) ?: return
    val coroutineScope = scope ?: return
    val delayMs = (expMs - clock() - config.refreshBufferSeconds * 1_000L).coerceAtLeast(0L)
    if (refreshToken.isBlank()) return
    refreshJob =
      coroutineScope.launch {
        if (delayMs > 0L) delay(delayMs)
        try {
          refresh()
        } catch (c: CancellationException) {
          throw c
        } catch (_: Throwable) {
          // Best-effort background refresh.
        }
      }
  }

  private fun stopAutoRefresh() {
    refreshJob?.cancel()
    refreshJob = null
  }

  private fun wrapPayload(
    payload: JsonObject,
    mapper: ((JsonObject) -> JsonObject)?,
  ): JsonObject {
    val mapped = mapper?.invoke(payload) ?: payload
    val env = config.requestEnvelope ?: return mapped
    return buildJsonObject { put(env, mapped) }
  }

  private suspend fun sendRequest(
    method: String,
    path: String,
    body: JsonObject?,
    authenticated: Boolean,
  ): HttpResponse<JsonElement?> {
    val headers = mutableMapOf<String, String>()
    if (authenticated) {
      val token = tokens.getAccessToken()
      if (!token.isNullOrBlank()) {
        headers["Authorization"] = "${config.authScheme} $token"
      }
    }
    val url = joinBaseUrl(config.baseURL, path)
    val req =
      HttpRequestConfig(
        method = method,
        url = url,
        headers = headers,
        timeoutMs = config.requestTimeoutMs,
        withCredentials = true,
        skipAuthGate = true,
        data = body,
      )
    return try {
      withTimeout(config.requestTimeoutMs) {
        httpClient.request(req)
      }
    } catch (e: HttpError) {
      val errBody = e.response?.data as? JsonObject ?: buildJsonObject {}
      val sentKeys = body?.keys.orEmpty()
      val missingFields =
        sentKeys.filter { k ->
          val msg = (e.message ?: "").lowercase()
          k.lowercase() in msg && "required" in msg
        }
      throw AuthError(
        message = e.message ?: "Auth request failed",
        status = e.status,
        body = errBody,
        response = e.response,
        errorKey = e.errorKey,
        aborted = e.aborted,
        fieldsSentButReportedMissing = missingFields,
        cause = e,
      )
    } catch (t: Throwable) {
      if (t is CancellationException) throw t
      throw AuthError(
        message = t.message ?: "Auth request failed",
        status = 0,
        errorKey = "auth.error.network",
        cause = t,
      )
    }
  }

  private fun updateState(next: ConfigurableAuthState<T>) {
    state = next
    listeners.toList().forEach { it(next) }
  }
}

fun <T> createJwtAuthClient(
  config: AuthClientConfig<T>,
  httpClient: AppHttpClient,
  scope: CoroutineScope? = null,
  clock: () -> Long = { Clock.System.now().toEpochMilliseconds() },
): ConfigurableAuthClient<T> = JwtAuthClient(config, httpClient, scope, clock)

val authClientKey = Key<ConfigurableAuthClient<*>>("auth-client")

fun Registry.setAuthClient(client: ConfigurableAuthClient<*>) = bond(authClientKey, client)

fun Registry.hasAuthClient(): Boolean = isBonded(authClientKey)

fun Registry.getAuthClient(): ConfigurableAuthClient<*> = getProvider(authClientKey)
