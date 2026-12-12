package dev.molecule

import kotlinx.coroutines.runBlocking
import org.junit.Test
import java.nio.file.Files
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class LocalDatabaseJvmParityTest {
  @Test
  fun localDatabaseProviderMigrationsErrorsExecManyNamedParamsAndLifecycleWork() =
    runBlocking {
      val reg = Registry()
      assertFalse(reg.hasLocalDatabaseProvider())
      val unavail = assertFailsWith<LocalDbError> { reg.getLocalDatabaseProvider() }
      assertEquals(LocalDbErrorCode.Unavailable, unavail.code)

      // Error helpers
      val quotaErr = toLocalDbError(RuntimeException("disk"), sqliteErrorCode = 13)
      assertEquals(LocalDbErrorCode.QuotaExceeded, quotaErr.code)
      assertTrue(isQuotaError(quotaErr))
      val extendedQuota = toLocalDbError(RuntimeException("ext"), sqliteErrorCode = (1 shl 8) or 13)
      assertEquals(LocalDbErrorCode.QuotaExceeded, extendedQuota.code)
      val wire = toWire(quotaErr)
      assertEquals(LocalDbErrorCode.QuotaExceeded, fromWire(wire).code)
      assertTrue("QuotaExceeded" in describeError(quotaErr))

      // Migration ordering validation
      assertFailsWith<LocalDbError> { orderMigrations(listOf(LocalDbMigration(0, sql = "SELECT 1"))) }
      assertFailsWith<LocalDbError> {
        orderMigrations(listOf(LocalDbMigration(1, sql = "SELECT 1"), LocalDbMigration(1, sql = "SELECT 2")))
      }

      val dir = Files.createTempDirectory("mol-localdb-parity")
      try {
        val provider = SqliteLocalDatabaseProvider(dir)
        reg.setLocalDatabaseProvider(provider)
        assertTrue(reg.hasLocalDatabaseProvider())
        assertTrue(reg.requestLocalPersistence())
        assertNotNull(reg.estimateLocalStorage())

        val migrations =
          listOf(
            LocalDbMigration(2, "add-email", "ALTER TABLE items ADD COLUMN email TEXT;"),
            LocalDbMigration(1, "init", "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);"),
          )
        val db = reg.openLocalDatabase(OpenLocalDatabaseOptions(name = "app", migrations = migrations))
        val info = db.info()
        assertEquals("app", info.name)
        assertEquals(2, info.schemaVersion)
        assertTrue(info.persistent)

        // Named parameters + SqlRunResult
        val insertRes =
          db.execNamed(
            "INSERT INTO items (name, email) VALUES (:name, \$email)",
            mapOf("name" to "Ada", "email" to "ada@test"),
          )
        assertEquals(1, insertRes.changes)
        assertTrue(insertRes.lastInsertRowId > 0L)

        // execMany atomicity
        val batch =
          db.execMany(
            "INSERT INTO items (name, email) VALUES (?, ?)",
            listOf(listOf("Grace", "g@test"), listOf("Alan", "a@test")),
          )
        assertEquals(2, batch.size)
        assertEquals(3, db.query("SELECT * FROM items").size)

        // Schema-too-new rejection when opening with fewer migrations
        val tooNew =
          assertFailsWith<LocalDbError> {
            runMigrations(db as MigrationTarget, listOf(LocalDbMigration(1, sql = "SELECT 1")))
          }
        assertEquals(LocalDbErrorCode.SchemaTooNew, tooNew.code)

        // Empty migration list skips check
        val emptyRes = runMigrations(db as MigrationTarget, emptyList())
        assertEquals(2, emptyRes.toVersion)

        // Subscribe + destroy + post-close Closed error
        val events = mutableListOf<LocalDatabaseEvent>()
        db.subscribe { events += it }
        db.destroy()
        assertEquals(listOf(LocalDatabaseEvent.Destroyed), events)
        val closedErr = assertFailsWith<LocalDbError> { db.query("SELECT 1") }
        assertEquals(LocalDbErrorCode.Closed, closedErr.code)

        reg.destroyLocalDatabase("app")
      } finally {
        Files.walk(dir).sorted(Comparator.reverseOrder()).forEach { Files.deleteIfExists(it) }
      }
    }

  @Test
  fun bundledMoleculeIconsIncludeAllRequiredComponentIcons() =
    runBlocking {
      val set = moleculeIcons()
      val coreExpected =
        listOf(
          "check",
          "x-mark",
          "chevron-down",
          "chevron-up",
          "chevron-left",
          "chevron-right",
          "arrow-left",
          "arrow-right",
          "search",
          "bell",
          "user",
          "gear",
          "trash",
          "pencil",
          "plus",
          "minus",
          "info-circle",
          "exclamation-triangle",
          "check-circle",
          "x-circle",
          "eye",
          "eye-closed",
          "copy",
          "calendar",
          "clock",
          "lock",
          "sun",
          "moon",
        )
      for (name in coreExpected) {
        assertTrue(name in set.entries, "Missing required bundled icon: $name")
      }
      assertTrue(set.entries.size >= 77, "Expected >=77 bundled icons, found ${set.entries.size}")
    }
}
