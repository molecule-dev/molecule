@file:OptIn(kotlin.js.ExperimentalWasmJsInterop::class)

package dev.molecule
import kotlinx.browser.window
import org.w3c.dom.events.Event

@JsFun(
  """(session) => {
 try {
 const area = session ? window.sessionStorage : window.localStorage;
 const key = '__molecule_probe_' + Math.random();
 area.setItem(key, key);
 area.removeItem(key);
 return true;
 } catch { return false; }
}""",
)
private external fun available(session: Boolean): Boolean

@JsFun(
  """(session,event,key) => (!event.storageArea || event.storageArea === (session ? window.sessionStorage : window.localStorage)) && (event.key === null || event.key === key)""",
)
private external fun matchesStorage(
  session: Boolean,
  event: Event,
  key: String,
): Boolean

@JsFun("(event) => event.newValue")
private external fun newStorageValue(event: Event): String?

@JsFun(
  """(session,key,value) => {
 try { (session ? window.sessionStorage : window.localStorage).setItem(key,value); return ''; }
 catch (error) { return error.name || 'StorageError'; }
}""",
)
private external fun writeValue(
  session: Boolean,
  key: String,
  value: String,
): String

class StorageQuotaExceeded(
  val key: String,
) : IllegalStateException("Storage quota exceeded when setting key \"$key\"") {
  val messageKey = "storage.error.quotaExceeded"
}

private class BrowserArea(
  val session: Boolean,
) : Storage,
  ExternalStorageEvents {
  private val store get() = if (session) window.sessionStorage else window.localStorage

  override fun keys() = (0 until store.length).mapNotNull { store.key(it) }

  override fun get(key: String) = store.getItem(key)

  override fun put(
    key: String,
    value: String,
  ) {
    when (val message = writeValue(session, key, value)) {
      "" -> Unit
      "QuotaExceededError" -> throw StorageQuotaExceeded(key)
      else -> error(message)
    }
  }

  override fun remove(key: String) = store.removeItem(key)

  override fun subscribe(
    key: String,
    listener: (String?) -> Unit,
  ): () -> Unit {
    val receive: (Event) -> Unit = { event -> if (matchesStorage(session, event, key)) listener(newStorageValue(event)) }
    window.addEventListener("storage", receive)
    return { window.removeEventListener("storage", receive) }
  }
}

fun browserArea(session: Boolean = false): Storage = if (available(session)) BrowserArea(session) else MemoryStorage()

fun browserStorage(
  prefix: String = "",
  session: Boolean = false,
  codecs: List<StorageCodec> = emptyList(),
) = JsonStorage(browserArea(session), prefix, codecs)
