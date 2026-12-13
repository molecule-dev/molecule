@file:OptIn(kotlin.time.ExperimentalTime::class, kotlinx.coroutines.ExperimentalCoroutinesApi::class)

package dev.molecule

import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.datetime.LocalDate
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.hours
import kotlin.time.Instant

class CoreGroupC4ParityTest {
  @Test
  fun calendarInstanceResizeEventAndDisposedGuardsWork() {
    val start = Instant.parse("2026-05-01T09:00:00Z")
    val end = Instant.parse("2026-05-01T10:00:00Z")
    val resized = mutableListOf<CalendarChange>()
    val clickedDates = mutableListOf<LocalDate>()
    val clickedEvents = mutableListOf<ScheduledEvent>()
    val reg = Registry()
    reg.setCalendarProvider(composeCalendar)
    assertTrue(reg.hasCalendarProvider())

    val agenda =
      reg.createCalendar(
        CalendarOptions(
          date = LocalDate(2026, 5, 1),
          events = listOf(ScheduledEvent("e1", "Standup", start, end, color = "#2563eb")),
          editable = true,
          onDate = { clickedDates += it },
          onEvent = { clickedEvents += it },
          onResize = { resized += it },
        ),
      )
    agenda.resizeEvent("e1", start - 1.hours, end + 1.hours)
    assertEquals(1, resized.size)
    assertEquals(start - 1.hours, agenda.events.single().start)
    assertEquals(end + 1.hours, agenda.events.single().end)
    agenda.choose(LocalDate(2026, 5, 2))
    assertEquals(listOf(LocalDate(2026, 5, 2)), clickedDates)
    agenda.open("e1")
    assertEquals("e1", clickedEvents.single().id)
    agenda.destroy()
    assertFailsWith<IllegalStateException> { agenda.edit("e1", 1.hours) }
  }

  @Test
  fun codeEditorProviderSilentUpdatePinTabReadOnlyAndDiffWork() {
    val reg = Registry()
    assertFalse(reg.hasCodeEditorProvider())
    assertFailsWith<IllegalStateException> { reg.requireCodeEditorProvider() }

    val editor = CodeEditor()
    reg.setCodeEditorProvider(editor)
    assertTrue(reg.hasCodeEditorProvider())

    val changes = mutableListOf<EditorChange>()
    editor.onChange { changes += it }
    editor.openFile(EditorFile("src/a.kt", "hello\nworld", isPreview = true))
    assertTrue(editor.tabs.single().isPreview)
    editor.setCursorPosition(EditorPosition(2, 3))

    // setContentSilent preserves isDirty=false, does not fire onChange, preserves clamped cursor
    editor.setContentSilent("src/a.kt", "hello\nworld!")
    assertFalse(editor.tabs.single().isDirty)
    assertTrue(editor.tabs.single().isPreview)
    assertEquals(0, changes.size)
    assertEquals(EditorPosition(2, 3), editor.getCursorPosition())

    // pinTab & openFile(isPreview=false) promote preview
    editor.pinTab("src/a.kt")
    assertFalse(editor.tabs.single().isPreview)

    // readOnly blocks non-silent edits
    editor.updateConfig(EditorConfig(readOnly = true, tabSize = 4))
    assertEquals(4, editor.getConfig().tabSize)
    editor.setContent("src/a.kt", "blocked")
    assertEquals("hello\nworld!", editor.getContent())

    // Diff & diagnostics
    editor.openDiff(DiffFile("src/diff.kt", "old", "new"))
    assertTrue(editor.tabs.any { it.path == "src/diff.kt" && it.isDiff })
    editor.setDiagnostics("src/a.kt", listOf(EditorDiagnostic("src/a.kt", 1, 1, "err")))
    assertEquals(
      1,
      editor
        .tabs
        .first { it.path == "src/a.kt" }
        .diagnostics.errors,
    )
    editor.closeDiff("src/diff.kt")
    editor.focus()
    assertTrue(editor.focused)
  }

  @Test
  fun dataTablePostDestroyGuardAndDragDropTypedAcceptAndFilePickerAppendToWork() =
    runTest {
      val reg = Registry()
      reg.setDataTableProvider(ComposeTables)
      val table =
        reg.createDataTable(
          TableOptions(
            listOf("a", "b", "c"),
            listOf(TableColumn<String>("v", "Val", { it })),
            pageSize = 1,
          ),
        )
      table.page(2)
      table.resize(2)
      assertEquals(0, table.pagination.page)
      table.destroy()
      table.clearSelection()
      table.clearFilters()
      assertEquals(0, table.total)

      // DragDrop typed accept + cancel + facade
      val dnd = DragContext()
      reg.setDragDropProvider(dnd)
      val card = dnd.createTypedDraggable("card-1", type = "task", data = "payload")
      val column = dnd.createDroppable("col-1", accept = setOf("task")) { _, _ -> }
      val wrongCol = dnd.createDroppable("col-2", accept = setOf("epic")) { _, _ -> }
      assertTrue(card.begin())
      dnd.move("col-2")
      assertFalse(wrongCol.over)
      dnd.move("col-1")
      assertTrue(column.over)
      column.disable(true)
      assertFalse(column.over)
      dnd.finish(DragReason.Cancel)
      dnd.close()

      // PickedFile.appendTo + FilePicker facade
      val picked = PickedFile("doc.txt", 4L, "text/plain") { "test".encodeToByteArray() }
      val form = mutableListOf<MultipartFormField>()
      val part = picked.appendTo(form, "attachment")
      assertEquals("attachment", part.fieldName)
      assertEquals("doc.txt", part.fileName)
      assertEquals(4, part.bytes.size)
      assertFalse(reg.hasFilePickerProvider())
      reg.setFilePickerProvider { listOf(picked) }
      assertTrue(reg.hasFilePickerProvider())
    }

  @Test
  fun uploadQueueDestroyDoesNotEmitRemovedAndFormControllerContractsHold() =
    runTest {
      val removedEvents = mutableListOf<UploadItem>()
      val queue =
        UploadQueue(
          this,
          UploadOptions(
            destination = UploadDestination("https://up.test"),
            autoUpload = false,
            events = UploadEvents(removed = { removedEvents += it }),
          ),
          UploadTransport { _, _, _, _ -> "{}" },
        )
      queue.add(listOf(PickedFile("a.txt", 2L, "text/plain") { "hi".encodeToByteArray() }))
      queue.destroy()
      assertTrue(removedEvents.isEmpty())

      // FormController: clearErrors clears submitError, update preserves submission state unless id changes, validate toggles validating
      val form = FormController(this, FormOptions(JsonObject(mapOf("id" to JsonPrimitive("1"), "name" to JsonPrimitive("Ada")))))
      form.register(FormField("name", rules = FieldRules(required = true)))
      assertFailsWith<IllegalStateException> { form.submit(action = { error("net fail") }) }
      assertEquals(
        "net fail",
        form.state.value.submitError
          ?.message,
      )
      assertEquals(1, form.state.value.submitCount)
      form.clearErrors()
      assertNull(form.state.value.submitError)

      // Same record id update preserves submitCount
      form.update(JsonObject(mapOf("id" to JsonPrimitive("1"), "name" to JsonPrimitive("Ada L"))))
      assertEquals(1, form.state.value.submitCount)

      // Different record id resets submission state
      form.update(JsonObject(mapOf("id" to JsonPrimitive("2"), "name" to JsonPrimitive("Grace"))))
      assertEquals(0, form.state.value.submitCount)

      // setValue with shouldTouch
      form.setValue("name", JsonPrimitive(""), shouldTouch = true)
      assertTrue(form.getFieldState("name").touched)

      // submit onError callback
      var errMap: Map<String, String> = emptyMap()
      assertFalse(form.submit(action = {}, onError = { errMap = it }))
      assertTrue("name" in errMap)
      form.clearError("name")
      assertNull(form.error("name"))

      // reset(partial) merges over baseline
      form.reset(JsonObject(mapOf("name" to JsonPrimitive("Grace H"))))
      assertEquals(JsonPrimitive("2"), form.value("id"))
      assertEquals(JsonPrimitive("Grace H"), form.value("name"))
      runCurrent()
    }

  @Test
  fun markdownConstructsTourDefaultsAndVirtualScrollHorizontalRtlWork() =
    runTest {
      assertTrue("table" in MARKDOWN_ELEMENTS)
      val md =
        """
        1. First
        2. Second

        - [x] Done
        - [ ] Todo

        ---

        ![Logo](https://cdn.test/logo.png)
        ![Bad](javascript:alert(1))

        | ColA | ColB |
        | --- | --- |
        | 1 | 2 |

        ```kt
        val x = 1
        ```
        """.trimIndent()
      val rendered = ComposeMarkdown.render(md, MarkdownOptions(linkTarget = "_self"))
      assertTrue("<ol>" in rendered.html)
      assertTrue("<hr/>" in rendered.html)
      assertTrue("<img src=\"https://cdn.test/logo.png\" alt=\"Logo\"/>" in rendered.html)
      assertFalse("javascript:" in rendered.html)
      assertTrue("<table>" in rendered.html && "<th>ColA</th>" in rendered.html && "<td>2</td>" in rendered.html)
      assertTrue("type=\"checkbox\" checked" in rendered.html)
      assertTrue("language-kt" in rendered.html)

      val rawHtml = ComposeMarkdown.render("<div class=\"box\">hi</div> [x](javascript:alert(1))", MarkdownOptions(sanitize = false))
      assertTrue("<div class=\"box\">hi</div>" in rawHtml.html)
      assertFalse("javascript:" in rawHtml.html)

      val reg = Registry()
      assertFalse(reg.hasMarkdownProvider())
      assertFailsWith<IllegalStateException> { reg.requireMarkdownProvider() }
      reg.setMarkdownProvider(ComposeMarkdown)
      assertTrue(reg.hasMarkdownProvider())

      // Tour hasOverlay/hasButtons & facade
      assertFalse(reg.hasTourProvider())
      assertFailsWith<IllegalStateException> { reg.requireTourProvider() }
      reg.setTourProvider(ComposeTours)
      val tour =
        reg.requireTourProvider().createTour(
          TourOptions(
            steps = listOf(TourStep("t1", "Title", "Body")),
            overlay = true,
            overlayOverride = false,
            showButtonsOverride = false,
          ),
        )
      assertFalse(tour.hasOverlay())
      assertFalse(tour.hasButtons())
      val emptyTour = ComposeTours.createTour(TourOptions(steps = emptyList()))
      emptyTour.start()
      assertFalse(emptyTour.active)

      // VirtualScroll horizontal + RTL + partial updateOptions + scrollToOffset align
      val v =
        composeVirtualScroll.createVirtualizer(
          viewport = 100,
          configuration = VirtualScrollOptions(count = 20, estimateSize = { 30 }, axis = ScrollAxis.Horizontal, isRtl = true),
        )
      v.scrollToOffset(200, align = ScrollAlignment.Center)
      assertEquals(150, v.offset)
      v.measureElement(0, 45)
      v.updateOptions(count = 10)
      assertEquals(10, v.configuration.count)
      v.setViewport(0)
      assertTrue(v.getVirtualItems().isEmpty())
    }
}
