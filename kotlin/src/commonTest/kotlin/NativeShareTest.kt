package dev.molecule
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NativeShareTest {
  @Test fun shareOnlyReadsValidatedBoundedFilesAndPropagatesCancellation() =
    runTest {
      var reads = 0
      val file =
        PickedFile("note.TXT", 2, "") {
          reads++
          byteArrayOf(1, 2)
        }
      val registry = Registry()
      val sent = mutableListOf<ShareOptions>()
      registry.bond(
        shareKey,
        NativeShare(ShareCapabilities(true, true, true), 3) { options, files ->
          if (options.title == "cancel") throw CancellationException()
          if (files.isNotEmpty()) {
            assertEquals("text/plain", files.single().type)
            assertContentEquals(byteArrayOf(1, 2), files.single().bytes)
          }
          sent.add(options)
          ShareResult(true)
        },
      )
      val provider = registry.getProvider(shareKey)
      assertFalse(provider.shareFiles(listOf(file, file)).completed)
      assertFalse(provider.shareFiles(listOf(file.copy(name = "../escape"))).completed)
      assertFalse(provider.shareUrl("javascript:alert(1)").completed)
      assertEquals(0, reads)
      assertTrue(provider.shareFiles(listOf(file)).completed)
      assertTrue(provider.shareUrl("https://example.test/").completed)
      assertTrue(provider.shareText("Hello").completed)
      assertFailsWith<CancellationException> { provider.shareText("Hello", "cancel") }
      assertEquals(3, sent.size)
      assertEquals(1, reads)
      assertEquals("application/octet-stream", mimeType("archive.unknown"))
      assertFalse(NativeShare(ShareCapabilities(false, false, false)) { _, _ -> error("unavailable") }.shareText("Text").completed)
    }

  @Test fun socialLinksEncodeReservedCharactersAndUnicodeExactlyOnce() {
    assertEquals("https://wa.me/?text=a+%CE%BB%26b", SocialUrls.whatsapp("a λ&b"))
    assertEquals("mailto:?subject=a%20b&body=x%3Fy%3D%2B", SocialPlatform.Email.destination("x?y=+", "a b"))
    assertEquals("https://twitter.com/intent/tweet?url=a%2Fb&text=A%23B", SocialPlatform.X.destination("a/b", "A#B"))
    assertEquals("https://t.me/share/url?url=a%2Fb&text=hi+there", SocialUrls.telegram("a/b", "hi there"))
  }
}
