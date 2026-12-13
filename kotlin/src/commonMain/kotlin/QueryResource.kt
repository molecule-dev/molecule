package dev.molecule
import io.ktor.http.encodeURLParameter
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

fun interface ResourceHttp {
  suspend fun request(
    method: String,
    path: String,
    data: JsonObject?,
    params: JsonObject?,
  ): JsonElement
}

class QueryResource<T : Any>(
  private val name: String,
  path: String,
  private val client: QueryClient,
  private val http: ResourceHttp,
  private val identify: (T) -> String?,
  private val readOne: (JsonElement) -> T?,
  private val readList: (JsonElement) -> List<T>,
  private val patch: Boolean = false,
) {
  private val base = path.trimEnd('/')
  private val removed = mutableMapOf<String, MutableSet<String>>()

  private class Recent(
    val viewer: String,
    val refresh: suspend () -> Unit,
    val remove: (String) -> Unit,
  )

  private val recent = linkedMapOf<String, Recent>()

  private fun one(id: String): String {
    require(id.isNotEmpty()) { "$name: a record ID is required" }
    return "$base/${id.encodeURLParameter()}"
  }

  private fun detailKey(
    viewer: String,
    id: String,
  ) = QueryKey<T?>(name, viewer, "detail", id)

  private fun rows(
    viewer: String,
    data: List<T>,
  ): List<T> {
    val seen = mutableSetOf<String>()
    val kept =
      data.filter { record ->
        val id = identify(record)
        id == null || (id !in removed[viewer].orEmpty() && seen.add(id))
      }
    return if (kept.size == data.size) data else kept
  }

  private fun <P : Any> track(
    viewer: String,
    options: QueryOptions<P>,
    remove: ((P, String) -> P)?,
  ): QueryOptions<P> {
    val key = options.key
    recent.remove(key.hash)
    recent[key.hash] =
      Recent(viewer, {
        val pending = client.state(key).fetching
        repeat(if (pending)2 else 1) { pass ->
          if (pass == 1) client.invalidate(key)
          try {
            client.fetch(options)
          } catch (e: CancellationException) {
            throw e
          } catch (_: Exception) {
            // A failed refresh remains observable in QueryState without rejecting a committed write.
          }
        }
      }, { id ->
        if (remove != null) client.get(key)?.let { client.set(key, remove(it, id)) }
      })
    if (recent.size > 4) recent.remove(recent.keys.first())
    return options
  }

  fun list(
    viewer: String,
    params: JsonObject = JsonObject(emptyMap()),
  ): QueryOptions<List<T>> {
    val key = QueryKey<List<T>>(listOf(JsonPrimitive(name), JsonPrimitive(viewer), JsonPrimitive("list"), params))
    val options =
      QueryOptions(key, normalize = {
        rows(viewer, it)
      }, principal = viewer, keepPreviousData = true) { rows(viewer, readList(http.request("GET", base, null, params))) }
    return track(viewer, options) { data, _ -> rows(viewer, data) }
  }

  fun <P : Any> listPage(
    viewer: String,
    params: JsonObject,
    readPage: (JsonElement) -> P,
    path: String = base,
    removeFromPage: (
      (P, String) -> P
    )? = null,
  ): QueryOptions<P> {
    val key = QueryKey<P>(listOf(name, viewer, "list", "page", path).map { JsonPrimitive(it) } + params)
    val options =
      QueryOptions(key, principal = viewer, keepPreviousData = true) {
        val page = readPage(http.request("GET", path, null, params))
        if (removeFromPage == null) page else removed[viewer].orEmpty().fold(page, removeFromPage)
      }
    return track(viewer, options, removeFromPage)
  }

  fun detail(
    viewer: String,
    id: String?,
  ): QueryOptions<T?>? {
    if (id.isNullOrEmpty()) return null
    return QueryOptions(detailKey(viewer, id), principal = viewer) {
      if (id in removed[viewer].orEmpty()) {
        null
      } else {
        try {
          val value = readOne(http.request("GET", one(id), null, null))
          if (id in removed[viewer].orEmpty()) null else value
        } catch (e: RequestFailure) {
          if (e.status == 404) null else throw e
        }
      }
    }
  }

  suspend fun refresh(viewer: String) =
    coroutineScope {
      client.invalidate(QueryKey<Any>(name, viewer, "list"))
      recent.values.filter { it.viewer == viewer }.forEach { item -> launch { item.refresh() } }
    }

  private suspend fun saved(
    viewer: String,
    response: JsonElement,
    created: Boolean = false,
  ): T {
    val record = checkNotNull(readOne(response)) { "$name: the response held no record" }
    identify(record)?.let { id ->
      if (created) removed[viewer]?.remove(id)
      if (id !in removed[viewer].orEmpty()) client.set(detailKey(viewer, id), record)
    }
    refresh(viewer)
    return record
  }

  suspend fun create(
    viewer: String,
    input: JsonObject,
  ) = saved(viewer, http.request("POST", base, input, null), true)

  suspend fun update(
    viewer: String,
    id: String,
    input: JsonObject,
  ) = saved(viewer, http.request(if (patch) "PATCH" else "PUT", one(id), input, null))

  suspend fun toggle(
    viewer: String,
    id: String,
    action: String,
    on: Boolean,
  ): T {
    val path = "${one(id)}/${action.trimStart('/')}"
    return saved(viewer, http.request(if (on) "POST" else "DELETE", path, null, null))
  }

  suspend fun remove(
    viewer: String,
    id: String,
  ) {
    http.request("DELETE", one(id), null, null)
    removed.getOrPut(viewer) { mutableSetOf() }.add(id)
    client.set(detailKey(viewer, id), null)
    recent.values.filter { it.viewer == viewer }.forEach { it.remove(id) }
    refresh(viewer)
  }
}

fun jsonQueryResource(
  name: String,
  path: String,
  client: QueryClient,
  http: ResourceHttp,
  id: String = "id",
  patch: Boolean = false,
) = QueryResource<JsonObject>(name, path, client, http, {
  it[id]?.jsonPrimitive?.content
}, { it as? JsonObject }, { data -> data.jsonArray.map { it.jsonObject } }, patch)
