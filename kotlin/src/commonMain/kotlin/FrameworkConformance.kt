package dev.molecule

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

// ============================================================================
// @molecule/app-framework-conformance
// ============================================================================

/** The 7 cross-framework conformance domains defined by `@molecule/app-framework-conformance`. */
enum class ConformanceDomain {
  Bindings,
  Ui,
  Features,
  DragDrop,
  Link,
  Markdown,
  Routing,
}

/** Result of one executable contract verification check within a [ConformanceDomain]. */
data class ConformanceCheckResult(
  val domain: ConformanceDomain,
  val name: String,
  val passed: Boolean,
  val details: String = "",
)

/** Aggregate report returned by [runFrameworkConformanceSuite]. */
data class ConformanceSuiteReport(
  val results: List<ConformanceCheckResult>,
  val passedCount: Int = results.count { it.passed },
  val failedCount: Int = results.count { !it.passed },
  val allPassed: Boolean = failedCount == 0 && results.isNotEmpty(),
) {
  fun resultsFor(domain: ConformanceDomain): List<ConformanceCheckResult> = results.filter { it.domain == domain }

  fun failures(): List<ConformanceCheckResult> = results.filterNot { it.passed }
}

private data class ConformanceUser(
  val id: String,
  val name: String,
  val bio: String,
)

private suspend fun runConformanceCheck(
  domain: ConformanceDomain,
  name: String,
  block: suspend () -> String,
): ConformanceCheckResult =
  try {
    val detail = block()
    ConformanceCheckResult(domain = domain, name = name, passed = true, details = detail)
  } catch (cancelled: CancellationException) {
    throw cancelled
  } catch (failure: Throwable) {
    ConformanceCheckResult(
      domain = domain,
      name = name,
      passed = false,
      details = failure.message ?: failure::class.simpleName ?: "Conformance check failed",
    )
  }

private fun checkConformance(
  condition: Boolean,
  message: () -> String,
) {
  if (!condition) {
    throw IllegalStateException(message())
  }
}

private fun ensureConformanceDefaults(registry: Registry) {
  if (!registry.isBonded(Services.state)) setupDefaultState(registry)
  if (!registry.isBonded(fontsKey)) setupDefaultFonts(registry)
  if (!registry.isBonded(navigationKey)) setupDefaultRouting(registry)
  if (!registry.isBonded(Services.storage)) setupDefaultStorage(registry)
  if (!registry.isBonded(stylingKey)) setupDefaultStyling(registry)
  if (!registry.hasThemeProvider()) setupDefaultTheme(registry)
  if (!registry.hasClassMap()) setupDefaultUiClassMap(registry)
  if (!registry.hasIconSet()) setupDefaultIcons(registry)
  if (!registry.isBonded(Device.clipboard)) setupDefaultClipboard(registry)
}

/**
 * Executes the cross-framework behavioral conformance suite (`@molecule/app-framework-conformance`)
 * across all 7 domains (`Bindings`, `Ui`, `Features`, `DragDrop`, `Link`, `Markdown`, `Routing`).
 *
 * Pre-bonded services on [registry] (such as a custom [UIClassMap], [Navigation],
 * [DragDropProvider], or [MarkdownProvider]) are verified directly; any unbonded default
 * infrastructure is wired via `setupDefault*` so an empty [Registry] runs out of the box.
 */
suspend fun runFrameworkConformanceSuite(
  registry: Registry,
  scope: CoroutineScope,
  domains: Set<ConformanceDomain> = ConformanceDomain.entries.toSet(),
): ConformanceSuiteReport {
  val results = mutableListOf<ConformanceCheckResult>()

  if (ConformanceDomain.Bindings in domains) {
    results += runBindingsChecks(registry, scope)
  }
  if (ConformanceDomain.Ui in domains) {
    results += runUiChecks(registry, scope)
  }
  if (ConformanceDomain.Features in domains) {
    results += runFeaturesChecks()
  }
  if (ConformanceDomain.DragDrop in domains) {
    results += runDragDropChecks(registry)
  }
  if (ConformanceDomain.Link in domains) {
    results += runLinkChecks()
  }
  if (ConformanceDomain.Markdown in domains) {
    results += runMarkdownChecks(registry)
  }
  if (ConformanceDomain.Routing in domains) {
    results += runRoutingChecks()
  }

  val passedCount = results.count { it.passed }
  val failedCount = results.size - passedCount
  return ConformanceSuiteReport(
    results = results.toList(),
    passedCount = passedCount,
    failedCount = failedCount,
    allPassed = failedCount == 0 && results.isNotEmpty(),
  )
}

private suspend fun runBindingsChecks(
  registry: Registry,
  scope: CoroutineScope,
): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.Bindings, "missing-provider-and-service-errors") {
      val missingProviderError =
        runCatching { requireMoleculeService(null, Services.storage, "storage") }.exceptionOrNull()
      checkConformance(missingProviderError is IllegalStateException) {
        "Expected IllegalStateException when MoleculeProvider is absent"
      }
      checkConformance(missingProviderError?.message.orEmpty().contains("MoleculeProvider")) {
        "Missing provider error must mention MoleculeProvider: ${missingProviderError?.message}"
      }

      val missingServiceError =
        runCatching { requireMoleculeService(Registry(), Services.storage, "storage") }.exceptionOrNull()
      checkConformance(missingServiceError is IllegalStateException) {
        "Expected IllegalStateException when service is unbonded"
      }
      checkConformance(missingServiceError?.message.orEmpty().contains("storage")) {
        "Missing service error must name 'storage': ${missingServiceError?.message}"
      }
      "Verified actionable DI errors for absent provider and unbonded service"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Bindings, "registry-di-and-default-bonds") {
      ensureConformanceDefaults(registry)

      val stateProvider = requireMoleculeService(registry, Services.state, "state")
      val storage = requireMoleculeService(registry, Services.storage, "storage")
      val themeProvider = requireMoleculeService(registry, themeProviderKey, "theme")
      val router = requireMoleculeService(registry, navigationKey, "router")
      val classMap = requireMoleculeService(registry, uiClassMapKey, "ui-class-map")

      val observed = mutableListOf<Pair<Int, Int>>()
      val store = stateProvider.createStore(10)
      val unsub = store.subscribe { next, prev -> observed += prev to next }
      store.update { it + 5 }
      unsub()
      store.update { it + 1 }
      store.destroy()
      checkConformance(observed == listOf(10 to 15) && store.value == 16) {
        "Store subscription contract failed: observed=$observed value=${store.value}"
      }

      val probeKey = "__conformance_probe__"
      storage.put(probeKey, "ok")
      val readBack = storage.get(probeKey)
      storage.remove(probeKey)
      checkConformance(readBack == "ok" && storage.get(probeKey) == null) {
        "Storage round-trip failed: readBack=$readBack"
      }

      val originalTheme = themeProvider.getTheme()
      themeProvider.toggleMode()
      val toggledMode = themeProvider.getTheme().mode
      themeProvider.setTheme(originalTheme)
      checkConformance(toggledMode != originalTheme.mode) {
        "Theme toggleMode did not flip mode from ${originalTheme.mode}"
      }

      checkConformance(router.getLocation().pathname.startsWith("/")) {
        "Router initial pathname must start with '/'"
      }
      checkConformance(classMap.get("button").isNotEmpty()) {
        "Bonded UIClassMap missing 'button' class"
      }
      "Verified Registry DI, state store, storage, theme toggle, router, and classMap"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Bindings, "optimistic-toggle-coalesce-and-rollback") {
      val gate = CompletableDeferred<Unit>()
      val committed = mutableListOf<Boolean>()
      val rollbackReports = mutableListOf<Pair<String?, Boolean>>()
      var failNext = false

      val toggle =
        OptimisticValue(
          initial = false,
          scope = scope,
          onError = { err, confirmed -> rollbackReports += err.message to confirmed },
          commit = { desired, _, _ ->
            committed += desired
            if (committed.size == 1) {
              gate.await()
            }
            if (failNext) {
              throw IllegalStateException("Simulated toggle failure")
            }
            desired
          },
        )

      toggle.set(true)
      checkConformance(toggle.state.value.value && toggle.state.value.pending) {
        "Optimistic value did not apply immediately while pending"
      }
      gate.complete(Unit)
      val settledSuccess = toggle.settled()
      checkConformance(settledSuccess.value && !settledSuccess.pending && settledSuccess.error == null) {
        "Optimistic toggle failed to settle confirmed true state: $settledSuccess"
      }

      failNext = true
      toggle.set(false)
      val settledRollback = toggle.settled()
      checkConformance(settledRollback.value && !settledRollback.pending) {
        "Optimistic toggle did not roll back to confirmed value true: $settledRollback"
      }
      checkConformance(settledRollback.error?.message == "Simulated toggle failure") {
        "Optimistic toggle did not expose rollback error: ${settledRollback.error}"
      }
      checkConformance(rollbackReports == listOf("Simulated toggle failure" to true)) {
        "onError callback mismatch: $rollbackReports"
      }
      "Verified optimistic pending update, settlement, and failure rollback"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Bindings, "profile-form-dirty-diff-and-session-ownership") {
      val receivedPatches = mutableListOf<JsonObject>()
      val executor =
        RawHttpExecutor { req ->
          if (req.method == "PATCH") {
            val body = req.data as? JsonObject ?: buildJsonObject {}
            receivedPatches += body
            val merged =
              buildJsonObject {
                put("id", "u1")
                put("name", body["name"]?.jsonPrimitive?.contentOrNull ?: "Alice")
                put("bio", body["bio"]?.jsonPrimitive?.contentOrNull ?: "Initial")
              }
            RawHttpResponse(
              status = 200,
              headers = mapOf("Content-Type" to "application/json"),
              bodyText = buildJsonObject { put("user", merged) }.toString(),
            )
          } else {
            RawHttpResponse(status = 200, bodyText = "{}")
          }
        }
      val http = createFetchClient(HttpClientConfig(baseURL = "https://api.example.com"), executor, AuthGateController())
      val authConfig =
        AuthClientConfig(
          baseURL = "https://api.example.com",
          mapAuthResponse = { obj ->
            val u = obj["user"]?.jsonObject
            AuthResult(
              user =
                u?.let {
                  ConformanceUser(
                    id = it["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    name = it["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    bio = it["bio"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                  )
                },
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
            ConformanceUser(
              id = id,
              name = obj["name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
              bio = obj["bio"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            )
          },
        )
      val authClient = createJwtAuthClient(authConfig, http)
      authClient.setUser(ConformanceUser("u1", "Alice", "Initial"))

      val controller =
        MoleculeProfileFormController(
          authClient = authClient,
          defaultValues = mapOf("name" to "", "bio" to ""),
          toValues = { user -> mapOf("name" to user.name, "bio" to user.bio) },
          toPatch = { changes, _ ->
            buildJsonObject {
              for ((k, v) in changes) put(k, JsonPrimitive(v))
            }
          },
          getIdentity = { user -> user.id },
        )
      try {
        controller.setValue("bio", "Updated bio")
        checkConformance(controller.snapshot().dirtyFields == setOf("bio")) {
          "Expected only 'bio' dirty: ${controller.snapshot().dirtyFields}"
        }
        val saved = controller.submit()
        checkConformance(saved?.bio == "Updated bio") { "Expected saved bio 'Updated bio', got $saved" }
        checkConformance(receivedPatches.size == 1 && receivedPatches.first().keys == setOf("bio")) {
          "Expected single dirty-only PATCH for 'bio', got $receivedPatches"
        }

        // Clean re-submit skips network call.
        controller.submit()
        checkConformance(receivedPatches.size == 1) {
          "Clean submit must skip network call; patches=${receivedPatches.size}"
        }

        // Account switch discards dirty edits from previous user.
        controller.setValue("bio", "Stale draft")
        authClient.setUser(ConformanceUser("u2", "Bob", "Bob bio"))
        val afterSwitch = controller.snapshot()
        checkConformance(afterSwitch.values["name"] == "Bob" && afterSwitch.values["bio"] == "Bob bio") {
          "Account switch did not re-hydrate user B: ${afterSwitch.values}"
        }
        checkConformance(afterSwitch.dirtyFields.isEmpty()) {
          "Account switch must clear dirty fields: ${afterSwitch.dirtyFields}"
        }
      } finally {
        controller.destroy()
        authClient.destroy()
      }
      "Verified dirty-only PATCH submission, no-op clean submit, and cross-account isolation"
    }

  return checks
}

private suspend fun runUiChecks(
  registry: Registry,
  scope: CoroutineScope,
): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.Ui, "ui-class-map-and-43-component-catalog") {
      val cm = if (registry.hasClassMap()) registry.getClassMap() else createDefaultTailwindClassMap()
      val requiredSlots = listOf("button", "input", "card", "badge", "alert", "modal", "toast")
      val missingSlots = requiredSlots.filter { cm.get(it).isBlank() }
      checkConformance(missingSlots.isEmpty()) {
        "UIClassMap missing required component classes: $missingSlots"
      }
      val resolvedButton = cm.resolve("button", mapOf("variant" to "primary", "size" to "md"))
      checkConformance(resolvedButton.isNotBlank()) { "UIClassMap button resolver returned blank" }
      checkConformance(cm.cn("a", null, "  ", "b") == "a b") { "UIClassMapPrimitives.cn failed" }
      checkConformance(cm.sp("p", "4") == "p-4") { "UIClassMapPrimitives.sp failed" }
      checkConformance(cm.`when`(true, "on", "off") == "on" && cm.`when`(false, "on", "off") == "off") {
        "UIClassMapPrimitives.when failed"
      }

      checkConformance(UI_KIT_43_COMPONENTS.size == 43 && UI_KIT_43_COMPONENTS.toSet().size == 43) {
        "Expected 43 unique UI kit components, found ${UI_KIT_43_COMPONENTS.size}"
      }
      checkConformance(REACT_NATIVE_UI_KIT_COMPONENTS.containsAll(listOf("Button", "Modal", "Toast", "FileField"))) {
        "React Native UI kit subset missing core components"
      }
      checkConformance(UI_KIT_SHARED_COMPONENTS.size == 13) {
        "Expected 13 shared UI kit primitives, found ${UI_KIT_SHARED_COMPONENTS.size}"
      }
      val webKit = createUiKit(UiKitHostContract(platform = "web"), cm)
      val alertNode = webKit.alert.render(mapOf("title" to "Notice", "assertive" to true))
      checkConformance(alertNode.attributes["role"] == "alert" && alertNode.className.isNotBlank()) {
        "Alert shared primitive contract failed: $alertNode"
      }
      val spinnerNode = webKit.spinner.render(emptyMap())
      checkConformance(spinnerNode.attributes["data-svg"].orEmpty().contains("<svg")) {
        "Spinner shared primitive must include canonical SVG mark"
      }
      "Verified UIClassMap slots/primitives, 43-component catalog, and 13 shared UI kit primitives"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Ui, "overlay-geometry-and-layer-stack") {
      val flipped =
        calculateOverlayPosition(
          anchor = OverlayRect(x = 100.0, y = 460.0, width = 80.0, height = 30.0),
          surfaceWidth = 120.0,
          surfaceHeight = 100.0,
          viewport = OverlayViewport(width = 600.0, height = 500.0),
          geometry =
            OverlayAnchorGeometry(
              placement = OverlayPlacement.Bottom,
              offset = 8.0,
              padding = 8.0,
              collision = OverlayCollision.FlipShift,
            ),
        )
      checkConformance(flipped.flipped && flipped.placement == OverlayPlacement.Top) {
        "Expected Bottom placement near viewport bottom to flip to Top: $flipped"
      }
      checkConformance(flipped.y >= 8.0 && flipped.y + 100.0 <= 492.0) {
        "Flipped overlay coordinates out of viewport bounds: $flipped"
      }

      val tooltip =
        measureTooltipPosition(
          anchor = OverlayRect(x = 4.0, y = 200.0, width = 20.0, height = 20.0),
          surfaceWidth = 120.0,
          surfaceHeight = 32.0,
          viewport = OverlayViewport(width = 400.0, height = 400.0),
          scrollX = 10.0,
          scrollY = 50.0,
        )
      checkConformance(tooltip.x == 18.0 && tooltip.y == 210.0) {
        "Unexpected tooltip position with shift+scroll: $tooltip"
      }

      val doc = OverlayDocumentHost()
      doc.bodyStyle.setProperty("overflow", "auto", "important")
      doc.registerNode(OverlayElementNode("opener", focusable = true))
      doc.registerNode(OverlayElementNode("modal-surface"))
      doc.registerNode(OverlayElementNode("modal-btn", focusable = true, parentId = "modal-surface"))
      doc.registerNode(OverlayElementNode("toast-surface"))
      doc.focus("opener")

      val stack = OverlayLayerStack(doc)
      val dismissed = mutableListOf<Pair<String, OverlayDismissReason>>()
      stack.sync(
        DomOverlayLayerSpec(
          id = "modal",
          surfaceId = "modal-surface",
          kind = DomOverlayKind.Modal,
          lockScroll = true,
          dismissOnEscape = true,
          focus = DomOverlayFocusConfig(trap = true, restoreOpener = true),
          onDismiss = { reason -> dismissed += "modal" to reason },
        ),
      )
      stack.sync(
        DomOverlayLayerSpec(
          id = "toast",
          surfaceId = "toast-surface",
          kind = DomOverlayKind.Toast,
          dismissOnEscape = true,
          onDismiss = { reason -> dismissed += "toast" to reason },
        ),
      )
      checkConformance(stack.scrollLockCount() == 1 && doc.bodyStyle.getPropertyValue("overflow") == "hidden") {
        "Modal scroll lock did not apply overflow: hidden"
      }
      checkConformance(stack.handleEscape() && dismissed == listOf("modal" to OverlayDismissReason.Escape)) {
        "Passive toast must not block modal Escape dismissal: $dismissed"
      }
      stack.release("modal")
      checkConformance(
        stack.scrollLockCount() == 0 &&
          doc.bodyStyle.getPropertyValue("overflow") == "auto" &&
          doc.bodyStyle.getPropertyPriority("overflow") == "important",
      ) {
        "Releasing modal did not restore prior body overflow and priority"
      }
      checkConformance(doc.activeElementId == "opener") {
        "Releasing foreground modal did not restore opener focus: ${doc.activeElementId}"
      }
      "Verified FlipShift geometry, tooltip shift, scroll-lock restoration, passive toast, and focus restore"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Ui, "toast-countdown-pause-resume-and-dismiss") {
      var now = 1_000L
      var dismissCount = 0
      val dismissedSignal = CompletableDeferred<Unit>()
      val resumeGate = CompletableDeferred<Unit>()
      val recordedWaits = mutableListOf<Long>()

      val countdown =
        ToastCountdown(
          scope = scope,
          onDismiss = {
            dismissCount++
            dismissedSignal.complete(Unit)
          },
          clock = { now },
          delayFn = { waitMs ->
            recordedWaits += waitMs
            resumeGate.await()
          },
        )

      countdown.start(5_000L)
      now = 2_200L
      countdown.setPaused("hover", true)
      val remainingAfterHover = countdown.remainingMillis()
      countdown.setPaused("focus", true)
      now = 6_000L
      countdown.setPaused("hover", false)
      val remainingWhileFocused = countdown.remainingMillis()
      checkConformance(remainingAfterHover == 3_800L && remainingWhileFocused == 3_800L && dismissCount == 0) {
        "ToastCountdown pause accounting failed: hover=$remainingAfterHover focused=$remainingWhileFocused dismiss=$dismissCount"
      }

      now = 7_000L
      countdown.setPaused("focus", false)
      resumeGate.complete(Unit)
      dismissedSignal.await()

      checkConformance(dismissCount == 1 && countdown.remainingMillis() == 0L && recordedWaits.lastOrNull() == 3_800L) {
        "ToastCountdown resume/dismiss contract failed: dismiss=$dismissCount waits=$recordedWaits"
      }
      "Verified ToastCountdown multi-reason pause, remaining-time preservation, and single dismiss"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Ui, "inline-style-and-pointer-dom-contracts") {
      checkConformance(toCssPropertyName("msFlexGrow") == "-ms-flex-grow") {
        "toCssPropertyName failed for msFlexGrow"
      }
      val styleText = reactStyleText(mapOf("opacity" to 0.5, "width" to 120, "--cols" to 3))
      checkConformance(styleText == "opacity:0.5;width:120px;--cols:3") {
        "Unexpected reactStyleText output: $styleText"
      }

      val host = PointerTargetNode("canvas", bounds = OverlayRect(10.0, 20.0, 200.0, 150.0))
      val buttonChild = PointerTargetNode("btn", tagName = "button", parent = host)
      val starts = mutableListOf<DragPointSample>()
      val controller =
        PointerDragController(
          host = host,
          drag = PointerDragCallbacks(onStart = { starts += it }),
        )
      val blockedOnButton =
        controller.pointerDown(DomPointerEvent("e1", pointerId = 1, clientX = 30.0, clientY = 40.0, target = buttonChild))
      val startedOnHost =
        controller.pointerDown(DomPointerEvent("e2", pointerId = 1, clientX = 35.0, clientY = 50.0, target = host))
      controller.pointerUp(DomPointerEvent("e3", pointerId = 1, clientX = 50.0, clientY = 60.0, target = host))
      checkConformance(!blockedOnButton && startedOnHost && starts.size == 1 && starts.first().x == 25.0) {
        "PointerDragController exclusion/claim failed: blocked=$blockedOnButton started=$startedOnHost starts=$starts"
      }
      "Verified inline-style-dom serialization and pointer-events-dom control exclusion"
    }

  return checks
}

private suspend fun runFeaturesChecks(): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.Features, "settings-panel-dirty-tracking-and-reset") {
      val state = SettingsPanelState(mapOf("theme" to "light", "lang" to "en"))
      checkConformance(!state.isDirty && state.dirtyKeys.isEmpty()) { "Initial settings state must be clean" }
      state.set("theme", "dark")
      checkConformance(state.isDirty && state.dirtyKeys == setOf("theme")) {
        "Expected 'theme' dirty: ${state.dirtyKeys}"
      }
      state.reset()
      checkConformance(!state.isDirty && state.draft["theme"] == "light") { "Reset did not restore saved settings" }
      state.set("lang", "fr")
      state.markSaved()
      checkConformance(!state.isDirty && state.saved["lang"] == "fr") { "markSaved did not commit draft" }
      "Verified SettingsPanelState dirty detection, reset, and save baseline"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Features, "rule-builder-evaluation-and-json-roundtrip") {
      val group =
        RuleGroupNode(
          id = "root",
          op = RuleGroupOp.AND,
          children =
            listOf(
              RuleCondition(id = "c1", field = "role", op = RuleOp.EQUALS, value = "admin"),
              RuleCondition(id = "c2", field = "score", op = RuleOp.GREATER_THAN_OR_EQUAL, value = "80"),
            ),
        )
      checkConformance(evaluateRuleGroup(group, mapOf("role" to "admin", "score" to 92))) {
        "Expected matching record to satisfy AND rule group"
      }
      checkConformance(!evaluateRuleGroup(group, mapOf("role" to "member", "score" to 92))) {
        "Expected non-matching role to fail AND rule group"
      }
      val roundTripped = importRuleGroupJson(exportRuleGroupJson(group))
      val orGroup = toggleRuleGroupOp(roundTripped, "root") as RuleGroupNode
      checkConformance(orGroup.op == RuleGroupOp.OR) { "toggleRuleGroupOp did not flip AND to OR" }
      checkConformance(evaluateRuleGroup(orGroup, mapOf("role" to "member", "score" to 92))) {
        "Expected score>=80 to satisfy toggled OR rule group"
      }
      "Verified RuleBuilder AND/OR evaluation and JSON export/import round-trip"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Features, "stepper-list-nav-and-kanban-contracts") {
      val stepper =
        DefaultStepper.createStepper(
          StepperOptions(
            steps =
              listOf(
                Step("Account", completed = true),
                Step("Billing", completed = false),
                Step("Confirm", optional = true),
              ),
            linear = true,
          ),
        )
      stepper.next()
      checkConformance(stepper.activeStep == 1) { "Linear stepper should advance past completed step 0" }
      stepper.next()
      checkConformance(stepper.activeStep == 1 && !stepper.isComplete()) {
        "Linear stepper must block advancing past incomplete step 1"
      }
      stepper.destroy()

      val listNav = ListNavigationState(initialCount = 3, loop = true)
      checkConformance(listNav.moveDown() == 0 && listNav.moveDown() == 1 && listNav.moveDown() == 2 && listNav.moveDown() == 0) {
        "ListNavigationState looping moveDown failed"
      }
      checkConformance(listNav.moveUp() == 2) { "ListNavigationState looping moveUp failed" }

      val lanes =
        listOf(
          Lane("todo", "To Do", listOf(BoardCard("c1", "Task 1"), BoardCard("c2", "Task 2"))),
          Lane("doing", "Doing", emptyList(), limit = 1),
        )
      val moved = lanes.move("c1", "doing", 0)
      checkConformance(moved.first { it.id == "doing" }.cards.map { it.id } == listOf("c1")) {
        "Kanban move did not place card into destination lane"
      }
      val wipFailure = runCatching { moved.move("c2", "doing", 1) }.exceptionOrNull()
      checkConformance(wipFailure is IllegalArgumentException) {
        "Kanban WIP limit must reject exceeding destination lane limit"
      }
      "Verified linear Stepper, looping ListNavigationState, and Kanban WIP limits"
    }

  return checks
}

private suspend fun runDragDropChecks(registry: Registry): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.DragDrop, "sortable-list-reorder-and-locked-item") {
      val provider = registry.get(dragDropKey) ?: createDndKitProvider()
      val reorderedHistory = mutableListOf<List<String>>()
      val sortable =
        provider.createSortable(
          items =
            listOf(
              ReorderableItem("a", "Alpha"),
              ReorderableItem("b", "Beta", locked = true),
              ReorderableItem("c", "Gamma"),
            ),
          onReorder = { next -> reorderedHistory += next.map { it.id } },
        )
      try {
        checkConformance(!sortable.begin("b")) { "Locked item must not begin drag" }
        checkConformance(sortable.begin("a")) { "Unlocked item 'a' should begin drag" }
        checkConformance(sortable.drop("c")) { "Dropping 'a' over 'c' should succeed" }
        checkConformance(sortable.items.map { it.id } == listOf("b", "c", "a")) {
          "Expected order [b, c, a], got ${sortable.items.map { it.id }}"
        }
        checkConformance(reorderedHistory == listOf(listOf("b", "c", "a"))) {
          "onReorder callback mismatch: $reorderedHistory"
        }
        sortable.disable(true)
        checkConformance(!sortable.begin("c")) { "Disabled sortable list must reject begin()" }
      } finally {
        sortable.close()
      }
      "Verified SortableList reorder, locked item guard, and disabled state"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.DragDrop, "dndkit-five-framework-adapters-conformance") {
      val adapters =
        listOf(
          createDndKitAngularAdapter(),
          createDndKitReactAdapter(),
          createDndKitSolidAdapter(),
          createDndKitSvelteAdapter(),
          createDndKitVueAdapter(),
        )
      for (adapter in adapters) {
        val outsideErr = runCatching { adapter.useSortableItem("a") }.exceptionOrNull()
        checkConformance(outsideErr is IllegalStateException) {
          "${adapter.packageName} useSortableItem must throw outside SortableList"
        }
        val orderLog = mutableListOf<String>()
        adapter.withSortableList(
          items = listOf(ReorderableItem("a", 1), ReorderableItem("b", 2), ReorderableItem("c", 3)),
          strategy = SortStrategy.Grid,
          onDragEnd = { orderLog += "end" },
          onReorder = { orderLog += "reorder" },
        ) { ctx ->
          checkConformance(ctx.axis == SortAxis.Both) {
            "${adapter.packageName} grid strategy must resolve SortAxis.Both"
          }
          checkConformance(ctx.startDrag("a")) { "${adapter.packageName} failed to start drag" }
          val itemState = adapter.useSortableItem("a")
          checkConformance(itemState.dragging && !itemState.disabled) {
            "${adapter.packageName} item state mismatch: $itemState"
          }
          ctx.dragOver("c")
          ctx.endDrag(targetIndex = 2, canceled = false)
          checkConformance(orderLog == listOf("end", "reorder")) {
            "${adapter.packageName} must fire onDragEnd before onReorder: $orderLog"
          }

          orderLog.clear()
          ctx.startDrag("b")
          ctx.endDrag(targetIndex = 0, canceled = true)
          checkConformance(orderLog == listOf("end")) {
            "${adapter.packageName} canceled drop must not invoke onReorder: $orderLog"
          }
        }
      }
      "Verified all 5 framework dndkit adapters (outside-context error, callback ordering, cancel no-op)"
    }

  return checks
}

private suspend fun runLinkChecks(): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.Link, "router-link-click-and-same-location-replace") {
      checkConformance(isRouterLinkClick(AnchorClickEvent(href = "/docs"))) {
        "Internal left click must be handled by router link"
      }
      checkConformance(!isRouterLinkClick(AnchorClickEvent(href = "/docs", metaKey = true))) {
        "Meta-modified click must bypass SPA interception"
      }
      checkConformance(!isRouterLinkClick(AnchorClickEvent(href = "/docs", button = 2))) {
        "Non-primary mouse button must bypass SPA interception"
      }
      checkConformance(!isRouterLinkClick(AnchorClickEvent(href = "/docs", target = "_blank"))) {
        "target=_blank link must bypass SPA interception"
      }
      checkConformance(!isRouterLinkClick(AnchorClickEvent(href = "https://other.example/docs"), "https://app.example")) {
        "Cross-origin link must bypass SPA interception"
      }
      checkConformance(isRouterLinkClick(AnchorClickEvent(href = "https://app.example/docs"), "https://app.example")) {
        "Same-origin absolute link must be handled by router link"
      }

      val router = createMemoryRouter(entries = listOf("/"))
      val actions = mutableListOf<NavigationAction>()
      router.subscribe { _, action -> actions += action }
      followRouterLink(router, "/projects/42")
      followRouterLink(router, "/projects/42")
      checkConformance(actions == listOf(NavigationAction.Push, NavigationAction.Replace)) {
        "Following the same link path must replace rather than push: $actions"
      }
      checkConformance(routerLinkHref(router, "/projects/42") == "/projects/42") {
        "routerLinkHref mismatch"
      }
      router.destroy()
      "Verified isRouterLinkClick guards, same-origin handling, and same-location replace"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Link, "list-route-nav-href-resolution-and-auth-redirect") {
      val config =
        ListRouteConfig(
          views =
            listOf(
              ListRouteView(id = "all", path = "/items"),
              ListRouteView(id = "mine", path = "/items", query = mapOf("scope" to "mine"), requiresAuth = true),
            ),
          defaultViewId = "all",
          filterParams = setOf("tag", "sort"),
          defaultFilters = mapOf("sort" to "recent"),
        )
      val href = buildListRouteHref(config, viewId = "mine", page = 2, filters = mapOf("sort" to "recent", "tag" to "kotlin"))
      checkConformance("scope=mine" in href && "tag=kotlin" in href && "page=2" in href && "sort=recent" !in href) {
        "buildListRouteHref did not omit default filter or encode active params: $href"
      }
      val location = parseLocation(href)
      val authResolved = resolveListRoute(location, config, authStatus = AuthStatus.Authenticated)
      checkConformance(
        authResolved.viewId == "mine" &&
          authResolved.page == 2 &&
          authResolved.filters == mapOf("sort" to "recent", "tag" to "kotlin") &&
          authResolved.ready &&
          authResolved.redirectTo == null,
      ) {
        "Authenticated ListRoute resolution mismatch: $authResolved"
      }
      val unauthResolved = resolveListRoute(location, config, authStatus = AuthStatus.Unauthenticated)
      checkConformance(!unauthResolved.ready && unauthResolved.redirectTo?.startsWith("/login?from=") == true) {
        "Unauthenticated auth-required ListRoute must produce sign-in redirect: $unauthResolved"
      }
      "Verified ListRoute href normalization, filter/page resolution, and sign-in redirect"
    }

  return checks
}

private suspend fun runMarkdownChecks(registry: Registry): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.Markdown, "markdown-xss-sanitization-and-url-refusal") {
      checkConformance(isSafeMarkdownUrl("https://molecule.dev") && !isSafeMarkdownUrl("javascript:alert(1)")) {
        "isSafeMarkdownUrl failed scheme filtering"
      }
      checkConformance(
        isRefusedMarkdownUrl("javascript:alert(1)", sanitize = false) &&
          isRefusedMarkdownUrl("vbscript:msgbox(1)", sanitize = false),
      ) {
        "javascript:/vbscript: URLs must be refused even when sanitize=false"
      }

      val provider = registry.getMarkdownProvider() ?: createMarkedProvider()
      val rendered =
        provider.render(
          """
          <script>alert(1)</script>
          [Bad Link](javascript:alert(1))
          ![Bad Image](javascript:alert(2))
          """.trimIndent(),
          MarkdownOptions(sanitize = true),
        )
      checkConformance(
        "<script>" !in rendered.html &&
          "href=\"javascript:" !in rendered.html &&
          "src=\"javascript:" !in rendered.html,
      ) {
        "Sanitized markdown leaked dangerous script or javascript: URL: ${rendered.html}"
      }
      val badAttrErr =
        runCatching { checkElementAttributes(mapOf("a" to mapOf("onclick" to "evil()"))) }.exceptionOrNull()
      checkConformance(badAttrErr is IllegalArgumentException) {
        "checkElementAttributes must reject event-handler attributes"
      }
      "Verified markdown HTML sanitization, dangerous URL refusal, and attribute validation"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Markdown, "markdown-toc-and-heading-slugs") {
      val sample =
        """
        # Overview
        Intro copy.
        ## Overview
        Duplicate heading.
        ## API & Usage
        Details.
        """.trimIndent()
      val providers = listOf(registry.getMarkdownProvider() ?: createMarkedProvider(), createReactMarkdownProvider())
      for (provider in providers) {
        val rendered = provider.render(sample)
        checkConformance(rendered.toc.size == 3) {
          "${provider.name} expected 3 TOC entries, got ${rendered.toc}"
        }
        val slugs = rendered.toc.map { it.id }
        checkConformance(slugs.toSet().size == 3 && slugs[0] == "overview" && slugs[1] == "overview-2") {
          "${provider.name} duplicate heading slugs were not disambiguated: $slugs"
        }
        checkConformance(rendered.toc.map { it.level } == listOf(1, 2, 2)) {
          "${provider.name} TOC heading levels mismatch: ${rendered.toc}"
        }
        for (entry in rendered.toc) {
          checkConformance("""id="${entry.id}"""" in rendered.html) {
            "${provider.name} rendered HTML missing heading id='${entry.id}'"
          }
        }
      }
      "Verified deterministic TOC levels and deduplicated heading slugs across markdown providers"
    }

  return checks
}

private suspend fun runRoutingChecks(): List<ConformanceCheckResult> {
  val checks = mutableListOf<ConformanceCheckResult>()

  checks +=
    runConformanceCheck(ConformanceDomain.Routing, "routing-query-hash-params-and-guards") {
      val router =
        createMemoryRouter(
          entries = listOf("/"),
          routes =
            listOf(
              RouteDefinition(path = "/users/:id", name = "user"),
              RouteDefinition(path = "/admin", name = "admin"),
              RouteDefinition(path = "/login", name = "login"),
            ),
        )
      router.addGuard { to, _ ->
        if (to.pathname == "/admin") GuardDecision.Redirect("/login", replace = false) else GuardDecision.Allow
      }
      val ok = router.navigateTo("user", params = mapOf("id" to "42"), query = mapOf("tab" to listOf("billing")))
      checkConformance(ok && router.getParams()["id"] == "42" && router.getQueryParam("tab") == "billing") {
        "Named route navigation failed: loc=${router.getLocation()} params=${router.getParams()}"
      }
      router.setHash("details")
      checkConformance(router.getHash() == "#details" && router.getLocation().pathname == "/users/42") {
        "setHash did not preserve pathname: ${router.getLocation()}"
      }
      router.setQueryParam("tab", "security")
      checkConformance(router.getQueryParam("tab") == "security") {
        "setQueryParam failed: ${router.getQuery()}"
      }
      router.navigate("/admin")
      checkConformance(router.getLocation().pathname == "/login") {
        "Route guard redirect failed: ${router.getLocation()}"
      }
      router.back()
      checkConformance(router.getLocation().pathname == "/users/42" && router.getQueryParam("tab") == "security") {
        "router.back() did not return to /users/42?tab=security: ${router.getLocation()}"
      }
      router.forward()
      checkConformance(router.getLocation().pathname == "/login") {
        "router.forward() did not return to /login: ${router.getLocation()}"
      }
      router.destroy()
      "Verified named routes, params, query/hash updates, guards, and history traversal"
    }

  checks +=
    runConformanceCheck(ConformanceDomain.Routing, "consumed-search-param-strip-and-entry-persistence") {
      val router = createMemoryRouter(entries = listOf("/dashboard?toast=saved&filter=open#top"))
      val consumed = createConsumedSearchParam(router, "toast")
      consumed.consumeCurrent()

      val afterConsume = router.getLocation()
      checkConformance(consumed.get() == "saved") {
        "Consumed search param value lost after stripping: ${consumed.get()}"
      }
      checkConformance(afterConsume.query["toast"] == null) {
        "Consumed query param 'toast' was not stripped from URL: ${afterConsume.url}"
      }
      checkConformance(afterConsume.query["filter"] == listOf("open") && afterConsume.hash == "#top") {
        "Stripping consumed param must preserve sibling query params and hash: ${afterConsume.url}"
      }

      router.navigate("/other")
      checkConformance(consumed.get() == null) {
        "Consumed param must not leak to another history entry: ${consumed.get()}"
      }
      router.back()
      checkConformance(consumed.get() == "saved") {
        "Consumed param must persist when returning to its history entry: ${consumed.get()}"
      }
      router.destroy()
      "Verified one-shot search param stripping, sibling/hash preservation, and history-entry persistence"
    }

  return checks
}
