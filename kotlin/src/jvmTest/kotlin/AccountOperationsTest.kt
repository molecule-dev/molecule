package dev.molecule

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AccountOperationsTest {
  @Test
  fun optionalAccountEndpointsUseTheExpectedCredentials() =
    runBlocking {
      val paths = mutableListOf<String>()
      val auth =
        AuthClient(
          Transport { method, path, body, bearer ->
            paths.add(path)
            assertEquals("POST", method)
            when (path) {
              "users/log-in/oauth" -> {
                assertNull(bearer)
                assertEquals(
                  buildJsonObject {
                    put("server", "example")
                    put("state", "state")
                    put("code", "one-time")
                    put("codeVerifier", "verifier")
                  },
                  body,
                )
                Reply(buildJsonObject { put("id", "profile") }, "session")
              }
              "users/profile/verify-two-factor" -> {
                assertEquals("session", bearer)
                val action = listOf("setup", "enable", "disable")[paths.size - 2]
                assertEquals(
                  buildJsonObject {
                    put("action", action)
                    if (action != "setup") put("token", "otp")
                  },
                  body,
                )
                Reply(buildJsonObject {})
              }
              else -> {
                assertEquals("users/reset-password", path)
                assertNull(bearer)
                assertEquals(
                  buildJsonObject {
                    put("token", "one-time")
                    put("password", "new")
                  },
                  body,
                )
                Reply(buildJsonObject {})
              }
            }
          },
          false,
        )
      assertEquals("/api/users/oauth/example?redirect_to=%2Foauth%2Fexample", auth.oauthPath("example", "/oauth/example"))
      assertTrue(auth.oauth("example", "one-time", "state", "verifier"))
      auth.twoFactor("setup")
      auth.twoFactor("enable", "otp")
      auth.twoFactor("disable", "otp")
      assertFailsWith<IllegalArgumentException> { auth.twoFactor("unsupported") }
      auth.reset("one-time", "new")
      assertEquals(5, paths.size)
    }
}
