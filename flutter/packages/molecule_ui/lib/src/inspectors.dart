import 'dart:convert';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum RequestMethod { get, post, put, patch, delete, head, options }

typedef RequestHeader = ({String key, String value});

class InspectorResponse {
  const InspectorResponse({
    required this.statusCode,
    required this.body,
    this.statusText,
    this.durationMs,
    this.headers = const [],
  });
  final int statusCode;
  final String body;
  final String? statusText;
  final num? durationMs;
  final List<RequestHeader> headers;
}

class _Field extends StatefulWidget {
  const _Field(
    this.value,
    this.label,
    this.changed, {
    this.lines = 1,
    this.hint,
  });
  final String value, label;
  final String? hint;
  final ValueChanged<String> changed;
  final int lines;
  @override
  State<_Field> createState() => _FieldState();
}

class _FieldState extends State<_Field> {
  late final controller = TextEditingController(text: widget.value);
  @override
  void didUpdateWidget(_Field oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (controller.text != widget.value)
      controller.value = TextEditingValue(
        text: widget.value,
        selection: TextSelection.collapsed(offset: widget.value.length),
      );
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => TextField(
    controller: controller,
    autocorrect: false,
    enableSuggestions: false,
    enableIMEPersonalizedLearning: false,
    maxLines: widget.lines,
    onChanged: widget.changed,
    decoration: InputDecoration(labelText: widget.label, hintText: widget.hint),
  );
}

class HttpInspector extends StatelessWidget {
  const HttpInspector({
    super.key,
    required this.method,
    required this.url,
    required this.headers,
    required this.body,
    required this.onMethodChange,
    required this.onUrlChange,
    required this.onHeadersChange,
    required this.onBodyChange,
    required this.onSend,
    this.sending = false,
    this.response,
  });
  final RequestMethod method;
  final String url, body;
  final List<RequestHeader> headers;
  final ValueChanged<RequestMethod> onMethodChange;
  final ValueChanged<String> onUrlChange, onBodyChange;
  final ValueChanged<List<RequestHeader>> onHeadersChange;
  final VoidCallback onSend;
  final bool sending;
  final InspectorResponse? response;
  String label(String key, String fallback) =>
      t('httpInspector.$key', defaultValue: fallback);
  void edit(int index, RequestHeader header) =>
      onHeadersChange([...headers]..[index] = header);
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final colors = Theme.of(context).colorScheme,
          tokens = MoleculeTheme.of(context);
      return Column(
        mainAxisSize: MainAxisSize.min,
        spacing: tokens.smallGap,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            children: [
              Semantics(
                label: label('methodLabel', 'HTTP method'),
                child: DropdownButton<RequestMethod>(
                  value: method,
                  items: [
                    for (final m in RequestMethod.values)
                      DropdownMenuItem(
                        value: m,
                        child: Text(m.name.toUpperCase()),
                      ),
                  ],
                  onChanged: (v) {
                    if (v != null) onMethodChange(v);
                  },
                ),
              ),
              FilledButton(
                onPressed: sending ? null : onSend,
                child: Text(
                  sending
                      ? label('sending', 'Sending…')
                      : label('send', 'Send'),
                ),
              ),
            ],
          ),
          _Field(
            url,
            label('urlLabel', 'URL'),
            onUrlChange,
            hint: 'https://api.example.com/v1/resources',
          ),
          Text(label('headers', 'Headers')),
          for (final (i, h) in headers.indexed)
            Row(
              spacing: tokens.smallGap,
              children: [
                Expanded(
                  child: _Field(
                    h.key,
                    label('headerPlaceholder', 'Header'),
                    (s) => edit(i, (key: s, value: h.value)),
                  ),
                ),
                Expanded(
                  child: _Field(
                    h.value,
                    label('valuePlaceholder', 'Value'),
                    (s) => edit(i, (key: h.key, value: s)),
                  ),
                ),
                IconButton(
                  tooltip: MaterialLocalizations.of(context)
                      .deleteButtonTooltip,
                  onPressed: () => onHeadersChange([...headers]..removeAt(i)),
                  icon: const Icon(Icons.remove_circle_outline),
                ),
              ],
            ),
          TextButton.icon(
            icon: const Icon(Icons.add),
            onPressed: () =>
                onHeadersChange([...headers, (key: '', value: '')]),
            label: Text(label('addHeader', 'Add header')),
          ),
          if (method != RequestMethod.get && method != RequestMethod.head)
            _Field(
              body,
              label('body', 'Body'),
              onBodyChange,
              lines: 6,
              hint: '{"key": "value"}',
            ),
          if (response case final r?) ...[
            Wrap(
              spacing: tokens.gap,
              children: [
                Chip(
                  backgroundColor: switch (r.statusCode) {
                    < 300 => colors.tertiaryContainer,
                    < 400 => colors.primaryContainer,
                    < 500 => colors.secondaryContainer,
                    _ => colors.errorContainer,
                  },
                  label: Text('${r.statusCode} ${r.statusText ?? ''}'.trim()),
                ),
                if (r.durationMs != null) Text('${r.durationMs}ms'),
              ],
            ),
            for (final h in r.headers) SelectableText('${h.key}: ${h.value}'),
            SelectableText(r.body),
          ],
        ],
      );
    },
  );
}

enum DeliveryStatus { success, failure, pending }

class WebhookDelivery {
  const WebhookDelivery({
    required this.id,
    required this.eventType,
    required this.timestamp,
    required this.statusCode,
    required this.status,
    this.durationMs,
    this.requestBody,
    this.responseBody,
    this.attempt,
  });
  final String id, eventType;
  final Widget timestamp;
  final int statusCode;
  final DeliveryStatus status;
  final num? durationMs;
  final Object? requestBody, responseBody;
  final int? attempt;
}

String formatPayload(Object? body) {
  if (body is String) return body;
  try {
    return const JsonEncoder.withIndent('  ').convert(body);
  } on JsonUnsupportedObjectError {
    return body.toString();
  }
}

class WebhookInspector extends StatelessWidget {
  const WebhookInspector({
    super.key,
    required this.deliveries,
    this.onRetry,
    this.onSelect,
    this.selectedId,
  });
  final List<WebhookDelivery> deliveries;
  final ValueChanged<WebhookDelivery>? onRetry, onSelect;
  final String? selectedId;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final colors = Theme.of(context).colorScheme,
          tokens = MoleculeTheme.of(context);
      final retry = t('webhookInspector.retry', defaultValue: 'Retry');
      return Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final d in deliveries)
            Column(
              key: ValueKey(d.id),
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Semantics(
                        expanded: d.id == selectedId,
                        child: ListTile(
                          selected: d.id == selectedId,
                          onTap: onSelect == null ? null : () => onSelect!(d),
                          title: Text(d.eventType),
                          subtitle: Wrap(
                            crossAxisAlignment: WrapCrossAlignment.center,
                            spacing: tokens.smallGap,
                            children: [
                              d.timestamp,
                              Chip(
                                backgroundColor: switch (d.status) {
                                  DeliveryStatus.success =>
                                    colors.tertiaryContainer,
                                  DeliveryStatus.pending =>
                                    colors.secondaryContainer,
                                  DeliveryStatus.failure =>
                                    colors.errorContainer,
                                },
                                label: Text('${d.statusCode}'),
                              ),
                              if (d.attempt != null) Text('#${d.attempt}'),
                              if (d.durationMs != null)
                                Text('${d.durationMs}ms'),
                            ],
                          ),
                        ),
                      ),
                    ),
                    if (d.status == DeliveryStatus.failure && onRetry != null)
                      FilledButton(
                        onPressed: () => onRetry!(d),
                        child: Text(
                          retry,
                          semanticsLabel: '$retry ${d.eventType}',
                        ),
                      ),
                  ],
                ),
                if (d.id == selectedId) ...[
                  if (d.requestBody != null) ...[
                    Text(
                      t('webhookInspector.request', defaultValue: 'Request'),
                    ),
                    SelectableText(formatPayload(d.requestBody)),
                  ],
                  if (d.responseBody != null) ...[
                    Text(
                      t('webhookInspector.response', defaultValue: 'Response'),
                    ),
                    SelectableText(formatPayload(d.responseBody)),
                  ],
                ],
              ],
            ),
        ],
      );
    },
  );
}
