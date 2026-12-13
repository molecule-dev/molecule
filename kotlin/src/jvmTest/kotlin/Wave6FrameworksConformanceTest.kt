package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private data class FrameworkTestUser(
  val id: String,
  val name: String,
  val bio: String,
)

private fun frameworkAuthConfig(): AuthClientConfig<FrameworkTestUser> =
  AuthClientConfig(
    baseURL = "https://api.example.com",
    mapAuthResponse = { obj ->
      val userObj = obj["user"]?.jsonObject
      AuthResult(
        user =
          userObj?.let {
            FrameworkTestUser(
              id = it["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
              name = it["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
              bio = it["bio"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            )
          },
        accessToken = obj["accessToken"]?.jsonPrimitive?.contentOrNull,
      )
    },
    encodeUser = { user ->
      buildJsonObject {
        put("id", user.id)
        put("name", user.name)
        put("bio", user.bio)
      }
    },
    decodeUser = { obj ->
      val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return@AuthClientConfig null
      FrameworkTestUser(
        id = id,
        name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        bio = obj["bio"]?.jsonPrimitive?.contentOrNull.orEmpty(),
      )
    },
  )

private class FakeKeyboardProvider : KeyboardProvider {
  private var visible = false
  private var height = 0
  private val showListeners = mutableListOf<(KeyboardShowEvent) -> Unit>()
  private val hideListeners = mutableListOf<(KeyboardHideEvent) -> Unit>()
  private val heightListeners = mutableListOf<(Int) -> Unit>()

  override suspend fun show() {
    emitShow(300)
  }

  override suspend fun hide() {
    emitHide()
  }

  override suspend fun toggle() {
    if (visible) emitHide() else emitShow(300)
  }

  override suspend fun getState(): KeyboardState = KeyboardState(isVisible = visible, height = height, screenHeight = 844)

  override suspend fun isVisible(): Boolean = visible

  override suspend fun setResizeMode(mode: KeyboardResizeMode) = Unit

  override suspend fun setStyle(style: KeyboardStyle) = Unit

  override suspend fun setAccessoryBar(options: AccessoryBarOptions) = Unit

  override suspend fun setScroll(options: KeyboardScrollOptions) = Unit

  override fun onShow(callback: (KeyboardShowEvent) -> Unit): () -> Unit {
    showListeners += callback
    return { showListeners.remove(callback) }
  }

  override fun onHide(callback: (KeyboardHideEvent) -> Unit): () -> Unit {
    hideListeners += callback
    return { hideListeners.remove(callback) }
  }

  override fun onHeightChange(callback: (Int) -> Unit): () -> Unit {
    heightListeners += callback
    return { heightListeners.remove(callback) }
  }

  override suspend fun getCapabilities(): KeyboardCapabilities =
    KeyboardCapabilities(
      supported = true,
      canShowHide = true,
      canSetResizeMode = true,
      canSetStyle = true,
      canControlAccessoryBar = false,
      canControlScroll = true,
    )

  fun emitShow(keyboardHeight: Int) {
    visible = keyboardHeight > 0
    height = keyboardHeight
    showListeners.toList().forEach { it(KeyboardShowEvent(keyboardHeight = keyboardHeight)) }
  }

  fun emitHeightChange(nextHeight: Int) {
    visible = nextHeight > 0
    height = nextHeight
    heightListeners.toList().forEach { it(nextHeight) }
  }

  fun emitHide() {
    visible = false
    height = 0
    hideListeners.toList().forEach { it(KeyboardHideEvent()) }
  }
}

class Wave6FrameworksConformanceTest {
  @get:Rule
  val compose = createComposeRule()

  // --------------------------------------------------------------------------
  // 1. @molecule/app-{angular,react,solid,svelte,vue}: Provider & SessionReady
  // --------------------------------------------------------------------------

  @Test
  fun frameworkBindingsProviderSessionReadyAndMissingServiceErrors() {
    // Verify all FrameworkTarget package mappings.
    assertEquals(7, FrameworkTarget.entries.size)
    assertEquals("@molecule/app-angular", FrameworkTarget.Angular.packageName)
    assertEquals("@molecule/app-ui-angular", FrameworkTarget.Angular.uiPackageName)
    assertEquals("@molecule/app-react", FrameworkTarget.React.packageName)
    assertEquals("@molecule/app-ui-react", FrameworkTarget.React.uiPackageName)
    assertEquals("@molecule/app-react-native", FrameworkTarget.ReactNative.packageName)
    assertEquals("@molecule/app-ui-react-native", FrameworkTarget.ReactNative.uiPackageName)
    assertEquals("@molecule/app-solid", FrameworkTarget.Solid.packageName)
    assertEquals("@molecule/app-ui-solid", FrameworkTarget.Solid.uiPackageName)
    assertEquals("@molecule/app-svelte", FrameworkTarget.Svelte.packageName)
    assertEquals("@molecule/app-ui-svelte", FrameworkTarget.Svelte.uiPackageName)
    assertEquals("@molecule/app-vue", FrameworkTarget.Vue.packageName)
    assertEquals("@molecule/app-ui-vue", FrameworkTarget.Vue.uiPackageName)

    // Missing provider and missing service produce actionable errors.
    val noProviderErr =
      assertFailsWith<IllegalStateException> {
        requireMoleculeService(null, Services.storage, "storage")
      }
    assertTrue(noProviderErr.message.orEmpty().contains("MoleculeProvider"))

    val missingBondErr =
      assertFailsWith<IllegalStateException> {
        requireMoleculeService(Registry(), themeProviderKey, "theme")
      }
    assertTrue(missingBondErr.message.orEmpty().contains("theme"))

    // Auth client starts in Loading; validateSession 503 transitions to Unavailable without sign-out.
    val http503 =
      createFetchClient(
        HttpClientConfig(baseURL = "https://api.example.com"),
        executor = { RawHttpResponse(status = 503, statusText = "Service Unavailable", bodyText = """{"error":"down"}""") },
        authGate = AuthGateController(),
      )
    val authClient = createJwtAuthClient(frameworkAuthConfig(), http503)
    val registry = Registry().apply { setAuthClient(authClient) }

    val loadingAuthClient = createJwtAuthClient(frameworkAuthConfig(), http503)
    val loadingRegistry = Registry().apply { setAuthClient(loadingAuthClient) }

    compose.setContent {
      MaterialTheme {
        Column {
          MoleculeProvider(
            registry = registry,
            target = FrameworkTarget.React,
            awaitSession = true,
            sessionFallback = { Text("Checking session...") },
          ) {
            val auth = rememberMoleculeAuth<FrameworkTestUser>()
            val target = LocalFrameworkTarget.current
            Text("Target: ${target.packageName}")
            Text("Session: ${auth.state.status.name} user=${auth.state.user?.name ?: "none"}")
          }
          MoleculeProvider(
            registry = loadingRegistry,
            target = FrameworkTarget.Angular,
            awaitSession = false,
            sessionFallback = { Text("Never shown") },
          ) {
            MoleculeSessionReady(awaitSession = false, fallback = { Text("Never shown 2") }) {
              Text("Immediate Content")
            }
          }
        }
      }
    }

    // While Loading, awaitSession=true shows fallback and awaitSession=false renders immediately.
    compose.onNodeWithText("Checking session...").assertIsDisplayed()
    compose.onNodeWithText("Target: @molecule/app-react").assertDoesNotExist()
    compose.onNodeWithText("Immediate Content").assertIsDisplayed()

    // Unavailable status unblocks SessionReady without signing out.
    runBlocking { authClient.validateSession() }
    compose.waitForIdle()
    compose.onNodeWithText("Checking session...").assertDoesNotExist()
    compose.onNodeWithText("Target: @molecule/app-react").assertIsDisplayed()
    compose.onNodeWithText("Session: Unavailable user=none").assertIsDisplayed()

    // Authenticated status updates reactive hook immediately.
    compose.runOnIdle { authClient.setUser(FrameworkTestUser("u1", "Ada", "Engineer")) }
    compose.waitForIdle()
    compose.onNodeWithText("Session: Authenticated user=Ada").assertIsDisplayed()

    authClient.destroy()
    loadingAuthClient.destroy()
  }

  // --------------------------------------------------------------------------
  // 2. @molecule/app-{angular,react,solid,svelte,vue}: Reactive Hooks
  // --------------------------------------------------------------------------

  @Test
  fun frameworkBindingsReactiveHooksThemeRouterTranslationStoreAndStorage() {
    val storage = MemoryStorage()
    val registry = Registry()
    setupAllDefaultBonds(registry, frameworkTarget = FrameworkTarget.Vue, storage = storage)
    registry.getRouter().registerRoutes(listOf(RouteDefinition(path = "/projects/:id", name = "project")))

    val i18nProvider =
      createSimpleI18nProvider(
        initialLocale = "en",
        initialLocales =
          listOf(
            LocaleConfig(
              code = "en",
              name = "English",
              direction = "ltr",
              translations = mapOf("greeting" to "Hello {{name}}"),
            ),
            LocaleConfig(
              code = "ar",
              name = "Arabic",
              direction = "rtl",
              translations = mapOf("greeting" to "Marhaba {{name}}"),
            ),
          ),
      )
    registry.setI18nProvider(i18nProvider)
    val counterStore = registry.getProvider(Services.state).createStore(0)

    compose.setContent {
      MaterialTheme {
        MoleculeProvider(registry = registry, target = FrameworkTarget.Vue) {
          val theme = rememberMoleculeTheme()
          val router = rememberMoleculeRouter()
          val i18n = rememberMoleculeTranslation()
          val store = rememberMoleculeStore(counterStore)
          val storageVal = rememberMoleculeStorageValue("pref-view", defaultValue = "grid")

          Column(Modifier.verticalScroll(rememberScrollState())) {
            Text("Theme: ${theme.mode.name}")
            Text(
              "Route: ${router.location.pathname} id=${router.params["id"] ?: "none"} " +
                "tab=${router.query["tab"]?.firstOrNull() ?: "none"} ${router.hash} " +
                "active=${router.isActive("/projects", false)}",
            )
            Text(
              "I18n: ${i18n.locale} ${i18n.direction} " +
                i18n.t("greeting", TranslateOptions(values = mapOf("name" to "Ada"))),
            )
            Text("Store: ${store.value}")
            Text("Pref: ${storageVal.value}")

            Button(onClick = { theme.toggleMode() }) { Text("Toggle Theme") }
            Button(onClick = { router.navigate("/projects/99?tab=files#top", NavigateOptions()) }) {
              Text("Go Project")
            }
            Button(onClick = { i18n.setLocale("ar") }) { Text("Switch Arabic") }
            Button(onClick = { store.update { it + 1 } }) { Text("Increment Store") }
            Button(onClick = { storageVal.setValue("list") }) { Text("Set Storage") }
            Button(onClick = { storageVal.remove() }) { Text("Remove Storage") }
          }
        }
      }
    }

    compose.onNodeWithText("Theme: Light").assertIsDisplayed()
    compose.onNodeWithText("I18n: en ltr Hello Ada").assertIsDisplayed()
    compose.onNodeWithText("Store: 0").assertIsDisplayed()
    compose.onNodeWithText("Pref: grid").assertIsDisplayed()

    compose.onNodeWithText("Toggle Theme").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Theme: Dark").performScrollTo().assertIsDisplayed()
    assertEquals("dark", storage.get("molecule-theme"))

    compose.onNodeWithText("Go Project").performScrollTo().performClick()
    compose.waitUntil(timeoutMillis = 2_000) {
      compose
        .onAllNodesWithText("Route: /projects/99 id=99 tab=files #top active=true")
        .fetchSemanticsNodes()
        .isNotEmpty()
    }
    compose.onNodeWithText("Route: /projects/99 id=99 tab=files #top active=true").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Switch Arabic").performScrollTo().performClick()
    compose.waitUntil(timeoutMillis = 2_000) {
      compose.onAllNodesWithText("I18n: ar rtl Marhaba Ada").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("I18n: ar rtl Marhaba Ada").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Increment Store").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Store: 1").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Set Storage").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Pref: list").performScrollTo().assertIsDisplayed()
    assertEquals("list", storage.get("pref-view"))

    compose.onNodeWithText("Remove Storage").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Pref: grid").performScrollTo().assertIsDisplayed()
    assertNull(storage.get("pref-view"))
  }

  @Test
  fun frameworkBindingsOptimisticToggleAndProfileFormCompose() {
    val patches = mutableListOf<JsonObject>()
    val executor =
      RawHttpExecutor { req ->
        if (req.method == "PATCH") {
          val body = req.data as? JsonObject ?: buildJsonObject {}
          patches += body
          val userJson =
            buildJsonObject {
              put("id", "u1")
              put("name", body["name"]?.jsonPrimitive?.contentOrNull ?: "Ada")
              put("bio", body["bio"]?.jsonPrimitive?.contentOrNull ?: "Original bio")
            }
          RawHttpResponse(
            status = 200,
            headers = mapOf("Content-Type" to "application/json"),
            bodyText = buildJsonObject { put("user", userJson) }.toString(),
          )
        } else {
          RawHttpResponse(status = 200, bodyText = "{}")
        }
      }
    val http = createFetchClient(HttpClientConfig("https://api.example.com"), executor, AuthGateController())
    val authClient = createJwtAuthClient(frameworkAuthConfig(), http)
    authClient.setUser(FrameworkTestUser("u1", "Ada", "Original bio"))
    val registry = Registry().apply { setAuthClient(authClient) }

    val firstGate = CompletableDeferred<Unit>()
    var failToggle = false
    val rollbackCallbacks = mutableListOf<Pair<String?, Boolean>>()

    compose.setContent {
      MaterialTheme {
        MoleculeProvider(registry = registry, target = FrameworkTarget.Solid) {
          val scope = rememberCoroutineScope()
          val toggle =
            rememberMoleculeOptimisticToggle(
              value = false,
              commit = { desired ->
                if (desired) {
                  firstGate.await()
                  true
                } else {
                  if (failToggle) throw IllegalStateException("Save failed")
                  false
                }
              },
              onError = { err, confirmed -> rollbackCallbacks += err.message to confirmed },
            )
          val form =
            rememberMoleculeProfileForm<FrameworkTestUser>(
              defaultValues = mapOf("name" to "", "bio" to ""),
              toValues = { user -> mapOf("name" to user.name, "bio" to user.bio) },
              toPatch = { changes, _ ->
                buildJsonObject {
                  for ((k, v) in changes) put(k, JsonPrimitive(v))
                }
              },
              getIdentity = { user -> user.id },
            )

          Column(Modifier.verticalScroll(rememberScrollState())) {
            Text("Toggle: ${toggle.value} (${if (toggle.pending) "pending" else "idle"})")
            toggle.error?.message?.let { Text("ToggleError: $it") }
            Button(onClick = { toggle.toggle() }) { Text("Flip Toggle") }

            Text(
              "Profile: ${form.values["name"]} | ${form.values["bio"]} | " +
                "dirty=${form.dirtyFields.sorted().joinToString(",")}",
            )
            Button(onClick = { form.setValue("bio", "Compose bio") }) { Text("Edit Bio") }
            Button(onClick = { form.setValue("bio", "Unsaved draft") }) { Text("Dirty Draft") }
            Button(onClick = { scope.launch { form.submit() } }) { Text("Save Profile") }
          }
        }
      }
    }

    // Optimistic toggle applies immediately while pending, then settles confirmed.
    compose.onNodeWithText("Toggle: false (idle)").assertIsDisplayed()
    compose.onNodeWithText("Flip Toggle").performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Toggle: true (pending)").assertIsDisplayed()

    firstGate.complete(Unit)
    compose.waitUntil(timeoutMillis = 2_000) {
      compose.onAllNodesWithText("Toggle: true (idle)").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Toggle: true (idle)").assertIsDisplayed()

    // Failing toggle rolls back to last confirmed true and reports error.
    failToggle = true
    compose.onNodeWithText("Flip Toggle").performClick()
    compose.waitUntil(timeoutMillis = 2_000) {
      compose.onAllNodesWithText("ToggleError: Save failed").fetchSemanticsNodes().isNotEmpty()
    }
    compose.onNodeWithText("Toggle: true (idle)").assertIsDisplayed()
    assertEquals(listOf<Pair<String?, Boolean>>("Save failed" to true), rollbackCallbacks)

    // Profile form tracks dirty fields and submits only dirty diff.
    compose.onNodeWithText("Profile: Ada | Original bio | dirty=").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Edit Bio").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Profile: Ada | Compose bio | dirty=bio").performScrollTo().assertIsDisplayed()

    compose.onNodeWithText("Save Profile").performScrollTo().performClick()
    compose.waitUntil(timeoutMillis = 2_000) {
      compose.onAllNodesWithText("Profile: Ada | Compose bio | dirty=").fetchSemanticsNodes().isNotEmpty()
    }
    assertEquals(1, patches.size)
    assertEquals(setOf("bio"), patches.first().keys)

    // Account switch resets dirty edits and re-hydrates new user.
    compose.onNodeWithText("Dirty Draft").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Profile: Ada | Unsaved draft | dirty=bio").performScrollTo().assertIsDisplayed()
    compose.runOnIdle { authClient.setUser(FrameworkTestUser("u2", "Grace", "Compiler author")) }
    compose.waitForIdle()
    compose.onNodeWithText("Profile: Grace | Compiler author | dirty=").performScrollTo().assertIsDisplayed()

    authClient.destroy()
  }

  // --------------------------------------------------------------------------
  // 3. @molecule/app-react-native
  // --------------------------------------------------------------------------

  @Test
  fun reactNativeHooksAppStateBackHandlerKeyboardAndSafeArea() {
    val lifecycleScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
    val rnRegistry = Registry()
    val lifecycle = AppLifecycle(rnRegistry, lifecycleScope, initial = AppState.Active)
    val keyboard = FakeKeyboardProvider()
    rnRegistry.bond(lifecycleKey, lifecycle)
    rnRegistry.bond(nativeKeyboardKey, keyboard)

    val backController = BackHandlerController()
    val backLog = mutableListOf<String>()
    var provideNative by mutableStateOf(false)
    var innerBackEnabled by mutableStateOf(true)

    try {
      compose.setContent {
        MaterialTheme {
          if (!provideNative) {
            MoleculeProvider(registry = Registry(), target = FrameworkTarget.ReactNative) {
              val appState = rememberMoleculeAppState()
              val kb = rememberMoleculeKeyboardHeight()
              val insets = rememberMoleculeSafeArea()
              Column {
                Text(
                  "AppState: ${appState.current.name} active=${appState.isActive} " +
                    "bg=${appState.isBackground} prev=${appState.previous}",
                )
                Text("Keyboard: visible=${kb.visible} height=${kb.height}")
                Text("SafeArea: top=${insets.top} bottom=${insets.bottom}")
              }
            }
          } else {
            MoleculeProvider(registry = rnRegistry, target = FrameworkTarget.ReactNative) {
              CompositionLocalProvider(
                LocalSafeAreaInsets provides SafeAreaInsets(top = 44.0, right = 0.0, bottom = 34.0, left = 0.0),
                LocalBackHandlerController provides backController,
              ) {
                val appState = rememberMoleculeAppState()
                val kb = rememberMoleculeKeyboardHeight()
                val insets = rememberMoleculeSafeArea()
                MoleculeBackHandler(enabled = true) {
                  backLog += "outer"
                  true
                }
                MoleculeBackHandler(enabled = innerBackEnabled) {
                  backLog += "inner"
                  true
                }
                Column {
                  Text(
                    "AppState: ${appState.current.name} active=${appState.isActive} " +
                      "bg=${appState.isBackground} prev=${appState.previous}",
                  )
                  Text("Keyboard: visible=${kb.visible} height=${kb.height}")
                  Text("SafeArea: top=${insets.top} bottom=${insets.bottom}")
                }
              }
            }
          }
        }
      }

      // Without providers, RN hooks return safe defaults (Active, hidden/0, ZERO_SAFE_AREA_INSETS).
      assertEquals(SafeAreaInsets(0.0, 0.0, 0.0, 0.0), ZERO_SAFE_AREA_INSETS)
      compose.onNodeWithText("AppState: Active active=true bg=false prev=null").assertIsDisplayed()
      compose.onNodeWithText("Keyboard: visible=false height=0").assertIsDisplayed()
      compose.onNodeWithText("SafeArea: top=0.0 bottom=0.0").assertIsDisplayed()

      // Mount RN providers and verify reactive updates.
      provideNative = true
      compose.waitForIdle()
      compose.onNodeWithText("SafeArea: top=44.0 bottom=34.0").assertIsDisplayed()

      compose.runOnIdle { lifecycle.transition(AppState.Background) }
      compose.waitForIdle()
      compose.onNodeWithText("AppState: Background active=false bg=true prev=Active").assertIsDisplayed()

      compose.runOnIdle { keyboard.emitShow(320) }
      compose.waitForIdle()
      compose.onNodeWithText("Keyboard: visible=true height=320").assertIsDisplayed()

      compose.runOnIdle { keyboard.emitHeightChange(280) }
      compose.waitForIdle()
      compose.onNodeWithText("Keyboard: visible=true height=280").assertIsDisplayed()

      compose.runOnIdle { keyboard.emitHide() }
      compose.waitForIdle()
      compose.onNodeWithText("Keyboard: visible=false height=0").assertIsDisplayed()

      // LIFO hardware back handler: inner wins while enabled; disabling falls through to outer.
      assertEquals(2, backController.activeHandlerCount())
      assertTrue(backController.dispatchBack())
      assertEquals(listOf("inner"), backLog)

      innerBackEnabled = false
      compose.waitForIdle()
      assertEquals(1, backController.activeHandlerCount())
      assertTrue(backController.dispatchBack())
      assertEquals(listOf("inner", "outer"), backLog)

      // Standalone BackHandlerController pass-through when top handler returns false.
      val standalone = BackHandlerController()
      val hits = mutableListOf<String>()
      val unsubFirst =
        standalone.register {
          hits += "first"
          true
        }
      val unsubPass =
        standalone.register {
          hits += "passthrough"
          false
        }
      assertTrue(standalone.dispatchBack())
      assertEquals(listOf("passthrough", "first"), hits)
      unsubPass()
      unsubFirst()
      assertEquals(0, standalone.activeHandlerCount())
      assertFalse(standalone.dispatchBack())
    } finally {
      lifecycle.close()
      lifecycleScope.cancel()
    }
  }

  // --------------------------------------------------------------------------
  // 4. @molecule/app-ui-{angular,react,react-native,solid,svelte,vue}
  // --------------------------------------------------------------------------

  @Test
  fun uiKitCatalogClassMapRequirementAndCoreComposables() {
    assertEquals(43, UI_KIT_43_COMPONENTS.size)
    assertEquals(43, UI_KIT_43_COMPONENTS.toSet().size)
    assertEquals(26, REACT_NATIVE_UI_KIT_COMPONENTS.size)
    assertTrue(REACT_NATIVE_UI_KIT_COMPONENTS.containsAll(listOf("Accordion", "Button", "FileField", "Modal", "Toast")))

    // UI kit requires setClassMap(...) before rendering.
    assertFailsWith<IllegalStateException> { requireMoleculeService(null, uiClassMapKey, "ui-class-map") }
    assertFailsWith<IllegalStateException> { requireMoleculeService(Registry(), uiClassMapKey, "ui-class-map") }
    assertFailsWith<IllegalStateException> { Registry().getClassMap() }

    val cm = createDefaultTailwindClassMap()
    val registry = Registry().apply { setClassMap(cm) }
    var buttonClicks = 0
    var loadingClicks = 0
    var alertDismissed = false

    compose.setContent {
      MaterialTheme {
        MoleculeProvider(registry = registry, target = FrameworkTarget.Svelte) {
          Column(Modifier.verticalScroll(rememberScrollState())) {
            MoleculeUiKitButton(label = "Save", onClick = { buttonClicks++ }, variant = "primary", size = "md")
            MoleculeUiKitButton(
              label = "Submit",
              onClick = { loadingClicks++ },
              variant = "secondary",
              size = "sm",
              loading = true,
            )
            MoleculeUiKitAlert(
              title = "Sync Warning",
              message = "Offline mode active",
              variant = "warning",
              assertive = true,
              onDismiss = { alertDismissed = true },
            )
            MoleculeUiKitBadge(text = "Beta", variant = "info")
            MoleculeUiKitCard(
              title = "Workspace",
              description = "Active build",
              footer = { Text("Card Footer") },
            ) {
              Text("Card Body")
            }
            MoleculeUiKitAvatar(name = "Ada Lovelace")
            MoleculeUiKitProgress(value = 65f, max = 100f, label = "Upload")
            MoleculeUiKitSkeleton(label = "Loading profile")
          }
        }
      }
    }

    val expectedBtnTag = "uikit-button:${cm.resolve("button", mapOf("variant" to "primary", "size" to "md"))}"
    compose.onNodeWithTag(expectedBtnTag).assertIsDisplayed().performClick()
    compose.waitForIdle()
    assertEquals(1, buttonClicks)

    compose.onNodeWithText("Loading...").assertIsDisplayed().assertIsNotEnabled()
    assertEquals(0, loadingClicks)

    compose
      .onNode(SemanticsMatcher.expectValue(SemanticsProperties.LiveRegion, LiveRegionMode.Assertive))
      .assertIsDisplayed()
    compose.onNodeWithText("Sync Warning").assertIsDisplayed()
    compose.onNodeWithText("Dismiss").performScrollTo().performClick()
    compose.waitForIdle()
    assertTrue(alertDismissed)

    compose.onNodeWithText("Beta").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Workspace").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Card Body").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Card Footer").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("AL").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Upload (65%)").performScrollTo().assertIsDisplayed()
    compose.onNodeWithContentDescription("Loading profile").performScrollTo().assertIsDisplayed()
  }

  @Test
  fun uiKitInteractiveSwitchPaginationEmptyStateDialogTooltipAndAccordion() {
    val cm = createDefaultTailwindClassMap()
    val registry = Registry().apply { setClassMap(cm) }

    var alertsEnabled by mutableStateOf(false)
    var currentPage by mutableStateOf(1)
    var emptyActionClicks = 0
    var tooltipVisible by mutableStateOf(false)
    var confirmOpen by mutableStateOf(false)
    var confirmed by mutableStateOf(false)

    compose.setContent {
      MaterialTheme {
        MoleculeProvider(registry = registry, target = FrameworkTarget.React) {
          Column(Modifier.verticalScroll(rememberScrollState())) {
            MoleculeUiKitSwitch(
              checked = alertsEnabled,
              onCheckedChange = { alertsEnabled = it },
              label = "Email alerts",
            )
            MoleculeUiKitPagination(
              page = currentPage,
              totalPages = 3,
              onPageChange = { currentPage = it },
            )
            MoleculeUiKitEmptyState(
              title = "No deployments",
              description = "Create your first build",
              actionLabel = "New Build",
              onAction = { emptyActionClicks++ },
            )
            MoleculeUiKitTooltip(text = "Helpful tip", visible = tooltipVisible) {
              Button(onClick = { tooltipVisible = !tooltipVisible }) {
                Text("Toggle Tip")
              }
            }
            MoleculeUiKitAccordion(
              items =
                listOf(
                  UiKitAccordionItem("s1", "Section One", "Body One"),
                  UiKitAccordionItem("s2", "Section Two", "Body Two"),
                ),
              allowMultiple = false,
            )
            Button(onClick = { confirmOpen = true }) {
              Text("Open Confirm")
            }
            MoleculeUiKitConfirmDialog(
              open = confirmOpen,
              title = "Delete item",
              message = "Are you sure?",
              onConfirm = {
                confirmed = true
                confirmOpen = false
              },
              onCancel = { confirmOpen = false },
            )
          }
        }
      }
    }

    // Switch
    compose.onNodeWithContentDescription("Email alerts").performClick()
    compose.waitForIdle()
    assertTrue(alertsEnabled)

    // Pagination
    compose.onNodeWithText("Page 1 of 3").assertIsDisplayed()
    compose.onNodeWithText("Previous").assertIsNotEnabled()
    compose.onNodeWithText("Next").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Page 2 of 3").assertIsDisplayed()
    compose.onNodeWithText("Previous").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Page 1 of 3").assertIsDisplayed()

    // EmptyState
    compose.onNodeWithText("No deployments").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("New Build").performScrollTo().performClick()
    compose.waitForIdle()
    assertEquals(1, emptyActionClicks)

    // Tooltip
    compose.onNodeWithText("Helpful tip").assertDoesNotExist()
    compose.onNodeWithText("Toggle Tip").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Helpful tip").performScrollTo().assertIsDisplayed()

    // Accordion (single-expand mode collapses previous item)
    compose.onNodeWithText("Body One").assertDoesNotExist()
    compose.onNodeWithText("Section One").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Body One").performScrollTo().assertIsDisplayed()
    compose.onNodeWithText("Section Two").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Body One").assertDoesNotExist()
    compose.onNodeWithText("Body Two").performScrollTo().assertIsDisplayed()

    // ConfirmDialog
    compose.onNodeWithText("Delete item").assertDoesNotExist()
    compose.onNodeWithText("Open Confirm").performScrollTo().performClick()
    compose.waitForIdle()
    compose.onNodeWithText("Delete item").assertIsDisplayed()
    compose.onNodeWithText("Are you sure?").assertIsDisplayed()
    compose.onNodeWithText("Confirm").performClick()
    compose.waitForIdle()
    assertTrue(confirmed)
    compose.onNodeWithText("Delete item").assertDoesNotExist()
  }

  // --------------------------------------------------------------------------
  // 5. @molecule/app-framework-conformance
  // --------------------------------------------------------------------------

  @Test
  fun frameworkConformanceSuitePassesAllSevenDomainsAndDetectsBrokenBonds() =
    runBlocking {
      val registry = Registry()
      val report = runFrameworkConformanceSuite(registry, this)

      assertTrue(
        report.allPassed,
        "Expected all conformance checks to pass, failures=${report.failures()}",
      )
      assertEquals(0, report.failedCount)
      assertEquals(report.results.size, report.passedCount)
      assertTrue(report.failures().isEmpty())

      for (domain in ConformanceDomain.entries) {
        val domainResults = report.resultsFor(domain)
        assertTrue(domainResults.isNotEmpty(), "Expected checks for conformance domain $domain")
        assertTrue(
          domainResults.all { it.passed },
          "Conformance domain $domain had failures: ${domainResults.filterNot { it.passed }}",
        )
      }

      // Prove the conformance runner genuinely fails when given a broken UIClassMap bond.
      val brokenRegistry = Registry().apply { setClassMap(UIClassMap(emptyMap())) }
      val brokenReport =
        runFrameworkConformanceSuite(
          registry = brokenRegistry,
          scope = this,
          domains = setOf(ConformanceDomain.Ui),
        )
      assertFalse(brokenReport.allPassed)
      assertTrue(brokenReport.failedCount >= 1)
      val uiFailure = brokenReport.failures().firstOrNull { it.name == "ui-class-map-and-43-component-catalog" }
      assertNotNull(uiFailure)
      assertTrue(uiFailure.details.contains("UIClassMap"))
    }
}
