package dev.molecule

import io.ktor.client.HttpClient
import io.ktor.client.plugins.websocket.WebSockets
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

object Services {
  val logger = Key<LogProvider>("logger")
  val analytics = Key<AnalyticsProvider>("analytics")
  val query = Key<QueryProvider>("query")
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
  bond(Services.realtime, bundled(REALTIME_PROVIDER, "@molecule/app-realtime-ktor", RealtimeClient(client)))
  bond(statusDashboardKey, bundled(STATUS_DASHBOARD_PROVIDER, "@molecule/app-status-dashboard-http", HttpStatusDashboard(client, base)))
  val uploads = UploadProvider { scope, options -> UploadQueue(scope, options, KtorUploadTransport(client)) }
  bond(uploadProviderKey, bundled(FILE_UPLOAD_PROVIDER, "@molecule/app-file-upload-ktor", uploads))
}

fun registry(
  persistent: Storage,
  transport: Transport,
  cookies: Boolean,
  session: NativeSession? = null,
) = Registry().apply {
  bond(Services.storage, storage(persistent))
  bond(Services.state, stateFactory())
  bond(formKey, bundled(FORMS_PROVIDER, "@molecule/app-forms-compose", NativeForms))
  bond(dragDropKey, bundled(DRAG_DROP_PROVIDER, "@molecule/app-drag-drop-compose", DragContext()))
  bond(calendarKey, bundled(CALENDAR_PROVIDER, "@molecule/app-calendar-compose", composeCalendar))
  bond(Services.query, bundled(QUERY_PROVIDER, "@molecule/app-query-memory", MemoryQueries))
  bond(Services.logger, bundled(LOGGER_PROVIDER, "@molecule/app-logger-compose", LogProvider()))
  bond(Services.http, bundled(HTTP_PROVIDER, "@molecule/app-http-ktor", transport))
  bond(Services.auth, bundled(AUTH_PROVIDER, "@molecule/app-auth-ktor", AuthClient(getProvider(Services.http), cookies, session)))
  bond(billingKey, getProvider(Services.auth).billingProvider())
  bond(Services.theme, isGlass())
  bond(Services.featureFlags, FeatureFlags(emptyMap(), getProvider(Services.storage)))
  bond(Services.notifications, notificationFactory())
  bond(clientSearchKey, bundled(CLIENT_SEARCH_PROVIDER, "@molecule/app-client-search-local", LocalSearch))
  bond(commandPaletteKey, bundled(COMMAND_PALETTE_PROVIDER, "@molecule/app-command-palette-compose", composeCommandPalette))
  bond(tourKey, bundled(TOUR_PROVIDER, "@molecule/app-tour-compose", ComposeTours))
  bond(dataTableKey, bundled(DATA_TABLE_PROVIDER, "@molecule/app-data-table-compose", ComposeTables))
  bond(virtualScrollKey, bundled(VIRTUAL_SCROLL_PROVIDER, "@molecule/app-virtual-scroll-compose", composeVirtualScroll))
  bond(markdownKey, bundled(MARKDOWN_PROVIDER, "@molecule/app-markdown-compose", ComposeMarkdown))
  bond(navigationKey, bundled(ROUTING_PROVIDER, "@molecule/app-routing-compose", Navigation()))
  bond(mapKey, bundled(MAPS_PROVIDER, "@molecule/app-maps-compose", composeMaps))
  bond(chartKey, bundled(CHARTS_PROVIDER, "@molecule/app-charts-compose", composeCharts))
  bond(kanbanKey, bundled(KANBAN_PROVIDER, "@molecule/app-kanban-default", DefaultKanban))
  bond(fontsKey, FontBook().apply { setFont(FONTS_PROVIDER) })
  bond(keyboardKey, bundled(KEYBOARD_SHORTCUTS_PROVIDER, "@molecule/app-keyboard-shortcuts-compose", ComposeShortcuts()))
  setCountryFlags(bundled(COUNTRY_FLAGS_PROVIDER, "@molecule/app-country-flags-country-flag-icons", countryFlagIcons))
  bond(stepperKey, stepperFactory())
  bond(treeViewKey, treeViewFactory())
  bond(timelineKey, timelineFactory())
  bond(galleryKey, bundled(GALLERY_PROVIDER, "@molecule/app-gallery-compose", ComposeGallery))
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
