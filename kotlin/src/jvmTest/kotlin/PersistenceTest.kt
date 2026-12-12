package dev.molecule

import org.junit.Test
import java.nio.file.Files
import javax.crypto.AEADBadTagException
import javax.crypto.KeyGenerator
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class PersistenceTest {
  @Test
  fun storageBindsEncryptedValuesToTheirKeysAndUsesFreshNonces() {
    val backing = MemoryStorage()
    val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    val vault = SecureStorage(backing, key)
    vault.put("one", "content")
    val first = requireNotNull(backing.get("one"))
    assertFalse("content" in first)
    vault.put("one", "content")
    assertNotEquals(first, backing.get("one"))
    assertEquals("content", SecureStorage(backing, key).get("one"))
    backing.put("two", first)
    assertFailsWith<AEADBadTagException> { vault.get("two") }
    vault.remove("one")
    assertNull(vault.get("one"))
  }

  @Test
  fun databaseRollsBackAtomicallyAndBlobsSurviveReopen() {
    val path = Files.createTempFile("molecule", ".sqlite")
    try {
      val payload = byteArrayOf(42, -1, 0)
      val name = "a' OR 1=1 --"
      SqliteDatabase(path.toString()).use { db ->
        val blobs = DatabaseBlobs(db)
        assertEquals(3L, blobs.put(name, payload))
        assertFailsWith<IllegalStateException> {
          db.transaction {
            blobs.delete(name)
            blobs.put("other", payload)
            error("rollback")
          }
        }
        assertContentEquals(payload, blobs.get(name))
        assertNull(blobs.get("other"))
        assertEquals(3L, blobs.usage())
      }
      SqliteDatabase(path.toString()).use { db ->
        val blobs = DatabaseBlobs(db)
        assertContentEquals(payload, blobs.get(name))
        db.transaction { assertTrue(blobs.delete(name)) }
        assertFalse(blobs.delete(name))
        assertEquals(0L, blobs.usage())
      }
    } finally {
      Files.deleteIfExists(path)
    }
  }

  @Test fun desktopBindingsUseDiskOnlyForPersistentDataAndScopeSecretsToTheProcess() {
    val directory = Files.createTempDirectory("local-store")
    try {
      val first = Registry()
      first.bindDesktopPersistence(directory).use {
        assertEquals(it, first.getProvider(Persistence.database))
        first.getProvider(Persistence.blobs).put("one", byteArrayOf(1, 2))
        first.getProvider(Persistence.secure).put("test", "local")
        assertEquals("local", first.getProvider(Persistence.secure).get("test"))
      }
      val second = Registry()
      second.bindDesktopPersistence(directory).use {
        assertContentEquals(byteArrayOf(1, 2), second.getProvider(Persistence.blobs).get("one"))
        assertNull(second.getProvider(Persistence.secure).get("test"))
      }
      val isolated = Registry()
      isolated.bindDesktopPersistence(null).use {
        assertNull(isolated.getProvider(Persistence.blobs).get("one"))
      }
    } finally {
      Files.deleteIfExists(directory.resolve("client.sqlite"))
      Files.deleteIfExists(directory)
    }
  }
}
