package dev.molecule

import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TourTest {
  @Test fun tourPreparesBeforeShowingAndOnlyCompletesOnce() =
    runBlocking {
      val events = mutableListOf<String>()
      val steps =
        listOf(
          TourStep("first", "Start", "First", action = { events.add("shown") }, beforeShow = { events.add("prepared") }),
          TourStep("last", "End", "Last"),
        )
      val tour = ComposeTours.createTour(TourOptions(steps, onComplete = { events.add("done") }, showButtons = false, overlay = false))
      tour.next()
      assertNull(tour.step)
      tour.start()
      assertTrue(tour.active)
      assertFalse(tour.options.showButtons)
      assertFalse(tour.options.overlay)
      tour.previous()
      assertEquals(0, tour.index)
      tour.next()
      tour.next()
      assertEquals("last", tour.step?.target)
      tour.previous()
      assertEquals("first", tour.step?.target)
      tour.complete()
      tour.complete()
      assertFalse(tour.active)
      assertEquals(listOf("prepared", "shown", "prepared", "shown", "done"), events)
    }

  @Test fun cancellationInvalidatesPendingStep() =
    runBlocking {
      val gate = CompletableDeferred<Unit>()
      val started = CompletableDeferred<Unit>()
      var cancelled = 0
      val step =
        TourStep("slow", "Wait", "Preparing", action = { error("cancelled step") }, beforeShow = {
          started.complete(Unit)
          gate.await()
        })
      val tour = ComposeTours.createTour(TourOptions(listOf(step), onCancel = { cancelled++ }))
      val load = launch { tour.start() }
      started.await()
      tour.cancel()
      gate.complete(Unit)
      load.join()
      assertFalse(tour.active)
      assertFalse(tour.preparing)
      assertEquals(1, cancelled)
    }

  @Test fun popupStaysOnScreenAndRespectsEachRequestedSide() {
    val anchor = IntRect(30, 40, 70, 60)

    fun offset(
      side: Placement,
      bounds: IntRect = anchor,
    ) = TourPosition(side).calculatePosition(bounds, IntSize(100, 100), LayoutDirection.Ltr, IntSize(20, 10))
    assertEquals(10, offset(Placement.Left).x)
    assertEquals(70, offset(Placement.Right).x)
    assertEquals(30, offset(Placement.Top).y)
    assertEquals(60, offset(Placement.Bottom).y)
    assertEquals(90, offset(Placement.Bottom, IntRect(0, 90, 100, 100)).y)
  }
}
