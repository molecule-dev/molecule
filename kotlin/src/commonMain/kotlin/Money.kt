package dev.molecule

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextDecoration
import kotlin.math.roundToInt

internal expect fun localizedNumber(
  amount: Double,
  currency: String?,
  locale: String?,
  compact: Boolean,
): String

fun formatCurrency(
  amount: Double,
  currency: String = "USD",
  locale: String? = null,
  compact: Boolean = false,
): String = if (amount.isFinite()) localizedNumber(amount, currency, locale, compact) else ""

fun formatCurrencyCompact(
  amount: Double,
  currency: String = "USD",
  locale: String? = null,
) = formatCurrency(amount, currency, locale, true)

enum class PriceSize { Small, Medium, Large, ExtraLarge }

@Composable
private fun PriceSize.style() =
  when (this) {
    PriceSize.Small -> MaterialTheme.typography.bodySmall
    PriceSize.Medium -> MaterialTheme.typography.bodyLarge
    PriceSize.Large -> MaterialTheme.typography.titleLarge
    PriceSize.ExtraLarge -> MaterialTheme.typography.headlineLarge
  }

@Composable
fun MoleculeCurrencyDisplay(
  amount: Double,
  originalAmount: Double? = null,
  currency: String = "USD",
  locale: String? = null,
  size: PriceSize = PriceSize.Medium,
  compact: Boolean = false,
  showSavings: Boolean = true,
  savingsLabel: ((Double, Int) -> String)? = null,
) {
  Row(
    horizontalArrangement =
      androidx.compose.foundation.layout.Arrangement
        .spacedBy(LocalTokens.current.gap),
  ) {
    Text(formatCurrency(amount, currency, locale, compact), style = size.style())
    if (originalAmount != null && amount.isFinite() && originalAmount.isFinite() && originalAmount > amount) {
      Text(
        formatCurrency(originalAmount, currency, locale, compact),
        style = MaterialTheme.typography.bodySmall,
        textDecoration = TextDecoration.LineThrough,
      )
      if (showSavings) {
        val saved = originalAmount - amount
        val pct = if (originalAmount > 0) (saved / originalAmount * 100).roundToInt() else 0
        Text(savingsLabel?.invoke(saved, pct) ?: "−$pct%", style = MaterialTheme.typography.labelSmall)
      }
    }
  }
}

enum class AmountType { Income, Expense, Transfer, Other }

@Composable
private fun AmountType.label() =
  when (this) {
    AmountType.Income -> t("amountInput.type.income", "Income")
    AmountType.Expense -> t("amountInput.type.expense", "Expense")
    AmountType.Transfer -> t("amountInput.type.transfer", "Transfer")
    AmountType.Other -> t("amountInput.type.other", "Other")
  }

@Composable
fun MoleculeAmountInput(
  amount: Double?,
  onAmountChange: (Double?) -> Unit,
  type: AmountType? = null,
  onTypeChange: ((AmountType) -> Unit)? = null,
  typeOptions: List<AmountType> = listOf(AmountType.Income, AmountType.Expense),
  typeLabels: Map<AmountType, String> = emptyMap(),
  currencySymbol: String = "$",
  label: String = t("amountInput.ariaLabel", "Amount"),
  size: PriceSize = PriceSize.Medium,
) {
  var draft by remember { mutableStateOf("") }
  val text = if (draft.toDoubleOrNull() == amount) draft else amount?.toString()?.removeSuffix(".0").orEmpty()
  Column {
    if (onTypeChange != null) {
      Row(Modifier.selectableGroup()) {
        typeOptions.forEach { option ->
          FilterChip(selected = option == type, onClick = { onTypeChange(option) }, label = { Text(typeLabels[option] ?: option.label()) })
        }
      }
    }
    OutlinedTextField(text, { input ->
      val raw = input.filter { it in '0'..'9' || it == '.' || it == '-' }
      val next = raw.toDoubleOrNull()
      if (raw in listOf("", "-", ".", "-.") || next?.isFinite() == true) {
        draft = raw
        if (raw != "." && raw != "-.") onAmountChange(next)
      }
    }, Modifier.fillMaxWidth(), singleLine = true, textStyle = size.style(), prefix = {
      Text(currencySymbol)
    }, label = { Text(label) }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal))
  }
}

@Composable
fun MoleculePriceRangeSlider(
  bounds: ClosedFloatingPointRange<Double>,
  value: ClosedFloatingPointRange<Double>,
  onChange: (ClosedFloatingPointRange<Double>) -> Unit,
  step: Double = 1.0,
  formatValue: (Double) -> String = {
    "$" +
      localizedNumber(it, null, null, false)
  },
  label: String? = null,
) {
  require(
    bounds.start < bounds.endInclusive && step > 0 && step.isFinite() && !value.isEmpty() && value.start in bounds &&
      value.endInclusive in bounds,
  )
  val minimum = t("priceRangeSlider.aria.minimum", "Minimum")
  val maximum = t("priceRangeSlider.aria.maximum", "Maximum")
  val range = bounds.start.toFloat()..bounds.endInclusive.toFloat()

  fun snap(v: Float) = (bounds.start + ((v - bounds.start) / step).roundToInt() * step).coerceIn(bounds)
  Column {
    if (label != null) Text(label, style = MaterialTheme.typography.labelMedium)
    Row {
      Text(formatValue(value.start))
      Slider(
        value.start.toFloat(),
        { onChange(snap(it).coerceAtMost(value.endInclusive)..value.endInclusive) },
        Modifier.weight(1f).semantics {
          contentDescription =
            minimum
        },
        valueRange = range,
      )
      Slider(
        value.endInclusive.toFloat(),
        { onChange(value.start..snap(it).coerceAtLeast(value.start)) },
        Modifier.weight(1f).semantics {
          contentDescription =
            maximum
        },
        valueRange = range,
      )
      Text(formatValue(value.endInclusive))
    }
  }
}
