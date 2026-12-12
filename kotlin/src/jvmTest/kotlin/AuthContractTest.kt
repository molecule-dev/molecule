package dev.molecule

import io.ktor.client.HttpClient
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assume.assumeNotNull
import org.junit.Test
import java.util.UUID
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AuthContractTest {
  @Test
  fun liveAccountLifecycle() {
    val url = System.getenv("MOLECULE_TEST_API")
    assumeNotNull(url)
    runBlocking {
      HttpClient { followRedirects = false }.use { client ->
        val api = AuthClient(KtorTransport(client, requireNotNull(url)), false)
        val username = "kt" + UUID.randomUUID().toString().take(8)
        val email = "$username@example.test"
        val password = "Aa1!" + UUID.randomUUID()
        val next = "Bb2!" + UUID.randomUUID()
        api.signup(username, email, password)
        assertEquals(email, api.user.value?.email)
        val id = requireNotNull(api.user.value).id
        api.restore()
        assertEquals(id, api.user.value?.id)
        api.update("Kotlin contract")
        assertEquals("Kotlin contract", api.user.value?.name)
        api.changePassword(password, next)
        api.logout()
        assertNull(api.user.value)
        assertFailsWith<RequestFailure> { api.login(email, password) }
        assertTrue(api.login(email, next))
        assertEquals(id, api.user.value?.id)
        api.logout()
      }
    }
  }

  @Test
  fun cookiesNeverReplayBearerAndFailuresClearLocalSession() =
    runBlocking {
      val paths = mutableListOf<String>()
      val auth =
        AuthClient(
          Transport { _, path, _, token ->
            assertNull(token)
            paths += path
            if (path == "users/logout") throw RequestFailure(503)
            Reply(buildJsonObject { put("id", "42") }, "ignored")
          },
          true,
        )
      auth.restore()
      assertEquals("42", auth.user.value?.id)
      assertFailsWith<RequestFailure> { auth.logout() }
      assertNull(auth.user.value)
      assertEquals(listOf("users/me", "users/logout"), paths)
    }

  @Test
  fun twoFactorChallengeDoesNotGrantAccess() =
    runBlocking {
      val auth =
        AuthClient(
          Transport { _, path, data: JsonObject?, _ ->
            assertEquals("users/log-in", path)
            Reply(
              buildJsonObject {
                if (data?.containsKey("twoFactorToken") == true) put("id", "verified") else put("twoFactorRequired", true)
              },
            )
          },
          false,
        )
      assertEquals(false, auth.login("me", "pass"))
      assertNull(auth.user.value)
      assertTrue(auth.login("me", "pass", "otp"))
      assertEquals("verified", auth.user.value?.id)
      assertFailsWith<IllegalArgumentException> { auth.oauthPath("provider", "//external") }
      Unit
    }
}
