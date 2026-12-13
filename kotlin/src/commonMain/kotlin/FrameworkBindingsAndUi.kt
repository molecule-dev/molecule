package dev.molecule

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

// ============================================================================
// 1. Framework Targets & DI Provider (@molecule/app-{angular,react,react-native,solid,svelte,vue})
// ============================================================================

/** Target UI framework represented by `@molecule/app-*` and `@molecule/app-ui-*`. */
enum class FrameworkTarget(
  val packageName: String,
  val uiPackageName: String,
) {
  Angular("@molecule/app-angular", "@molecule/app-ui-angular"),
  React("@molecule/app-react", "@molecule/app-ui-react"),
  ReactNative("@molecule/app-react-native", "@molecule/app-ui-react-native"),
  Solid("@molecule/app-solid", "@molecule/app-ui-solid"),
  Svelte("@molecule/app-svelte", "@molecule/app-ui-svelte"),
  Vue("@molecule/app-vue", "@molecule/app-ui-vue"),
  Compose("@molecule/app-compose", "@molecule/app-ui-compose"),
}

/** CompositionLocal supplying the active Molecule [Registry]. */
val LocalMoleculeRegistry = staticCompositionLocalOf<Registry?> { null }

/** CompositionLocal identifying the active [FrameworkTarget]. */
val LocalFrameworkTarget = staticCompositionLocalOf { FrameworkTarget.Compose }

/**
 * Resolves a required service from [registry], throwing an actionable error when either
 * [MoleculeProvider] is absent or the service has not been bonded.
 */
fun <T : Any> requireMoleculeService(
  registry: Registry?,
  key: Key<T>,
  serviceName: String = key.category,
): T {
  if (registry == null) {
    throw IllegalStateException(
      "MoleculeProvider is missing: wrap your tree in MoleculeProvider(registry) before reading '$serviceName'.",
    )
  }
  return registry.get(key)
    ?: throw IllegalStateException(
      "Molecule service '$serviceName' is not provided in the active Registry. Bond '${key.category}' in setupProviders() first.",
    )
}

/**
 * Root DI provider matching `MoleculeProvider` (`@molecule/app-react` / `-vue` / `-solid` / `-svelte` / `-angular`).
 * When [awaitSession] is `true` and an auth client is bonded, holds [content] behind [MoleculeSessionReady].
 */
@Composable
fun MoleculeProvider(
  registry: Registry,
  target: FrameworkTarget = FrameworkTarget.Compose,
  awaitSession: Boolean = false,
  sessionFallback: @Composable () -> Unit = {},
  content: @Composable () -> Unit,
) {
  CompositionLocalProvider(
    LocalMoleculeRegistry provides registry,
    LocalFrameworkTarget provides target,
  ) {
    if (awaitSession && registry.hasAuthClient()) {
      MoleculeSessionReady(awaitSession = true, fallback = sessionFallback, content = content)
    } else {
      content()
    }
  }
}

/**
 * Holds [content] while auth status is [AuthStatus.Loading] when [awaitSession] is `true`.
 * Renders immediately for cached-authenticated or anonymous sessions, and renders [content]
 * without signing out when status settles as [AuthStatus.Unavailable].
 */
@Composable
fun MoleculeSessionReady(
  awaitSession: Boolean = true,
  fallback: @Composable () -> Unit = {},
  content: @Composable () -> Unit,
) {
  if (!awaitSession) {
    content()
    return
  }
  val auth = rememberMoleculeAuth<Any>()
  if (auth.isLoading) {
    fallback()
  } else {
    content()
  }
}

// ============================================================================
// 2. Reactive Compose Hooks / State Helpers
// ============================================================================

/** Reactive auth state returned by [rememberMoleculeAuth]. */
data class MoleculeAuthHook<T>(
  val state: ConfigurableAuthState<T>,
  val client: ConfigurableAuthClient<T>,
  val isAuthenticated: Boolean,
  val isLoading: Boolean,
  val isUnavailable: Boolean,
)

/** Subscribes to the bonded [ConfigurableAuthClient] from [LocalMoleculeRegistry]. */
@Suppress("UNCHECKED_CAST")
@Composable
fun <T> rememberMoleculeAuth(registry: Registry? = LocalMoleculeRegistry.current): MoleculeAuthHook<T> {
  val client = requireMoleculeService(registry, authClientKey, "auth") as ConfigurableAuthClient<T>
  var state by remember(client) { mutableStateOf(client.getState()) }
  DisposableEffect(client) {
    state = client.getState()
    val unsubscribe = client.subscribe { next -> state = next }
    onDispose { unsubscribe() }
  }
  return MoleculeAuthHook(
    state = state,
    client = client,
    isAuthenticated = state.status == AuthStatus.Authenticated,
    isLoading = state.status == AuthStatus.Loading,
    isUnavailable = state.status == AuthStatus.Unavailable,
  )
}

/** Reactive theme state returned by [rememberMoleculeTheme]. */
data class MoleculeThemeHook(
  val theme: AppTheme,
  val mode: ThemeMode,
  val setTheme: (AppTheme) -> Unit,
  val setThemeByName: (String) -> Unit,
  val toggleMode: () -> Unit,
)

/** Subscribes to the bonded [ThemeProvider] from [LocalMoleculeRegistry]. */
@Composable
fun rememberMoleculeTheme(registry: Registry? = LocalMoleculeRegistry.current): MoleculeThemeHook {
  val provider = requireMoleculeService(registry, themeProviderKey, "theme")
  var current by remember(provider) { mutableStateOf(provider.getTheme()) }
  DisposableEffect(provider) {
    current = provider.getTheme()
    val unsubscribe = provider.subscribe { next -> current = next }
    onDispose { unsubscribe() }
  }
  return MoleculeThemeHook(
    theme = current,
    mode = current.mode,
    setTheme = { next -> provider.setTheme(next) },
    setThemeByName = { name -> provider.setTheme(name) },
    toggleMode = { provider.toggleMode() },
  )
}

/** Reactive router handle returned by [rememberMoleculeRouter]. */
data class MoleculeRouterHook(
  val location: RouteLocation,
  val params: Map<String, String>,
  val query: RouteQuery,
  val hash: String,
  val isActive: (path: String, exact: Boolean) -> Boolean,
  val navigate: (path: String, options: NavigateOptions) -> Unit,
  val back: () -> Unit,
  val forward: () -> Unit,
)

/** Subscribes to the bonded [Navigation] router from [LocalMoleculeRegistry]. */
@Composable
fun rememberMoleculeRouter(
  registry: Registry? = LocalMoleculeRegistry.current,
  scope: CoroutineScope = rememberCoroutineScope(),
): MoleculeRouterHook {
  val router = requireMoleculeService(registry, navigationKey, "router")
  val location by router.location.collectAsState()
  return MoleculeRouterHook(
    location = location,
    params = router.getParams(),
    query = location.query,
    hash = location.hash,
    isActive = { path, exact -> router.isActive(path, exact) },
    navigate = { path, options -> scope.launch { router.navigate(path, options) } },
    back = { router.back() },
    forward = { router.forward() },
  )
}

/** Reactive translation handle returned by [rememberMoleculeTranslation]. */
data class MoleculeTranslationHook(
  val locale: String,
  val direction: String,
  val revision: Long,
  val t: (key: String, options: TranslateOptions) -> String,
  val setLocale: (locale: String) -> Unit,
)

/** Subscribes to the bonded [I18nProvider] from [LocalMoleculeRegistry]. */
@Composable
fun rememberMoleculeTranslation(
  registry: Registry? = LocalMoleculeRegistry.current,
  scope: CoroutineScope = rememberCoroutineScope(),
): MoleculeTranslationHook {
  val provider = requireMoleculeService(registry, i18nKey, "i18n")
  var locale by remember(provider) { mutableStateOf(provider.getLocale()) }
  var revision by remember(provider) { mutableStateOf(provider.getRevision()) }
  DisposableEffect(provider) {
    locale = provider.getLocale()
    revision = provider.getRevision()
    val unsubscribe =
      provider.onLocaleChange { next ->
        locale = next
        revision = provider.getRevision()
      }
    onDispose { unsubscribe() }
  }
  return MoleculeTranslationHook(
    locale = locale,
    direction = provider.getDirection(),
    revision = revision,
    t = { key, options -> provider.t(key, options) },
    setLocale = { target -> scope.launch { provider.setLocale(target) } },
  )
}

/** Reactive store handle returned by [rememberMoleculeStore]. */
data class MoleculeStoreHook<T>(
  val value: T,
  val setValue: (T) -> Unit,
  val update: ((T) -> T) -> Unit,
)

/** Observes a [MoleculeState] store inside Compose. */
@Composable
fun <T> rememberMoleculeStore(store: MoleculeState<T>): MoleculeStoreHook<T> {
  val value = store.observe()
  return MoleculeStoreHook(
    value = value,
    setValue = { next -> store.value = next },
    update = { transform -> store.update(transform) },
  )
}

/** Optimistic toggle state returned by [rememberMoleculeOptimisticToggle]. */
data class MoleculeOptimisticToggleHook(
  val value: Boolean,
  val pending: Boolean,
  val error: Throwable?,
  val toggle: () -> Unit,
)

/**
 * Server-backed boolean toggle built on [OptimisticValue]:
 * - queues/coalesces rapid clicks sequentially without disabling during pending
 * - rolls back only on the newest failed commit
 * - syncs external prop changes without clobbering in-flight commits
 */
@Composable
fun rememberMoleculeOptimisticToggle(
  value: Boolean,
  commit: suspend (desired: Boolean) -> Boolean,
  onError: (Throwable, Boolean) -> Unit = { _, _ -> },
  scope: CoroutineScope = rememberCoroutineScope(),
): MoleculeOptimisticToggleHook {
  val commitState = rememberUpdatedState(commit)
  val onErrorState = rememberUpdatedState(onError)
  val controller =
    remember(scope) {
      OptimisticValue(
        initial = value,
        scope = scope,
        onError = { err, confirmed -> onErrorState.value(err, confirmed) },
        commit = { desired, _, _ -> commitState.value(desired) },
      )
    }
  var lastSyncedProp by remember(controller) { mutableStateOf(value) }
  if (value != lastSyncedProp) {
    lastSyncedProp = value
    controller.sync(value)
  }
  val snapshot by controller.state.collectAsState()
  val toggleAction = remember(controller) { { controller.update { current -> !current } } }
  return MoleculeOptimisticToggleHook(
    value = snapshot.value,
    pending = snapshot.pending,
    error = snapshot.error,
    toggle = toggleAction,
  )
}

/** Immutable snapshot exposed by [MoleculeProfileFormController] and [rememberMoleculeProfileForm]. */
data class MoleculeProfileFormState<T>(
  val user: T?,
  val ready: Boolean,
  val values: Map<String, String>,
  val baseline: Map<String, String>,
  val dirtyFields: Set<String>,
  val isSubmitting: Boolean,
  val error: Throwable?,
  val setValue: (String, String) -> Unit,
  val reset: () -> Unit,
  val submit: suspend () -> T?,
)

/**
 * Stateful controller for `useProfileForm` semantics:
 * - tracks session-revision + optional account-identity ownership
 * - hydrates pristine fields on same-account refreshes while preserving dirty user edits
 * - discards edits and errors when the session owner changes or signs out
 * - submits ONLY dirty-field diffs via [toPatch], skipping network calls on empty diffs
 */
class MoleculeProfileFormController<T>(
  private val authClient: ConfigurableAuthClient<T>,
  private val defaultValues: Map<String, String>,
  private val toValues: (T) -> Map<String, String>,
  private val toPatch: (changes: Map<String, String>, values: Map<String, String>) -> JsonObject,
  private val getIdentity: ((T) -> String)? = null,
  private val onSaved: (suspend (T) -> Unit)? = null,
) {
  private var baselineMap = defaultValues.toMap()
  private var valuesMap = defaultValues.toMap()
  private val editedFields = mutableSetOf<String>()
  private var ownerRevision: Long? = null
  private var ownerIdentity: String? = null
  private var submitting = false
  private var savingOwnUpdate = false
  private var lastError: Throwable? = null
  private val listeners = mutableListOf<() -> Unit>()
  private var authUnsubscribe: (() -> Unit)? = null

  init {
    syncFromAuthState(authClient.getState(), notify = false)
    authUnsubscribe = authClient.subscribe { next -> syncFromAuthState(next, notify = true) }
  }

  fun snapshot(): MoleculeProfileFormState<T> {
    val user = authClient.getUser()
    val dirty = (valuesMap.keys + baselineMap.keys).filterTo(mutableSetOf()) { valuesMap[it] != baselineMap[it] }
    return MoleculeProfileFormState(
      user = user,
      ready = user != null,
      values = valuesMap.toMap(),
      baseline = baselineMap.toMap(),
      dirtyFields = dirty.toSet(),
      isSubmitting = submitting,
      error = lastError,
      setValue = { name, value -> setValue(name, value) },
      reset = { reset() },
      submit = { submit() },
    )
  }

  fun subscribe(listener: () -> Unit): () -> Unit {
    listeners += listener
    return { listeners.remove(listener) }
  }

  fun setValue(
    name: String,
    value: String,
  ) {
    editedFields += name
    valuesMap = valuesMap + (name to value)
    notifyListeners()
  }

  fun reset() {
    editedFields.clear()
    valuesMap = baselineMap.toMap()
    lastError = null
    notifyListeners()
  }

  suspend fun submit(): T? {
    if (submitting) return null
    val currentUser = authClient.getUser() ?: return null
    val startRevision = authClient.getState().sessionRevision
    val startIdentity = getIdentity?.invoke(currentUser)
    val submitSnapshot = valuesMap.toMap()
    val beforeBaseline = baselineMap.toMap()
    val changes =
      buildMap {
        for ((k, v) in submitSnapshot) {
          if (beforeBaseline[k] != v) put(k, v)
        }
      }
    lastError = null
    submitting = true
    notifyListeners()
    return try {
      val patch = toPatch(changes, submitSnapshot)
      if (patch.isEmpty()) {
        currentUser
      } else {
        if (!ownsSubmission(startRevision, startIdentity, allowRevisionAdvance = false)) {
          return null
        }
        savingOwnUpdate = true
        val saved =
          try {
            authClient.updateProfile(patch)
          } finally {
            savingOwnUpdate = false
          }
        if (!ownsSubmission(startRevision, startIdentity, allowRevisionAdvance = true)) {
          return null
        }
        ownerRevision = authClient.getState().sessionRevision
        val savedValues = toValues(saved)
        val mergedCurrent = valuesMap.toMutableMap()
        val iter = editedFields.iterator()
        while (iter.hasNext()) {
          val key = iter.next()
          if (mergedCurrent[key] == submitSnapshot[key] && savedValues[key] != submitSnapshot[key]) {
            iter.remove()
            savedValues[key]?.let { mergedCurrent[key] = it }
          }
        }
        rebase(savedValues, preserveAgainst = submitSnapshot, currentOverride = mergedCurrent)
        onSaved?.invoke(saved)
        saved
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (failure: Throwable) {
      lastError = failure
      null
    } finally {
      submitting = false
      notifyListeners()
    }
  }

  fun destroy() {
    authUnsubscribe?.invoke()
    authUnsubscribe = null
    listeners.clear()
  }

  private fun ownsSubmission(
    startRevision: Long,
    startIdentity: String?,
    allowRevisionAdvance: Boolean,
  ): Boolean {
    val currentState = authClient.getState()
    val currentUser = currentState.user ?: return false
    if (getIdentity != null && getIdentity.invoke(currentUser) != startIdentity) return false
    if (!allowRevisionAdvance && currentState.sessionRevision != startRevision) return false
    return true
  }

  private fun syncFromAuthState(
    authState: ConfigurableAuthState<T>,
    notify: Boolean,
  ) {
    if (savingOwnUpdate) return
    val user = authState.user
    if (user == null) {
      if (ownerRevision != null || ownerIdentity != null) {
        ownerRevision = null
        ownerIdentity = null
        editedFields.clear()
        baselineMap = defaultValues.toMap()
        valuesMap = defaultValues.toMap()
        lastError = null
        if (notify) notifyListeners()
      }
      return
    }
    val nextIdentity = getIdentity?.invoke(user)
    val nextRevision = authState.sessionRevision
    val sameAccount =
      ownerRevision == null ||
        (
          if (getIdentity != null) {
            ownerIdentity == nextIdentity
          } else {
            ownerRevision == nextRevision
          }
        )
    val previousBaseline = baselineMap
    if (ownerRevision == null || !sameAccount) {
      ownerRevision = nextRevision
      ownerIdentity = nextIdentity
      editedFields.clear()
      lastError = null
    }
    rebase(toValues(user), preserveAgainst = if (sameAccount) previousBaseline else null)
    if (notify) notifyListeners()
  }

  private fun rebase(
    nextBaseline: Map<String, String>,
    preserveAgainst: Map<String, String>?,
    currentOverride: Map<String, String>? = null,
  ) {
    val current = currentOverride ?: valuesMap
    baselineMap = defaultValues + nextBaseline
    if (preserveAgainst != null) {
      val updated = baselineMap.toMutableMap()
      for ((k, v) in current) {
        if (k in editedFields || v != preserveAgainst[k]) {
          updated[k] = v
        }
      }
      valuesMap = updated
    } else {
      valuesMap = baselineMap
    }
  }

  private fun notifyListeners() {
    listeners.toList().forEach { it() }
  }
}

/** Compose binding for [MoleculeProfileFormController] using the bonded auth client. */
@Suppress("UNCHECKED_CAST")
@Composable
fun <T> rememberMoleculeProfileForm(
  defaultValues: Map<String, String>,
  toValues: (T) -> Map<String, String>,
  toPatch: (changes: Map<String, String>, values: Map<String, String>) -> JsonObject,
  getIdentity: ((T) -> String)? = null,
  onSaved: (suspend (T) -> Unit)? = null,
  registry: Registry? = LocalMoleculeRegistry.current,
): MoleculeProfileFormState<T> {
  val client = requireMoleculeService(registry, authClientKey, "auth") as ConfigurableAuthClient<T>
  val controller =
    remember(client) {
      MoleculeProfileFormController(
        authClient = client,
        defaultValues = defaultValues,
        toValues = toValues,
        toPatch = toPatch,
        getIdentity = getIdentity,
        onSaved = onSaved,
      )
    }
  var tick by remember(controller) { mutableStateOf(0) }
  DisposableEffect(controller) {
    val unsubscribe = controller.subscribe { tick += 1 }
    onDispose {
      unsubscribe()
      controller.destroy()
    }
  }
  val state = remember(controller, tick) { controller.snapshot() }
  return state
}

/** Reactive storage value handle returned by [rememberMoleculeStorageValue]. */
data class MoleculeStorageValueHook(
  val value: String?,
  val setValue: (String?) -> Unit,
  val remove: () -> Unit,
)

/** Reads and updates a single key in the bonded [Storage] provider. */
@Composable
fun rememberMoleculeStorageValue(
  key: String,
  defaultValue: String? = null,
  registry: Registry? = LocalMoleculeRegistry.current,
): MoleculeStorageValueHook {
  val storage = requireMoleculeService(registry, Services.storage, "storage")
  var current by remember(storage, key, defaultValue) { mutableStateOf(storage.get(key) ?: defaultValue) }
  return MoleculeStorageValueHook(
    value = current,
    setValue = { next ->
      if (next == null) {
        storage.remove(key)
        current = defaultValue
      } else {
        storage.put(key, next)
        current = next
      }
    },
    remove = {
      storage.remove(key)
      current = defaultValue
    },
  )
}

// ============================================================================
// 3. React Native Hooks (@molecule/app-react-native)
// ============================================================================

/** Snapshot returned by [rememberMoleculeAppState]. */
data class AppLifecycleHookState(
  val current: AppState = AppState.Active,
  val previous: AppState? = null,
  val isActive: Boolean = current == AppState.Active,
  val isBackground: Boolean = current == AppState.Background,
)

/** Subscribes to the optional [LifecycleProvider] (`lifecycleKey`), defaulting to [AppState.Active]. */
@Composable
fun rememberMoleculeAppState(registry: Registry? = LocalMoleculeRegistry.current): AppLifecycleHookState {
  val provider = registry?.get(lifecycleKey)
  var state by remember(provider) {
    val initial = provider?.state ?: AppState.Active
    mutableStateOf(AppLifecycleHookState(current = initial))
  }
  DisposableEffect(provider) {
    if (provider == null) {
      onDispose {}
    } else {
      state = AppLifecycleHookState(current = provider.state)
      val unsubscribe =
        provider.onAppStateChange { change ->
          state =
            AppLifecycleHookState(
              current = change.current,
              previous = change.previous,
              isActive = change.current == AppState.Active,
              isBackground = change.current == AppState.Background,
            )
        }
      onDispose { unsubscribe() }
    }
  }
  return state
}

/** LIFO Android hardware back-button handler stack (`@molecule/app-react-native` `useBackHandler`). */
class BackHandlerController {
  private class Registration(
    val id: Long,
    var enabled: Boolean,
    var handler: () -> Boolean,
  )

  private val stack = mutableListOf<Registration>()
  private var nextId = 0L

  fun register(
    enabled: Boolean = true,
    handler: () -> Boolean,
  ): () -> Unit {
    val entry = Registration(id = ++nextId, enabled = enabled, handler = handler)
    stack += entry
    return { stack.removeAll { it.id == entry.id } }
  }

  fun dispatchBack(): Boolean {
    for (index in stack.lastIndex downTo 0) {
      val entry = stack[index]
      if (entry.enabled && entry.handler()) {
        return true
      }
    }
    return false
  }

  fun activeHandlerCount(): Int = stack.count { it.enabled }
}

/** CompositionLocal supplying a [BackHandlerController]. */
val LocalBackHandlerController = staticCompositionLocalOf<BackHandlerController?> { null }

/** Registers a LIFO hardware-back handler for the lifetime of this composition. */
@Composable
fun MoleculeBackHandler(
  enabled: Boolean = true,
  controller: BackHandlerController? = LocalBackHandlerController.current,
  onBack: () -> Boolean,
) {
  val latestOnBack = rememberUpdatedState(onBack)
  DisposableEffect(controller, enabled) {
    if (controller == null || !enabled) {
      onDispose {}
    } else {
      val unsubscribe = controller.register(enabled = true) { latestOnBack.value() }
      onDispose { unsubscribe() }
    }
  }
}

/** Reactive software keyboard visibility and height (`@molecule/app-react-native` `useKeyboardHeight`). */
data class KeyboardHeightState(
  val visible: Boolean = false,
  val height: Int = 0,
)

/** Subscribes to the optional [KeyboardProvider] (`nativeKeyboardKey`), defaulting to hidden / 0. */
@Composable
fun rememberMoleculeKeyboardHeight(registry: Registry? = LocalMoleculeRegistry.current): KeyboardHeightState {
  val provider = registry?.get(nativeKeyboardKey)
  var state by remember(provider) { mutableStateOf(KeyboardHeightState()) }
  DisposableEffect(provider) {
    if (provider == null) {
      onDispose {}
    } else {
      val unsubShow =
        provider.onShow { event ->
          state = KeyboardHeightState(visible = event.keyboardHeight > 0, height = event.keyboardHeight.coerceAtLeast(0))
        }
      val unsubHide =
        provider.onHide {
          state = KeyboardHeightState(visible = false, height = 0)
        }
      val unsubHeight =
        provider.onHeightChange { nextHeight ->
          val clamped = nextHeight.coerceAtLeast(0)
          state = KeyboardHeightState(visible = clamped > 0, height = clamped)
        }
      onDispose {
        unsubShow()
        unsubHide()
        unsubHeight()
      }
    }
  }
  return state
}

/** Device safe area insets in density-independent points (`@molecule/app-react-native` `useSafeArea`). */
data class SafeAreaInsets(
  val top: Double = 0.0,
  val right: Double = 0.0,
  val bottom: Double = 0.0,
  val left: Double = 0.0,
)

/** Zero-inset fallback returned whenever no safe area provider is mounted. */
val ZERO_SAFE_AREA_INSETS: SafeAreaInsets = SafeAreaInsets(0.0, 0.0, 0.0, 0.0)

/** CompositionLocal supplying [SafeAreaInsets]. */
val LocalSafeAreaInsets = staticCompositionLocalOf<SafeAreaInsets?> { null }

/** Returns the active [SafeAreaInsets], defaulting to [ZERO_SAFE_AREA_INSETS] without a provider. */
@Composable
fun rememberMoleculeSafeArea(): SafeAreaInsets = LocalSafeAreaInsets.current ?: ZERO_SAFE_AREA_INSETS

// ============================================================================
// 4. UI Component Bundles (@molecule/app-ui-{angular,react,react-native,solid,svelte,vue})
// ============================================================================

/** Canonical 43-component UI kit catalog across `@molecule/app-ui-{angular,react,solid,svelte,vue}`. */
val UI_KIT_43_COMPONENTS: List<String> =
  listOf(
    "Accordion",
    "Alert",
    "AuthGuard",
    "Avatar",
    "Badge",
    "Button",
    "Card",
    "Checkbox",
    "ConfirmButton",
    "ConfirmDialog",
    "Dropdown",
    "EmptyState",
    "FloatingInput",
    "Form",
    "Icon",
    "Input",
    "LanguagePicker",
    "Layout",
    "LoadErrorBanner",
    "Modal",
    "OptimisticToggleButton",
    "PageHeader",
    "PageShell",
    "Pagination",
    "PanelClose",
    "Progress",
    "PromptDialog",
    "RadioGroup",
    "ResponsiveAppShell",
    "Select",
    "Separator",
    "SidebarUserCard",
    "Skeleton",
    "Spinner",
    "Switch",
    "Table",
    "Tabs",
    "Textarea",
    "ThemeToggle",
    "Toast",
    "Tooltip",
    "UserMenu",
    "UserMenuPopover",
  )

/** React Native View/Pressable/Text component subset exported by `@molecule/app-ui-react-native`. */
val REACT_NATIVE_UI_KIT_COMPONENTS: Set<String> =
  setOf(
    "Accordion",
    "Alert",
    "Avatar",
    "Badge",
    "Button",
    "Card",
    "Checkbox",
    "Dropdown",
    "FileField",
    "Form",
    "Input",
    "Layout",
    "Modal",
    "Pagination",
    "Progress",
    "RadioGroup",
    "Select",
    "Separator",
    "Skeleton",
    "Spinner",
    "Switch",
    "Table",
    "Tabs",
    "Textarea",
    "Toast",
    "Tooltip",
  )

/** Requires `setClassMap(...)` to have been bonded before rendering any UI kit composable. */
@Composable
fun requireUiKitClassMap(registry: Registry? = LocalMoleculeRegistry.current): UIClassMap =
  requireMoleculeService(registry, uiClassMapKey, "ui-class-map")

@Composable
fun MoleculeUiKitButton(
  label: String,
  onClick: () -> Unit,
  variant: String = "primary",
  size: String = "md",
  enabled: Boolean = true,
  loading: Boolean = false,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.resolve("button", mapOf("variant" to variant, "size" to size))
  Button(
    onClick = onClick,
    enabled = enabled && !loading,
    modifier = modifier.testTag("uikit-button:$resolvedClass"),
  ) {
    Text(if (loading) "Loading..." else label)
  }
}

@Composable
fun MoleculeUiKitAlert(
  title: String,
  message: String? = null,
  variant: String = "info",
  assertive: Boolean = false,
  onDismiss: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.resolve("alert", mapOf("variant" to variant))
  Surface(
    shape = RoundedCornerShape(8.dp),
    color = MaterialTheme.colorScheme.surfaceVariant,
    modifier =
      modifier
        .fillMaxWidth()
        .testTag("uikit-alert:$resolvedClass")
        .semantics {
          liveRegion = if (assertive) LiveRegionMode.Assertive else LiveRegionMode.Polite
        },
  ) {
    Row(
      modifier = Modifier.padding(12.dp),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, style = MaterialTheme.typography.titleSmall)
        if (!message.isNullOrBlank()) {
          Text(message, style = MaterialTheme.typography.bodySmall)
        }
      }
      if (onDismiss != null) {
        TextButton(onClick = onDismiss) {
          Text("Dismiss")
        }
      }
    }
  }
}

@Composable
fun MoleculeUiKitBadge(
  text: String,
  variant: String = "default",
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.resolve("badge", mapOf("variant" to variant))
  Surface(
    shape = CircleShape,
    color = MaterialTheme.colorScheme.secondaryContainer,
    modifier = modifier.testTag("uikit-badge:$resolvedClass"),
  ) {
    Text(
      text = text,
      style = MaterialTheme.typography.labelSmall,
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
    )
  }
}

@Composable
fun MoleculeUiKitCard(
  title: String? = null,
  description: String? = null,
  footer: (@Composable () -> Unit)? = null,
  modifier: Modifier = Modifier,
  content: @Composable ColumnScope.() -> Unit,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("card")
  Card(modifier = modifier.testTag("uikit-card:$resolvedClass")) {
    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      if (!title.isNullOrBlank()) {
        Text(title, style = MaterialTheme.typography.titleMedium)
      }
      if (!description.isNullOrBlank()) {
        Text(description, style = MaterialTheme.typography.bodySmall)
      }
      content()
      if (footer != null) {
        footer()
      }
    }
  }
}

@Composable
fun MoleculeUiKitAvatar(
  name: String,
  initials: String? = null,
  sizeDp: Int = 40,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("avatar")
  val displayInitials =
    initials?.takeIf { it.isNotBlank() }
      ?: name
        .trim()
        .split(Regex("\\s+"))
        .filter { it.isNotEmpty() }
        .take(2)
        .joinToString("") { it.first().uppercase() }
        .ifEmpty { "?" }
  Box(
    contentAlignment = Alignment.Center,
    modifier =
      modifier
        .size(sizeDp.dp)
        .background(MaterialTheme.colorScheme.primaryContainer, CircleShape)
        .testTag("uikit-avatar:$resolvedClass"),
  ) {
    Text(displayInitials, style = MaterialTheme.typography.labelMedium)
  }
}

@Composable
fun MoleculeUiKitProgress(
  value: Float,
  max: Float = 100f,
  label: String? = null,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("progress")
  val safeMax = max.coerceAtLeast(1f)
  val clamped = value.coerceIn(0f, safeMax)
  val fraction = (clamped / safeMax).coerceIn(0f, 1f)
  val percent = (fraction * 100f).toInt()
  Column(
    modifier = modifier.fillMaxWidth().testTag("uikit-progress:$resolvedClass"),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    if (!label.isNullOrBlank()) {
      Text("$label ($percent%)", style = MaterialTheme.typography.labelMedium)
    } else {
      Text("$percent%", style = MaterialTheme.typography.labelMedium)
    }
    LinearProgressIndicator(progress = { fraction }, modifier = Modifier.fillMaxWidth())
  }
}

@Composable
fun MoleculeUiKitSkeleton(
  widthDp: Int = 120,
  heightDp: Int = 16,
  circular: Boolean = false,
  label: String = "Loading",
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("skeleton")
  val shape = if (circular) CircleShape else RoundedCornerShape(4.dp)
  Box(
    modifier =
      modifier
        .size(width = widthDp.dp, height = heightDp.dp)
        .background(MaterialTheme.colorScheme.surfaceVariant, shape)
        .testTag("uikit-skeleton:$resolvedClass")
        .semantics { contentDescription = label },
  )
}

@Composable
fun MoleculeUiKitSwitch(
  checked: Boolean,
  onCheckedChange: (Boolean) -> Unit,
  label: String,
  enabled: Boolean = true,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("switch")
  Row(
    modifier = modifier.testTag("uikit-switch:$resolvedClass"),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Switch(
      checked = checked,
      onCheckedChange = onCheckedChange,
      enabled = enabled,
      modifier = Modifier.semantics { contentDescription = label },
    )
    Text(label, style = MaterialTheme.typography.bodyMedium)
  }
}

@Composable
fun MoleculeUiKitPagination(
  page: Int,
  totalPages: Int,
  onPageChange: (Int) -> Unit,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("pagination")
  val safeTotal = totalPages.coerceAtLeast(1)
  val safePage = page.coerceIn(1, safeTotal)
  Row(
    modifier = modifier.testTag("uikit-pagination:$resolvedClass"),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    TextButton(onClick = { onPageChange(safePage - 1) }, enabled = safePage > 1) {
      Text("Previous")
    }
    Text("Page $safePage of $safeTotal", style = MaterialTheme.typography.bodyMedium)
    TextButton(onClick = { onPageChange(safePage + 1) }, enabled = safePage < safeTotal) {
      Text("Next")
    }
  }
}

@Composable
fun MoleculeUiKitEmptyState(
  title: String,
  description: String? = null,
  actionLabel: String? = null,
  onAction: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("emptyState")
  Column(
    modifier = modifier.fillMaxWidth().padding(24.dp).testTag("uikit-empty-state:$resolvedClass"),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Text(title, style = MaterialTheme.typography.titleMedium)
    if (!description.isNullOrBlank()) {
      Text(description, style = MaterialTheme.typography.bodySmall)
    }
    if (!actionLabel.isNullOrBlank() && onAction != null) {
      Button(onClick = onAction) {
        Text(actionLabel)
      }
    }
  }
}

@Composable
fun MoleculeUiKitConfirmDialog(
  open: Boolean,
  title: String,
  message: String,
  confirmLabel: String = "Confirm",
  cancelLabel: String = "Cancel",
  onConfirm: () -> Unit,
  onCancel: () -> Unit,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("confirmDialog")
  if (!open) return
  AlertDialog(
    onDismissRequest = onCancel,
    modifier = Modifier.testTag("uikit-confirm-dialog:$resolvedClass"),
    title = { Text(title) },
    text = { Text(message) },
    confirmButton = {
      TextButton(onClick = onConfirm) {
        Text(confirmLabel)
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel) {
        Text(cancelLabel)
      }
    },
  )
}

@Composable
fun MoleculeUiKitTooltip(
  text: String,
  visible: Boolean,
  modifier: Modifier = Modifier,
  anchor: @Composable () -> Unit,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("tooltip")
  Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
    anchor()
    if (visible) {
      Surface(
        shape = RoundedCornerShape(4.dp),
        color = MaterialTheme.colorScheme.inverseSurface,
        modifier = Modifier.testTag("uikit-tooltip:$resolvedClass"),
      ) {
        Text(
          text = text,
          color = MaterialTheme.colorScheme.inverseOnSurface,
          style = MaterialTheme.typography.labelSmall,
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        )
      }
    }
  }
}

/** Item model for [MoleculeUiKitAccordion]. */
data class UiKitAccordionItem(
  val id: String,
  val title: String,
  val body: String,
)

@Composable
fun MoleculeUiKitAccordion(
  items: List<UiKitAccordionItem>,
  allowMultiple: Boolean = false,
  initialExpanded: Set<String> = emptySet(),
  modifier: Modifier = Modifier,
) {
  val cm = requireUiKitClassMap()
  val resolvedClass = cm.get("accordion")
  var expandedIds by remember(items, initialExpanded) { mutableStateOf(initialExpanded) }
  Column(
    modifier = modifier.fillMaxWidth().testTag("uikit-accordion:$resolvedClass"),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    for (item in items) {
      val expanded = item.id in expandedIds
      Column(modifier = Modifier.fillMaxWidth()) {
        TextButton(
          onClick = {
            expandedIds =
              if (expanded) {
                expandedIds - item.id
              } else if (allowMultiple) {
                expandedIds + item.id
              } else {
                setOf(item.id)
              }
          },
          modifier = Modifier.fillMaxWidth(),
        ) {
          Text(item.title)
        }
        if (expanded) {
          Text(
            text = item.body,
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp),
          )
        }
      }
    }
  }
}
