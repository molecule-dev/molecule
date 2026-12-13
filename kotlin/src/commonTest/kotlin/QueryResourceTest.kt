package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class QueryResourceTest {
  private val row = JsonObject(mapOf("id" to JsonPrimitive("a/b")))
  private val other = JsonObject(mapOf("id" to JsonPrimitive(2)))
  private val empty = JsonObject(emptyMap())

  @Test fun mutationsDeduplicateAndProjectRemovalsAcrossOnlyTheCurrentViewer() =
    runTest {
      val client = MemoryQueries.createClient(this)
      val requests = mutableListOf<String>()
      val api =
        ResourceHttp { method, path, _, _ ->
          requests.add("$method $path")
          when {
            path == "/api/notes/missing" -> throw RequestFailure(404)
            method == "GET" && path == "/api/notes" -> JsonArray(listOf(row, other, row))
            method == "GET" && path == "/page" -> JsonArray(listOf(row, other))
            else -> row
          }
        }
      val resource = jsonQueryResource("notes", "/api/notes/", client, api, patch = true)
      val first = resource.list("one")
      val second = resource.list("two")
      val page = resource.listPage("one", empty, { it.jsonArray.toList() }, "/page") { items, _ -> items.filter { it != row } }
      assertEquals(listOf(row, other), client.fetch(first))
      assertEquals(listOf(row, other), client.fetch(second))
      assertEquals(2, client.fetch(page).size)
      assertNull(resource.detail("one", ""))
      assertNull(client.fetch(requireNotNull(resource.detail("one", "missing"))))
      resource.remove("one", "a/b")
      assertTrue("DELETE /api/notes/a%2Fb" in requests)
      assertEquals(listOf(other), client.get(first.key))
      assertEquals(listOf(row, other), client.get(second.key))
      assertEquals(listOf(other), client.get(page.key))
      val detail = requireNotNull(resource.detail("one", "a/b"))
      assertNull(client.fetch(detail))
      resource.update("one", "a/b", row)
      assertTrue("PATCH /api/notes/a%2Fb" in requests)
      assertNull(client.get(detail.key))
      resource.create("one", row)
      assertEquals(row, client.get(detail.key))
      resource.toggle("one", "a/b", "/like", true)
      assertTrue("POST /api/notes/a%2Fb/like" in requests)
      assertFailsWith<IllegalArgumentException> { resource.remove("one", "") }
      client.clear()
    }

  @Test fun mutationRacingAnExistingReadRefreshesAgainAndBoundsRecentHistory() =
    runTest {
      val client = MemoryQueries.createClient(this)
      val gate = CompletableDeferred<Unit>()
      val started = CompletableDeferred<Unit>()
      val seen = mutableListOf<Int>()
      val resource =
        jsonQueryResource(
          "items",
          "/items",
          client,
          ResourceHttp { method, _, _, params ->
            if (method == "GET") {
              val page = requireNotNull(params)["p"].toString().toInt()
              seen.add(page)
              if (seen.size == 1) {
                started.complete(Unit)
                gate.await()
              }
              JsonArray(listOf(row))
            } else {
              row
            }
          },
        )
      val views = (0..4).map { resource.list("current", JsonObject(mapOf("p" to JsonPrimitive(it)))) }
      val original = async { client.fetch(views.last()) }
      started.await()
      val write = async { resource.remove("current", "a/b") }
      kotlinx.coroutines.yield()
      kotlinx.coroutines.yield()
      gate.complete(Unit)
      write.await()
      assertTrue(original.await().isEmpty())
      assertEquals(listOf(1, 2, 3, 4, 4), seen.sorted())
      client.clear()
    }
}
