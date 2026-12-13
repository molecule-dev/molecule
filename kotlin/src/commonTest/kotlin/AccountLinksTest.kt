package dev.molecule

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertSame

class AccountLinksTest {
  @Test
  fun recoveryAndOAuthCallbacksAreScopedAndDecodedOnce() {
    val providers = setOf("example")
    assertNull(accountLink("/", "?token=ignored", providers))
    val reset = assertIs<AccountLink.Reset>(accountLink("/reset-password", "?token=a%2Bb%252F&email=x", providers))
    assertEquals("a+b%2F", reset.token)
    val query = "?code=c%2B1&state=state"
    val callback = assertIs<AccountLink.OAuth>(accountLink("/oauth/example", query, providers))
    assertEquals("c+1", callback.code)
    assertEquals("state", callback.state)
    assertEquals("example", callback.provider)
    assertSame(AccountLink.Invalid, accountLink("/oauth/example", "?code=c", providers))
    assertSame(AccountLink.Invalid, accountLink("/oauth/other", query, providers))
    assertSame(AccountLink.Invalid, accountLink("/oauth/example", query + "&state=other", providers))
  }
}
