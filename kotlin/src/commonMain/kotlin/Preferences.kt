package dev.molecule

data class Preference<T>(
  val key: String,
  val encode: (T) -> String,
  val decode: (String) -> T,
)

fun stringPreference(key: String) = Preference<String>(key, { it }, { it })

/** UI-thread cache with distinct per-key updates, optimistic writes, and cross-tab sync. */
class PreferenceStore(
  private val onError: (Exception) -> Unit = {},
  private val provider: () -> Storage?,
) {
  private var current: Storage? = null
  private var providerEpoch: Long = 0L
  private val keyGenerations = mutableMapOf<String, Long>()
  private val externalSubscriptions = mutableMapOf<String, () -> Unit>()
  private val cache = mutableMapOf<String, String?>()
  private val listeners = mutableMapOf<String, MutableSet<(String?) -> Unit>>()

  private fun detachAllExternal() {
    externalSubscriptions.values.toList().forEach { it() }
    externalSubscriptions.clear()
  }

  private fun attachExternalIfSupported(
    storage: Storage?,
    key: String,
  ) {
    if (key in externalSubscriptions) return
    val events = storage as? ExternalStorageEvents ?: return
    val epoch = providerEpoch
    val unsub =
      events.subscribe(key) { value ->
        if (epoch == providerEpoch) {
          keyGenerations[key] = (keyGenerations[key] ?: 0L) + 1L
          publish(key, value, forceNotify = false)
        }
      }
    externalSubscriptions[key] = unsub
  }

  private fun resolve(): Storage? {
    val next =
      try {
        provider()
      } catch (error: Exception) {
        onError(error)
        null
      }
    if (next !== current) {
      detachAllExternal()
      current = next
      providerEpoch++
      cache.clear()
      keyGenerations.clear()
      for (key in listeners.keys) {
        attachExternalIfSupported(next, key)
      }
    }
    return current
  }

  private fun publish(
    key: String,
    value: String?,
    forceNotify: Boolean = false,
  ) {
    if (!forceNotify && key in cache && cache[key] == value) return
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
    val epoch = providerEpoch
    val gen = keyGenerations[key] ?: 0L
    try {
      val value = storage?.get(key)
      if (epoch == providerEpoch && (keyGenerations[key] ?: 0L) == gen && storage === current) {
        publish(key, value)
      }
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
    keyGenerations[pref.key] = (keyGenerations[pref.key] ?: 0L) + 1L
    publish(pref.key, encoded, forceNotify = false)
    try {
      storage?.put(pref.key, encoded)
    } catch (failure: Exception) {
      onError(failure)
    }
  }

  fun remove(key: String) {
    val storage = resolve()
    keyGenerations[key] = (keyGenerations[key] ?: 0L) + 1L
    publish(key, null, forceNotify = false)
    try {
      storage?.remove(key)
    } catch (failure: Exception) {
      onError(failure)
    }
  }

  fun <T> subscribe(
    pref: Preference<T>,
    listener: (T?) -> Unit,
  ): () -> Unit {
    val storage = resolve()
    val entries = listeners.getOrPut(pref.key) { mutableSetOf() }
    val callback: (String?) -> Unit = { raw ->
      val decoded =
        if (raw == null) {
          null
        } else {
          try {
            pref.decode(raw)
          } catch (_: Exception) {
            null
          }
        }
      listener(decoded)
    }
    entries.add(callback)
    attachExternalIfSupported(storage, pref.key)
    return {
      if (entries.remove(callback) && entries.isEmpty()) {
        listeners.remove(pref.key)
        externalSubscriptions.remove(pref.key)?.invoke()
      }
    }
  }
}

interface TypedStorageProvider {
  suspend fun <T> get(
    key: String,
    decode: (String) -> T,
  ): T?

  suspend fun <T> set(
    key: String,
    value: T,
    encode: (T) -> String,
  )

  suspend fun remove(key: String)

  suspend fun clear()

  suspend fun keys(): List<String>

  suspend fun <T> getMany(
    keys: Collection<String>,
    decode: (String) -> T,
  ): Map<String, T?>

  suspend fun <T> setMany(
    entries: Map<String, T>,
    encode: (T) -> String,
  )
}

class SyncBackedTypedStorageProvider(
  private val backing: Storage,
) : TypedStorageProvider {
  override suspend fun <T> get(
    key: String,
    decode: (String) -> T,
  ): T? = backing.get(key)?.let { runCatching { decode(it) }.getOrNull() }

  override suspend fun <T> set(
    key: String,
    value: T,
    encode: (T) -> String,
  ) = backing.put(key, encode(value))

  override suspend fun remove(key: String) = backing.remove(key)

  override suspend fun clear() = backing.clear()

  override suspend fun keys(): List<String> = backing.keys()

  override suspend fun <T> getMany(
    keys: Collection<String>,
    decode: (String) -> T,
  ): Map<String, T?> = backing.getMany(keys.toList()).mapValues { (_, v) -> v?.let { runCatching { decode(it) }.getOrNull() } }

  override suspend fun <T> setMany(
    entries: Map<String, T>,
    encode: (T) -> String,
  ) = backing.setMany(entries.mapValues { (_, v) -> encode(v) })
}

private val preferenceStoreKey = Key<PreferenceStore>("preference-store")

fun Registry.getPreferenceStore(): PreferenceStore =
  get(preferenceStoreKey) ?: PreferenceStore { get(Services.storage) }.also { bond(preferenceStoreKey, it) }

fun Registry.setStorageProvider(storage: Storage) {
  bond(Services.storage, storage)
  get(preferenceStoreKey)?.refresh()
}

fun Registry.hasStorageProvider(): Boolean = isBonded(Services.storage)

fun Registry.getStorageProvider(): Storage =
  get(Services.storage) ?: error("Storage provider not configured. Bond a storage provider first.")

fun Registry.storageGet(key: String): String? = getStorageProvider().get(key)

fun Registry.storageSet(
  key: String,
  value: String,
) {
  getStorageProvider().put(key, value)
  get(preferenceStoreKey)?.refresh(listOf(key))
}

fun Registry.storageRemove(key: String) {
  getStorageProvider().remove(key)
  get(preferenceStoreKey)?.refresh(listOf(key))
}

fun Registry.storageClear() {
  getStorageProvider().clear()
  get(preferenceStoreKey)?.refresh()
}

fun Registry.storageKeys(): List<String> = getStorageProvider().keys()
