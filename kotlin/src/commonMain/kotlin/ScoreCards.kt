package dev.molecule

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlin.math.roundToInt

enum class NpsTier(
  val tone: Tone,
) {
  Detractor(Tone.Error),
  Passive(Tone.Warning),
  Promoter(Tone.Success),
}

data class NpsBucket(
  val score: Int,
  val count: Int,
  val tier: NpsTier,
)

data class NpsResult(
  val buckets: List<NpsBucket>,
) {
  private fun count(tier: NpsTier) = buckets.filter { it.tier == tier }.sumOf { it.count }

  val detractors = count(NpsTier.Detractor)
  val passives = count(NpsTier.Passive)
  val promoters = count(NpsTier.Promoter)
  val total = detractors + passives + promoters
  val score = if (total == 0) 0 else ((promoters - detractors).toDouble() / total * 100).roundToInt()
}

fun computeNps(
  scores: Iterable<Number>,
  detractorMax: Int = 6,
  passiveMax: Int = 8,
): NpsResult {
  val counts = IntArray(11)
  for (item in scores) {
    val raw = item.toDouble()
    if (raw in 0.0..10.0 && raw % 1.0 == 0.0) counts[raw.toInt()]++
  }
  return NpsResult(
    counts.mapIndexed { score, count ->
      val tier =
        when {
          score <= detractorMax -> NpsTier.Detractor
          score <= passiveMax -> NpsTier.Passive
          else -> NpsTier.Promoter
        }
      NpsBucket(score, count, tier)
    },
  )
}

@Composable
fun MoleculeNpsDistribution(
  scores: Iterable<Number>,
  showScore: Boolean = true,
  detractorMax: Int = 6,
  passiveMax: Int = 8,
) {
  val data = computeNps(scores, detractorMax, passiveMax)
  val peak = data.buckets.maxOf { it.count }.coerceAtLeast(1)
  val total = mapOf("total" to data.total.toString())
  val label = t("nps-distribution.aria-label", "NPS distribution chart, {{total}} responses", total)
  val tokens = LocalTokens.current
  Column(Modifier.fillMaxWidth().semantics { contentDescription = label }) {
    if (showScore) {
      Text(t("nps-distribution.score.label", "NPS") + " " + data.score, style = MaterialTheme.typography.titleLarge)
      Text(t("nps-distribution.score.responses", "{{total}} responses", total))
    }
    for (bucket in data.buckets) {
      val tier = t("nps-distribution.tier." + bucket.tier.name.lowercase(), bucket.tier.name)
      val description =
        t(
          "nps-distribution.row.aria",
          "Score {{score}} ({{tier}}): {{count}}",
          mapOf("score" to bucket.score.toString(), "tier" to tier, "count" to bucket.count.toString()),
        )
      Row(
        Modifier.fillMaxWidth().semantics { contentDescription = description },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(tokens.gap),
      ) {
        Text(bucket.score.toString())
        LinearProgressIndicator(progress = {
          bucket.count.toFloat() / peak
        }, modifier = Modifier.weight(1f), color = tokens.color(bucket.tier.tone.key))
        Text(bucket.count.toString())
      }
    }
  }
}

enum class BiasBucket(
  val key: String,
  val fallback: String,
  val color: String,
) {
  FarLeft("farLeft", "Far left", "info"),
  Left("leftLeaning", "Left-leaning", "infoLight"),
  Center("center", "Center", "textSecondary"),
  Right("rightLeaning", "Right-leaning", "warningLight"),
  FarRight("farRight", "Far right", "error"),
}

enum class ReliabilityTier(
  val tone: Tone,
) {
  High(Tone.Success),
  Medium(Tone.Info),
  Low(Tone.Warning),
  Disputed(Tone.Error),
}

private fun bounded(
  value: Double,
  min: Double,
) = if (value.isNaN())min else value.coerceIn(min, 1.0)

fun biasToPercent(bias: Double) = (bounded(bias, -1.0) + 1) * 50

fun biasToBucket(bias: Double): BiasBucket {
  val b = bounded(bias, -1.0)
  return when {
    b <= -0.6 -> BiasBucket.FarLeft
    b <= -0.2 -> BiasBucket.Left
    b < 0.2 -> BiasBucket.Center
    b < 0.6 -> BiasBucket.Right
    else -> BiasBucket.FarRight
  }
}

fun reliabilityToTier(value: Double) =
  when {
    value >= 0.75 -> ReliabilityTier.High
    value >= 0.5 -> ReliabilityTier.Medium
    value >= 0.25 -> ReliabilityTier.Low
    else -> ReliabilityTier.Disputed
  }

@Composable
fun MoleculeBiasIndicator(
  bias: Double,
  reliability: Double? = null,
  compact: Boolean = false,
  sourceLabel: String? = null,
) {
  val tokens = LocalTokens.current
  val bucket = biasToBucket(bias)
  val title = t("biasIndicator.bias." + bucket.key, bucket.fallback)
  val tier = reliability?.let(::reliabilityToTier)
  val tierLabel = tier?.name?.lowercase()?.let { t("biasIndicator.reliability.$it", "Reliability: $it") }
  val description = listOfNotNull(title, tierLabel).joinToString(" — ")
  val palette = BiasBucket.entries.map { tokens.color(it.color) }
  val color = tokens.color(bucket.color)
  Column(Modifier.semantics { contentDescription = description }) {
    sourceLabel?.let { Text(it) }
    if (compact) {
      Box(Modifier.size(tokens.gap).background(color, CircleShape))
    } else {
      Canvas(Modifier.fillMaxWidth().height(tokens.gap)) {
        val r = minOf(size.width, size.height) / 2
        val to = size.width - r
        drawLine(Brush.horizontalGradient(palette), Offset(r, r), Offset(to, r), r, StrokeCap.Round)
        drawCircle(color, r, Offset(r + (to - r) * biasToPercent(bias).toFloat() / 100, r))
      }
      Text(title)
      if (tier != null && tierLabel != null) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(tokens.gap)) {
          Box(Modifier.size(tokens.gap).background(tokens.color(tier.tone.key), CircleShape))
          Text(tierLabel)
        }
      }
    }
  }
}

enum class LoyaltyTier {
  Bronze,
  Silver,
  Gold,
  Platinum,
  ;

  fun next() = entries.getOrNull(ordinal + 1)
}

fun loyaltyProgress(
  points: Int?,
  threshold: Int?,
): Float {
  if (points == null || threshold == null || threshold <= 0) return 0f
  return (points.toFloat() / threshold).coerceIn(0f, 1f)
}

enum class LoyaltySize(
  val scale: Float,
) {
  Small(0.75f),
  Medium(1f),
  Large(1.5f),
}

@Composable
private fun LoyaltyTier.label() = t("loyaltyTierBadge.tier." + name.lowercase(), name)

@Composable
fun MoleculeLoyaltyTierBadge(
  tier: LoyaltyTier,
  points: Int? = null,
  nextTierThreshold: Int? = null,
  nextTierLabel: String? = null,
  tierLabel: String? = null,
  size: LoyaltySize = LoyaltySize.Medium,
) {
  val label = tierLabel ?: tier.label()
  val next = tier.next()
  val description = t("loyaltyTierBadge.group", "{{tier}} tier", mapOf("tier" to label))
  val tokens = LocalTokens.current
  val colors = MaterialTheme.colorScheme
  Row(
    Modifier.semantics {
      contentDescription = description
    },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(tokens.gap),
  ) {
    Box(Modifier.size(tokens.control * size.scale).background(colors.primaryContainer, CircleShape), contentAlignment = Alignment.Center) {
      Text((tier.ordinal + 1).toString(), color = colors.onPrimaryContainer)
    }
    Column {
      Text(label, style = MaterialTheme.typography.titleMedium)
      if (next == null) {
        Text(t("loyaltyTierBadge.topTier", "Top tier reached"))
      } else if (points != null && nextTierThreshold != null && nextTierThreshold > 0) {
        val nextName = nextTierLabel ?: next.label()
        val remaining = (nextTierThreshold.toLong() - points).coerceAtLeast(0)
        val args = mapOf("next" to nextName, "remaining" to remaining.toString())
        val progress = t("loyaltyTierBadge.progress", "Progress to {{next}}", args)
        LinearProgressIndicator(progress = {
          loyaltyProgress(points, nextTierThreshold)
        }, modifier = Modifier.semantics { contentDescription = progress })
        Text(t("loyaltyTierBadge.remaining", "{{remaining}} to {{next}}", args))
      }
    }
  }
}

data class DefinitionField(
  val label: String,
  val value: String,
  val icon: (@Composable () -> Unit)? = null,
)

@Composable
fun MoleculeDefinitionList(
  fields: List<DefinitionField>,
  columns: Int = 1,
) {
  require(columns in 1..3)
  val gap = LocalTokens.current.gap
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    fields.chunked(columns).forEach { group ->
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
        for (field in group) {
          Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            field.icon?.invoke()
            Text(field.label, style = MaterialTheme.typography.labelMedium)
            Text(field.value)
          }
        }
        repeat(columns - group.size) { Box(Modifier.weight(1f)) }
      }
    }
  }
}

@Composable
fun MoleculeInfoCard(
  title: String,
  fields: List<DefinitionField>,
  columns: Int = 1,
  icon: (@Composable () -> Unit)? = null,
  actions: (@Composable () -> Unit)? = null,
) {
  MoleculeCard {
    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      icon?.invoke()
      Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge)
      actions?.invoke()
    }
    MoleculeDefinitionList(fields, columns)
  }
}
