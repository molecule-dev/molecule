package dev.molecule

import io.ktor.http.parseQueryString

sealed interface AccountLink {
  class Reset(
    val token: String,
  ) : AccountLink

  class OAuth(
    val provider: String,
    val code: String,
    val state: String,
  ) : AccountLink

  object Invalid : AccountLink
}

/** Limit credential-bearing deep links to the two routes owned by this app. */
fun accountLink(
  path: String,
  query: String,
  providers: Set<String>,
): AccountLink? {
  if (path != "/reset-password" && !path.startsWith("/oauth/")) return null
  val fields = runCatching { parseQueryString(query.removePrefix("?")) }.getOrNull() ?: return AccountLink.Invalid

  fun field(key: String) = fields.getAll(key)?.singleOrNull()?.takeIf { it.isNotBlank() }
  if (path == "/reset-password") return AccountLink.Reset(field("token").orEmpty())
  val provider = path.removePrefix("/oauth/")
  if (provider !in providers || !provider.matches(Regex("[a-zA-Z0-9_-]+"))) return AccountLink.Invalid
  return AccountLink.OAuth(provider, field("code") ?: return AccountLink.Invalid, field("state") ?: return AccountLink.Invalid)
}
