package dev.molecule
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import dev.molecule.resources.Res
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.float
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

data class OAuthLayer(
  val path: Path,
  val fill: Color?,
  val opacity: Float,
)

data class OAuthIdentity(
  val label: String,
  val key: String,
  val background: Color,
  val foreground: Color,
  val border: Color?,
  val brand: List<OAuthLayer>,
  val mono: List<OAuthLayer>,
)

internal fun brandColor(hex: String): Color {
  val digits = hex.drop(1)
  val expanded = if (digits.length == 3)digits.map { "$it$it" }.joinToString("") else digits
  require(expanded.length == 6)
  return Color(0xff000000L or expanded.toLong(16))
}

suspend fun oauthIdentities(): Map<String, OAuthIdentity> {
  val json = Json.parseToJsonElement(Res.readBytes("files/oauth.json").decodeToString()).jsonObject
  return json.mapValues { (_, value) ->
    val entry = value.jsonObject

    fun field(key: String) = entry.getValue(key).jsonPrimitive.content

    fun layers(key: String) =
      entry.getValue(key).jsonArray.map {
        val layer = it.jsonObject
        OAuthLayer(
          PathParser().parsePathString(layer.getValue("path").jsonPrimitive.content).toPath(),
          layer["fill"]?.jsonPrimitive?.content?.let(::brandColor),
          layer.getValue("alpha").jsonPrimitive.float,
        )
      }
    OAuthIdentity(
      field("name"),
      field("key"),
      brandColor(field("background")),
      brandColor(field("color")),
      entry["borderColor"]?.jsonPrimitive?.content?.let(::brandColor),
      layers("brand"),
      layers("mono"),
    )
  }
}

@Composable
fun MoleculeOAuthLogo(
  identity: OAuthIdentity?,
  modifier: Modifier = Modifier,
  size: Dp = LocalTokens.current.control / 2,
  mono: Boolean = false,
  ariaLabel: String? = identity?.label,
  fallback: (@Composable () -> Unit)? = null,
) {
  if (identity == null) {
    fallback?.invoke()
    return
  }
  val current = LocalContentColor.current
  val label = if (ariaLabel == null)Modifier else Modifier.semantics { contentDescription = ariaLabel }
  Canvas(modifier.size(size).then(label)) {
    scale(this.size.minDimension / 24f, Offset.Zero) {
      for (layer in if (mono)identity.mono else identity.brand) {
        drawPath(layer.path, layer.fill ?: current, alpha = layer.opacity)
      }
    }
  }
}

enum class OAuthLayout { Horizontal, Vertical, Grid }

@Composable
fun MoleculeOAuthButtons(
  providers: List<String>,
  onSelect: (suspend (String) -> Unit)? = null,
  onSuccess: (String) -> Unit = {},
  onFailure: (String, Exception) -> Unit = { _, _ -> },
  layout: OAuthLayout = OAuthLayout.Horizontal,
  columns: Int = 2,
  iconSize: Dp = LocalTokens.current.control / 2,
  mono: Boolean = false,
  brandButtons: Boolean = false,
  showLabels: Boolean = false,
) {
  if (providers.isEmpty())return
  require(columns > 0)
  val catalog by produceState<Map<String, OAuthIdentity>?>(null) { value = oauthIdentities() }
  val identities = catalog ?: return
  val scope = rememberCoroutineScope()
  var busy by remember { mutableStateOf(false) }
  val group = t("oauthButtons.groupLabel", "Continue with another account")
  val gap = LocalTokens.current.gap
  val count =
    when (layout) {
      OAuthLayout.Horizontal -> Int.MAX_VALUE
      OAuthLayout.Vertical -> 1
      OAuthLayout.Grid -> columns
    }
  FlowRow(
    Modifier.semantics { contentDescription = group },
    maxItemsInEachRow = count,
    horizontalArrangement = Arrangement.spacedBy(gap),
    verticalArrangement = Arrangement.spacedBy(gap),
  ) {
    for (id in providers.distinct()) {
      val identity = identities[id]
      val name =
        if (identity == null) {
          t("oauthButtons.provider.fallback", "{{provider}}", mapOf("provider" to id.replaceFirstChar { it.uppercase() }))
        } else {
          t(identity.key, identity.label)
        }
      val label = t("oauthButtons.continueWith", "Continue with {{provider}}", mapOf("provider" to name))
      val colors =
        if (brandButtons && identity != null) {
          ButtonDefaults.outlinedButtonColors(containerColor = identity.background, contentColor = identity.foreground)
        } else {
          ButtonDefaults.outlinedButtonColors()
        }
      val border =
        if (brandButtons && identity?.border != null) {
          BorderStroke(gap / 16, identity.border)
        } else {
          ButtonDefaults.outlinedButtonBorder(enabled = !busy)
        }
      OutlinedButton(
        modifier = Modifier.semantics { contentDescription = label },
        enabled = !busy && onSelect != null,
        colors = colors,
        border = border,
        onClick = {
          if (!busy && onSelect != null) {
            busy = true
            scope.launch {
              try {
                onSelect(id)
                onSuccess(id)
              } catch (cancelled: CancellationException) {
                throw cancelled
              } catch (failure: Exception) {
                onFailure(id, failure)
              } finally {
                busy = false
              }
            }
          }
        },
      ) {
        Row(horizontalArrangement = Arrangement.spacedBy(gap), verticalAlignment = Alignment.CenterVertically) {
          MoleculeOAuthLogo(identity, size = iconSize, mono = mono || brandButtons, ariaLabel = null)
          if (showLabels || identity == null)Text(label)
        }
      }
    }
  }
}

@Composable
fun MoleculeOAuthDivider(label: String = t("oauthButtons.divider", "or")) {
  Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap), verticalAlignment = Alignment.CenterVertically) {
    HorizontalDivider(Modifier.weight(1f))
    Text(label)
    HorizontalDivider(Modifier.weight(1f))
  }
}

/** Complete the provider exchange in [authenticate] before reporting a successful login. */
@Composable
fun MoleculeOAuthSignIn(
  providers: List<String>,
  authenticate: suspend (String) -> Unit,
  onSuccess: () -> Unit = {},
  onError: (String) -> Unit = {},
  iconSize: Dp = LocalTokens.current.control / 2,
  mono: Boolean = false,
  showLabels: Boolean = false,
  dividerKey: String = "oauth.orContinueWith",
  dividerDefault: String = "or continue with",
  describeError: ((Exception) -> String)? = null,
) {
  if (providers.isEmpty()) return
  var error by remember(providers) { mutableStateOf<String?>(null) }
  val fallback = t("oauth.error.signIn", "Unable to sign in")
  Column {
    MoleculeOAuthDivider(t(dividerKey, dividerDefault))
    error?.let { Text(it, Modifier.semantics { liveRegion = LiveRegionMode.Assertive }, color = MaterialTheme.colorScheme.error) }
    MoleculeOAuthButtons(
      providers,
      onSelect = authenticate,
      onSuccess = {
        error = null
        onSuccess()
      },
      onFailure = { _, failure ->
        val message = describeError?.invoke(failure) ?: fallback
        error = message
        onError(message)
      },
      iconSize = iconSize,
      mono = mono,
      showLabels = showLabels,
    )
  }
}
