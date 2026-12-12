package dev.molecule
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AuthStateTest {
  @Test
  fun refreshPreservesOwnershipAndUnavailableIsDistinctFromRejection() =
    runTest {
      var status = 200
      val auth =
        AuthClient(
          Transport { method, path, _, token ->
            assertEquals("GET", method)
            assertEquals("users/me", path)
            assertEquals("session-value", token)
            if (status != 200) throw RequestFailure(status)
            Reply(
              buildJsonObject {
                put("id", "user-a")
                put("name", "Edited")
              },
            )
          },
          false,
        )
      assertEquals(AuthStatus.Loading, auth.state.value.status)
      val kinds = mutableListOf<AuthEventKind>()
      val watch = backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) { auth.events.collect { kinds.add(it.kind) } }
      val original = Account("user-a", "", "First")
      auth.setSession(original, "session-value")
      val owned = auth.state.value.sessionRevision
      assertTrue(auth.state.value.authenticated)
      assertEquals("Edited", auth.refresh().name)
      assertEquals(owned, auth.state.value.sessionRevision)
      status = 503
      assertFailsWith<RequestFailure> { auth.refresh() }
      assertEquals(AuthStatus.Unavailable, auth.state.value.status)
      assertEquals("Edited", auth.user.value?.name)
      assertFalse(auth.state.value.authenticated)
      assertEquals(owned, auth.state.value.sessionRevision)
      status = 403
      assertFailsWith<RequestFailure> { auth.refresh() }
      assertNull(auth.user.value)
      assertEquals(AuthStatus.Unauthenticated, auth.state.value.status)
      assertTrue(auth.state.value.sessionRevision > owned)
      kotlinx.coroutines.yield()
      assertEquals(
        listOf(AuthEventKind.Login, AuthEventKind.Refresh, AuthEventKind.Error, AuthEventKind.Logout, AuthEventKind.Error),
        kinds,
      )
      watch.cancelAndJoin()
    }

  @Test
  fun cancelledValidationLeavesThePriorSnapshotAndDestroyRejectsFurtherRequests() =
    runTest {
      val started = CompletableDeferred<Unit>()
      val auth =
        AuthClient(
          Transport { _, _, _, token ->
            assertNull(token)
            started.complete(Unit)
            kotlinx.coroutines.awaitCancellation()
          },
          true,
        )
      val profile = Account("cookie-user", "", "")
      assertFailsWith<IllegalArgumentException> { auth.setSession(profile, "do-not-replay") }
      auth.setSession(profile)
      val prior = auth.state.value
      val pending = async { auth.refresh() }
      started.await()
      assertTrue(auth.state.value.loading)
      pending.cancelAndJoin()
      assertEquals(prior, auth.state.value)
      auth.destroy()
      assertNull(auth.state.value.user)
      assertFalse(auth.state.value.loading)
      assertFailsWith<IllegalStateException> { auth.restore() }
      auth.destroy()
    }
}
