package dev.molecule

import java.security.MessageDigest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CountryFlagsTest {
  @Test fun lookupUsesCurrentBondAndIgnoresCase() {
    val registry = Registry()
    assertFalse(registry.hasCountryFlags())
    assertNull(registry.getCountryFlag("US"))
    registry.setCountryFlags(countryFlagIcons)
    assertTrue(registry.hasCountryFlags())
    assertEquals(countryFlagIcons["CN"], registry.getCountryFlag("cN"))
    assertNull(registry.getCountryFlag("XX"))
    val custom = CountryFlagData("<svg/>", 1.0)
    registry.setCountryFlags(mapOf("US" to custom))
    assertNull(registry.getCountryFlag("cn"))
    assertEquals(custom, registry.getCountryFlag("us"))
  }

  @Test fun curatedSetMatchesUpstreamSvgBytesAndAspectRatio() {
    val expected =
      mapOf(
        "US" to "0368f33db1cc70ef5eee2a5de99571b65d394d8964f4824ce3919d45998775c0",
        "CN" to "c593f52da3c5354cdc2012b87a240ae8e350fb6b18ec97a88ff999d7297796d5",
        "EU" to "c3079061d7bc7b92a71dfe69ebcc4968427fb07abec0cf5783d8ba756b285095",
      )
    assertEquals(expected.keys, countryFlagIcons.keys)
    for ((key, flag) in countryFlagIcons) {
      assertEquals(1.5, flag.aspectRatio)
      val hash = MessageDigest.getInstance("SHA-256").digest(flag.svg.encodeToByteArray()).toHexString()
      assertEquals(expected[key], hash)
    }
  }
}
