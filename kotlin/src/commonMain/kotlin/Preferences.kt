package dev.molecule

data class Preference<T>(
  val key: String,
  val encode: (T) -> String,
  val decode: (String) -> T,
)

fun stringPreference(key: String) = Preference<String>(key, { it }, { it })

/** UI-thread cache with distinct per-key updates. Rebinding drops the previous provider's values. */
class PreferenceStore(
  private val onError: (Exception) -> Unit = {},
  private val provider: () -> Storage?,
) {
  private var current: Storage? = null
  private val cache = mutableMapOf<String, String?>()
  private val listeners = mutableMapOf<String, MutableSet<(String?) -> Unit>>()

  private fun resolve(): Storage? {
    val next =
      try {
        provider()
      } catch (error: Exception) {
        onError(error)
        null
      }
    if (next !== current) {
      current = next
      cache.clear()
    }
    return current
  }

  private fun publish(
    key: String,
    value: String?,
  ) {
    if (key in cache && cache[key] == value) return
    cache[key] = value
    listeners[key]?.toList()?.forEach { listener ->
      try {
        listener(value)
      } catch (failure: Exception) {
        onError(failure)
      }
    }
  }

  private fun load(
    storage: Storage?,
    key: String,
  ) {
    try {
      val value = storage?.get(key)
      if (storage === current) publish(key, value)
    } catch (failure: Exception) {
      onError(failure)
    }
  }

  fun hydrate(keys: Collection<String>) {
    val storage = resolve()
    for (key in keys) if (key !in cache) load(storage, key)
  }

  fun refresh(keys: Collection<String>? = null) {
    val tracked = keys?.toSet() ?: (cache.keys + listeners.keys)
    val storage = resolve()
    for (key in tracked) load(storage, key)
  }

  fun <T> get(pref: Preference<T>): T? {
    hydrate(listOf(pref.key))
    val stored = cache[pref.key] ?: return null
    return try {
      pref.decode(stored)
    } catch (failure: Exception) {
      onError(failure)
      null
    }
  }

  fun <T> set(
    pref: Preference<T>,
    value: T,
  ) {
    val storage = resolve()
    val encoded = pref.encode(value)
    storage?.put(pref.key, encoded)
    publish(pref.key, encoded)
  }

  fun remove(key: String) {
    resolve()?.remove(key)
    publish(key, null)
  }

  fun <T> subscribe(
    pref: Preference<T>,
    listener: (T?) -> Unit,
  ): () -> Unit {
    resolve()
    val entries = listeners.getOrPut(pref.key) { mutableSetOf() }
    val callback: (String?) -> Unit = { listener(it?.let(pref.decode)) }
    entries.add(callback)
    return {
      if (entries.remove(callback) && entries.isEmpty()) listeners.remove(pref.key)
    }
  }
}
