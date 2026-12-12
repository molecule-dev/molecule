package dev.molecule
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals

class BlobNameTest {
  @Test fun caseEscapesPrefixCollisionsAndByteLimitsAreStable() {
    assertEquals("profile", blobStorageKey("profile"))
    assertEquals("x-41", blobStorageKey("A"))
    assertNotEquals(blobStorageKey("A"), blobStorageKey("x-41"))
    assertEquals("k-photo", blobStorageKey("photo", true))
    assertEquals("x-2e2e2f", blobStorageKey("../", true))
    assertEquals(202, blobStorageKey("é".repeat(50)).length)
    assertEquals(BlobErrorCode.Invalid, assertFailsWith<LocalBlobError> { blobStorageKey("é".repeat(51)) }.code)
    assertFailsWith<LocalBlobError> { blobNamespace("../private") }
    assertFailsWith<LocalBlobError> { blobStorageKey("") }
  }
}
