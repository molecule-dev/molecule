package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlin.math.roundToLong

@Composable
fun MoleculeBillingStatusBadge(
  billing: BillingProvider,
  showCancel: Boolean = true,
  onCanceled: () -> Unit = {},
) {
  var loading by remember(billing) { mutableStateOf(true) }
  var status by remember(billing) { mutableStateOf<BillingStatus?>(null) }
  var busy by remember(billing) { mutableStateOf(false) }
  var failed by remember(billing) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  LaunchedEffect(billing) {
    try {
      status = billing.status()
    } catch (
      error: CancellationException,
    ) {
      throw error
    } catch (_: Exception) {
      status = null
    } finally {
      loading = false
    }
  }
  if (loading) Text(t("billing.status.loading", "Loading…"))
  val current = status ?: return
  Column {
    Text(t("billing.status.currentPlan", "Current plan: {{tierName}}", mapOf("tierName" to current.name)))
    if (showCancel && !current.isFree) {
      Button({
        if (!busy) {
          busy = true
          failed = false
          scope.launch {
            val canceled =
              try {
                billing.cancel()
              } catch (
                error: CancellationException,
              ) {
                throw error
              } catch (_: Exception) {
                false
              } finally {
                busy = false
              }
            if (canceled) onCanceled() else failed = true
          }
        }
      }, enabled = !busy) { Text(t("billing.status.cancelCta", "Cancel subscription")) }
    }
    if (failed) Text(t("billing.status.cancelError", "Could not cancel. Please try again."), color = MaterialTheme.colorScheme.error)
  }
}

internal fun BillingTier.priceFor(period: BillingPeriod) = prices.firstOrNull { it.period == period } ?: prices.firstOrNull()

internal fun featuredTier(
  tiers: List<BillingTier>,
  period: BillingPeriod,
): String? {
  val amount = Regex("""\d+(?:[.,]\d+)?""")
  return tiers
    .filter { !it.priceFor(period)?.stripePriceId.isNullOrBlank() }
    .maxByOrNull {
      val label = it.priceFor(period)?.price.orEmpty()
      val quantity =
        amount
          .find(label)
          ?.value
          ?.replace(',', '.')
          ?.toDoubleOrNull() ?: 0.0
      (quantity * 100).roundToLong()
    }?.key
}

internal fun centerTier(
  tiers: List<BillingTier>,
  key: String?,
): List<BillingTier> {
  val index = tiers.indexOfFirst { it.key == key }
  if (index < 0 || tiers.size < 3) return tiers
  return tiers.toMutableList().apply { add(tiers.size / 2, removeAt(index)) }
}

internal fun limitLabel(key: String) =
  key.replace('_', ' ').replace(Regex("([a-z])([A-Z])"), "$1 $2").lowercase().replaceFirstChar {
    it.uppercase()
  }

@Composable
fun MoleculeBillingPage(
  billing: BillingProvider,
  authenticated: Boolean,
  navigate: (String) -> Unit,
  onUpdated: () -> Unit,
  period: BillingPeriod = BillingPeriod.Month,
  loginPath: String? = "/login",
  highlight: Boolean = true,
  popularTierKey: String? = null,
  heading: String = t("billing.pricing.heading", "Choose your plan"),
  subheading: String? = t("billing.pricing.subheading", "Pick the plan that fits how you work. Upgrade or downgrade any time."),
  headlineFont: FontFamily? = null,
  renderLimits: (@Composable (JsonObject) -> Unit)? = null,
) {
  var tiers by remember(billing) { mutableStateOf<List<BillingTier>?>(null) }
  var failed by remember(billing) { mutableStateOf(false) }
  LaunchedEffect(billing) {
    try {
      tiers = billing.tiers()
    } catch (error: CancellationException) {
      throw error
    } catch (_: Exception) {
      failed = true
    }
  }
  val rows = tiers
  if (rows == null) {
    if (failed) {
      Text(
        t("billing.pricing.error", "Could not load pricing. Try again later."),
      )
    } else {
      Text(t("billing.pricing.loading", "Loading plans…"))
    }
    return
  }
  val popular = if (highlight) popularTierKey ?: featuredTier(rows, period) else null
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Text(heading, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall, fontFamily = headlineFont)
    subheading?.let { Text(it) }
    MoleculePricingPage(
      billing,
      navigate,
      onUpdated,
      centerTier(rows, popular),
      false,
      period,
      "",
      renderLimits,
      featured = popular,
      headlineFont = headlineFont,
      billingStyle = true,
      onCheckout = { _, price ->
        val response =
          try {
            billing.checkout(requireNotNull(price.stripePriceId))
          } catch (error: RequestFailure) {
            val login = loginPath?.let { checkoutTarget(it) }
            if (error.status == 401 && !authenticated && login != null) {
              navigate(login)
              null
            } else {
              throw error
            }
          }
        when (response) {
          is Checkout.Redirect -> navigate(requireNotNull(checkoutTarget(response.url)))
          is Checkout.Updated -> onUpdated()
          null -> Unit
        }
      },
    )
    Text(t("billing.pricing.reassurance", "Cancel anytime · No credit card required to start"))
  }
}
