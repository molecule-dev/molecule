package dev.molecule

import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class NfcTest {
  private class FakeNfcProvider(
    var available: Boolean = true,
    var enabled: Boolean = true,
  ) : NfcProvider {
    val written = mutableListOf<Pair<NdefMessage, NfcWriteOptions?>>()
    var erased = 0
    var madeReadOnly = 0
    var openedSettings = 0
    private val scanListeners = mutableListOf<(NfcTag) -> Unit>()

    override fun startScan(
      callback: (NfcTag) -> Unit,
      options: NfcScanOptions?,
    ): () -> Unit {
      scanListeners.add(callback)
      return { scanListeners.remove(callback) }
    }

    override suspend fun scanOnce(options: NfcScanOptions?): NfcTag =
      NfcTag(
        id = "04a2b3c4",
        techTypes = listOf("Ndef", "IsoDep"),
        maxSize = 512,
        isWritable = true,
        canMakeReadOnly = true,
        message = createNdefMessage(createTextNdefRecord("hello")),
      )

    override suspend fun write(
      message: NdefMessage,
      options: NfcWriteOptions?,
    ) {
      written.add(message to options)
    }

    override suspend fun erase() {
      erased++
    }

    override suspend fun makeReadOnly() {
      madeReadOnly++
    }

    override suspend fun isAvailable(): Boolean = available

    override suspend fun isEnabled(): Boolean = enabled

    override suspend fun openSettings() {
      openedSettings++
    }

    override suspend fun getPermissionStatus(): NfcPermissionStatus = NfcPermissionStatus.Granted

    override suspend fun requestPermission(): NfcPermissionStatus = NfcPermissionStatus.Granted

    override suspend fun getCapabilities(): NfcCapabilities =
      NfcCapabilities(
        supported = true,
        enabled = enabled,
        canRead = true,
        canWrite = true,
        canReadBackground = false,
        supportedTagTypes = listOf("Ndef", "MifareUltralight"),
      )

    fun emitTag(tag: NfcTag) {
      scanListeners.toList().forEach { it(tag) }
    }
  }

  @Test
  fun registryIsNfcAvailableReturnsFalseWhenUnbondedAndDelegatesWhenBonded() =
    runTest {
      val registry = Registry()
      assertFalse(registry.isNfcAvailable())

      val provider = FakeNfcProvider(available = true)
      registry.bond(nfcKey, provider)
      assertTrue(registry.isNfcAvailable())

      provider.available = false
      assertFalse(registry.isNfcAvailable())
    }

  @Test
  fun ndefBuildersReadersAndWriteHelpers() =
    runTest {
      val textEn = createTextNdefRecord("Hello")
      val textFr = createTextNdefRecord("Bonjour", languageCode = "fr")
      val uri1 = createUriNdefRecord("https://molecule.dev")
      val uri2 = createUriNdefRecord("myapp://tag/42")
      val mime = createMimeNdefRecord("application/json", "{\"ok\":true}")
      val ext = createExternalNdefRecord("dev.molecule", "badge", "payload")

      assertEquals("en", textEn.languageCode)
      assertEquals("fr", textFr.languageCode)
      assertEquals("application/json", mime.mimeType)
      assertEquals("dev.molecule:badge", ext.recordType)

      val msg = createNdefMessage(mime, textEn, uri1, textFr, uri2, ext)
      assertEquals("Hello", getNdefText(msg))
      assertEquals("https://molecule.dev", getNdefUri(msg))
      assertEquals(listOf(textEn, textFr), getNdefTextRecords(msg))
      assertEquals(listOf(uri1, uri2), getNdefUriRecords(msg))

      val emptyMsg = createNdefMessage(mime)
      assertNull(getNdefText(emptyMsg))
      assertNull(getNdefUri(emptyMsg))

      val provider = FakeNfcProvider()
      writeNfcText(provider, "Tap me", NfcWriteOptions(makeReadOnly = false))
      writeNfcUrl(provider, "https://molecule.dev/docs")
      assertEquals(2, provider.written.size)
      assertEquals("Tap me", getNdefText(provider.written[0].first))
      assertEquals(false, provider.written[0].second?.makeReadOnly)
      assertEquals("https://molecule.dev/docs", getNdefUri(provider.written[1].first))
    }

  @Test
  fun formatNfcTagIdAndIsNfcDeepLink() {
    assertEquals("04:A2:B3:C4", formatNfcTagId("04a2b3c4"))
    assertEquals("AB:C", formatNfcTagId("abc"))
    assertEquals("04:A2:B3:C4", formatNfcTagId("04:A2:B3:C4"))
    assertEquals("tag-non-hex", formatNfcTagId("tag-non-hex"))
    assertEquals("", formatNfcTagId(""))

    assertFalse(isNfcDeepLink("http://example.com"))
    assertFalse(isNfcDeepLink("https://molecule.dev/path"))
    assertTrue(isNfcDeepLink("molecule://open/item/7"))
    assertTrue(isNfcDeepLink("tel:+15551234567"))
  }

  @Test
  fun nfcProviderScanWriteEraseReadOnlyAndPermissions() =
    runTest {
      val provider = FakeNfcProvider()
      val seen = mutableListOf<String>()
      val stop = provider.startScan({ tag -> seen.add(tag.id) }, NfcScanOptions(keepSessionAlive = true))
      provider.emitTag(NfcTag(id = "a1b2", techTypes = listOf("Ndef")))
      stop()
      provider.emitTag(NfcTag(id = "c3d4", techTypes = listOf("Ndef")))
      assertEquals(listOf("a1b2"), seen)

      assertEquals("04a2b3c4", provider.scanOnce().id)
      provider.erase()
      provider.makeReadOnly()
      provider.openSettings()
      assertEquals(1, provider.erased)
      assertEquals(1, provider.madeReadOnly)
      assertEquals(1, provider.openedSettings)
      assertTrue(provider.isEnabled())
      assertEquals(NfcPermissionStatus.Granted, provider.getPermissionStatus())
      assertEquals(NfcPermissionStatus.Granted, provider.requestPermission())
      assertTrue(provider.getCapabilities().canWrite)
    }
}
