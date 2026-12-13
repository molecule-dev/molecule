package dev.molecule

import kotlinx.datetime.LocalDate
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue

class PickersTest {
  private fun <T : Any> registered(
    key: Key<T>,
    provider: T,
  ): T {
    val registry = Registry()
    assertNull(registry.get(key))
    assertFailsWith<IllegalStateException> { registry.getProvider(key) }
    registry.setProvider(key, provider)
    assertTrue(registry.isBonded(key))
    val active = registry.getProvider(key)
    assertSame(provider, active)
    registry.setProvider(key, null)
    assertFalse(registry.isBonded(key))
    return active
  }

  @Test
  fun timelineOrderingAndIsolation() {
    val provider = registered(timelineKey, DefaultTimeline())
    assertEquals("default", provider.name)
    val first = TimelineItem("one", 1, "Opening")
    val last = TimelineItem("three", 3, "Closing")
    val middle = TimelineItem("two", 2, "Intermission")
    val items = mutableListOf(last, first)
    val timeline = provider.createTimeline(TimelineOptions(items))
    assertEquals(listOf(first, last), timeline.items)
    assertEquals(last, items.first())
    items.clear()
    timeline.addItem(middle)
    assertEquals(listOf(first, middle, last), timeline.items)
    assertFalse(timeline.removeItem("missing"))
    assertTrue(timeline.removeItem("two"))
    assertEquals(listOf(first, last), timeline.items)
    timeline.items = listOf(last, middle, first)
    assertEquals(listOf(first, middle, last), timeline.items)
    val unsorted = DefaultTimeline(false).createTimeline(TimelineOptions(listOf(last, middle)))
    unsorted.addItem(first)
    assertEquals(listOf(last, middle, first), unsorted.items)
    unsorted.items = listOf(last, first)
    assertEquals(listOf(last, first), unsorted.items)
    timeline.destroy()
    assertTrue(timeline.items.isEmpty())
  }

  @Test
  fun colorValueAndFormatAreIndependent() {
    val provider = registered(colorPickerKey, DefaultColorPicker())
    assertEquals("default", provider.name)
    val changes = mutableListOf<String>()
    val picker = provider.createPicker(ColorPickerOptions(onChange = { changes.add(it) }))
    assertEquals("#000000", picker.value)
    assertEquals(ColorFormat.Hex, picker.format)
    picker.format = ColorFormat.Hsl
    assertEquals(ColorFormat.Hsl, picker.format)
    assertTrue(changes.isEmpty())
    picker.value = "hsl(180 20% 30%)"
    assertEquals(listOf("hsl(180 20% 30%)"), changes)
    assertEquals(changes.single(), picker.value)
    val configured = DefaultColorPicker(ColorFormat.Rgb)
    assertEquals(ColorFormat.Rgb, configured.createPicker(ColorPickerOptions()).format)
    val override = configured.createPicker(ColorPickerOptions("#abcdef", ColorFormat.Hex))
    assertEquals(ColorFormat.Hex, override.format)
    assertEquals("#abcdef", override.value)
    picker.destroy()
    picker.value = "red"
    assertEquals(1, changes.size)
  }

  @Test
  fun dateRangeBoundsModeAndLifecycle() {
    val provider = registered(dateRangeKey, DefaultDateRangePicker())
    assertEquals("default", provider.name)

    fun day(number: Int) = LocalDate(2024, 2, number)
    val changes = mutableListOf<DateRange>()
    val options = DateRangeOptions(day(1), day(29), day(4), day(28), onChange = { changes.add(it) })
    val picker = provider.createPicker(options)
    assertEquals(DateRange(day(4), day(28)), picker.value)
    assertTrue(changes.isEmpty())
    picker.open()
    assertTrue(picker.isOpen)
    picker.setValue(DateRange(day(8), day(29)))
    assertEquals(DateRange(day(8), day(28)), changes.single())
    assertEquals(changes.single(), picker.value)
    picker.close()
    assertFalse(picker.isOpen)
    picker.clear()
    assertNull(picker.value)
    assertEquals(1, changes.size)
    val partial = options.copy(endDate = null)
    assertNull(provider.createPicker(partial).value)
    val single = DefaultDateRangePicker(true)
    val one = single.createPicker(partial)
    assertEquals(DateRange(day(4), day(4)), one.value)
    one.setValue(DateRange(day(29), day(2)))
    assertEquals(DateRange(day(28), day(28)), one.value)
    assertEquals(one.value, changes.last())
    one.destroy()
    assertNull(one.value)
    assertNull(single.createPicker(partial.copy(singleDate = false)).value)
    assertEquals(DateRange(day(4), day(4)), provider.createPicker(options.copy(singleDate = true)).value)
  }

  @Test
  fun galleryBoundsAndCloseEvents() {
    val provider = registered(galleryKey, ComposeGallery)
    val items = listOf(GalleryItem("1", 80, 60), GalleryItem("2", 80, 60))
    var closes = 0
    val options = GalleryOptions(items, startIndex = 1, onClose = { closes++ })
    val gallery = provider.createGallery(options)
    assertEquals(1, gallery.currentIndex)
    gallery.open()
    assertTrue(gallery.isOpen)
    gallery.next()
    assertEquals(1, gallery.currentIndex)
    gallery.previous()
    gallery.previous()
    assertEquals(0, gallery.currentIndex)
    gallery.goTo(1)
    gallery.goTo(99)
    assertEquals(1, gallery.currentIndex)
    gallery.close()
    gallery.close()
    assertFalse(gallery.isOpen)
    assertEquals(1, closes)
    gallery.open(0)
    assertEquals(0, gallery.currentIndex)
    gallery.next()
    assertEquals(1, gallery.currentIndex)
    val empty = provider.createGallery(GalleryOptions(emptyList()))
    empty.open()
    assertFalse(empty.isOpen)
  }
}
