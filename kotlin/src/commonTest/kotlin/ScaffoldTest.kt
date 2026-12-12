package dev.molecule
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNotSame
import kotlin.test.assertSame

class ScaffoldTest {
  private suspend fun CoroutineScope.requestSize(provider: NotificationProvider): Int {
    var requested = 0
    val feed =
      provider.createNotificationCenter(
        this,
        NotificationOptions(fetchNotifications = {
          requested = it.limit
          Page(emptyList(), false)
        }, fetchUnreadCount = { 0 }, markAsRead = {}, markAllAsRead = {}),
      )
    try {
      feed.refresh()
    } finally {
      feed.destroy()
    }
    return requested
  }

  private fun advance(provider: StepperProvider): Int {
    val stepper = provider.createStepper(StepperOptions(listOf(Step("Required"), Step("Finish"))))
    try {
      stepper.next()
      return stepper.activeStep
    } finally {
      stepper.destroy()
    }
  }

  @Test fun changingProvidersChangesNavigationAndRequestSize() =
    runTest {
      assertEquals(1, advance(stepperFactory("@molecule/app-stepper-default")))
      assertEquals(0, advance(stepperFactory("@molecule/app-stepper-linear")))
      assertEquals(20, requestSize(notificationFactory("@molecule/app-notification-center-default")))
      assertEquals(5, requestSize(notificationFactory("@molecule/app-notification-center-compact")))
      assertFailsWith<IllegalStateException> { stepperFactory("unknown") }
      assertFailsWith<IllegalStateException> { notificationFactory("unknown") }
      assertFailsWith<IllegalArgumentException> { bundled("bad", "expected", LocalSearch) }
    }

  @Test fun generatedSelectionsReachTheRegistry() =
    runTest {
      val backing = MemoryStorage()
      val registry = registry(backing, Transport { _, _, _, _ -> error("Unexpected HTTP call") }, true)
      with(registry) {
        assertSame(
          if (STATE_PROVIDER ==
            "@molecule/app-state-flow"
          ) {
            FlowStateProvider
          } else {
            ComposeStateProvider
          },
          getProvider(Services.state),
        )
        val stored = getProvider(Services.storage)
        stored.put("check", "saved")
        if (STORAGE_PROVIDER == "@molecule/app-storage-preferences") {
          assertSame(backing, stored)
          assertEquals("saved", backing.get("check"))
        } else {
          assertNotSame(backing, stored)
          assertEquals(null, backing.get("check"))
        }
        assertEquals(THEME_PROVIDER == "@molecule/app-theme-glass", getProvider(Services.theme))
        assertEquals(if (STEPPER_PROVIDER == "@molecule/app-stepper-linear") 0 else 1, advance(getProvider(stepperKey)))
        assertEquals(
          if (NOTIFICATION_CENTER_PROVIDER == "@molecule/app-notification-center-compact") 5 else 20,
          requestSize(getProvider(Services.notifications)),
        )
        assertSame(countryFlagIcons, getProvider(countryFlagsKey))
        assertSame(LocalSearch, getProvider(clientSearchKey))
        assertSame(ComposeGallery, getProvider(galleryKey))
        assertIs<ComposeShortcuts>(getProvider(keyboardKey))
        assertSame(composeCommandPalette, getProvider(commandPaletteKey))
        assertSame(ComposeTours, getProvider(tourKey))
        assertSame(ComposeTables, getProvider(dataTableKey))
        assertSame(DefaultKanban, getProvider(kanbanKey))
        assertSame(composeCharts, getProvider(chartKey))
        assertSame(composeVirtualScroll, getProvider(virtualScrollKey))
        val selected = getProvider(fontsKey).getFontConfig().values.single()
        assertEquals(FONTS_PROVIDER, selected.packageName)
        assertEquals(FONTS_PROVIDER == "@molecule/app-fonts-system", selected.faces.isEmpty())
      }
    }
}
