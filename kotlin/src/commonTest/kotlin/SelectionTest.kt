package dev.molecule

import kotlinx.datetime.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SelectionTest {
  @Test
  fun optionalProfilesChangeDefaultBehavior() {
    val events = listOf(TimelineItem("two", 2, "Second"), TimelineItem("one", 1, "First"))
    val options = TimelineOptions(events)
    assertEquals(events.reversed(), timelineFactory("@molecule/app-timeline-default").createTimeline(options).items)
    assertEquals(events, timelineFactory("@molecule/app-timeline-insertion-order").createTimeline(options).items)
    val color = ColorPickerOptions()
    assertEquals(ColorFormat.Hex, colorPickerFactory("@molecule/app-color-picker-default").createPicker(color).format)
    assertEquals(ColorFormat.Rgb, colorPickerFactory("@molecule/app-color-picker-rgb").createPicker(color).format)
    val day = LocalDate(2025, 2, 1)
    val date = DateRangeOptions(startDate = day)
    assertNull(dateRangeFactory("@molecule/app-date-range-picker-default").createPicker(date).value)
    assertEquals(DateRange(day, day), dateRangeFactory("@molecule/app-date-range-picker-single").createPicker(date).value)
    val tree = TreeOptions(listOf(TreeNode<Int>("root", "Root")))
    assertFalse(
      treeViewFactory("@molecule/app-tree-view-default")
        .createTree(tree)
        .data
        .single()
        .expanded,
    )
    assertTrue(
      treeViewFactory("@molecule/app-tree-view-expanded")
        .createTree(tree)
        .data
        .single()
        .expanded,
    )
  }
}
