package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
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
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import io.ktor.http.Url
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

enum class BillingPeriod { Month, Year }

data class TierPrice(
  val period: BillingPeriod,
  val price: String,
  val stripePriceId: String?,
  val savings: String? = null,
)

data class BillingTier(
  val key: String,
  val name: String,
  val prices: List<TierPrice>,
  val limits: JsonObject,
  val perSeat: Boolean = false,
)

data class BillingStatus(
  val planKey: String,
  val category: String,
  val name: String,
  val isFree: Boolean,
  val limits: JsonObject,
)

sealed interface Checkout {
  data class Redirect(
    val url: String,
  ) : Checkout

  data class Updated(
    val subscription: JsonObject?,
  ) : Checkout
}

interface BillingProvider {
  suspend fun tiers(): List<BillingTier>

  suspend fun status(): BillingStatus

  suspend fun cancel(): Boolean

  suspend fun checkout(priceId: String): Checkout
}

val billingKey = Key<BillingProvider>("billing")

internal fun checkoutTarget(raw: String): String? {
  val value = raw.trim()
  if (value.any { it.isWhitespace() || it.isISOControl() || it == '\\' }) return null
  if (value.startsWith("/")) return value.takeUnless { it.startsWith("//") }
  if (!Regex("^https?://[^/?#]+", RegexOption.IGNORE_CASE).containsMatchIn(value)) return null
  val url = runCatching { Url(value) }.getOrNull() ?: return null
  return value.takeIf { url.protocol.name in setOf("https", "http") && url.host.isNotEmpty() && url.user == null && url.password == null }
}

private fun JsonObject.string(key: String) = get(key)?.jsonPrimitive?.contentOrNull

private fun JsonObject.required(key: String) = requireNotNull(string(key)) { "Missing billing field $key" }

class HttpBilling(
  private val transport: Transport,
  private val token: () -> String? = { null },
) : BillingProvider {
  private suspend fun call(
    path: String,
    body: JsonObject? = null,
  ) = transport
    .send(
      if (body ==
        null
      ) {
        "GET"
      } else {
        "POST"
      },
      "billing/$path",
      body,
      token(),
    ).data

  override suspend fun tiers() =
    call("tiers").getValue("data").jsonArray.map { entry ->
      val tier = entry.jsonObject
      val prices =
        tier.getValue("prices").jsonArray.map { item ->
          val p = item.jsonObject
          val period =
            when (p.required("period")) {
              "month" -> BillingPeriod.Month
              "year" -> BillingPeriod.Year
              else -> error("Unsupported billing period")
            }
          TierPrice(period, p.required("price"), p.string("stripePriceId"), p.string("savings"))
        }
      BillingTier(
        tier.required("key"),
        tier.required("name"),
        prices,
        tier["limits"] as? JsonObject ?: JsonObject(emptyMap()),
        tier["perSeat"]?.jsonPrimitive?.booleanOrNull == true,
      )
    }

  override suspend fun status(): BillingStatus {
    val plan = call("status")
    return BillingStatus(
      plan.required("planKey"),
      plan.required("category"),
      plan.required("name"),
      plan.getValue("isFree").jsonPrimitive.booleanOrNull ?: error("Missing isFree"),
      plan.getValue("limits").jsonObject,
    )
  }

  override suspend fun checkout(priceId: String): Checkout {
    require(priceId.isNotBlank())
    val result = call("checkout", buildJsonObject { put("priceId", priceId) })
    val target = result.string("checkoutUrl")?.let { checkoutTarget(it) }
    if (target != null) return Checkout.Redirect(target)
    check(result["updated"]?.jsonPrimitive?.booleanOrNull == true) { "Checkout did not return a valid result" }
    return Checkout.Updated(result["subscription"] as? JsonObject)
  }

  override suspend fun cancel() = call("cancel", buildJsonObject {})["canceled"]?.jsonPrimitive?.booleanOrNull == true
}

private fun limitValue(
  limit: JsonElement,
  locale: String,
): String {
  if (limit == JsonNull) return "—"
  if (limit !is JsonPrimitive) return limit.toString()
  if (limit.isString) return limit.content
  limit.booleanOrNull?.let { return if (it) "✓" else "—" }
  val value = limit.doubleOrNull ?: return "—"
  return if (value >= 999999) "∞" else localizedNumber(value, null, locale, false)
}

@Composable
fun MoleculePricingPage(
  billing: BillingProvider,
  navigate: (String) -> Unit,
  onUpdated: () -> Unit,
  tiers: List<BillingTier>? = null,
  showPeriodToggle: Boolean = true,
  defaultPeriod: BillingPeriod = BillingPeriod.Month,
  heading: String = t("pricingPage.heading", "Choose your plan"),
  renderLimits: (@Composable (JsonObject) -> Unit)? = null,
  featured: String? = null,
  headlineFont: androidx.compose.ui.text.font.FontFamily? = null,
  billingStyle: Boolean = false,
  onCheckout: (suspend (BillingTier, TierPrice) -> Unit)? = null,
) {
  var plans by remember(billing, tiers) { mutableStateOf(tiers) }
  var failed by remember(billing, tiers) { mutableStateOf(false) }
  var period by remember { mutableStateOf(defaultPeriod) }
  var busy by remember { mutableStateOf(false) }
  var checkoutError by remember { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  LaunchedEffect(billing, tiers) {
    if (tiers == null) {
      try {
        plans = billing.tiers()
      } catch (
        error: CancellationException,
      ) {
        throw error
      } catch (_: Exception) {
        failed = true
      }
    }
  }
  val rows = plans
  if (rows == null) {
    if (failed) {
      Text(
        t("pricingPage.error", "Could not load pricing. Try again later."),
      )
    } else {
      Text(t("pricingPage.loading", "Loading plans…"))
    }
    return
  }
  val gap = LocalTokens.current.gap
  val locale = LocalStrings.current.language
  Column(verticalArrangement = Arrangement.spacedBy(gap)) {
    if (heading.isNotEmpty()) Text(heading, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
    if (showPeriodToggle && rows.any { tier -> tier.prices.any { it.period == BillingPeriod.Year } }) {
      val label = t("pricingPage.periodToggle.label", "Billing period")
      Row(Modifier.semantics { contentDescription = label }, horizontalArrangement = Arrangement.spacedBy(gap)) {
        FilterChip(
          period == BillingPeriod.Month,
          { period = BillingPeriod.Month },
          { Text(t("pricingPage.periodToggle.monthly", "Monthly")) },
        )
        FilterChip(period == BillingPeriod.Year, { period = BillingPeriod.Year }, { Text(t("pricingPage.periodToggle.yearly", "Yearly")) })
      }
    }
    MoleculeCardGrid(
      rows.map { tier ->
        @Composable {
          val price = tier.prices.firstOrNull { it.period == period } ?: tier.prices.firstOrNull()
          val id = price?.stripePriceId
          Card {
            Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
              if (tier.key == featured) Text(t("billing.pricing.mostPopular", "Most popular"))
              Text(tier.name, style = MaterialTheme.typography.titleLarge, fontFamily = headlineFont)
              Text(price?.price ?: "—")
              if (billingStyle && price != null) {
                val monthly = price.period == BillingPeriod.Month
                Text(if (monthly) t("billing.pricing.period.month", "per month") else t("billing.pricing.period.year", "per year"))
                Text(
                  if (monthly) t("billing.pricing.billed.month", "Billed monthly") else t("billing.pricing.billed.year", "Billed annually"),
                )
              }
              if (tier.perSeat) Text(t("pricingPage.perSeat", "per seat"))
              price?.savings?.let { Text(it) }
              if (renderLimits != null) {
                renderLimits(tier.limits)
              } else {
                tier.limits.forEach { (key, value) ->
                  val label = if (billingStyle) t("billing.pricing.limit." + key, limitLabel(key)) else key
                  Text(label, style = MaterialTheme.typography.labelSmall)
                  val display = limitValue(value, locale)
                  Text(if (billingStyle && display == "∞") t("billing.pricing.unlimited", "Unlimited") else display)
                }
              }
              Button({
                if (!busy && !id.isNullOrBlank()) {
                  busy = true
                  checkoutError = false
                  scope.launch {
                    try {
                      if (onCheckout != null) {
                        onCheckout(tier, price)
                      } else {
                        when (val result = billing.checkout(id)) {
                          is Checkout.Redirect -> navigate(requireNotNull(checkoutTarget(result.url)))
                          is Checkout.Updated -> onUpdated()
                        }
                      }
                    } catch (error: CancellationException) {
                      throw error
                    } catch (_: Exception) {
                      checkoutError = true
                    } finally {
                      busy = false
                    }
                  }
                }
              }, enabled = !busy && !id.isNullOrBlank()) {
                val upgrade = t("pricingPage.upgradeCta", "Upgrade to {{tierName}}", mapOf("tierName" to tier.name))
                Text(if (id.isNullOrBlank()) t("pricingPage.currentCta", "Current plan") else upgrade)
              }
            }
          }
        }
      },
    )
    if (checkoutError) {
      Text(
        t("pricingPage.checkoutError", "Could not start checkout. Please try again."),
        color = MaterialTheme.colorScheme.error,
      )
    }
  }
}

@Composable
fun MoleculePlanUpdatedPage(
  planName: String? = null,
  cta: PlanAction? = null,
  navigate: (String) -> Unit = {},
) {
  val title =
    if (planName.isNullOrBlank()) {
      t("pricingPage.planUpdated.heading", "Your plan has been updated")
    } else {
      t(
        "pricingPage.planUpdated.headingNamed",
        "You're now on the {{planName}} plan",
        mapOf("planName" to planName),
      )
    }
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    Text(title, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
    Text(
      t("pricingPage.planUpdated.body", "Thanks for upgrading. Your new plan is active immediately and a receipt has been emailed to you."),
    )
    if (cta !=
      null
    ) {
      Button({ if (cta.href != null) checkoutTarget(cta.href)?.let(navigate) else cta.onClick?.invoke() }) { Text(cta.label) }
    }
  }
}

@Composable
fun MoleculeHome(account: Account?) {
  val greeting = t("home.greeting", "Hello, ")
  val target = account?.name?.takeIf { it.isNotEmpty() } ?: account?.email?.takeIf { it.isNotEmpty() } ?: t("home.world", "World")
  Text(
    "$greeting$target!",
    Modifier.fillMaxWidth().semantics {
      heading()
    },
    style = MaterialTheme.typography.headlineLarge,
    textAlign = androidx.compose.ui.text.style.TextAlign.Center,
  )
}
