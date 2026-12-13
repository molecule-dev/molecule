package dev.molecule
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import kotlin.math.abs

data class TransactionRow(
  val id: String,
  val epochMillis: Long?,
  val description: String,
  val categoryKey: String,
  val categoryLabel: String,
  val account: String,
  val amount: Double,
  val isIncome: Boolean? = null,
) {
  fun formattedAmount(format: (Double) -> String): String {
    val number = format(amount)
    if (number.isEmpty()) return ""
    return (if (isIncome ?: (amount >= 0)) "+" else "-") + number
  }
}

data class CategoryStyle(
  val tone: Tone,
  val icon: ContentSlot? = null,
)

internal expect fun transactionDate(
  epoch: Long,
  locale: String,
): String

@Composable
fun MoleculeTransactionsTable(
  transactions: List<TransactionRow>,
  loading: Boolean = false,
  error: ContentSlot? = null,
  onRetry: (() -> Unit)? = null,
  retryLabel: String? = null,
  categoryStyles: Map<String, CategoryStyle> = emptyMap(),
  currency: String = "USD",
  formatAmount: ((Double) -> String)? = null,
  formatDate: ((Long) -> String)? = null,
  onRowClick: ((TransactionRow) -> Unit)? = null,
  headers: Map<String, String> = emptyMap(),
  emptyState: ContentSlot? = null,
  footer: ContentSlot? = null,
) {
  if (loading) {
    LinearProgressIndicator()
    return
  }
  if (error != null) {
    Column {
      error()
      if (onRetry != null) TextButton(onRetry) { Text(retryLabel ?: t("transactionsTable.label.retry", "Try again")) }
    }
    return
  }
  if (transactions.isEmpty() && emptyState != null) {
    emptyState()
    return
  }
  val locale = LocalStrings.current.language
  val money = formatAmount ?: { value: Double -> formatCurrency(abs(value), currency, locale) }
  val date = formatDate ?: { epoch: Long -> transactionDate(epoch, locale) }
  val columns =
    listOf(
      AdminTableColumn<TransactionRow>("date", headers["date"] ?: t("transactionsTable.header.date", "Date")) {
        Text(it.epochMillis?.let(date).orEmpty())
      },
      AdminTableColumn<TransactionRow>("description", headers["description"] ?: t("transactionsTable.header.description", "Description")) {
        val category = categoryStyles[it.categoryKey.lowercase()]
        Row(horizontalArrangement = Arrangement.spacedBy(LocalTokens.current.gap / 2)) {
          category?.icon?.invoke()
          Text(it.description)
        }
      },
      AdminTableColumn<TransactionRow>("category", headers["category"] ?: t("transactionsTable.header.category", "Category")) {
        MoleculeStatusBadge(it.categoryLabel, categoryStyles[it.categoryKey.lowercase()]?.tone ?: Tone.Neutral)
      },
      AdminTableColumn<TransactionRow>("account", headers["account"] ?: t("transactionsTable.header.account", "Account")) {
        Text(it.account)
      },
      AdminTableColumn<TransactionRow>("amount", headers["amount"] ?: t("transactionsTable.header.amount", "Amount"), Alignment.CenterEnd) {
        val income = it.isIncome ?: (it.amount >= 0)
        Text(it.formattedAmount(money), color = LocalTokens.current.color(if (income) "success" else "error"))
      },
    )
  MoleculeAdminTable(transactions, columns, { it.id }, onRowClick = onRowClick, footer = footer)
}
