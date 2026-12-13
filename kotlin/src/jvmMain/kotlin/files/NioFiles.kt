package dev.molecule
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.APPEND
import java.nio.file.StandardOpenOption.CREATE
import java.nio.file.StandardOpenOption.TRUNCATE_EXISTING
import java.nio.file.StandardOpenOption.WRITE
import java.nio.file.attribute.BasicFileAttributes

/** Roots are dedicated, app-private directories. Never accept a root from untrusted input. */
class NioFiles(
  roots: Map<FileDirectory, Path>,
  picker: Boolean = true,
) : FilesystemProvider {
  private val roots = roots.mapValues { (_, path) -> path.toAbsolutePath().normalize() }
  override val capabilities = FilesystemCapabilities(this.roots.keys.toSet(), picker, Int.MAX_VALUE.toLong())

  private fun root(directory: FileDirectory): Path {
    val root = requireNotNull(roots[directory])
    require(!Files.isSymbolicLink(root))
    Files.createDirectories(root)
    return root.toRealPath()
  }

  private fun resolve(
    file: FileLocation,
    allowRoot: Boolean = false,
  ): Path {
    var path = root(file.directory)
    if (allowRoot && (file.path.isEmpty() || file.path == "/")) return path
    require(!file.path.startsWith('/') && '\\' !in file.path && ':' !in file.path)
    for (name in file.path.split('/')) {
      require(name.isNotEmpty() && name != ".." && name != "." && name.none { it.isISOControl() })
      path = path.resolve(name)
      require(!Files.isSymbolicLink(path))
    }
    return path
  }

  override suspend fun readFileAsBlob(file: FileLocation) =
    withContext(Dispatchers.IO) {
      val path = resolve(file)
      require(Files.isRegularFile(path, NOFOLLOW_LINKS) && Files.size(path) <= Int.MAX_VALUE)
      Files.newInputStream(path, NOFOLLOW_LINKS).use { it.readBytes() }
    }

  override suspend fun writeFileFromBlob(
    file: FileLocation,
    bytes: ByteArray,
    recursive: Boolean,
    append: Boolean,
  ): Unit =
    withContext(Dispatchers.IO) {
      val path = resolve(file)
      if (recursive) Files.createDirectories(path.parent)
      Files.write(path, bytes, CREATE, WRITE, if (append) APPEND else TRUNCATE_EXISTING, NOFOLLOW_LINKS)
      Unit
    }

  override suspend fun deleteFile(file: FileLocation) =
    withContext(Dispatchers.IO) {
      val path = resolve(file)
      require(Files.isRegularFile(path, NOFOLLOW_LINKS))
      Files.delete(path)
    }

  override suspend fun mkdir(
    file: FileLocation,
    recursive: Boolean,
  ): Unit =
    withContext(Dispatchers.IO) {
      val path = resolve(file)
      if (recursive) Files.createDirectories(path) else Files.createDirectory(path)
      Unit
    }

  override suspend fun rmdir(
    file: FileLocation,
    recursive: Boolean,
  ) = withContext(Dispatchers.IO) {
    val path = resolve(file)
    require(Files.isDirectory(path, NOFOLLOW_LINKS))
    if (recursive) {
      Files.walk(path).use { stream ->
        stream.sorted(Comparator.reverseOrder()).forEach { Files.delete(it) }
      }
    } else {
      Files.delete(path)
    }
  }

  private fun info(
    file: FileLocation,
    path: Path,
  ): FileInfo {
    val attributes = Files.readAttributes(path, BasicFileAttributes::class.java, NOFOLLOW_LINKS)
    require(!attributes.isSymbolicLink)
    return FileInfo(
      path.fileName.toString(),
      file,
      path.toUri().toASCIIString(),
      attributes.size(),
      attributes.creationTime().toMillis(),
      attributes.lastModifiedTime().toMillis(),
      attributes.isDirectory,
      attributes.isRegularFile,
      if (attributes.isRegularFile) fileMimeType(file.path) else null,
    )
  }

  override suspend fun readdir(
    file: FileLocation,
    includeHidden: Boolean,
  ) = withContext(Dispatchers.IO) {
    val path = resolve(file, true)
    Files.newDirectoryStream(path).use { children ->
      children
        .filter { !Files.isSymbolicLink(it) && (includeHidden || !Files.isHidden(it)) }
        .map {
          val child = file.copy(path = root(file.directory).relativize(it).joinToString("/"))
          info(child, it)
        }.sortedBy { it.name }
    }
  }

  override suspend fun stat(file: FileLocation) = withContext(Dispatchers.IO) { info(file, resolve(file, true)) }

  override suspend fun exists(file: FileLocation) = withContext(Dispatchers.IO) { Files.exists(resolve(file, true), NOFOLLOW_LINKS) }

  override suspend fun copy(
    from: FileLocation,
    to: FileLocation,
    overwrite: Boolean,
  ): Unit =
    withContext(Dispatchers.IO) {
      val source = resolve(from)
      val target = resolve(to)
      require(Files.isRegularFile(source, NOFOLLOW_LINKS))
      if (overwrite) Files.copy(source, target, REPLACE_EXISTING, NOFOLLOW_LINKS) else Files.copy(source, target, NOFOLLOW_LINKS)
      Unit
    }

  override suspend fun move(
    from: FileLocation,
    to: FileLocation,
    overwrite: Boolean,
  ): Unit =
    withContext(Dispatchers.IO) {
      val source = resolve(from)
      val target = resolve(to)
      require(Files.isRegularFile(source, NOFOLLOW_LINKS))
      if (overwrite) Files.move(source, target, REPLACE_EXISTING) else Files.move(source, target)
      Unit
    }

  override suspend fun availableSpace(directory: FileDirectory) = withContext(Dispatchers.IO) { root(directory).toFile().usableSpace }
}
