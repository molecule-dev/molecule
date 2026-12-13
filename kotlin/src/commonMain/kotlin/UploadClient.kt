package dev.molecule

import io.ktor.client.HttpClient
import io.ktor.client.plugins.onUpload
import io.ktor.client.request.forms.formData
import io.ktor.client.request.forms.submitFormWithBinaryData
import io.ktor.http.ContentType
import io.ktor.http.Headers
import io.ktor.http.HttpHeaders
import io.ktor.http.isSuccess

class UploadClient(
  private val client: HttpClient,
  internal val maxBytes: Int,
  internal val accepted: Set<ContentType>,
) {
  suspend fun upload(
    endpoint: String,
    name: String,
    mime: ContentType,
    bytes: ByteArray,
    progress: (Long, Long?) -> Unit,
  ) {
    require(bytes.size in 1..maxBytes)
    require(name.isNotBlank() && name.none { it.isISOControl() || it in "\"/\\" })
    require(mime in accepted)
    val part =
      Headers.build {
        append(HttpHeaders.ContentType, mime.toString())
        append(HttpHeaders.ContentDisposition, "filename=\"$name\"")
      }
    val response =
      client.submitFormWithBinaryData(endpoint, formData { append("file", bytes, part) }) {
        onUpload { sent, total -> progress(sent, total) }
      }
    if (!response.status.isSuccess()) throw RequestFailure(response.status.value)
  }
}
