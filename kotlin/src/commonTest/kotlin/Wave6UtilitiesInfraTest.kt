@file:OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private data class InfraTestUser(
  val id: String,
  val email: String,
)

private fun testAuthConfig(
  storage: AuthStorageAdapter = BrowserStorageAdapter(),
  cookieRestore: CookieRestoreMode = CookieRestoreMode.Hint,
): AuthClientConfig<InfraTestUser> =
  AuthClientConfig(
    baseURL = "https://api.example.com",
    cookieRestore = cookieRestore,
    storage = storage,
    mapAuthResponse = { obj ->
      val userObj = obj["user"]?.jsonObject
      val user =
        userObj?.let {
          InfraTestUser(
            id = it["id"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            email = it["email"]?.jsonPrimitive?.contentOrNull.orEmpty(),
          )
        }
      AuthResult(
        user = user,
        accessToken = obj["accessToken"]?.jsonPrimitive?.contentOrNull,
        refreshToken = obj["refreshToken"]?.jsonPrimitive?.contentOrNull,
      )
    },
    encodeUser = { user ->
      buildJsonObject {
        put("id", user.id)
        put("email", user.email)
      }
    },
    decodeUser = { obj ->
      val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return@AuthClientConfig null
      InfraTestUser(id = id, email = obj["email"]?.jsonPrimitive?.contentOrNull.orEmpty())
    },
  )

class Wave6UtilitiesInfraTest {
  // --------------------------------------------------------------------------
  // 1. @molecule/app-inline-style-dom
  // --------------------------------------------------------------------------

  @Test
  fun inlineStyleDomPropertyNamesUnitlessSetAndCoverImage() {
    assertEquals(71, UNITLESS_CSS_PROPERTIES.size)
    assertTrue("WebKitBoxFlexGroup" in UNITLESS_CSS_PROPERTIES)
    assertTrue("WebkitFlex" in UNITLESS_CSS_PROPERTIES)
    assertTrue("MozLineClamp" in UNITLESS_CSS_PROPERTIES)
    assertTrue("msGridRowSpan" in UNITLESS_CSS_PROPERTIES)
    assertTrue("opacity" in UNITLESS_CSS_PROPERTIES)
    assertTrue("zIndex" in UNITLESS_CSS_PROPERTIES)
    assertTrue("fontWeight" in UNITLESS_CSS_PROPERTIES)
    assertTrue("lineHeight" in UNITLESS_CSS_PROPERTIES)
    assertTrue("aspectRatio" in UNITLESS_CSS_PROPERTIES)
    assertTrue("strokeWidth" in UNITLESS_CSS_PROPERTIES)

    assertEquals("background-color", toCssPropertyName("backgroundColor"))
    assertEquals("-ms-flex", toCssPropertyName("msFlex"))
    assertEquals("-ms-grid-row-span", toCssPropertyName("msGridRowSpan"))
    assertEquals("-webkit-line-clamp", toCssPropertyName("WebkitLineClamp"))
    assertEquals("-moz-line-clamp", toCssPropertyName("MozLineClamp"))
    assertEquals("--ThemeAccent", toCssPropertyName("--ThemeAccent"))

    assertNull(coverImageStyle(null).backgroundImage)
    assertNull(coverImageStyle("").backgroundImage)
    val cover = coverImageStyle("""https://cdn.example.com/a"b\c""")
    assertEquals("cover", cover.backgroundSize)
    assertEquals("center", cover.backgroundPosition)
    assertEquals("""url("https://cdn.example.com/a\22 b\5c c")""", cover.backgroundImage)

    assertNull(reactStyleText(null))
    assertNull(reactStyleText(mapOf("color" to null, "hidden" to true, "empty" to "", "bad" to Double.NaN)))

    val serialized =
      reactStyleText(
        mapOf(
          "width" to 120,
          "marginTop" to 0,
          "opacity" to 0.5,
          "zIndex" to 10,
          "--cols" to 3,
          "msFlexGrow" to 2,
          "coverImage" to "https://cdn.example.com/hero.jpg",
          "ignoredBool" to false,
          "ignoredInf" to Double.POSITIVE_INFINITY,
        ),
        space = " ",
      )
    assertEquals(
      "width: 120px; margin-top: 0; opacity: 0.5; z-index: 10; --cols: 3; -ms-flex-grow: 2; " +
        """background-image: url("https://cdn.example.com/hero.jpg"); background-size: cover; background-position: center""",
      serialized,
    )

    val styleProps = toStyleProps(mapOf("paddingLeft" to 16, "fontWeight" to 600, "--gap" to 8))
    assertEquals(mapOf("padding-left" to "16px", "font-weight" to "600", "--gap" to "8"), styleProps)
  }

  @Test
  fun inlineStyleDomBindingExternalWritesImportantAndShorthands() {
    val css =
      MutableCssStyleDeclaration(
        validator = { _, value -> value != "invalid-token" },
      )
    val binding =
      bindInlineStyle(
        css,
        mapOf(
          "color" to "red !important",
          "padding" to "10px",
          "paddingTop" to "20px",
          "backgroundColor" to "invalid-token",
        ),
      )

    assertEquals("red", css.getPropertyValue("color"))
    assertEquals("important", css.getPropertyPriority("color"))
    assertEquals("20px", css.getPropertyValue("padding-top"))
    assertEquals("10px", css.getPropertyValue("padding-right"))
    assertEquals("20px 10px 10px", css.getPropertyValue("padding"))
    assertEquals("", css.getPropertyValue("background-color"))

    // Removing the shorthand must clear its longhands while re-applying surviving explicit longhands.
    binding.update(mapOf("color" to "red !important", "paddingTop" to "20px"))
    assertEquals("20px", css.getPropertyValue("padding-top"))
    assertEquals("", css.getPropertyValue("padding-right"))
    assertEquals("", css.getPropertyValue("padding-bottom"))
    assertEquals("", css.getPropertyValue("padding-left"))

    // External mutations to a bound property must be preserved across unchanged updates and destroy().
    css.setProperty("color", "blue", "")
    binding.update(mapOf("color" to "red !important", "gap" to "8px 12px"))
    assertEquals("blue", css.getPropertyValue("color"))
    assertEquals("8px 12px", css.getPropertyValue("gap"))
    assertEquals("8px", css.getPropertyValue("row-gap"))
    assertEquals("12px", css.getPropertyValue("column-gap"))

    binding.destroy()
    assertEquals("blue", css.getPropertyValue("color"))
    assertEquals("", css.getPropertyValue("gap"))
    assertEquals("", css.getPropertyValue("padding-top"))
  }

  // --------------------------------------------------------------------------
  // 2. @molecule/app-overlay-dom
  // --------------------------------------------------------------------------

  @Test
  fun overlayDomLayerStackScrollLockEscapeBackdropAndOutsideDismiss() {
    val doc = OverlayDocumentHost()
    doc.bodyStyle.setProperty("overflow", "auto", "important")
    doc.registerNode(OverlayElementNode("m1-surface"))
    doc.registerNode(OverlayElementNode("m2-surface"))
    doc.registerNode(OverlayElementNode("toast-surface"))
    doc.registerNode(OverlayElementNode("pop-trigger"))
    doc.registerNode(OverlayElementNode("pop-surface"))

    val stack = OverlayLayerStack(doc)
    val dismissed = mutableListOf<Pair<String, OverlayDismissReason>>()

    stack.sync(
      DomOverlayLayerSpec(
        id = "m1",
        surfaceId = "m1-surface",
        kind = DomOverlayKind.Modal,
        lockScroll = true,
        dismissOnEscape = true,
        dismissOnBackdrop = true,
        onDismiss = { dismissed += "m1" to it },
      ),
    )
    assertEquals(1, stack.scrollLockCount())
    assertEquals("hidden", doc.bodyStyle.getPropertyValue("overflow"))
    assertEquals("important", doc.bodyStyle.getPropertyPriority("overflow"))

    stack.sync(
      DomOverlayLayerSpec(
        id = "m2",
        surfaceId = "m2-surface",
        kind = DomOverlayKind.Modal,
        lockScroll = true,
        dismissOnEscape = true,
        dismissOnBackdrop = true,
        onDismiss = { dismissed += "m2" to it },
      ),
    )
    stack.sync(
      DomOverlayLayerSpec(
        id = "toast-1",
        surfaceId = "toast-surface",
        kind = DomOverlayKind.Toast,
        lockScroll = true,
        dismissOnEscape = true,
        onDismiss = { dismissed += "toast-1" to it },
      ),
    )
    // Passive toast neither acquires scroll lock nor blocks top interactive modal.
    assertEquals(2, stack.scrollLockCount())
    assertEquals("m2", stack.topInteractiveLayerId())

    // Backdrop dismissal targets topmost modal only.
    assertFalse(stack.dismissBackdrop("m1"))
    assertTrue(stack.dismissBackdrop("m2"))
    assertTrue(stack.handleEscape())
    assertEquals(
      listOf("m2" to OverlayDismissReason.Backdrop, "m2" to OverlayDismissReason.Escape),
      dismissed,
    )

    // Reference-counted scroll lock restores original value + priority only when last lock releases.
    stack.release("m2")
    assertEquals(1, stack.scrollLockCount())
    assertEquals("hidden", doc.bodyStyle.getPropertyValue("overflow"))
    stack.release("m1")
    assertEquals(0, stack.scrollLockCount())
    assertEquals("auto", doc.bodyStyle.getPropertyValue("overflow"))
    assertEquals("important", doc.bodyStyle.getPropertyPriority("overflow"))

    // Outside-pointer dismissal prevents mousedown+click double dismissal and respects insideElementIds.
    dismissed.clear()
    stack.sync(
      DomOverlayLayerSpec(
        id = "pop",
        surfaceId = "pop-surface",
        kind = DomOverlayKind.Popover,
        outsidePhase = OutsideDismissPhase.Start,
        insideElementIds = setOf("pop-trigger"),
        onDismiss = { dismissed += "pop" to it },
      ),
    )
    assertFalse(stack.handlePointerDown(listOf("pop-trigger")))
    assertFalse(stack.handlePointerDown(listOf("pop-surface")))
    assertTrue(stack.handlePointerDown(listOf("outside-body")))
    assertFalse(stack.handleClick(listOf("outside-body"), detail = 1))
    assertEquals(listOf("pop" to OverlayDismissReason.OutsidePointer), dismissed)

    // Activate-phase outside dismiss triggers on click when not already dismissed on pointerdown.
    stack.sync(
      DomOverlayLayerSpec(
        id = "pop",
        surfaceId = "pop-surface",
        kind = DomOverlayKind.Popover,
        outsidePhase = OutsideDismissPhase.Activate,
        insideElementIds = setOf("pop-trigger"),
        onDismiss = { dismissed += "pop" to it },
      ),
    )
    assertFalse(stack.handlePointerDown(listOf("outside-body")))
    assertTrue(stack.handleClick(listOf("outside-body"), detail = 1))
    assertEquals(2, dismissed.size)
  }

  @Test
  fun overlayDomOwnershipFocusTrapOpenerRestoreAndGeometry() {
    val doc = OverlayDocumentHost()
    doc.registerNode(OverlayElementNode("opener", focusable = true))
    doc.registerNode(OverlayElementNode("modal-surface"))
    doc.registerNode(OverlayElementNode("btn-first", focusable = true, parentId = "modal-surface"))
    doc.registerNode(OverlayElementNode("btn-second", focusable = true, parentId = "modal-surface"))
    doc.registerNode(OverlayElementNode("portal-surface"))
    doc.registerNode(OverlayElementNode("portal-item", focusable = true, parentId = "portal-surface"))
    doc.focus("opener")

    val stack = OverlayLayerStack(doc)
    stack.sync(
      DomOverlayLayerSpec(
        id = "modal",
        surfaceId = "modal-surface",
        kind = DomOverlayKind.Modal,
        focus = DomOverlayFocusConfig(trap = true, restoreOpener = true, initialFocusId = "btn-second"),
      ),
    )
    assertEquals("btn-second", doc.activeElementId)

    // Child popover anchored to a button inside modal is owned by the modal and participates in its focus trap.
    stack.sync(
      DomOverlayLayerSpec(
        id = "menu",
        surfaceId = "portal-surface",
        kind = DomOverlayKind.Menu,
        anchorId = "btn-second",
      ),
    )
    assertEquals("modal", stack.parentLayerIdOf("menu"))

    // Forward Tab from last focusable (portal-item) wraps to btn-first; Shift+Tab from btn-first wraps to portal-item.
    doc.focus("portal-item")
    assertTrue(stack.handleTab(shiftKey = false))
    assertEquals("btn-first", doc.activeElementId)
    assertTrue(stack.handleTab(shiftKey = true))
    assertEquals("portal-item", doc.activeElementId)

    // Stray focus outside the trap is pulled back inside.
    doc.focus("opener")
    assertTrue(stack.handleTab(shiftKey = false))
    assertEquals("btn-first", doc.activeElementId)

    // Closing foreground modal restores opener focus.
    stack.release("menu")
    stack.release("modal")
    assertEquals("opener", doc.activeElementId)

    // Geometry helpers: measureOverlayPosition, measureTooltipPosition, calculateDropdownPosition, isOutsideOverlay.
    val anchor = OverlayRect(x = 100.0, y = 200.0, width = 80.0, height = 30.0)
    val measured =
      measureOverlayPosition(
        anchor = anchor,
        surfaceWidth = 120.0,
        surfaceHeight = 60.0,
        viewport = OverlayViewport(800.0, 600.0),
        scrollX = 20.0,
        scrollY = 40.0,
      )
    assertEquals(OverlayPlacement.Bottom, measured.placement)
    assertEquals(100.0, measured.x)
    assertEquals(278.0, measured.y)

    val tip =
      measureTooltipPosition(
        anchor = OverlayRect(x = 2.0, y = 100.0, width = 20.0, height = 20.0),
        surfaceWidth = 100.0,
        surfaceHeight = 24.0,
        viewport = OverlayViewport(300.0, 300.0),
        scrollX = 5.0,
        scrollY = 10.0,
      )
    assertEquals(13.0, tip.x)
    assertEquals(78.0, tip.y)

    val dropdownEnd =
      calculateDropdownPosition(
        trigger = OverlayRect(x = 100.0, y = 50.0, width = 80.0, height = 30.0),
        menuWidth = 140.0,
        menuHeight = 90.0,
        placement = OverlayPlacement.Bottom,
        align = DropdownAlign.End,
        scrollX = 10.0,
        scrollY = 15.0,
      )
    assertEquals(50.0, dropdownEnd.left)
    assertEquals(99.0, dropdownEnd.top)

    assertTrue(isOutsideOverlay(listOf("page", "body"), triggerId = "trigger", surfaceId = "menu"))
    assertFalse(isOutsideOverlay(listOf("trigger", "page"), triggerId = "trigger", surfaceId = "menu"))
    assertFalse(isOutsideOverlay(listOf("item", "menu"), triggerId = "trigger", surfaceId = "menu"))
  }

  // --------------------------------------------------------------------------
  // 3. @molecule/app-pointer-events-dom
  // --------------------------------------------------------------------------

  @Test
  fun pointerEventsDomDragClaimsExclusionsSvgAndTouchNegotiation() {
    assertEquals(8.0, TOUCH_SLOP)
    assertEquals(500L, LONG_PRESS_MS)

    val claims = PointerEventClaimRegistry()
    val outerHost = PointerTargetNode("outer", bounds = OverlayRect(0.0, 0.0, 500.0, 500.0))
    val svgGroup =
      PointerTargetNode(
        id = "svg-g",
        parent = outerHost,
        isSvgGroup = true,
        ownerSvgViewport = OverlayRect(50.0, 25.0, 400.0, 300.0),
        bounds = OverlayRect(10.0, 10.0, 50.0, 50.0),
      )
    val buttonNode = PointerTargetNode("btn", tagName = "button", parent = svgGroup)
    val editableNode = PointerTargetNode("editor", contentEditable = true, parent = svgGroup)
    val pressNode = PointerTargetNode("press-item", parent = svgGroup)
    claims.markPressTarget("press-item", true)

    val innerStarts = mutableListOf<DragPointSample>()
    val innerMoves = mutableListOf<DragPointSample>()
    val innerEnds = mutableListOf<DragPointSample>()
    val outerStarts = mutableListOf<DragPointSample>()

    val inner =
      PointerDragController(
        host = svgGroup,
        drag =
          PointerDragCallbacks(
            onStart = { innerStarts += it },
            onMove = { innerMoves += it },
            onEnd = { innerEnds += it },
          ),
        claims = claims,
      )
    val outer =
      PointerDragController(
        host = outerHost,
        drag = PointerDragCallbacks(onStart = { outerStarts += it }),
        claims = claims,
      )

    // Non-primary mouse button and interactive controls are rejected.
    assertFalse(inner.pointerDown(DomPointerEvent("right", 1, 80.0, 60.0, button = 2, target = svgGroup)))
    assertFalse(inner.pointerDown(DomPointerEvent("on-btn", 1, 80.0, 60.0, target = buttonNode)))
    assertFalse(inner.pointerDown(DomPointerEvent("on-edit", 1, 80.0, 60.0, target = editableNode)))
    assertFalse(inner.pointerDown(DomPointerEvent("on-press", 1, 80.0, 60.0, target = pressNode)))

    // Enabling dragPassthrough allows drag to start through a button child, and single-claim blocks outer host.
    claims.setDragPassthrough("btn", true)
    assertTrue(inner.pointerDown(DomPointerEvent("evt-1", 1, 80.0, 65.0, target = buttonNode)))
    assertFalse(outer.pointerDown(DomPointerEvent("evt-1", 1, 80.0, 65.0, target = buttonNode)))
    assertTrue(outerStarts.isEmpty())
    assertEquals(1, innerStarts.size)
    // Coordinates are relative to ownerSvgViewport (50, 25).
    assertEquals(30.0, innerStarts.first().x)
    assertEquals(40.0, innerStarts.first().y)

    inner.pointerMove(DomPointerEvent("evt-2", 1, 100.0, 85.0, target = buttonNode))
    inner.pointerUp(DomPointerEvent("evt-3", 1, 100.0, 85.0, target = buttonNode))
    assertEquals(20.0, innerMoves.first().dx)
    assertEquals(20.0, innerEnds.first().dy)
    assertFalse(inner.isDragging)

    // Touch LongPress negotiation: moving past TOUCH_SLOP before LONG_PRESS_MS yields; holding activates.
    val lpHost = PointerTargetNode("lp", bounds = OverlayRect(0.0, 0.0, 300.0, 300.0))
    var lpStarts = 0
    val lpController =
      PointerDragController(
        host = lpHost,
        drag = PointerDragCallbacks(touchStart = TouchStartMode.LongPress, onStart = { lpStarts++ }),
      )
    assertTrue(
      lpController.pointerDown(
        DomPointerEvent("lp-1", 10, 100.0, 100.0, pointerType = PointerKind.Touch, target = lpHost, timestampMs = 1_000L),
      ),
    )
    assertFalse(lpController.isDragging)
    lpController.pointerMove(
      DomPointerEvent("lp-1m", 10, 112.0, 100.0, pointerType = PointerKind.Touch, target = lpHost, timestampMs = 1_100L),
    )
    lpController.onTimerTick(1_600L)
    assertFalse(lpController.isDragging)
    assertEquals(0, lpStarts)

    assertTrue(
      lpController.pointerDown(
        DomPointerEvent("lp-2", 11, 100.0, 100.0, pointerType = PointerKind.Touch, target = lpHost, timestampMs = 2_000L),
      ),
    )
    lpController.pointerMove(
      DomPointerEvent("lp-2m", 11, 103.0, 102.0, pointerType = PointerKind.Touch, target = lpHost, timestampMs = 2_200L),
    )
    lpController.onTimerTick(2_500L)
    assertTrue(lpController.isDragging)
    assertEquals(1, lpStarts)

    // Horizontal axis lock yields to vertical touch scroll past TOUCH_SLOP.
    val axisHost = PointerTargetNode("axis", bounds = OverlayRect(0.0, 0.0, 300.0, 300.0))
    var axisCancelled = 0
    val axisController =
      PointerDragController(
        host = axisHost,
        drag = PointerDragCallbacks(axis = DragAxis.Horizontal, onCancel = { axisCancelled++ }),
      )
    assertTrue(
      axisController.pointerDown(
        DomPointerEvent("ax-1", 20, 50.0, 50.0, pointerType = PointerKind.Touch, target = axisHost),
      ),
    )
    axisController.pointerMove(
      DomPointerEvent("ax-1m", 20, 52.0, 65.0, pointerType = PointerKind.Touch, target = axisHost),
    )
    assertFalse(axisController.isDragging)
    assertEquals(1, axisCancelled)
  }

  @Test
  fun pointerEventsDomPinchTakeoverResumeWheelZoomAndHover() {
    val host = PointerTargetNode("stage", bounds = OverlayRect(0.0, 0.0, 600.0, 400.0))
    val dragEvents = mutableListOf<String>()
    val pinches = mutableListOf<PinchZoomSample>()
    val controller =
      PointerDragController(
        host = host,
        drag =
          PointerDragCallbacks(
            onStart = { dragEvents += "start" },
            onMove = { sample -> dragEvents += "move:${sample.dx.toInt()},${sample.dy.toInt()}" },
            onEnd = { dragEvents += "end" },
            onCancel = { dragEvents += "cancel" },
          ),
        zoom = PointerZoomCallbacks(onPinch = { pinches += it }),
      )

    // 1st finger starts drag -> 2nd finger takes over into pinch -> lift 2nd finger -> 1st finger resumes drag.
    val f1Down =
      DomPointerEvent(
        eventId = "p1",
        pointerId = 1,
        clientX = 100.0,
        clientY = 100.0,
        pointerType = PointerKind.Touch,
        isPrimary = true,
        target = host,
      )
    val f2Down =
      DomPointerEvent(
        eventId = "p2",
        pointerId = 2,
        clientX = 200.0,
        clientY = 100.0,
        pointerType = PointerKind.Touch,
        isPrimary = false,
        target = host,
      )
    assertTrue(controller.pointerDown(f1Down))
    assertTrue(controller.isDragging)
    assertTrue(controller.pointerDown(f2Down))
    assertTrue(controller.isPinching)
    assertFalse(controller.isDragging)

    val f2Move =
      DomPointerEvent(
        eventId = "p2m",
        pointerId = 2,
        clientX = 300.0,
        clientY = 100.0,
        pointerType = PointerKind.Touch,
        isPrimary = false,
        target = host,
      )
    controller.pointerMove(f2Move)
    assertEquals(1, pinches.size)
    assertEquals(2.0, pinches.first().factor, 1e-6)
    assertEquals(150.0, pinches.first().fromX, 1e-6)
    assertEquals(200.0, pinches.first().atX, 1e-6)

    controller.pointerUp(f2Move)
    assertFalse(controller.isPinching)
    val f1Resume =
      DomPointerEvent(
        eventId = "p1m",
        pointerId = 1,
        clientX = 120.0,
        clientY = 115.0,
        pointerType = PointerKind.Touch,
        isPrimary = true,
        target = host,
      )
    controller.pointerMove(f1Resume)
    assertTrue(controller.isDragging)
    controller.pointerUp(f1Resume)
    assertFalse(controller.isDragging)
    assertEquals(listOf("start", "cancel", "start", "move:20,15", "end"), dragEvents)

    // WheelZoomController: Ctrl wheel + focal wheel validation and single-claim deduplication.
    val wheelController = WheelZoomController()
    val steps = mutableListOf<WheelZoomDirection>()
    assertFalse(wheelController.handleCtrlWheel(DomWheelEvent("w0", deltaY = -120.0, ctrlKey = false)) { steps += it })
    assertTrue(wheelController.handleCtrlWheel(DomWheelEvent("w1", deltaY = -120.0, ctrlKey = true)) { steps += it })
    assertFalse(wheelController.handleCtrlWheel(DomWheelEvent("w1", deltaY = -120.0, ctrlKey = true)) { steps += it })
    assertTrue(wheelController.handleCtrlWheel(DomWheelEvent("w2", deltaY = 120.0, ctrlKey = true)) { steps += it })
    assertEquals(listOf(WheelZoomDirection.In, WheelZoomDirection.Out), steps)

    val focalSamples = mutableListOf<FocalWheelZoomSample>()
    val zoomCfg = PointerZoomCallbacks(wheel = WheelZoomMode.Always, onWheelZoom = { focalSamples += it })
    val viewport = OverlayRect(10.0, 20.0, 400.0, 300.0)
    assertFalse(wheelController.handleFocalWheel(DomWheelEvent("fw-bad", deltaY = -50.0, deltaMode = 9), viewport, zoomCfg))
    assertTrue(
      wheelController.handleFocalWheel(
        DomWheelEvent("fw-ok", deltaY = -50.0, deltaMode = 0, clientX = 110.0, clientY = 90.0),
        viewport,
        zoomCfg,
      ),
    )
    assertEquals(1, focalSamples.size)
    assertEquals(100.0, focalSamples.first().atX)
    assertEquals(70.0, focalSamples.first().atY)

    // PointerHoverController: ignores touch and compatibility mouse events until a real mouse/pen arrives.
    var enters = 0
    var leaves = 0
    val hover = PointerHoverController(onEnter = { enters++ }, onLeave = { leaves++ })
    assertFalse(hover.dispatch(true, DomHoverEvent("pointerenter", pointerType = PointerKind.Touch)))
    assertFalse(hover.dispatch(true, DomHoverEvent("mouseenter", pointerType = null)))
    assertFalse(hover.isHovered)
    assertFalse(
      hover.dispatch(
        true,
        DomHoverEvent("pointerenter", pointerType = PointerKind.Mouse, relatedTargetInsideHost = true),
      ),
    )
    assertTrue(hover.dispatch(true, DomHoverEvent("pointerenter", pointerType = PointerKind.Mouse)))
    assertTrue(hover.isHovered)
    assertFalse(hover.dispatch(true, DomHoverEvent("pointerenter", pointerType = PointerKind.Mouse)))
    assertTrue(hover.dispatch(false, DomHoverEvent("pointerleave", pointerType = PointerKind.Mouse)))
    assertFalse(hover.isHovered)
    assertEquals(1, enters)
    assertEquals(1, leaves)
  }

  // --------------------------------------------------------------------------
  // 4. @molecule/app-react-ui-kit-components
  // --------------------------------------------------------------------------

  @Test
  fun reactUiKitComponentsSharedCatalogWebAndNativeHosts() {
    assertEquals(13, UI_KIT_SHARED_COMPONENTS.size)
    val expectedNames =
      listOf(
        "Accordion",
        "Alert",
        "Avatar",
        "Checkbox",
        "Pagination",
        "RadioGroup",
        "Select",
        "Spinner",
        "Switch",
        "Table",
        "Tabs",
        "Textarea",
        "Toast",
      )
    assertEquals(expectedNames, UI_KIT_SHARED_COMPONENTS.map { it.name })

    val cm = createDefaultTailwindClassMap()
    val webKit =
      createUiKit(
        hosts =
          UiKitHostContract(
            platform = "web",
            boxTag = "div",
            textTag = "span",
            pressableTag = "button",
            fieldTag = "input",
            hideCollapsedPanels = false,
            animateToastExit = false,
          ),
        classMap = cm,
      )
    val nativeKit =
      createUiKit(
        hosts =
          UiKitHostContract(
            platform = "react-native",
            boxTag = "View",
            textTag = "Text",
            pressableTag = "Pressable",
            fieldTag = "TextInput",
            hideCollapsedPanels = true,
            animateToastExit = true,
          ),
        classMap = cm,
      )

    // Accordion collapsed panel visibility differs per host contract.
    val webCollapsed = webKit.accordion.render(mapOf("expanded" to false, "content" to "Details"))
    assertEquals("div", webCollapsed.tag)
    assertEquals("false", webCollapsed.attributes["aria-expanded"])
    assertEquals(1, webCollapsed.children.size)
    assertEquals("true", webCollapsed.children.first().attributes["hidden"])

    val nativeCollapsed = nativeKit.accordion.render(mapOf("expanded" to false, "content" to "Details"))
    assertEquals("View", nativeCollapsed.tag)
    assertTrue(nativeCollapsed.children.isEmpty())
    val nativeExpanded = nativeKit.accordion.render(mapOf("expanded" to true, "content" to "Details"))
    assertEquals(1, nativeExpanded.children.size)

    // Alert, Toast, Switch, Checkbox, Spinner, Pagination, and remaining primitives.
    val alertAssertive = webKit.alert.render(mapOf("title" to "Error", "assertive" to true))
    assertEquals("alert", alertAssertive.attributes["role"])
    val toastNode = nativeKit.toast.render(mapOf("title" to "Saved", "assertive" to false))
    assertEquals("status", toastNode.attributes["role"])
    assertEquals("true", toastNode.attributes["data-animate-exit"])

    val switchNode = nativeKit.switch.render(mapOf("checked" to true, "label" to "Notifications"))
    assertEquals("Pressable", switchNode.tag)
    assertEquals("switch", switchNode.attributes["role"])
    assertEquals("true", switchNode.attributes["aria-checked"])

    val checkboxNode = webKit.checkbox.render(mapOf("checked" to false))
    assertEquals("input", checkboxNode.tag)
    assertEquals("checkbox", checkboxNode.attributes["role"])

    val spinnerNode = webKit.spinner.render(emptyMap())
    assertEquals("status", spinnerNode.attributes["role"])
    assertTrue(spinnerNode.attributes["data-svg"].orEmpty().contains("<svg"))

    val paginationNode = webKit.pagination.render(emptyMap())
    assertEquals("Pagination", paginationNode.attributes["aria-label"])
    assertTrue(paginationNode.attributes["data-prev-icon"].orEmpty().contains("chevron-left"))
    assertTrue(paginationNode.attributes["data-next-icon"].orEmpty().contains("chevron-right"))

    // Verify all 13 typed accessors render cleanly.
    val allNodes =
      listOf(
        webKit.accordion.render(emptyMap()),
        webKit.alert.render(emptyMap()),
        webKit.avatar.render(mapOf("label" to "AL")),
        webKit.checkbox.render(emptyMap()),
        webKit.pagination.render(emptyMap()),
        webKit.radioGroup.render(emptyMap()),
        webKit.select.render(emptyMap()),
        webKit.spinner.render(emptyMap()),
        webKit.switch.render(emptyMap()),
        webKit.table.render(emptyMap()),
        webKit.tabs.render(emptyMap()),
        webKit.textarea.render(emptyMap()),
        webKit.toast.render(emptyMap()),
      )
    assertEquals(13, allNodes.size)
    assertTrue(allNodes.all { it.className.isNotBlank() && it.attributes["data-platform"] == "web" })
  }

  // --------------------------------------------------------------------------
  // 5. @molecule/app-bonds-default
  // --------------------------------------------------------------------------

  @Test
  fun bondsDefaultNineUniversalBondsOrderThemePersistenceAndOptionalModules() =
    runTest {
      assertEquals(
        listOf("state", "fonts", "routing", "storage", "styling", "theme", "ui-class-map", "icons", "clipboard"),
        DEFAULT_BOND_ORDER,
      )
      assertEquals(10, OPTIONAL_BOND_MODULES.size)
      assertTrue(
        OPTIONAL_BOND_MODULES.containsAll(
          listOf(
            "charts-chartjs",
            "client-search-minisearch",
            "code-editor-monaco",
            "command-palette-cmdk",
            "drag-drop-dndkit",
            "keyboard-shortcuts-hotkeys",
            "maps-leaflet",
            "realtime-socketio",
            "video-hls",
            "virtual-scroll-tanstack",
          ),
        ),
      )

      val storage = MemoryStorage()
      val registry = Registry()
      val report = setupAllDefaultBonds(registry, frameworkTarget = FrameworkTarget.React, storage = storage)

      assertEquals(DEFAULT_BOND_ORDER, report.wiredBonds)
      assertEquals("@molecule/app-routing-react-router", report.routingBondPackage)
      assertEquals("@molecule/app-bonds-default-react", report.bondsPackage)

      // All 9 universal bonds are live and usable on registry.
      assertTrue(registry.isBonded(Services.state))
      assertTrue(registry.isBonded(fontsKey))
      assertTrue(registry.isBonded(navigationKey))
      assertTrue(registry.isBonded(Services.storage))
      assertTrue(registry.isBonded(stylingKey))
      assertTrue(registry.hasThemeProvider())
      assertTrue(registry.isBonded(Services.theme))
      assertTrue(registry.hasClassMap())
      assertTrue(registry.hasIconSet())
      assertTrue(registry.isBonded(Device.clipboard))

      // ClassMap covers all 43 UI kit components; IconSet includes core icons; Clipboard works.
      val cm = registry.getClassMap()
      for (component in UI_KIT_43_COMPONENTS) {
        val key = component.replaceFirstChar { it.lowercase() }
        assertTrue(cm.get(key).isNotBlank(), "Default classMap missing entry for $key")
      }
      assertEquals(19, registry.getIconSet().entries.size)
      assertNotNull(registry.getIcon("check"))
      val clipboard = registry.getProvider(Device.clipboard)
      clipboard.write("molecule")
      assertEquals("molecule", clipboard.read())

      // Theme persistence: toggleMode writes "dark" to storage, and fresh setupDefaultTheme restores it.
      val themeProvider = registry.getThemeProvider()!!
      assertEquals(ThemeMode.Light, themeProvider.getTheme().mode)
      themeProvider.toggleMode()
      assertEquals(ThemeMode.Dark, themeProvider.getTheme().mode)
      assertEquals("dark", storage.get("molecule-theme"))

      val secondRegistry = Registry()
      setupDefaultStorage(secondRegistry, storage)
      val restoredTheme = setupDefaultTheme(secondRegistry)
      assertEquals(ThemeMode.Dark, restoredTheme.getTheme().mode)
    }

  @Test
  fun bondsDefaultAuthHttpBearerSyncGateAndCookieMirroring() =
    runTest {
      // 1. Bearer HTTP client with custom authScheme & stripApiPrefix.
      val recordedRequests = mutableListOf<HttpRequestConfig>()
      var dynamicToken: String? = "bearer-v1"
      val bearerHandle =
        createDefaultHttpClientWithAuthBearer(
          options =
            AuthBearerHttpOptions(
              baseURL = "https://api.example.com",
              withCredentials = true,
              stripApiPrefix = true,
              getToken = { dynamicToken },
              authScheme = "Token",
            ),
          executor = { req ->
            recordedRequests += req
            RawHttpResponse(status = 200, headers = mapOf("Content-Type" to "application/json"), bodyText = """{"ok":true}""")
          },
        )
      bearerHandle.httpClient.get("/api/widgets")
      assertEquals("https://api.example.com/widgets", recordedRequests.last().url)
      assertEquals("Token bearer-v1", recordedRequests.last().headers["Authorization"])
      assertTrue(recordedRequests.last().withCredentials)

      dynamicToken = "bearer-v2"
      bearerHandle.httpClient.get("/api/widgets")
      assertEquals("Token bearer-v2", recordedRequests.last().headers["Authorization"])

      // 2. Auth + HTTP sync: gate holds /items until /auth/me finishes, works when setupAuth runs BEFORE setupHttp.
      val authGate = AuthGateController()
      val restoreRelease = CompletableDeferred<Unit>()
      val callSequence = mutableListOf<String>()
      var itemsAuthHeader: String? = null
      val storage = BrowserStorageAdapter()
      storage.setItem("mol_auth_access_token", "tok-initial")

      val syncExecutor =
        RawHttpExecutor { req ->
          val path = req.url.removePrefix("https://api.example.com")
          callSequence += "${req.method} $path"
          when {
            path == "/auth/me" -> {
              restoreRelease.await()
              RawHttpResponse(
                status = 200,
                headers = mapOf("Content-Type" to "application/json"),
                bodyText = """{"user":{"id":"u1","email":"ada@example.com"}}""",
              )
            }
            path == "/auth/login" ->
              RawHttpResponse(
                status = 200,
                headers = mapOf("Content-Type" to "application/json"),
                bodyText = """{"user":{"id":"u2","email":"grace@example.com"},"accessToken":"tok-login"}""",
              )
            path == "/items" -> {
              itemsAuthHeader = req.headers["Authorization"]
              RawHttpResponse(
                status = 200,
                headers = mapOf("Content-Type" to "application/json"),
                bodyText = """{"items":[]}""",
              )
            }
            else -> RawHttpResponse(status = 200, bodyText = "{}")
          }
        }

      val authHttp = createFetchClient(HttpClientConfig(baseURL = "https://api.example.com"), syncExecutor, authGate)
      val authHandle = createDefaultAuthClientWithHttpSync(testAuthConfig(storage = storage), authHttp, authGate)
      val httpHandle = createDefaultHttpClient("https://api.example.com", syncExecutor, authGate)

      val registry = Registry()
      // Setup auth BEFORE HTTP to verify httpAuthTokenSourceKey transfers live resolver.
      authHandle.setupAuthDefault(registry)
      httpHandle.setupHttpDefault(registry)
      // Re-calling setupAuthDefault replaces prior listener cleanly.
      authHandle.setupAuthDefault(registry)

      var itemsFinished = false
      val job =
        launch {
          httpHandle.httpClient.get("/items")
          itemsFinished = true
        }
      runCurrent()
      assertEquals(listOf("GET /auth/me"), callSequence)
      assertFalse(itemsFinished)

      restoreRelease.complete(Unit)
      job.join()
      assertTrue(itemsFinished)
      assertEquals(listOf("GET /auth/me", "GET /items"), callSequence)
      assertEquals("Bearer tok-initial", itemsAuthHeader)

      // Login updates token; logout clears token; cookie-only user mirrors null.
      authHandle.authClient.login(buildJsonObject { put("email", "grace@example.com") })
      assertEquals("tok-login", httpHandle.httpClient.getAuthToken())

      authHandle.authClient.logout()
      assertNull(httpHandle.httpClient.getAuthToken())

      authHandle.authClient.setUser(InfraTestUser("u3", "cookie@example.com"))
      assertNull(httpHandle.httpClient.getAuthToken())

      // 3. Combined createDefaultAuthClientWithFetchClient wires both HTTP and auth in one call.
      val combinedRegistry = Registry()
      val combined =
        createDefaultAuthClientWithFetchClient(
          authConfig = testAuthConfig(),
          baseURL = "https://api.example.com",
          executor = { req ->
            val path = req.url.removePrefix("https://api.example.com")
            when (path) {
              "/auth/login" ->
                RawHttpResponse(
                  status = 200,
                  headers = mapOf("Content-Type" to "application/json"),
                  bodyText = """{"user":{"id":"u9","email":"linus@example.com"},"accessToken":"tok-combined"}""",
                )
              "/auth/me" ->
                RawHttpResponse(
                  status = 200,
                  headers = mapOf("Content-Type" to "application/json"),
                  bodyText = """{"user":{"id":"u9","email":"linus@example.com"}}""",
                )
              else ->
                RawHttpResponse(
                  status = 200,
                  headers = mapOf("Content-Type" to "application/json"),
                  bodyText = buildJsonObject { put("auth", req.headers["Authorization"].orEmpty()) }.toString(),
                )
            }
          },
        )
      combined.setupAuthDefault(combinedRegistry)
      assertTrue(combinedRegistry.hasHttpClient())
      assertTrue(combinedRegistry.hasAuthClient())
      combined.authClient.login(buildJsonObject { put("email", "linus@example.com") })
      val ping = combinedRegistry.getHttpClient().get("/ping")
      val echoedAuth = (ping.data as JsonObject)["auth"]?.jsonPrimitive?.contentOrNull
      assertEquals("Bearer tok-combined", echoedAuth)
    }

  // --------------------------------------------------------------------------
  // 6. @molecule/app-bonds-default-{angular,react,solid,svelte,vue}
  // --------------------------------------------------------------------------

  @Test
  fun bondsDefaultFrameworkVariantsRoutingAndBootstrapLifecycle() =
    runTest {
      val expectedVariants =
        mapOf(
          FrameworkTarget.Angular to ("@molecule/app-routing-angular-router" to "@molecule/app-bonds-default-angular"),
          FrameworkTarget.React to ("@molecule/app-routing-react-router" to "@molecule/app-bonds-default-react"),
          FrameworkTarget.Solid to ("@molecule/app-routing-solid-router" to "@molecule/app-bonds-default-solid"),
          FrameworkTarget.Svelte to ("@molecule/app-routing-sveltekit" to "@molecule/app-bonds-default-svelte"),
          FrameworkTarget.Vue to ("@molecule/app-routing-vue-router" to "@molecule/app-bonds-default-vue"),
          FrameworkTarget.ReactNative to ("@molecule/app-routing-react-navigation" to "@molecule/app-bonds-default"),
          FrameworkTarget.Compose to ("@molecule/app-routing-compose" to "@molecule/app-bonds-default"),
        )
      for ((target, expected) in expectedVariants) {
        val (expectedRouting, expectedBonds) = expected
        assertEquals(expectedRouting, defaultRoutingBondPackageFor(target))
        assertEquals(expectedBonds, defaultBondsPackageFor(target))
        val report = setupAllDefaultBonds(Registry(), frameworkTarget = target)
        assertEquals(DEFAULT_BOND_ORDER, report.wiredBonds)
        assertEquals(expectedRouting, report.routingBondPackage)
        assertEquals(expectedBonds, report.bondsPackage)
      }

      // Svelte hash-mode routing produces hash-prefixed hrefs.
      val svelteRouter = setupDefaultRouting(Registry(), FrameworkTarget.Svelte, entries = listOf("#/home"))
      assertEquals("#/settings", svelteRouter.createHref("/settings"))

      // 1. Happy-path bootstrapApp executes in canonical order.
      val trace = mutableListOf<String>()
      val okResult =
        bootstrapApp(
          BootstrapAppOptions(
            frameworkTarget = FrameworkTarget.Vue,
            setupProviders = { reg ->
              setupAllDefaultBonds(reg, FrameworkTarget.Vue)
              trace += "providers"
            },
            initializeAuth = { trace += "auth" },
            mount = { trace += "mount" },
            registerPWA = { trace += "pwa" },
          ),
        )
      assertEquals(FrameworkTarget.Vue, okResult.frameworkTarget)
      assertTrue(okResult.mounted)
      assertTrue(okResult.authInitialized)
      assertNull(okResult.authWarning)
      assertTrue(okResult.pwaRegistered)
      assertEquals(listOf("setupProviders", "initializeAuth:ok", "mount", "registerPWA"), okResult.steps)
      assertEquals(listOf("providers", "auth", "mount", "pwa"), trace)

      // 2. Pre-mount setupProviders failure rethrows and NEVER calls initializeAuth, mount, or registerPWA.
      var authCalledOnFail = false
      var mountCalledOnFail = false
      var pwaCalledOnFail = false
      val failure =
        assertFailsWith<IllegalStateException> {
          bootstrapApp(
            BootstrapAppOptions(
              frameworkTarget = FrameworkTarget.Angular,
              setupProviders = { throw IllegalStateException("broken provider graph") },
              initializeAuth = { authCalledOnFail = true },
              mount = { mountCalledOnFail = true },
              registerPWA = { pwaCalledOnFail = true },
            ),
          )
        }
      assertEquals("broken provider graph", failure.message)
      assertFalse(authCalledOnFail)
      assertFalse(mountCalledOnFail)
      assertFalse(pwaCalledOnFail)

      // 3. Best-effort initializeAuth failure logs warning and STILL mounts + registers PWA.
      val warnings = mutableListOf<Throwable>()
      var mountedAfterAuthFailure = false
      var pwaAfterAuthFailure = false
      val warnResult =
        bootstrapApp(
          BootstrapAppOptions(
            frameworkTarget = FrameworkTarget.Solid,
            setupProviders = { reg -> setupAllDefaultBonds(reg, FrameworkTarget.Solid) },
            initializeAuth = { throw RuntimeException("auth service offline") },
            mount = { mountedAfterAuthFailure = true },
            registerPWA = { pwaAfterAuthFailure = true },
            onAuthWarning = { warnings += it },
          ),
        )
      assertTrue(warnResult.mounted)
      assertTrue(mountedAfterAuthFailure)
      assertTrue(pwaAfterAuthFailure)
      assertFalse(warnResult.authInitialized)
      assertEquals("auth service offline", warnResult.authWarning?.message)
      assertEquals(1, warnings.size)
      assertEquals(listOf("setupProviders", "initializeAuth:warn", "mount", "registerPWA"), warnResult.steps)

      // 4. Convenience overload directly wired to ConfigurableAuthClient initializes auth before mount.
      val reg = Registry()
      val http =
        createFetchClient(
          config = HttpClientConfig("https://api.example.com"),
          executor = { RawHttpResponse(200, bodyText = "{}") },
          authGate = AuthGateController(),
        )
      val authHandle = createDefaultAuthClient(testAuthConfig(), http)
      var mountedStatus: AuthStatus? = null
      val overloadResult =
        bootstrapApp(
          registry = reg,
          authClient = authHandle.authClient,
          setupProviders = { r ->
            setupAllDefaultBonds(r, FrameworkTarget.Svelte)
            authHandle.setupAuthDefault(r)
          },
          mount = { mountedStatus = authHandle.authClient.getState().status },
          frameworkTarget = FrameworkTarget.Svelte,
        )
      assertTrue(overloadResult.mounted)
      assertTrue(overloadResult.authInitialized)
      assertEquals(AuthStatus.Unauthenticated, mountedStatus)
    }
}
