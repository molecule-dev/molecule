package dev.molecule
import android.app.Application
import android.content.ClipData
import android.content.Intent
import android.net.Uri
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.util.UUID

/** A successful return means Android opened the chooser. Recipient delivery is private. */
fun androidShare(app: Application): ShareProvider =
  NativeShare(ShareCapabilities(true, true, true)) { options, attachments ->
    val files =
      withContext(Dispatchers.IO) {
        val root = File(app.cacheDir, "share")
        val expiry = System.currentTimeMillis() - 86400000L
        root.listFiles()?.filter { it.lastModified() < expiry }?.forEach { it.deleteRecursively() }
        val result = ArrayList<Uri>()
        for (attachment in attachments) {
          val folder = File(root, UUID.randomUUID().toString())
          check(folder.mkdirs())
          val file = File(folder, attachment.name)
          file.writeBytes(attachment.bytes)
          result.add(FileProvider.getUriForFile(app, app.packageName + ".share", file))
        }
        result
      }
    val action = if (files.size > 1)Intent.ACTION_SEND_MULTIPLE else Intent.ACTION_SEND
    val send =
      Intent(action).apply {
        type = if (files.isEmpty())"text/plain" else attachments.map { it.type }.distinct().singleOrNull() ?: "*/*"
        options.title?.let { putExtra(Intent.EXTRA_SUBJECT, it) }
        val content = listOfNotNull(options.text, options.url).joinToString("\n")
        if (content.isNotEmpty())putExtra(Intent.EXTRA_TEXT, content)
        if (files.isNotEmpty()) {
          if (files.size == 1)putExtra(Intent.EXTRA_STREAM, files.first()) else putParcelableArrayListExtra(Intent.EXTRA_STREAM, files)
          val clip = ClipData.newUri(app.contentResolver, options.title, files.first())
          files.drop(1).forEach { clip.addItem(ClipData.Item(it)) }
          clipData = clip
          addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
      }
    withContext(
      Dispatchers.Main,
    ) { app.startActivity(Intent.createChooser(send, options.dialogTitle).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    ShareResult(true, activityType = action)
  }
