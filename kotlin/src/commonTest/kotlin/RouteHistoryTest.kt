package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RouteHistoryTest {
  @Test fun matchingLiteralSuffixesOptionalSegmentsAndSlashes() {
    assertEquals(mapOf("id" to "a/b"), matchRoute("/People/:id", "/people/a%2Fb/")?.params)
    assertEquals(emptyMap(), matchRoute("/home/:lang?", "/home")?.params)
    assertEquals("a/b", matchRoute("/docs/*", "/docs/a/b")?.params?.get("*"))
    assertNull(matchRoute("/news", "/newsletter", false))
    assertNull(matchRoute("/News", "/news", caseSensitive = true))
    assertEquals("notes", matchRoute("/export/:name.pdf", "/export/notes.pdf")?.params?.get("name"))
    assertNull(matchRoute("/export/:name.pdf", "/export/notesXpdf"))
  }

  @Test fun namedNavigationPreservesRepeatedQueryValuesStateAndHistory() =
    runTest {
      val definitions = listOf(RouteDefinition("/people", children = listOf(RouteDefinition(":id", "person"))))
      val nav = Navigation(routes = definitions, basePath = "/app/")
      val actions = mutableListOf<NavigationAction>()
      val stop = nav.subscribe { _, action -> actions.add(action) }
      val query = mapOf("tag" to listOf("ice cream", "coffee+milk"))
      assertTrue(nav.navigateTo("person", mapOf("id" to "a/b"), query, NavigateOptions(state = "initial")))
      assertEquals(query, nav.location.value.query)
      assertEquals("a/b", nav.getParams()["id"])
      assertTrue(nav.isActive("/people"))
      assertFalse(nav.isActive("/people", true))
      assertEquals("initial", nav.location.value.state)
      assertEquals("/app/people", nav.createHref("/people"))
      nav.setHash("intro", NavigateOptions(replace = true))
      nav.navigate("/next", NavigateOptions(preserveQuery = true, preserveHash = true))
      assertEquals("ice cream", nav.getQueryParam("tag"))
      assertEquals("#intro", nav.location.value.hash)
      nav.setQueryParam("tag", null)
      assertEquals("/next#intro", nav.location.value.url)
      nav.back()
      assertEquals(query, nav.location.value.query)
      nav.forward()
      assertNull(nav.getQueryParam("tag"))
      assertEquals(listOf("Push", "Replace", "Push", "Push", "Pop", "Pop"), actions.map { it.name })
      stop()
      nav.back()
      nav.navigate("/branch")
      nav.forward()
      assertEquals("/branch", nav.location.value.url)
      assertEquals(6, actions.size)
    }

  @Test fun pendingGuardCannotOverwriteLaterNavigationAndRedirectsAreBounded() =
    runTest {
      val router = Navigation(hashMode = true)
      val gate = CompletableDeferred<Unit>()
      val ready = CompletableDeferred<Unit>()
      val remove =
        router.addGuard { to, _ ->
          when (to.pathname) {
            "/forbidden" -> GuardDecision.Block
            "/private" -> GuardDecision.Redirect("/login", true)
            "/loop" -> GuardDecision.Redirect("/loop")
            "/slow" -> {
              ready.complete(Unit)
              gate.await()
              GuardDecision.Allow
            }
            else -> GuardDecision.Allow
          }
        }
      assertFalse(router.navigate("/forbidden"))
      assertFalse(router.navigate("/loop"))
      assertTrue(router.navigate("/private"))
      assertEquals("/login", router.location.value.url)
      router.back()
      assertEquals("/login", router.location.value.url)
      val slow = async { router.navigate("/slow") }
      ready.await()
      assertTrue(router.navigate("/fast"))
      gate.complete(Unit)
      assertFalse(slow.await())
      assertEquals("/fast", router.location.value.url)
      assertEquals("#/fast", router.createHref("/fast"))
      remove()
      assertTrue(router.navigate("/forbidden"))
      router.destroy()
      assertFailsWith<IllegalStateException> { router.navigate("/test") }
      Unit
    }
}
