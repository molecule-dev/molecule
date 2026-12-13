package dev.molecule

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlin.math.abs
import kotlin.math.roundToLong

// ---------------------------------------------------------------------------
// 1. Analytics Feature (analytics-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

val LocalAnalyticsProvider = staticCompositionLocalOf<AnalyticsProvider?> { null }

@Composable
fun MoleculeAnalyticsProvider(
  provider: AnalyticsProvider,
  content: @Composable () -> Unit,
) {
  CompositionLocalProvider(LocalAnalyticsProvider provides provider, content = content)
}

@Composable
fun MoleculeAnalyticsRouteListener(
  pathname: String,
  search: String = "",
  url: String? = null,
  provider: AnalyticsProvider? = LocalAnalyticsProvider.current,
) {
  LaunchedEffect(provider, pathname, search, url) {
    if (provider == null) return@LaunchedEffect
    val fullPath = pathname + search
    try {
      provider.page(
        AnalyticsPage(
          path = fullPath,
          url = url ?: fullPath,
          name = pathname,
        ),
      )
    } catch (e: CancellationException) {
      throw e
    } catch (_: Exception) {
      // Analytics tracking is best-effort and must never crash composition.
    }
  }
}

@Composable
fun MoleculeTrackOnMount(
  eventName: String,
  properties: JsonObject = JsonObject(emptyMap()),
  key: Any? = eventName,
  provider: AnalyticsProvider? = LocalAnalyticsProvider.current,
) {
  LaunchedEffect(provider, key, eventName) {
    if (provider == null) return@LaunchedEffect
    try {
      provider.track(AnalyticsEvent(name = eventName, properties = properties))
    } catch (e: CancellationException) {
      throw e
    } catch (_: Exception) {
      // Best-effort tracking.
    }
  }
}

@Composable
fun MoleculeTrackClick(
  eventName: String,
  properties: JsonObject = JsonObject(emptyMap()),
  provider: AnalyticsProvider? = LocalAnalyticsProvider.current,
  onClick: () -> Unit = {},
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  val scope = rememberCoroutineScope()
  Box(
    modifier =
      modifier.clickable(role = Role.Button) {
        if (provider != null) {
          scope.launch {
            try {
              provider.track(AnalyticsEvent(name = eventName, properties = properties))
            } catch (e: CancellationException) {
              throw e
            } catch (_: Exception) {
              // Best-effort tracking.
            }
          }
        }
        onClick()
      },
  ) {
    content()
  }
}

data class AnalyticsMetricItem(
  val id: String,
  val label: String,
  val value: String,
  val deltaPct: Double? = null,
  val caption: String? = null,
)

data class AnalyticsFunnelStage(
  val id: String,
  val label: String,
  val count: Int,
  val colorTone: Tone = Tone.Primary,
)

fun computeFunnelConversion(stages: List<AnalyticsFunnelStage>): List<Double> {
  if (stages.isEmpty()) return emptyList()
  val baseline = stages.first().count
  if (baseline <= 0) return stages.map { 0.0 }
  return stages.map { stage ->
    ((stage.count.toDouble() / baseline.toDouble()) * 100.0).coerceIn(0.0, 100.0)
  }
}

private fun formatOneDecimalPercent(value: Double): String {
  val tenths = (value * 10.0).roundToLong()
  return "${tenths / 10}.${abs(tenths % 10)}%"
}

@Composable
fun MoleculeAnalyticsDashboard(
  title: String,
  metrics: List<AnalyticsMetricItem>,
  funnel: List<AnalyticsFunnelStage> = emptyList(),
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  val conversions = remember(funnel) { computeFunnelConversion(funnel) }
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
    if (metrics.isNotEmpty()) {
      FlowRow(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(gap),
        verticalArrangement = Arrangement.spacedBy(gap),
      ) {
        for (metric in metrics) {
          MoleculeCard {
            Text(metric.label, style = MaterialTheme.typography.labelMedium)
            Text(metric.value, style = MaterialTheme.typography.headlineSmall)
            metric.deltaPct?.let { delta ->
              MoleculeTrendChip(delta = delta)
            }
            metric.caption?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
          }
        }
      }
    }
    if (funnel.isNotEmpty()) {
      MoleculeCard {
        Text(
          t("analytics.funnel", "Conversion funnel"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleMedium,
        )
        funnel.forEachIndexed { index, stage ->
          val pct = conversions[index]
          MoleculeProgressBar(
            value = pct.toFloat(),
            max = 100f,
            label = "${stage.label} (${stage.count})",
            valueLabel = formatOneDecimalPercent(pct),
            color = stage.colorTone,
          )
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Billing Feature (billing-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class BillingInterval(
  val period: String,
) {
  Monthly("month"),
  Annual("year"),
}

data class BillingTierPrice(
  val interval: BillingInterval,
  val price: String,
  val priceId: String? = null,
  val savings: String? = null,
)

data class PricingBillingTier(
  val key: String,
  val name: String,
  val prices: List<BillingTierPrice>,
  val limits: Map<String, Any?> = emptyMap(),
  val description: String? = null,
  val perSeat: Boolean = false,
)

data class BillingSubscriptionStatus(
  val planKey: String,
  val category: String,
  val name: String,
  val limits: Map<String, Any?> = emptyMap(),
  val isFree: Boolean = false,
  val expiresAt: String? = null,
  val autoRenews: Boolean = true,
)

data class BillingPaymentMethod(
  val brand: String,
  val last4: String,
  val expMonth: Int,
  val expYear: Int,
)

data class BillingInvoice(
  val id: String,
  val date: String,
  val amount: String,
  val status: String,
  val downloadUrl: String? = null,
)

fun humanizeBillingLimitKey(key: String): String {
  if (key.isBlank()) return ""
  val withSpaces =
    buildString {
      key.forEachIndexed { index, ch ->
        when {
          ch == '_' -> append(' ')
          ch.isUpperCase() && index > 0 && key[index - 1].isLowerCase() -> {
            append(' ')
            append(ch.lowercaseChar())
          }
          else -> append(ch.lowercaseChar())
        }
      }
    }.trim()
  return withSpaces.replaceFirstChar { it.uppercaseChar() }
}

private fun formatGroupedInteger(value: Long): String {
  val negative = value < 0
  val digits = abs(value).toString()
  val grouped =
    buildString {
      val firstGroup = digits.length % 3
      digits.forEachIndexed { index, ch ->
        if (index > 0 && (index - firstGroup) % 3 == 0) append(',')
        append(ch)
      }
    }
  return if (negative) "-$grouped" else grouped
}

fun formatBillingLimitValue(
  value: Any?,
  unlimitedLabel: String = "Unlimited",
): String =
  when (value) {
    null -> "—"
    is Boolean -> if (value) "✓" else "—"
    is Int -> if (value >= 999_999) unlimitedLabel else formatGroupedInteger(value.toLong())
    is Long -> if (value >= 999_999L) unlimitedLabel else formatGroupedInteger(value)
    is Number -> {
      val asDouble = value.toDouble()
      if (asDouble >= 999_999.0) {
        unlimitedLabel
      } else if (asDouble == asDouble.toLong().toDouble()) {
        formatGroupedInteger(asDouble.toLong())
      } else {
        asDouble.toString()
      }
    }
    is String -> value
    else -> value.toString()
  }

fun parsePriceCents(price: String): Long {
  val cleaned = price.filter { it.isDigit() || it == '.' }
  if (cleaned.isEmpty()) return 0L
  val parsed = cleaned.toDoubleOrNull() ?: return 0L
  return (parsed * 100.0).roundToLong()
}

fun autoSelectPopularTierKey(
  tiers: List<PricingBillingTier>,
  interval: BillingInterval,
): String? {
  var bestKey: String? = null
  var bestCents = -1L
  for (tier in tiers) {
    val activePrice = tier.prices.firstOrNull { it.interval == interval } ?: tier.prices.firstOrNull() ?: continue
    if (activePrice.priceId.isNullOrBlank()) continue
    val cents = parsePriceCents(activePrice.price)
    if (cents > bestCents) {
      bestCents = cents
      bestKey = tier.key
    }
  }
  return bestKey
}

fun centerPopularBillingTier(
  tiers: List<PricingBillingTier>,
  popularKey: String?,
): List<PricingBillingTier> {
  if (popularKey == null || tiers.size < 3) return tiers
  val index = tiers.indexOfFirst { it.key == popularKey }
  if (index < 0) return tiers
  val targetIndex = tiers.size / 2
  if (index == targetIndex) return tiers
  val mutable = tiers.toMutableList()
  val item = mutable.removeAt(index)
  mutable.add(targetIndex, item)
  return mutable
}

fun isSafeBillingRedirectUrl(url: String): Boolean {
  val trimmed = url.trim()
  if (trimmed.isEmpty()) return false
  if (trimmed.startsWith("/")) {
    val second = trimmed.getOrNull(1)
    return second != '/' && second != '\\'
  }
  return trimmed.startsWith("https://", ignoreCase = true) || trimmed.startsWith("http://", ignoreCase = true)
}

@Composable
fun MoleculeBillingSubscriptionBadge(
  status: BillingSubscriptionStatus?,
  loading: Boolean = false,
  showCancel: Boolean = true,
  onCancel: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  if (loading) {
    Row(
      modifier,
      horizontalArrangement = Arrangement.spacedBy(gap / 2),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      CircularProgressIndicator()
      Text(t("billing.status.loading", "Loading…"))
    }
    return
  }
  if (status == null) return
  Row(
    modifier,
    horizontalArrangement = Arrangement.spacedBy(gap),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    MoleculeStatusBadge(
      label = status.name,
      kind = if (status.isFree) Tone.Neutral else Tone.Primary,
    )
    if (showCancel && !status.isFree && onCancel != null) {
      TextButton(onClick = onCancel) {
        Text(t("billing.status.cancel", "Cancel plan"))
      }
    }
  }
}

@Composable
fun MoleculeBillingOverview(
  status: BillingSubscriptionStatus,
  paymentMethod: BillingPaymentMethod? = null,
  invoices: List<BillingInvoice> = emptyList(),
  onUpgrade: (() -> Unit)? = null,
  onCancelSubscription: (() -> Unit)? = null,
  onUpdatePaymentMethod: (() -> Unit)? = null,
  onDownloadInvoice: ((BillingInvoice) -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var confirmingCancel by remember { mutableStateOf(false) }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    MoleculeCard {
      Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
          Text(
            t("billing.overview.currentPlan", "Current plan"),
            style = MaterialTheme.typography.labelMedium,
          )
          Text(status.name, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
          status.expiresAt?.let { expires ->
            val renewalLabel =
              if (status.autoRenews) {
                t("billing.overview.renewsOn", "Renews on {{date}}", mapOf("date" to expires))
              } else {
                t("billing.overview.expiresOn", "Ends on {{date}}", mapOf("date" to expires))
              }
            Text(renewalLabel, style = MaterialTheme.typography.bodySmall)
          }
        }
        MoleculeStatusBadge(
          label = if (status.isFree) t("billing.free", "Free") else status.category,
          kind = if (status.isFree) Tone.Neutral else Tone.Success,
        )
      }
      if (status.limits.isNotEmpty()) {
        HorizontalDivider()
        status.limits.forEach { (key, value) ->
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(humanizeBillingLimitKey(key), style = MaterialTheme.typography.bodyMedium)
            Text(
              formatBillingLimitValue(value, t("billing.pricing.unlimited", "Unlimited")),
              style = MaterialTheme.typography.labelLarge,
            )
          }
        }
      }
      Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
        if (onUpgrade != null) {
          Button(onClick = onUpgrade) {
            Text(t("billing.overview.upgrade", "Upgrade plan"))
          }
        }
        if (!status.isFree && onCancelSubscription != null) {
          OutlinedButton(onClick = { confirmingCancel = true }) {
            Text(t("billing.overview.cancelSubscription", "Cancel subscription"))
          }
        }
      }
    }

    if (paymentMethod != null || onUpdatePaymentMethod != null) {
      MoleculeCard {
        Text(
          t("billing.overview.paymentMethod", "Payment method"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleMedium,
        )
        if (paymentMethod != null) {
          val exp = "${paymentMethod.expMonth.toString().padStart(2, '0')}/${paymentMethod.expYear}"
          Text("${paymentMethod.brand} •••• ${paymentMethod.last4} ($exp)")
        } else {
          Text(t("billing.overview.noPaymentMethod", "No payment method on file."))
        }
        if (onUpdatePaymentMethod != null) {
          TextButton(onClick = onUpdatePaymentMethod) {
            Text(t("billing.overview.updatePayment", "Update payment method"))
          }
        }
      }
    }

    MoleculeCard {
      Text(
        t("billing.overview.invoices", "Invoice history"),
        Modifier.semantics { heading() },
        style = MaterialTheme.typography.titleMedium,
      )
      if (invoices.isEmpty()) {
        Text(t("billing.overview.noInvoices", "No invoices yet."))
      } else {
        invoices.forEachIndexed { index, invoice ->
          if (index > 0) HorizontalDivider()
          Row(
            Modifier.fillMaxWidth().padding(vertical = gap / 4),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Column {
              Text(invoice.date, style = MaterialTheme.typography.bodyMedium)
              Text(invoice.id, style = MaterialTheme.typography.bodySmall)
            }
            Text(invoice.amount, style = MaterialTheme.typography.titleSmall)
            MoleculeStatusBadge(
              label = invoice.status,
              kind =
                when (invoice.status.lowercase()) {
                  "paid" -> Tone.Success
                  "open", "pending" -> Tone.Warning
                  "failed", "void" -> Tone.Error
                  else -> Tone.Neutral
                },
            )
            if (onDownloadInvoice != null) {
              TextButton(onClick = { onDownloadInvoice(invoice) }) {
                Text(t("billing.overview.downloadInvoice", "Download"))
              }
            }
          }
        }
      }
    }
  }

  MoleculeConfirmDialog(
    open = confirmingCancel,
    title = t("billing.cancelDialog.title", "Cancel subscription?"),
    description = t("billing.cancelDialog.description", "You will retain access until the end of the current billing cycle."),
    confirmLabel = t("billing.cancelDialog.confirm", "Confirm cancellation"),
    onConfirm = {
      confirmingCancel = false
      onCancelSubscription?.invoke()
    },
    onClose = { confirmingCancel = false },
  )
}

// ---------------------------------------------------------------------------
// 3. Pricing Page Feature (pricing-page-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class PricingComparisonRow(
  val label: String,
  val valuesByTierKey: Map<String, String>,
)

@Composable
fun MoleculePricingTierPage(
  tiers: List<PricingBillingTier>,
  onSelectTier: (PricingBillingTier, BillingTierPrice) -> Unit,
  initialInterval: BillingInterval = BillingInterval.Monthly,
  showIntervalToggle: Boolean = true,
  popularTierKey: String? = null,
  autoHighlightPopular: Boolean = true,
  heading: String? = null,
  subheading: String? = null,
  comparisonRows: List<PricingComparisonRow> = emptyList(),
  currentPlanKey: String? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  var interval by remember(initialInterval) { mutableStateOf(initialInterval) }
  val hasAnnual = remember(tiers) { tiers.any { tier -> tier.prices.any { it.interval == BillingInterval.Annual } } }
  val resolvedPopularKey =
    remember(tiers, interval, popularTierKey, autoHighlightPopular) {
      when {
        popularTierKey != null -> popularTierKey
        autoHighlightPopular -> autoSelectPopularTierKey(tiers, interval)
        else -> null
      }
    }
  val orderedTiers = remember(tiers, resolvedPopularKey) { centerPopularBillingTier(tiers, resolvedPopularKey) }

  Column(
    modifier.fillMaxWidth(),
    verticalArrangement = Arrangement.spacedBy(gap),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    Text(
      heading ?: t("pricingPage.heading", "Choose your plan"),
      Modifier.semantics { heading() },
      style = MaterialTheme.typography.headlineMedium,
    )
    subheading?.let { Text(it, style = MaterialTheme.typography.bodyLarge) }

    if (showIntervalToggle && hasAnnual) {
      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
        FilterChip(
          selected = interval == BillingInterval.Monthly,
          onClick = { interval = BillingInterval.Monthly },
          label = { Text(t("pricingPage.monthly", "Monthly")) },
        )
        FilterChip(
          selected = interval == BillingInterval.Annual,
          onClick = { interval = BillingInterval.Annual },
          label = { Text(t("pricingPage.annual", "Annual")) },
        )
      }
    }

    FlowRow(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap, Alignment.CenterHorizontally),
      verticalArrangement = Arrangement.spacedBy(gap),
    ) {
      for (tier in orderedTiers) {
        val activePrice = tier.prices.firstOrNull { it.interval == interval } ?: tier.prices.firstOrNull()
        val isPopular = tier.key == resolvedPopularKey
        val isCurrent = tier.key == currentPlanKey
        val border = if (isPopular) BorderStroke(gap / 8, MaterialTheme.colorScheme.primary) else null
        Card(border = border) {
          Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
            Row(
              horizontalArrangement = Arrangement.spacedBy(gap / 2),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(tier.name, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
              if (isPopular) {
                MoleculeStatusBadge(t("pricingPage.popular", "Most popular"), Tone.Primary)
              }
            }
            tier.description?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
            if (activePrice != null) {
              val suffix =
                if (activePrice.interval == BillingInterval.Annual) {
                  t("billing.pricing.period.year", "per year")
                } else {
                  t("billing.pricing.period.month", "per month")
                }
              Text(activePrice.price, style = MaterialTheme.typography.headlineMedium)
              Text(
                if (tier.perSeat) "$suffix / seat" else suffix,
                style = MaterialTheme.typography.bodySmall,
              )
              activePrice.savings?.let { savings ->
                MoleculeStatusBadge(savings, Tone.Success)
              }
            }
            if (tier.limits.isNotEmpty()) {
              HorizontalDivider()
              tier.limits.forEach { (limitKey, limitVal) ->
                val formatted = formatBillingLimitValue(limitVal, t("billing.pricing.unlimited", "Unlimited"))
                val included = limitVal != false && limitVal != null
                Row(horizontalArrangement = Arrangement.spacedBy(gap / 2)) {
                  Text(if (included) "✓" else "—")
                  Text("${humanizeBillingLimitKey(limitKey)}: $formatted", style = MaterialTheme.typography.bodyMedium)
                }
              }
            }
            if (activePrice != null) {
              val ctaText =
                when {
                  isCurrent -> t("pricingPage.currentPlan", "Current plan")
                  activePrice.priceId.isNullOrBlank() -> t("pricingPage.freeTier", "Included")
                  else -> t("pricingPage.selectTier", "Choose {{name}}", mapOf("name" to tier.name))
                }
              val enabled = !isCurrent && !activePrice.priceId.isNullOrBlank()
              Button(onClick = { onSelectTier(tier, activePrice) }, enabled = enabled) {
                Text(ctaText)
              }
            }
          }
        }
      }
    }

    if (comparisonRows.isNotEmpty()) {
      MoleculeCard {
        Text(
          t("pricingPage.comparisonHeading", "Compare features"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleMedium,
        )
        Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
            Text(t("pricingPage.featureColumn", "Feature"), style = MaterialTheme.typography.labelLarge)
            for (tier in orderedTiers) {
              Text(tier.name, style = MaterialTheme.typography.labelLarge)
            }
          }
          HorizontalDivider()
          for (row in comparisonRows) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(gap)) {
              Text(row.label, style = MaterialTheme.typography.bodyMedium)
              for (tier in orderedTiers) {
                Text(row.valuesByTierKey[tier.key] ?: "—", style = MaterialTheme.typography.bodyMedium)
              }
            }
          }
        }
      }
    }
  }
}

@Composable
fun MoleculePricingPlanUpdatedCard(
  planName: String? = null,
  ctaLabel: String? = null,
  onCta: (() -> Unit)? = null,
  modifier: Modifier = Modifier,
) {
  val headingText =
    if (!planName.isNullOrBlank()) {
      t("pricingPage.planUpdatedNamed", "You are now on {{plan}}", mapOf("plan" to planName))
    } else {
      t("pricingPage.planUpdated", "Your plan has been updated")
    }
  MoleculeCard {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
      Text(headingText, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
      if (onCta != null) {
        Button(onClick = onCta) {
          Text(ctaLabel ?: t("pricingPage.continue", "Continue"))
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Home Page Feature (home-page-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

data class HomeFeatureItem(
  val id: String,
  val title: String,
  val description: String,
  val badge: String? = null,
)

data class HomeTestimonial(
  val id: String,
  val quote: String,
  val author: String,
  val role: String? = null,
)

@Composable
fun MoleculeHomeGreeting(
  userName: String? = null,
  userEmail: String? = null,
  modifier: Modifier = Modifier,
) {
  val target =
    userName?.takeIf { it.isNotBlank() }
      ?: userEmail?.takeIf { it.isNotBlank() }
      ?: t("home.world", "World")
  val greeting = t("home.greeting", "Hello, ")
  Text(
    text = "$greeting$target!",
    modifier = modifier.semantics { heading() },
    style = MaterialTheme.typography.headlineMedium,
  )
}

@Composable
fun MoleculeHomePage(
  heroTitle: String,
  heroSubtitle: String? = null,
  heroEyebrow: String? = null,
  primaryCtaLabel: String? = null,
  onPrimaryCta: (() -> Unit)? = null,
  secondaryCtaLabel: String? = null,
  onSecondaryCta: (() -> Unit)? = null,
  features: List<HomeFeatureItem> = emptyList(),
  testimonials: List<HomeTestimonial> = emptyList(),
  footerCtaTitle: String? = null,
  footerCtaLabel: String? = null,
  onFooterCta: (() -> Unit)? = null,
  userName: String? = null,
  modifier: Modifier = Modifier,
) {
  val gap = LocalTokens.current.gap
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    if (!userName.isNullOrBlank()) {
      MoleculeHomeGreeting(userName = userName)
    }

    MoleculeHeroSection(
      title = heroTitle,
      eyebrow = heroEyebrow,
      description = heroSubtitle,
      centered = true,
      primaryAction =
        if (!primaryCtaLabel.isNullOrBlank() && onPrimaryCta != null) {
          { Button(onClick = onPrimaryCta) { Text(primaryCtaLabel) } }
        } else {
          null
        },
      secondaryAction =
        if (!secondaryCtaLabel.isNullOrBlank() && onSecondaryCta != null) {
          { OutlinedButton(onClick = onSecondaryCta) { Text(secondaryCtaLabel) } }
        } else {
          null
        },
    )

    if (features.isNotEmpty()) {
      Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Text(
          t("home.featuresHeading", "Features"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleLarge,
        )
        FlowRow(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap),
          verticalArrangement = Arrangement.spacedBy(gap),
        ) {
          for (feature in features) {
            MoleculeCard {
              Row(
                horizontalArrangement = Arrangement.spacedBy(gap / 2),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                Text(feature.title, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
                feature.badge?.let { MoleculeStatusBadge(it, Tone.Info) }
              }
              Text(feature.description, style = MaterialTheme.typography.bodyMedium)
            }
          }
        }
      }
    }

    if (testimonials.isNotEmpty()) {
      Column(verticalArrangement = Arrangement.spacedBy(gap / 2)) {
        Text(
          t("home.socialProofHeading", "Trusted by teams"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleLarge,
        )
        FlowRow(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap),
          verticalArrangement = Arrangement.spacedBy(gap),
        ) {
          for (testimonial in testimonials) {
            MoleculeCard {
              Text("\"${testimonial.quote}\"", style = MaterialTheme.typography.bodyLarge)
              val attribution =
                listOfNotNull(testimonial.author, testimonial.role?.takeIf { it.isNotBlank() }).joinToString(" · ")
              Text(attribution, style = MaterialTheme.typography.labelMedium)
            }
          }
        }
      }
    }

    if (!footerCtaTitle.isNullOrBlank() && !footerCtaLabel.isNullOrBlank() && onFooterCta != null) {
      MoleculeCtaCard(
        title = footerCtaTitle,
        action = { Button(onClick = onFooterCta) { Text(footerCtaLabel) } },
      )
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Legal Pages Feature (legal-pages-{angular,react,solid,svelte,vue})
// ---------------------------------------------------------------------------

enum class LegalPageKind {
  Terms,
  Privacy,
  Cookie,
  AcceptableUse,
}

data class LegalPageSectionSpec(
  val id: String,
  val heading: String,
  val body: String,
)

data class LegalPageVersion(
  val version: String,
  val effectiveDate: String,
  val sections: List<LegalPageSectionSpec>,
)

@Composable
fun MoleculeLegalPage(
  kind: LegalPageKind,
  title: String,
  versions: List<LegalPageVersion>,
  selectedVersion: String? = null,
  onVersionSelect: ((String) -> Unit)? = null,
  appName: String? = null,
  eyebrow: String? = null,
  onPrint: (() -> Unit)? = null,
  onAccept: ((LegalPageVersion) -> Unit)? = null,
  accepted: Boolean = false,
  modifier: Modifier = Modifier,
) {
  require(versions.isNotEmpty()) { "MoleculeLegalPage requires at least one version" }
  val gap = LocalTokens.current.gap
  var internalVersion by remember(versions) { mutableStateOf(versions.first().version) }
  val currentVersionId = selectedVersion ?: internalVersion
  val activeVersion = versions.firstOrNull { it.version == currentVersionId } ?: versions.first()
  var activeSectionId by remember(activeVersion.version) { mutableStateOf(activeVersion.sections.firstOrNull()?.id) }

  val kindBadge =
    when (kind) {
      LegalPageKind.Terms -> t("legal.kind.terms", "Terms of Service")
      LegalPageKind.Privacy -> t("legal.kind.privacy", "Privacy Policy")
      LegalPageKind.Cookie -> t("legal.kind.cookie", "Cookie Policy")
      LegalPageKind.AcceptableUse -> t("legal.kind.acceptableUse", "Acceptable Use")
    }

  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(gap)) {
    Column(verticalArrangement = Arrangement.spacedBy(gap / 4)) {
      Row(horizontalArrangement = Arrangement.spacedBy(gap / 2), verticalAlignment = Alignment.CenterVertically) {
        Text(eyebrow ?: t("nav.legal", "Legal"), style = MaterialTheme.typography.labelLarge)
        MoleculeStatusBadge(kindBadge, Tone.Info)
      }
      Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium)
      val metaParts =
        listOfNotNull(
          appName?.takeIf { it.isNotBlank() },
          t("legal.effectiveDate", "Effective {{date}}", mapOf("date" to activeVersion.effectiveDate)),
          "v${activeVersion.version}",
        )
      Text(metaParts.joinToString(" · "), style = MaterialTheme.typography.bodySmall)
    }

    Row(
      Modifier.fillMaxWidth(),
      horizontalArrangement = Arrangement.spacedBy(gap),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      if (versions.size > 1) {
        MoleculeSelect(
          label = t("legal.versionLabel", "Version {{version}}", mapOf("version" to activeVersion.version)),
          options = versions.map { "v${it.version} (${it.effectiveDate})" },
        ) { index ->
          val chosen = versions[index].version
          if (selectedVersion == null) internalVersion = chosen
          onVersionSelect?.invoke(chosen)
        }
      }
      if (onPrint != null) {
        OutlinedButton(onClick = onPrint) {
          Text(t("legal.print", "Print"))
        }
      }
      if (onAccept != null) {
        Button(onClick = { onAccept(activeVersion) }, enabled = !accepted) {
          Text(if (accepted) t("legal.accepted", "Accepted") else t("legal.accept", "Accept"))
        }
      }
    }

    if (activeVersion.sections.isNotEmpty()) {
      MoleculeCard {
        Text(
          t("legal.tableOfContents", "Table of contents"),
          Modifier.semantics { heading() },
          style = MaterialTheme.typography.titleSmall,
        )
        FlowRow(
          Modifier.fillMaxWidth(),
          horizontalArrangement = Arrangement.spacedBy(gap / 2),
          verticalArrangement = Arrangement.spacedBy(gap / 2),
        ) {
          activeVersion.sections.forEachIndexed { index, section ->
            FilterChip(
              selected = activeSectionId == section.id,
              onClick = { activeSectionId = section.id },
              label = { Text("${index + 1}. ${section.heading}") },
            )
          }
        }
      }
    }

    for (section in activeVersion.sections) {
      val highlighted = activeSectionId == section.id
      val border = if (highlighted) BorderStroke(gap / 8, MaterialTheme.colorScheme.primary) else null
      Card(Modifier.fillMaxWidth(), border = border) {
        Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
          Text(section.heading, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
          Text(section.body, style = MaterialTheme.typography.bodyMedium)
        }
      }
    }
  }
}
