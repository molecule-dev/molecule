package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class CommandPaletteTest {
  private val file = CommandItem("file", "Open file", keywords = listOf("read")) { "recent" }
  private val save = CommandItem("save", "Save file", priority = 3) { null }
  private val group = CommandGroup("files", "Files", listOf(file, save))

  @Test fun nestedPaletteResetsQueryAndMatchesKeywordsAndSubsequences() {
    val events = mutableListOf<String>()
    val registry = Registry()
    registry.bond(commandPaletteKey, composeCommandPalette)
    val recent = CommandPage("recent", "Recent", listOf(group), "Search recent")
    val palette =
      registry.getProvider(commandPaletteKey).createPalette(
        CommandOptions(listOf(group), listOf(recent), "Find", onOpen = {
          events.add("open")
        }, onClose = { events.add("close") }, onSearch = { events.add(it) }),
      )
    palette.open()
    palette.open()
    assertEquals(listOf(save, file), palette.filteredGroups().single().commands)
    palette.search("read")
    assertEquals(listOf(file), palette.filteredGroups().single().commands)
    palette.search("svfl")
    assertEquals(listOf(save), palette.filteredGroups().single().commands)
    palette.search("Open")
    palette.execute(file.id)
    assertEquals(listOf("root", "recent"), palette.pageStack)
    assertEquals("Search recent", palette.placeholder)
    assertEquals("", palette.query)
    assertTrue(palette.popPage())
    assertFalse(palette.popPage())
    palette.pushPage("missing")
    assertEquals("root", palette.currentPage)
    palette.pushPage("recent")
    palette.toggle()
    assertFalse(palette.isOpen)
    assertEquals("root", palette.currentPage)
    assertEquals(listOf("open", "read", "svfl", "Open", "close"), events)
  }

  @Test fun customFiltersHonorDisabledCommandsGroupEditsAndDestruction() {
    var clicked = 0
    val locked =
      CommandItem("locked", "Locked", disabled = true) {
        clicked++
        null
      }
    val other = CommandGroup("more", "More", listOf(locked), priority = 5)
    val palette =
      composeCommandPalette.createPalette(
        CommandOptions(listOf(group), filter = {
          query,
          item,
          ->
          if (item.id == query) 1.0 else 0.0
        }),
      )
    palette.toggle()
    palette.addGroup(other)
    palette.addGroup(other)
    assertEquals(listOf(other), palette.filteredGroups().take(1))
    palette.search("locked")
    palette.execute("locked")
    assertEquals(0, clicked)
    palette.removeGroup("more")
    assertTrue(palette.filteredGroups().isEmpty())
    palette.addCommand("files", locked.copy(disabled = false))
    palette.execute("locked")
    assertEquals(1, clicked)
    palette.removeCommand("locked")
    assertTrue(palette.filteredGroups().isEmpty())
    palette.setRootGroups(listOf(other))
    assertEquals(listOf(other), palette.filteredGroups())
    palette.destroy()
    assertTrue(palette.filteredGroups().isEmpty())
    assertFalse(palette.isOpen)
  }
}
