package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AuthShellTest {
  @Test fun rememberedIdentityRestoresWithInitialOverridesAndNeverPersistsCredentials() {
    val storage = MemoryStorage()
    val draft = AuthFormState(storage)
    draft.patchFields(
      mapOf(
        "email" to "a@example.test",
        "password" to "ignored",
        "twoFactorToken" to "ignored",
        "username" to "alpha",
        "pin" to "ignored",
      ),
    )
    assertFalse(storage.get("molecule.auth.form-state").orEmpty().contains("ignored"))
    val restored = AuthFormState(storage, initial = mapOf("username" to "beta"))
    assertTrue(restored.hydrated)
    assertEquals(mapOf("email" to "a@example.test", "username" to "beta"), restored.fields)
    restored.clear()
    assertTrue(storage.keys().isEmpty())
    assertTrue(restored.fields.isEmpty())
  }

  @Test fun authLinksAndPendingUpgradeReturnAreConsumedOnlyOnce() {
    val actions = AuthInterception()
    assertFalse(actions.intercept("/billing", true))
    assertFalse(actions.intercept("/login/extra", false))
    assertTrue(actions.intercept("https://example.test/login?a=b#here", false))
    assertEquals(AuthMode.Login, actions.mode)
    actions.close()
    assertTrue(actions.intercept("/pricing?coupon=demo", false))
    assertEquals(AuthMode.Signup, actions.mode)
    val visits = mutableListOf<String>()
    actions.complete { visits.add(it) }
    actions.complete { visits.add(it) }
    assertNull(actions.mode)
    assertEquals(listOf("/pricing"), visits)
  }
}
