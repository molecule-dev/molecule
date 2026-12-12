package dev.molecule

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID
import javax.crypto.KeyGenerator
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NativeSessionTest {
  @Test fun encryptedRestoreIsScopedRotatesAndClearsAfterFailedLogout() =
    runBlocking {
      val original = UUID.randomUUID().toString()
      val rotated = UUID.randomUUID().toString()
      val memory = MemoryStorage()
      val secret = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
      val base = "https://example.test/api"

      fun session(url: String = base) = NativeSession(SecureStorage(memory, secret), url)
      val user = buildJsonObject { put("id", "user") }
      val requests = mutableListOf<String>()
      val http =
        Transport { _, path, _, token ->
          requests.add(path)
          when (path) {
            "users/log-in" -> {
              assertNull(token)
              Reply(user, original)
            }
            "users/me" -> {
              assertEquals(original, token)
              Reply(user, rotated)
            }
            "users/logout" -> {
              assertEquals(rotated, token)
              throw RequestFailure(503)
            }
            else -> error(path)
          }
        }
      assertTrue(AuthClient(http, false, session()).login("account", "password"))
      assertFalse(requireNotNull(memory.get("session:$base")).contains(original))
      val other = AuthClient(http, false, session("https://another.test/api"))
      other.restore()
      assertNull(other.user.value)
      val restored = AuthClient(http, false, session("$base/"))
      restored.restore()
      assertEquals("user", restored.user.value?.id)
      assertEquals(rotated, session().load())
      assertFailsWith<RequestFailure> { restored.logout() }
      assertNull(session().load())
      assertNull(restored.user.value)
      assertEquals(listOf("users/log-in", "users/me", "users/logout"), requests)
    }

  @Test fun invalidatedTokensNeverSurviveRestoreOrEnterCookieMode() =
    runBlocking {
      val session = NativeSession(MemoryStorage(), "https://example.test")
      val http = Transport { _, _, _, _ -> throw RequestFailure(401) }
      assertFailsWith<IllegalArgumentException> { AuthClient(http, true, session) }
      session.save("invalid token")
      assertFailsWith<IllegalArgumentException> { AuthClient(http, false, session).restore() }
      assertNull(session.load())
      session.save(UUID.randomUUID().toString())
      AuthClient(http, false, session).restore()
      assertNull(session.load())
    }
}
