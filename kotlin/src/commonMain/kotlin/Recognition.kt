package dev.molecule
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.Dp
import kotlin.math.abs
import kotlin.math.roundToLong

enum class ReputationLevel { Newcomer, Contributor, Trusted, Veteran, Legend }

data class ReputationThresholds(
  val contributor: Int = 100,
  val trusted: Int = 500,
  val veteran: Int = 2000,
  val legend: Int = 10000,
)

fun levelForScore(
  score: Double,
  thresholds: ReputationThresholds = ReputationThresholds(),
) = when {
  score >= thresholds.legend -> ReputationLevel.Legend
  score >= thresholds.veteran -> ReputationLevel.Veteran
  score >= thresholds.trusted -> ReputationLevel.Trusted
  score >= thresholds.contributor -> ReputationLevel.Contributor
  else -> ReputationLevel.Newcomer
}

fun reputationScore(score: Double): String {
  if (!score.isFinite()) return "0"
  val sign = if (score < 0) "-" else ""
  val magnitude = abs(score)
  val (unit, suffix) =
    when {
      magnitude >= 1000000 -> 1000000 to "m"
      magnitude >= 1000 -> 1000 to "k"
      else -> return sign + magnitude.roundToLong()
    }
  val tenths = (magnitude / unit * 10).roundToLong()
  return sign + (tenths / 10) + (if (tenths % 10 == 0L) "" else ".${tenths % 10}") + suffix
}

@Composable
fun MoleculeReputationBadge(
  score: Double,
  level: ReputationLevel? = null,
  thresholds: ReputationThresholds = ReputationThresholds(),
  full: Boolean = false,
) {
  val colors = MaterialTheme.colorScheme
  val (label, color) =
    when (level ?: levelForScore(score, thresholds)) {
      ReputationLevel.Newcomer -> t("reputationBadge.level.newcomer", "Newcomer") to colors.secondary
      ReputationLevel.Contributor -> t("reputationBadge.level.contributor", "Contributor") to colors.onSurfaceVariant
      ReputationLevel.Trusted -> t("reputationBadge.level.trusted", "Trusted") to colors.primary
      ReputationLevel.Veteran -> t("reputationBadge.level.veteran", "Veteran") to colors.tertiary
      ReputationLevel.Legend -> t("reputationBadge.level.legend", "Legend") to colors.primary
    }
  val formatted = reputationScore(score)
  val description = t("reputationBadge.aria", "{{score}} reputation, {{level}}", mapOf("score" to formatted, "level" to label))
  Column(Modifier.semantics { contentDescription = description }) {
    if (full) Text(t("reputationBadge.caption", "Reputation"), style = MaterialTheme.typography.labelSmall)
    Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
      Text(formatted, style = if (full) MaterialTheme.typography.headlineSmall else MaterialTheme.typography.labelLarge)
      Text(label, color = color)
    }
  }
}

data class EarnedBadge(
  val id: String,
  val name: String,
  val description: String? = null,
  val icon: String? = null,
  val earnedAt: String? = null,
  val image: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeBadgeShelf(
  badges: List<EarnedBadge>,
  limit: Int = 5,
  onClick: ((EarnedBadge?) -> Unit)? = null,
) {
  val visible = badges.take(limit.coerceAtLeast(0))
  val remaining = badges.size - visible.size
  val label = t("badgeShelf.aria", "{{count}} badges earned", mapOf("count" to badges.size.toString()))

  fun action(badge: EarnedBadge?) = if (onClick == null) Modifier else Modifier.clickable { onClick(badge) }
  Row(Modifier.semantics { contentDescription = label }, horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    visible.forEach { badge ->
      key(badge.id) {
        Box(
          action(badge).semantics {
            contentDescription = badge.name
            badge.description?.let { stateDescription = it }
          },
        ) {
          badge.image?.invoke() ?: Text(badge.icon ?: "*")
        }
      }
    }
    if (remaining > 0) {
      val more = t("badgeShelf.overflow.aria", "Show {{count}} more badges", mapOf("count" to remaining.toString()))
      Text("+$remaining", modifier = action(null).semantics { contentDescription = more })
    }
  }
}

fun readingFraction(
  scroll: Float,
  extent: Float,
  article: Boolean = false,
): Float =
  when {
    extent <= 0 -> if (article && scroll >= 0)1f else 0f
    else -> (scroll / extent).coerceIn(0f, 1f)
  }

data class ArticleBounds(
  val top: Int,
  val height: Int,
)

@Composable
fun MoleculeReadingProgressBar(
  scroll: ScrollState,
  modifier: Modifier = Modifier,
  article: ArticleBounds? = null,
  bottom: Boolean = false,
  thickness: Dp =
    LocalTokens.current.gap /
      4,
  color: Color = MaterialTheme.colorScheme.primary,
  content: @Composable () -> Unit,
) {
  val label = t("readingProgressBar.aria.label", "Reading progress")
  Box(modifier) {
    content()
    LinearProgressIndicator(
      progress = {
        if (article == null) {
          readingFraction(scroll.value.toFloat(), scroll.maxValue.toFloat())
        } else {
          readingFraction((scroll.value - article.top).toFloat(), (article.height - scroll.viewportSize).toFloat(), true)
        }
      },
      modifier =
        Modifier.align(if (bottom) Alignment.BottomCenter else Alignment.TopCenter).fillMaxWidth().height(thickness).semantics {
          contentDescription =
            label
        },
      color = color,
    )
  }
}
