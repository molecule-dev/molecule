@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.coroutines.await
import org.khronos.webgl.Int8Array
import org.khronos.webgl.set
import org.w3c.files.File
import org.w3c.files.FilePropertyBag
import kotlin.js.Promise

@JsFun("()=>typeof navigator.share==='function'")
private external fun hasShare(): Boolean

@JsFun("d=>typeof navigator.canShare==='function'?navigator.canShare(d):!d.files")
private external fun acceptsData(data: JsAny): Boolean

@JsFun(
  """(title,text,url,files)=>{
 const data={}
 if(title)data.title=title
 if(text)data.text=text
 if(url)data.url=url
 if(files.length)data.files=files
 return data
}""",
)
private external fun shareData(
  title: String,
  text: String,
  url: String,
  files: JsArray<File>,
): JsAny

@JsFun("""data=>navigator.share(data).then(()=>1,e=>e.name==='AbortError'?0:-1)""")
private external fun presentShare(data: JsAny): Promise<JsNumber>

private fun payload(
  options: ShareOptions,
  files: List<File>,
) = shareData(options.title.orEmpty(), options.text.orEmpty(), options.url.orEmpty(), files.toTypedArray().toJsArray())

internal fun browserAttachment(file: ShareAttachment): File {
  val data = Int8Array(file.bytes.size)
  file.bytes.forEachIndexed { index, byte -> data[index] = byte }
  return File(arrayOf<JsAny?>(data).toJsArray(), file.name, FilePropertyBag(type = file.type))
}

fun browserShare(): ShareProvider {
  val supported = hasShare()
  val probe = browserAttachment(ShareAttachment("sample.txt", "text/plain", byteArrayOf(0)))
  val files = supported && acceptsData(payload(ShareOptions(), listOf(probe)))
  val multiple = files && acceptsData(payload(ShareOptions(), listOf(probe, probe)))
  return NativeShare(ShareCapabilities(supported, files, multiple), accepts = { options ->
    val samples = options.files.map { browserAttachment(ShareAttachment(it.name, it.type.ifBlank { mimeType(it.name) }, byteArrayOf(0))) }
    acceptsData(payload(options, samples))
  }) { options, attachments ->
    val data = payload(options, attachments.map { browserAttachment(it) })
    if (!acceptsData(data)) {
      ShareResult(false, error = "share.unsupported")
    } else {
      when (presentShare(data).await<JsNumber>().toInt()) {
        1 -> ShareResult(true)
        0 -> ShareResult(false)
        else -> ShareResult(false, error = "share.failed")
      }
    }
  }
}
