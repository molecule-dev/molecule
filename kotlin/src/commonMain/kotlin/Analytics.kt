package dev.molecule
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

data class AnalyticsUser(
  val userId: String,
  val email: String? = null,
  val name: String? = null,
  val traits: JsonObject = JsonObject(emptyMap()),
)

data class AnalyticsEvent(
  val name: String,
  val properties: JsonObject = JsonObject(emptyMap()),
  val timestamp: String? = null,
  val userId: String? = null,
  val anonymousId: String? = null,
)

data class AnalyticsPage(
  val path: String = "",
  val url: String? = null,
  val name: String? = null,
  val category: String? = null,
  val referrer: String? = null,
  val properties: JsonObject = JsonObject(emptyMap()),
)

interface AnalyticsProvider {
  suspend fun identify(user: AnalyticsUser)

  suspend fun track(event: AnalyticsEvent)

  suspend fun page(view: AnalyticsPage)

  suspend fun group(
    id: String,
    traits: JsonObject = JsonObject(emptyMap()),
  ) {}

  suspend fun reset() {}

  suspend fun flush() {}
}

object NoopAnalyticsProvider : AnalyticsProvider {
  override suspend fun identify(user: AnalyticsUser) = Unit

  override suspend fun track(event: AnalyticsEvent) = Unit

  override suspend fun page(view: AnalyticsPage) = Unit
}

private fun sanitizeUser(user: AnalyticsUser): AnalyticsUser =
  user.copy(
    userId = redactLogText(user.userId),
    email = user.email?.let { redactLogText(it) },
    name = user.name?.let { redactLogText(it) },
    traits = redactLogData(user.traits) as JsonObject,
  )

private fun sanitizeEvent(event: AnalyticsEvent): AnalyticsEvent =
  event.copy(
    name = redactLogText(event.name),
    properties = redactLogData(event.properties) as JsonObject,
    userId = event.userId?.let { redactLogText(it) },
    anonymousId = event.anonymousId?.let { redactLogText(it) },
  )

private fun sanitizePage(view: AnalyticsPage): AnalyticsPage =
  view.copy(
    path = redactLogText(view.path),
    url = view.url?.let { redactLogText(it) },
    name = view.name?.let { redactLogText(it) },
    category = view.category?.let { redactLogText(it) },
    referrer = view.referrer?.let { redactLogText(it) },
    properties = redactLogData(view.properties) as JsonObject,
  )

fun credentialSafeAnalyticsProvider(delegate: AnalyticsProvider): AnalyticsProvider =
  object : AnalyticsProvider {
    override suspend fun identify(user: AnalyticsUser) = delegate.identify(sanitizeUser(user))

    override suspend fun track(event: AnalyticsEvent) = delegate.track(sanitizeEvent(event))

    override suspend fun page(view: AnalyticsPage) = delegate.page(sanitizePage(view))

    override suspend fun group(
      id: String,
      traits: JsonObject,
    ) = delegate.group(redactLogText(id), redactLogData(traits) as JsonObject)

    override suspend fun reset() = delegate.reset()

    override suspend fun flush() = delegate.flush()
  }

val SDK_SESSION_ENTRY_PROPERTIES: Set<String> =
  setOf(
    "\$session_id",
    "\$session_entry_url",
    "\$session_entry_host",
    "\$session_entry_pathname",
    "\$session_entry_referrer",
    "\$session_entry_referring_domain",
    "\$initial_referrer",
    "\$initial_referring_domain",
    "\$referrer",
    "\$referring_domain",
    "\$current_url",
    "token",
    "\$token",
    "distinct_id",
    "\$distinct_id",
  )

private val referringDomainKeys =
  setOf(
    "\$referring_domain",
    "\$initial_referring_domain",
    "\$session_entry_referring_domain",
  )

private val rootSdkIdentifierKeys =
  setOf("token", "\$token", "distinct_id", "\$distinct_id", "\$session_id", "api_key", "\$group_key", "\$group_id", "group_key", "group_id")

private val authorityUserinfoPattern = Regex("""^([^/@\s:]+:[^/@\s]*)@(.+)$""")

fun snapshotAnalyticsSdkUrls(
  payload: JsonObject,
  isRoot: Boolean = true,
): JsonObject {
  fun scrubElement(
    key: String?,
    element: kotlinx.serialization.json.JsonElement,
    rootLevel: Boolean,
  ): kotlinx.serialization.json.JsonElement =
    when (element) {
      is JsonObject -> snapshotAnalyticsSdkUrls(element, isRoot = false)
      is kotlinx.serialization.json.JsonArray ->
        kotlinx.serialization.json.JsonArray(element.map { scrubElement(null, it, false) })
      is kotlinx.serialization.json.JsonPrimitive -> {
        if (!element.isString) {
          element
        } else {
          val text = element.content
          when {
            key != null && rootLevel && key in rootSdkIdentifierKeys -> element
            key != null && key in referringDomainKeys -> {
              val m = authorityUserinfoPattern.matchEntire(text)
              if (m != null) {
                kotlinx.serialization.json.JsonPrimitive("[REDACTED]@${m.groupValues[2]}")
              } else {
                kotlinx.serialization.json.JsonPrimitive(redactLogText(text))
              }
            }
            key != null && key in SDK_SESSION_ENTRY_PROPERTIES ->
              kotlinx.serialization.json.JsonPrimitive(redactLogText(text))
            key != null && sensitive(key) ->
              kotlinx.serialization.json.JsonPrimitive("[REDACTED]")
            else -> kotlinx.serialization.json.JsonPrimitive(redactLogText(text))
          }
        }
      }
    }
  return JsonObject(
    payload.mapValues { (k, v) ->
      if (isRoot && k in rootSdkIdentifierKeys && v is kotlinx.serialization.json.JsonPrimitive) {
        v
      } else if (!isRoot && k !in SDK_SESSION_ENTRY_PROPERTIES && sensitive(k)) {
        kotlinx.serialization.json.JsonPrimitive("[REDACTED]")
      } else {
        scrubElement(k, v, isRoot)
      }
    },
  )
}

fun Registry.setAnalyticsProvider(provider: AnalyticsProvider) = bond(Services.analytics, provider)

fun Registry.hasAnalyticsProvider(): Boolean = isBonded(Services.analytics)

fun Registry.getAnalyticsProvider(): AnalyticsProvider =
  get(Services.analytics)?.let { credentialSafeAnalyticsProvider(it) } ?: NoopAnalyticsProvider

suspend fun Registry.analyticsIdentify(user: AnalyticsUser) {
  try {
    getAnalyticsProvider().identify(user)
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    // Best-effort analytics facade swallows provider errors.
  }
}

suspend fun Registry.analyticsTrack(event: AnalyticsEvent) {
  try {
    getAnalyticsProvider().track(event)
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    // Best-effort analytics facade swallows provider errors.
  }
}

suspend fun Registry.analyticsPage(view: AnalyticsPage) {
  try {
    getAnalyticsProvider().page(view)
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    // Best-effort analytics facade swallows provider errors.
  }
}

suspend fun Registry.analyticsGroup(
  id: String,
  traits: JsonObject = JsonObject(emptyMap()),
) {
  try {
    getAnalyticsProvider().group(id, traits)
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    // Best-effort analytics facade swallows provider errors.
  }
}

suspend fun Registry.analyticsReset() {
  try {
    getAnalyticsProvider().reset()
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    // Best-effort analytics facade swallows provider errors.
  }
}

suspend fun Registry.analyticsFlush() {
  try {
    getAnalyticsProvider().flush()
  } catch (c: CancellationException) {
    throw c
  } catch (_: Throwable) {
    // Best-effort analytics facade swallows provider errors.
  }
}

data class AutoTrackingOptions<TUser>(
  val authClient: ConfigurableAuthClient<TUser>? = null,
  val router: Navigation? = null,
  val identifyUser: (TUser) -> AnalyticsUser? = { null },
)

fun <TUser> Registry.setupAutoTracking(
  scope: CoroutineScope,
  options: AutoTrackingOptions<TUser>,
): () -> Unit {
  val unsubs = mutableListOf<() -> Unit>()
  options.authClient?.let { auth ->
    var prevUser: TUser? = auth.getUser()
    unsubs +=
      auth.subscribe { st ->
        val next = st.user
        if (next != null && next != prevUser) {
          val id = options.identifyUser(next)
          scope.launch {
            if (id != null) analyticsIdentify(id)
            analyticsTrack(
              AnalyticsEvent(
                "auth.login",
                buildJsonObject { if (id != null) put("userId", id.userId) },
              ),
            )
          }
        } else if (next == null && prevUser != null) {
          scope.launch {
            analyticsTrack(AnalyticsEvent("auth.logout"))
            analyticsReset()
          }
        }
        prevUser = next
      }
  }
  options.router?.let { router ->
    unsubs +=
      router.subscribe { loc, _ ->
        scope.launch {
          analyticsPage(AnalyticsPage(path = loc.pathname, url = loc.url))
        }
      }
  }
  return { unsubs.forEach { it() } }
}

/** Optional tracking is installed explicitly by hosts after consent. */
sealed interface TrackingSignal {
  data class SignedIn(
    val user: Account,
    val registered: Boolean = false,
  ) : TrackingSignal

  data object SignedOut : TrackingSignal

  data class AuthFailure(
    val error: String,
  ) : TrackingSignal

  data class Route(
    val path: String,
    val search: String = "",
    val hash: String = "",
  ) : TrackingSignal

  data class RequestError(
    val status: Int,
    val method: String,
    val url: String,
    val message: String,
  ) : TrackingSignal

  data class Lifecycle(
    val current: String,
    val previous: String,
  ) : TrackingSignal

  data class DeepLink(
    val url: String,
  ) : TrackingSignal

  data class PushReceived(
    val id: String,
    val title: String,
    val foreground: Boolean,
  ) : TrackingSignal

  data class PushAction(
    val id: String,
    val title: String,
    val actionId: String?,
  ) : TrackingSignal
}

fun Registry.trackSignals(
  scope: CoroutineScope,
  events: Flow<TrackingSignal>,
  identity: (Account) -> AnalyticsUser? = { user ->
    user.id
      .takeIf {
        it.isNotBlank()
      }?.let { AnalyticsUser(it, user.email, user.name) }
  },
  onError: (Exception) -> Unit = {},
): () -> Unit {
  val job =
    scope.launch {
      suspend fun emit(action: suspend AnalyticsProvider.() -> Unit) {
        try {
          getProvider(Services.analytics).action()
        } catch (e: CancellationException) {
          throw e
        } catch (e: Exception) {
          onError(e)
        }
      }

      suspend fun event(
        name: String,
        fields: JsonObject = JsonObject(emptyMap()),
      ) = emit {
        track(AnalyticsEvent(name, redactLogData(fields) as JsonObject))
      }
      events.collect { signal ->
        when (signal) {
          is TrackingSignal.SignedIn -> {
            val user = identity(signal.user)
            if (user != null) emit { identify(user.copy(traits = redactLogData(user.traits) as JsonObject)) }
            event(
              if (signal.registered) "auth.register" else "auth.login",
              buildJsonObject {
                if (user !=
                  null
                ) {
                  put("userId", user.userId)
                }
              },
            )
          }
          TrackingSignal.SignedOut -> {
            event("auth.logout")
            emit { reset() }
          }
          is TrackingSignal.AuthFailure -> event("auth.error", buildJsonObject { put("error", signal.error) })
          is TrackingSignal.Route ->
            emit {
              page(AnalyticsPage(redactLogText(signal.path), redactLogText(signal.path + signal.search + signal.hash)))
            }
          is TrackingSignal.RequestError ->
            event(
              "http.error",
              buildJsonObject {
                put("method", signal.method)
                put("url", signal.url)
                put("status", signal.status)
                put("message", signal.message)
              },
            )
          is TrackingSignal.Lifecycle ->
            if (signal.current != signal.previous) {
              val name =
                when (signal.current) {
                  "active" -> "app.foreground"
                  "background" -> "app.background"
                  else -> null
                }
              if (name != null) event(name, buildJsonObject { put("previous", signal.previous) })
            }
          is TrackingSignal.DeepLink -> event("deeplink.open", buildJsonObject { put("url", signal.url) })
          is TrackingSignal.PushReceived ->
            event(
              "push.received",
              buildJsonObject {
                put("id", signal.id)
                put("title", signal.title)
                put("foreground", signal.foreground)
              },
            )
          is TrackingSignal.PushAction ->
            event(
              "push.tapped",
              buildJsonObject {
                put("id", signal.id)
                put("title", signal.title)
                signal.actionId?.let { put("actionId", it) }
              },
            )
        }
      }
    }
  return { job.cancel() }
}

class LocalAnalytics(
  private val sink: EventSink,
) : AnalyticsProvider {
  private var user: String? = null
  private var group: String? = null
  private val pending = mutableListOf<Event>()

  private fun queue(
    kind: String,
    name: String,
    data: JsonObject,
  ) {
    val attributes =
      (redactLogData(data) as JsonObject).mapValues { it.value.toString() } +
        listOfNotNull(user?.let { "userId" to it }, group?.let { "groupId" to it }).toMap()
    pending.add(Event(kind, redactLogText(name), attributes))
  }

  override suspend fun identify(user: AnalyticsUser) {
    this.user = user.userId
    queue("identify", user.userId, user.traits)
  }

  override suspend fun track(event: AnalyticsEvent) = queue("analytics", event.name, event.properties)

  override suspend fun page(view: AnalyticsPage) = queue("page", view.path, view.properties)

  override suspend fun group(
    id: String,
    traits: JsonObject,
  ) {
    group = id
    queue("group", id, traits)
  }

  override suspend fun reset() {
    user = null
    group = null
  }

  override suspend fun flush() {
    while (pending.isNotEmpty()) {
      sink.record(pending.first())
      pending.removeAt(0)
    }
  }
}
