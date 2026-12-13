package dev.molecule
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.CancellationException

data class PlanAction(
  val label: String,
  val href: String? = null,
  val onClick: (() -> Unit)? = null,
)

data class PricingPlan(
  val id: String,
  val name: String,
  val price: String,
  val interval: String? = null,
  val description: String? = null,
  val recommended: Boolean = false,
  val action: PlanAction? = null,
)

sealed interface PlanValue {
  data class Included(
    val available: Boolean,
  ) : PlanValue

  data class Label(
    val value: String,
  ) : PlanValue

  class Content(
    val render: ContentSlot,
  ) : PlanValue
}

data class PricingFeature(
  val label: String,
  val values: Map<String, PlanValue>,
  val groupHeading: String? = null,
)

@Composable
fun MoleculeSubscriptionPlanCard(
  plan: PricingPlan,
  features: List<ContentSlot>,
  navigate: (String) -> Unit,
  modifier: Modifier = Modifier,
  badge: ContentSlot? = null,
) {
  val gap = LocalTokens.current.gap
  val border = if (plan.recommended) BorderStroke(gap / 8, MaterialTheme.colorScheme.primary) else null
  Card(modifier, border = border) {
    Column(Modifier.padding(gap), verticalArrangement = Arrangement.spacedBy(gap / 2)) {
      if (badge != null) {
        badge()
      } else if (plan.recommended) {
        MoleculeStatusBadge(t("plan.recommended", "Recommended"), Tone.Primary)
      }
      Text(plan.name, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
      plan.description?.let { Text(it) }
      Text(plan.price, style = MaterialTheme.typography.headlineSmall)
      plan.interval?.let { Text(it) }
      features.forEach { it() }
      plan.action?.let { action ->
        Button(enabled = !action.href.isNullOrEmpty() || action.onClick != null, onClick = {
          val target = action.href
          if (!target.isNullOrEmpty()) navigate(target) else action.onClick?.invoke()
        }) { Text(action.label) }
      }
    }
  }
}

@Composable
fun MoleculePricingTable(
  plans: List<PricingPlan>,
  features: List<PricingFeature>,
  navigate: (String) -> Unit,
) {
  require(plans.distinctBy { it.id }.size == plans.size)
  val width = LocalTokens.current.width / 2
  val gap = LocalTokens.current.gap / 2
  val cell = Modifier.width(width).padding(gap)
  Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
    Row {
      Box(Modifier.width(width))
      for (plan in plans) MoleculeSubscriptionPlanCard(plan, emptyList(), navigate, cell)
    }
    for (feature in features) {
      feature.groupHeading?.let { Text(it, Modifier.padding(gap).semantics { heading() }, style = MaterialTheme.typography.titleMedium) }
      Row {
        Text(feature.label, cell)
        for (plan in plans) {
          Box(cell) {
            when (val value = feature.values[plan.id]) {
              is PlanValue.Label -> Text(value.value)
              is PlanValue.Included -> Text(if (value.available) "✓" else "—")
              is PlanValue.Content -> value.render()
              null -> Unit
            }
          }
        }
      }
    }
  }
}

enum class PaymentVerification { Pending, Confirmed, Failed }

@Composable
fun MoleculePlanUpdated(
  initialized: Boolean,
  navigate: (String) -> Unit,
  verifyPayment: suspend (String?) -> Boolean,
  provider: String? = null,
  verify: Boolean = true,
  receiptHref: String? = "/billing",
  actionHref: String = "/",
  actionLabel: String = t("planUpdated.returnHome", "Return home"),
  message: String = t("planUpdated.message", "Your plan has been updated."),
  thankYou: String = t("planUpdated.thankYou", "Thank you!"),
) {
  val check by rememberUpdatedState(verifyPayment)
  var attempt by remember { mutableIntStateOf(0) }
  var state by remember(initialized, provider, verify, attempt) { mutableStateOf(PaymentVerification.Pending) }
  LaunchedEffect(initialized, provider, verify, attempt) {
    if (initialized) {
      val confirmed =
        try {
          !verify || check(provider)
        } catch (cancelled: CancellationException) {
          throw cancelled
        } catch (_: Exception) {
          false
        }
      state = if (confirmed) PaymentVerification.Confirmed else PaymentVerification.Failed
    }
  }
  Column(verticalArrangement = Arrangement.spacedBy(LocalTokens.current.gap)) {
    when (state) {
      PaymentVerification.Pending -> CircularProgressIndicator()
      PaymentVerification.Failed -> {
        Text(t("planUpdated.verifyFailed", "We could not confirm your payment yet."))
        Button({ attempt++ }) { Text(t("planUpdated.retry", "Try again")) }
      }
      PaymentVerification.Confirmed -> {
        Text(message, Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineMedium)
        Text(thankYou)
        Button({ navigate(actionHref) }) { Text(actionLabel) }
        if (receiptHref != null) TextButton({ navigate(receiptHref) }) { Text(t("planUpdated.viewReceipt", "View receipt")) }
      }
    }
  }
}
