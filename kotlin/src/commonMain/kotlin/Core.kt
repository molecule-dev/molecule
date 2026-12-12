package dev.molecule

import io.ktor.client.HttpClient
import io.ktor.client.plugins.websocket.WebSockets
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

object Services {
  val realtime = Key<RealtimeClient>("realtime")
  val notifications = Key<NotificationProvider>("notification-center")
  val featureFlags = Key<FeatureFlags>("feature-flags")
  val storage = Key<Storage>("storage")
  val state = Key<StateProvider>("state")
  val auth = Key<AuthClient>("auth")
  val http = Key<Transport>("http")
  val theme = Key<Boolean>("glass")
}

fun moleculeHttpClient() =
  HttpClient {
    followRedirects = false
    install(WebSockets)
  }

fun appRegistry(
  persistent: Storage,
  client: HttpClient,
  base: String,
  cookies: Boolean,
  encryptedSessionStorage: Storage? = null,
) = registry(persistent, KtorTransport(client, base), cookies, encryptedSessionStorage?.let { NativeSession(it, base) }).apply {
  bond(Services.realtime, RealtimeClient(client))
}

fun registry(
  persistent: Storage,
  transport: Transport,
  cookies: Boolean,
  session: NativeSession? = null,
) = Registry().apply {
  bond(Services.storage, storage(persistent))
  bond(Services.state, stateFactory())
  bond(Services.http, transport)
  bond(Services.auth, AuthClient(getProvider(Services.http), cookies, session))
  bond(Services.theme, isGlass())
  bond(Services.featureFlags, FeatureFlags(emptyMap(), getProvider(Services.storage)))
  bond(Services.notifications, DefaultNotifications())
  bond(clientSearchKey, LocalSearch)
  bond(commandPaletteKey, composeCommandPalette)
  bond(tourKey, ComposeTours)
  bond(dataTableKey, ComposeTables)
  bond(keyboardKey, ComposeShortcuts())
  setCountryFlags(countryFlagIcons)
  bond(stepperKey, DefaultStepper)
  bond(treeViewKey, treeViewFactory())
  bond(timelineKey, timelineFactory())
  bond(galleryKey, ComposeGallery)
  bond(colorPickerKey, colorPickerFactory())
  bond(dateRangeKey, dateRangeFactory())
}

class Router(
  initial: String,
  private val navigate: (String) -> Unit,
) {
  private val current = MutableStateFlow(initial)
  val route: StateFlow<String> = current

  fun open(
    path: String,
    signedIn: Boolean,
  ) {
    val safe =
      when {
        signedIn -> "/settings"
        path in setOf("/signup", "/forgot-password", "/reset-password") -> path
        else -> "/login"
      }
    current.value = safe
    navigate(safe)
  }
}
