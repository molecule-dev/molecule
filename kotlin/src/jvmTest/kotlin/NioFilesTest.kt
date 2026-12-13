package dev.molecule
import kotlinx.coroutines.runBlocking
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.nio.file.DirectoryNotEmptyException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class NioFilesTest {
  @get:Rule val folder = TemporaryFolder()

  @Test fun localFilesSupportEncodingsHiddenEntriesAndCrossDirectoryCopy() {
    runBlocking {
      val files =
        NioFiles(mapOf(FileDirectory.Data to folder.newFolder("data").toPath(), FileDirectory.Cache to folder.newFolder("cache").toPath()))
      val doc = FileLocation("a/b/notes.txt")
      val dir = FileLocation("a/b")
      files.writeFile(doc, "λ", recursive = true)
      files.appendFile(doc, "x")
      assertEquals("λx", files.readFile(doc))
      assertEquals(3L, files.stat(doc).size)
      assertEquals("text/plain", files.stat(doc).mimeType)
      assertTrue(files.getUri(doc).startsWith("file:"))
      val encoded = files.readFile(doc, FileEncoding.Base64)
      val hidden = FileLocation("a/b/.private")
      files.writeFile(hidden, encoded, FileEncoding.Base64)
      assertContentEquals("λx".encodeToByteArray(), files.readFileAsBlob(hidden))
      assertFailsWith<IllegalArgumentException> { files.readFile(hidden, FileEncoding.Ascii) }
      assertEquals(listOf("notes.txt"), files.readdir(dir).map { it.name })
      assertEquals(2, files.readdir(dir, true).size)
      val copy = FileLocation("backup", FileDirectory.Cache)
      files.copy(doc, copy)
      assertFailsWith<FileAlreadyExistsException> { files.copy(doc, copy) }
      files.move(hidden, copy, overwrite = true)
      assertFalse(files.exists(hidden))
      assertEquals("λx", files.readFile(copy))
      assertFailsWith<DirectoryNotEmptyException> { files.rmdir(dir) }
      files.rmdir(FileLocation("a"), recursive = true)
      assertFalse(files.exists(doc))
      files.deleteFile(copy)
      assertTrue(files.availableSpace() > 0)
    }
  }

  @Test fun pathsCannotEscapeTheAppRootOrTraverseSymbolicLinks() {
    runBlocking {
      val root = folder.newFolder("private").toPath()
      val outside = folder.newFolder("outside").toPath()
      val files = NioFiles(mapOf(FileDirectory.Data to root))
      for (path in listOf("../other", "/etc/passwd", "x/../../file", "C:\\Users", "a//b", "a/./b")) {
        assertFailsWith<IllegalArgumentException> { files.writeFile(FileLocation(path), "bad", recursive = true) }
      }
      assertFailsWith<IllegalArgumentException> { files.rmdir(FileLocation("/"), true) }
      if (!System.getProperty("os.name").startsWith("Windows")) {
        Files.createSymbolicLink(root.resolve("escape"), outside)
        assertFailsWith<IllegalArgumentException> { files.writeFile(FileLocation("escape/log"), "bad") }
        assertFalse(Files.exists(outside.resolve("log")))
      }
    }
  }

  @Test fun fileHelpersNormalizeSeparatorsAndPreserveDotfiles() {
    assertEquals(".env", fileBasename("/work/.env"))
    assertEquals("backup.tar", fileBasename("backup.tar.gz"))
    assertEquals("gz", fileExtension("backup.tar.GZ"))
    assertEquals("/", fileDirname("note"))
    assertEquals("/a/b", joinPath("/a/", "/b/"))
    assertEquals("1.5 KB", formatFileSize(1536.0))
    assertEquals("application/gzip", fileMimeType("backup.tar.gz"))
  }
}
