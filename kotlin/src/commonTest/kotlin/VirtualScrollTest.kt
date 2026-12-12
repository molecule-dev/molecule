package dev.molecule
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class VirtualScrollTest {
  @Test fun laneMeasurementAndAlignmentPreserveKeysAndBoundaries() =
    runTest {
      var changes = 0
      val options =
        VirtualScrollOptions(
          6,
          { if (it == 1) 20 else 10 },
          overscan = 0,
          paddingStart = 3,
          paddingEnd = 4,
          gap = 2,
          lanes = 2,
          getItemKey = { "row-$it" },
          onChange = { changes++ },
        )
      val model = composeVirtualScroll.createVirtualizer(15, options)
      // The next row starts exactly at the exclusive viewport boundary.
      assertEquals(listOf(0, 1), model.getVirtualItems().map { it.index })
      assertEquals(1, model.scrollByPixels(1))
      assertEquals(listOf(0, 1, 2), model.getVirtualItems().map { it.index })
      assertEquals(listOf(0, 1, 0), model.getVirtualItems().map { it.lane })
      assertEquals(51, model.totalSize)
      model.scrollToIndex(3, ScrollAlignment.Center)
      assertEquals(23, model.offset)
      model.scrollToIndex(3, ScrollAlignment.Auto)
      assertEquals(23, model.offset)
      model.scrollToIndex(3, ScrollAlignment.End)
      assertEquals(20, model.offset)
      model.scrollToOffset(Int.MAX_VALUE)
      assertEquals(36, model.offset)
      model.setCount(1)
      assertEquals(2, model.offset)
      model.resizeItem(0, 30)
      assertEquals(37, model.totalSize)
      model.measure()
      assertEquals(17, model.totalSize)
      model.setOptions(options.copy(enabled = false))
      assertTrue(model.getVirtualItems().isEmpty())
      model.destroy()
      assertEquals(0, model.scrollByPixels(10))
      assertTrue(changes >= 6)
    }

  @Test fun largeListsOverscanWithoutReestimatingOnScroll() =
    runTest {
      var calls = 0
      val model =
        Virtualizer(
          100,
          VirtualScrollOptions(10000, {
            calls++
            10
          }, overscan = 2),
        )
      assertEquals(12, model.getVirtualItems().size)
      model.scrollToIndex(3000, ScrollAlignment.Start)
      assertEquals((2998..3011).toList(), model.getVirtualItems().map { it.index })
      assertEquals(10000, calls)
      model.setViewport(30)
      assertEquals(7, model.getVirtualItems().size)
      assertFailsWith<IllegalArgumentException> { Virtualizer(40, VirtualScrollOptions(2, { 1 }, getItemKey = { "duplicate" })) }
    }
}
