package dev.molecule
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

data class StorageCodec(
  val matches: (String) -> Boolean,
  val encode: (JsonElement) -> String,
  val decode: (String) -> JsonElement,
)

private fun storageText(value: JsonElement): String =
  when (value) {
    is JsonPrimitive -> value.content
    is JsonArray -> value.joinToString(",") { if (it === JsonNull) "" else storageText(it) }
    is JsonObject -> "[object Object]"
  }

fun stringCodec(key: String) = stringCodec { it == key }

fun stringCodec(matches: (String) -> Boolean) =
  StorageCodec(
    matches,
    { JsonPrimitive(storageText(it)).toString() },
    { raw ->
      val value =
        try {
          Json.parseToJsonElement(raw)
        } catch (_: IllegalArgumentException) {
          null
        }
      if (value is JsonPrimitive && value.isString) value else JsonPrimitive(raw)
    },
  )

interface ExternalStorageEvents {
  fun subscribe(
    key: String,
    listener: (String?) -> Unit,
  ): () -> Unit
}

class JsonStorage(
  private val storage: Storage,
  private val prefix: String = "",
  private val codecs: List<StorageCodec> = emptyList(),
  private val serialize: (JsonElement) -> String = { it.toString() },
  private val deserialize: (String) -> JsonElement = { Json.parseToJsonElement(it) },
  private val onError: (Exception) -> Unit = {},
) {
  private fun codec(key: String) = codecs.firstOrNull { it.matches(key) }

  private fun decode(
    key: String,
    raw: String?,
  ) = raw?.let {
    try {
      (codec(key)?.decode ?: deserialize)(it)
    } catch (e: Exception) {
      onError(e)
      null
    }
  }

  fun keys() = storage.keys().filter { it.startsWith(prefix) }.map { it.removePrefix(prefix) }

  fun get(key: String): JsonElement? =
    try {
      decode(key, storage.get(prefix + key))
    } catch (e: Exception) {
      onError(e)
      null
    }

  fun set(
    key: String,
    value: JsonElement,
  ) = storage.put(prefix + key, (codec(key)?.encode ?: serialize)(value))

  fun remove(key: String) = storage.remove(prefix + key)

  fun getMany(keys: List<String>) = keys.associateWith { get(it) }

  fun setMany(values: Map<String, JsonElement>) = values.forEach { (key, value) -> set(key, value) }

  fun removeMany(keys: List<String>) = keys.forEach { remove(it) }

  fun clear() = removeMany(keys())

  fun subscribe(
    key: String,
    listener: (JsonElement?) -> Unit,
  ): () -> Unit = (storage as? ExternalStorageEvents)?.subscribe(prefix + key) { listener(decode(key, it)) } ?: {}
}
