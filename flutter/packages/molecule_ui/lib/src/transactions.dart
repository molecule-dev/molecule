import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'table_card.dart';

class TransactionRowData {
  const TransactionRowData({
    required this.id,
    required this.date,
    required this.description,
    required this.categoryKey,
    required this.categoryLabel,
    required this.account,
    required this.amount,
    this.isIncome,
  });
  final String id, categoryKey;
  final Object date;
  final Widget description, categoryLabel, account;
  final num amount;
  final bool? isIncome;
}

typedef CategoryStyle = ({Color background, Color foreground, IconData icon});

class TransactionsTable extends StatelessWidget {
  const TransactionsTable({
    super.key,
    required this.transactions,
    this.loading = false,
    this.error,
    this.onRetry,
    this.retryLabel,
    this.categoryStyles = const {},
    this.currency = 'USD',
    this.formatAmount,
    this.formatDate,
    this.onRowClick,
    this.headers = const {},
    this.emptyState,
    this.footer,
  });
  final List<TransactionRowData> transactions;
  final bool loading;
  final Widget? error, retryLabel, emptyState, footer;
  final VoidCallback? onRetry;
  final Map<String, CategoryStyle> categoryStyles;
  final String currency;
  final String Function(num)? formatAmount;
  final String Function(Object)? formatDate;
  final ValueChanged<TransactionRowData>? onRowClick;
  final Map<String, Widget> headers;

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context),
        colors = Theme.of(context).colorScheme;
    if (loading) return const LinearProgressIndicator();
    if (error != null)
      return Semantics(
        liveRegion: true,
        child: Wrap(
          children: [
            error!,
            if (onRetry != null)
              TextButton(
                onPressed: onRetry,
                child:
                    retryLabel ??
                    Text(
                      t(
                        'transactionsTable.label.retry',
                        defaultValue: 'Try again',
                      ),
                    ),
              ),
          ],
        ),
      );
    if (transactions.isEmpty && emptyState != null) return emptyState!;
    final locale = Localizations.localeOf(context).toString();
    final money = NumberFormat.simpleCurrency(name: currency, locale: locale);
    String date(Object raw) {
      if (formatDate != null) return formatDate!(raw);
      final parsed = raw is DateTime ? raw : DateTime.tryParse(raw.toString());
      if (parsed == null) return '';
      return DateFormat.yMMMd(
        DateFormat.localeExists(locale) ? locale : 'en_US',
      ).format(parsed.toLocal());
    }

    Widget header(String key, String text) =>
        headers[key] ??
        Text(t('transactionsTable.header.$key', defaultValue: text));
    CategoryStyle? style(TransactionRowData r) =>
        categoryStyles[r.categoryKey.toLowerCase()];
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        DataTableCard<TransactionRowData>(
          rows: transactions,
          rowKey: (r) => r.id,
          onRowClick: onRowClick,
          columns: [
            TableColumn(
              'date',
              header('date', 'Date'),
              (r) => Text(date(r.date)),
            ),
            TableColumn(
              'description',
              header('description', 'Description'),
              (r) => Row(
                mainAxisSize: MainAxisSize.min,
                spacing: theme.smallGap,
                children: [
                  Icon(style(r)?.icon ?? Icons.receipt_long),
                  r.description,
                ],
              ),
            ),
            TableColumn(
              'category',
              header('category', 'Category'),
              (r) => Chip(
                backgroundColor: style(r)?.background,
                labelStyle: Theme.of(context).textTheme.labelMedium
                    ?.copyWith(color: style(r)?.foreground),
                label: r.categoryLabel,
              ),
            ),
            TableColumn(
              'account',
              header('account', 'Account'),
              (r) => r.account,
            ),
            TableColumn('amount', header('amount', 'Amount'), (r) {
              final income = r.isIncome ?? r.amount >= 0;
              final formatted =
                  formatAmount?.call(r.amount) ??
                  (r.amount.isFinite ? money.format(r.amount.abs()) : '');
              return Text(
                formatted.isEmpty ? '' : '${income ? '+' : '-'}$formatted',
                style: Theme.of(context).textTheme.labelLarge?.copyWith(
                  color: income ? colors.primary : colors.onSurface,
                ),
              );
            }),
          ],
        ),
        ?footer,
      ],
    );
  }
}
