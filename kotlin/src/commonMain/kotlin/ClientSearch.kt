package dev.molecule

import kotlin.math.roundToInt

data class SearchFilter(
  val field: String,
  val values: List<String>,
  val negate: Boolean = false,
) {
  fun accepts(candidates: List<String>) =
    negate !=
      candidates.any { candidate ->
        values.any { if (it.endsWith('*')) candidate.startsWith(it.dropLast(1), true) else candidate.equals(it, true) }
      }
}

data class SearchQuery(
  val text: String,
  val phrases: List<String> = emptyList(),
  val exclude: List<String> = emptyList(),
  val filters: List<SearchFilter> = emptyList(),
  val limit: Int? = null,
) {
  fun format() =
    buildList {
      if (text.isNotBlank()) add(text.trim())
      phrases.forEach { add("\"$it\"") }
      exclude.forEach { add("-" + quote(it)) }
      filters.forEach { add((if (it.negate) "-" else "") + it.field + ":" + it.values.joinToString(",", transform = ::quote)) }
    }.joinToString(" ")

  companion object {
    private fun quote(value: String) = if (value.any(Char::isWhitespace)) "\"$value\"" else value

    fun parse(
      raw: String,
      filterFields: Set<String>? = null,
    ): SearchQuery {
      val terms = mutableListOf<String>()
      val phrases = mutableListOf<String>()
      val exclude = mutableListOf<String>()
      val filters = mutableListOf<SearchFilter>()
      val buffer = StringBuilder()
      var quoted = false

      fun flush() {
        val token = buffer.toString()
        buffer.clear()
        val negative = token.startsWith('-') && token.length > 1
        val value = if (negative) token.drop(1) else token
        val field = value.substringBefore(':', "")
        if (field.isNotEmpty() && !value.startsWith('"') && (filterFields == null || field in filterFields)) {
          val parts =
            value
              .substringAfter(':')
              .split(',')
              .map { it.trim().trim('"').trim() }
              .filter(String::isNotEmpty)
          if (parts.isNotEmpty()) filters.add(SearchFilter(field, parts, negative))
        } else {
          val clean = value.trim('"').trim()
          if (clean.isNotEmpty()) {
            when {
              negative -> exclude.add(clean)
              value.startsWith('"') -> phrases.add(clean)
              else -> terms.add(clean)
            }
          }
        }
      }
      for (ch in raw) {
        if (ch == '"') quoted = !quoted
        if (ch.isWhitespace() && !quoted) flush() else buffer.append(ch)
      }
      flush()
      return SearchQuery(terms.joinToString(" "), phrases, exclude, filters)
    }
  }
}

data class SearchSegment(
  val text: String,
  val hit: Boolean,
)

fun highlightMatches(
  text: String,
  terms: List<String>,
): List<SearchSegment> =
  buildList {
    val options =
      terms
        .map(String::trim)
        .filter(String::isNotEmpty)
        .distinct()
        .sortedByDescending(String::length)
    var start = 0
    var i = 0
    while (i < text.length) {
      val match = if (i == 0 || !text[i - 1].isLetterOrDigit()) options.firstOrNull { text.startsWith(it, i, true) } else null
      if (match == null) {
        i++
        continue
      }
      if (start < i) add(SearchSegment(text.substring(start, i), false))
      start = i + match.length
      add(SearchSegment(text.substring(i, start), true))
      i = start
    }
    if (start < text.length || isEmpty()) add(SearchSegment(text.substring(start), false))
  }

data class SearchOptions<T>(
  val id: (T) -> String,
  val fields: Set<String>,
  val values: (T, String) -> List<String>,
  val filterFields: Set<String> = fields,
  val boost: Map<String, Double> = emptyMap(),
  val prefix: Boolean = true,
  val fuzzy: Double = 0.2,
  val extract: (T, String) -> String = { doc, field -> values(doc, field).joinToString(" ") },
)

data class SearchHit<T>(
  val id: String,
  val score: Double,
  val doc: T,
  val terms: Set<String>,
  val fields: Set<String>,
)

interface ClientSearchIndex<T> {
  val size: Int
  val options: SearchOptions<T>

  fun add(doc: T)

  fun replace(doc: T)

  fun remove(id: String)

  fun search(query: String) = search(SearchQuery.parse(query, options.filterFields))

  fun search(query: SearchQuery): List<SearchHit<T>>

  fun suggest(
    prefix: String,
    limit: Int = 5,
  ): List<String>
}

interface ClientSearchProvider {
  val name: String

  fun <T> createIndex(
    docs: List<T>,
    options: SearchOptions<T>,
  ): ClientSearchIndex<T>
}

val clientSearchKey = Key<ClientSearchProvider>("client-search")

object LocalSearch : ClientSearchProvider {
  override val name = "local"

  override fun <T> createIndex(
    docs: List<T>,
    options: SearchOptions<T>,
  ): ClientSearchIndex<T> =
    LocalIndex(options).apply {
      docs.forEach(::add)
    }
}

private fun words(raw: String) =
  raw
    .lowercase()
    .map {
      if (it.isLetterOrDigit()) it else ' '
    }.joinToString("")
    .split(' ')
    .filter(String::isNotEmpty)

private fun near(
  word: String,
  query: String,
  max: Int,
): Boolean {
  if (max <= 0 || kotlin.math.abs(word.length - query.length) > max) return false
  var previous = IntArray(query.length + 1) { it }
  var next = IntArray(query.length + 1)
  word.forEachIndexed { i, ch ->
    next[0] = i + 1
    query.forEachIndexed { j, other ->
      next[j + 1] = minOf(next[j] + 1, previous[j + 1] + 1, previous[j] + if (ch == other) 0 else 1)
    }
    if (next.min() > max) return false
    val tmp = previous
    previous = next
    next = tmp
  }
  return previous.last() <= max
}

private class LocalIndex<T>(
  override val options: SearchOptions<T>,
) : ClientSearchIndex<T> {
  private data class Entry<T>(
    val doc: T,
    val texts: Map<String, String>,
    val tokens: Map<String, List<String>>,
  )

  private val docs = linkedMapOf<String, Entry<T>>()
  override val size get() = docs.size

  override fun add(doc: T) {
    require(options.id(doc) !in docs)
    replace(doc)
  }

  override fun replace(doc: T) {
    val texts = options.fields.associateWith { options.extract(doc, it) }
    docs[options.id(doc)] = Entry(doc, texts, texts.mapValues { words(it.value) })
  }

  override fun remove(id: String) {
    docs.remove(id)
  }

  override fun suggest(
    prefix: String,
    limit: Int,
  ): List<String> {
    if (prefix.isBlank()) return emptyList()
    return docs.values
      .asSequence()
      .flatMap {
        it.tokens.values.flatten()
      }.filter { it.startsWith(prefix.trim(), true) }
      .distinct()
      .take(limit)
      .toList()
  }

  override fun search(query: SearchQuery): List<SearchHit<T>> {
    val terms = words(query.text).distinct()
    val hits =
      docs.mapNotNull { (id, entry) ->
        if (query.filters.any { !it.accepts(options.values(entry.doc, it.field)) }) return@mapNotNull null
        if (query.phrases.any { p -> entry.texts.values.none { it.contains(p, true) } }) return@mapNotNull null
        if (query.exclude.isNotEmpty() &&
          entry.texts.values.any { text -> highlightMatches(text, query.exclude).any { it.hit } }
        ) {
          return@mapNotNull null
        }
        val matched = mutableSetOf<String>()
        val fields = mutableSetOf<String>()
        var score = 0.0
        for (term in terms) {
          for ((field, tokens) in entry.tokens) {
            val weight =
              tokens.maxOfOrNull { word ->
                when {
                  word == term -> 1.0
                  options.prefix && word.startsWith(term) -> 0.8
                  near(word, term, (options.fuzzy * term.length).roundToInt()) -> 0.5
                  else -> 0.0
                }
              } ?: 0.0
            if (weight > 0) {
              matched.add(term)
              fields.add(field)
              score += weight * (options.boost[field] ?: 1.0)
            }
          }
        }
        if (matched.size * 2 < terms.size) return@mapNotNull null
        if (terms.size > 1 && entry.texts.values.any { it.contains(terms.joinToString(" "), true) }) score *= 2.5
        SearchHit(id, score, entry.doc, matched, fields)
      }
    val all = hits.filter { it.terms.size == terms.size }
    return all.ifEmpty { hits }.sortedByDescending { it.score }.take(query.limit ?: Int.MAX_VALUE)
  }
}
