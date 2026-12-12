package dev.molecule
import io.ktor.client.HttpClient
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.isSuccess

data class WebVttCue(
  val start: Double,
  val end: Double,
  val text: String,
)

private const val STAMP = """(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})"""
private val timing = Regex("""$STAMP[ \t]+-->[ \t]+$STAMP(?:[ \t].*)?""")

fun parseWebVtt(file: String): List<WebVttCue> {
  val blocks =
    file
      .removePrefix("\uFEFF")
      .replace("\r\n", "\n")
      .replace('\r', '\n')
      .trimEnd('\n')
      .split(Regex("\n{2,}"))
  if (!Regex("""WEBVTT(?:[ \t].*)?""").matches(blocks.first().substringBefore('\n')))return emptyList()
  val cues = mutableListOf<WebVttCue>()
  for (block in blocks.drop(1)) {
    val lines = block.lines()
    if (Regex("""^NOTE(?:[ \t]|$)""").containsMatchIn(lines.first()))continue
    val index = if ("-->" in lines.first())0 else 1
    val fields = timing.matchEntire(lines.getOrNull(index) ?: continue)?.groupValues ?: continue

    fun seconds(i: Int): Double {
      val hours = fields[i].ifEmpty { "0" }.toDoubleOrNull() ?: Double.NaN
      return hours * 3600 + fields[i + 1].toInt() * 60 + fields[i + 2].toInt() + fields[i + 3].toInt() / 1000.0
    }
    val start = seconds(1)
    val end = seconds(5)
    if (start < end && end.isFinite()) {
      cues.add(WebVttCue(start, end, lines.drop(index + 1).joinToString("\n")))
    }
  }
  return cues.sortedWith(compareBy<WebVttCue> { it.start }.thenByDescending { it.end })
}

fun activeWebVttText(
  cues: List<WebVttCue>,
  time: Double,
) = cues.filter { time >= it.start && time < it.end }.joinToString("\n") { it.text }

suspend fun HttpClient.loadWebVtt(url: String): List<WebVttCue> {
  val response = get(url)
  check(response.status.isSuccess()) { "Caption request failed with status ${response.status.value}" }
  return parseWebVtt(response.bodyAsText())
}
