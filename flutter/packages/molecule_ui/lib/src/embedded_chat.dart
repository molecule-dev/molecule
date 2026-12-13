import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'chatbot.dart';

class ChatStreamError implements Exception {
  const ChatStreamError(this.message);
  final String message;
}

Stream<String> readChatStream(Stream<List<int>> body) async* {
  var buffer = '';
  await for (final decoded in body.transform(utf8.decoder)) {
    buffer += decoded;
    int end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      final line = buffer.substring(0, end);
      buffer = buffer.substring(end + 1);
      final delta = _delta(line, true);
      if (delta == null) return;
      if (delta.isNotEmpty) yield delta;
    }
  }
  final last = _delta(buffer, false);
  if (last != null && last.isNotEmpty) yield last;
}

String? _delta(String line, bool newline) {
  final value = line.trim();
  if (value.isEmpty) return '';
  if (!value.startsWith('data:')) return newline ? '$line\n' : line;
  final data = value.substring(5).trim();
  if (data == '[DONE]') return null;
  try {
    final json = jsonDecode(data);
    if (json is! Map) return '';
    if (json['type'] == 'done') return null;
    if (json['type'] == 'error')
      throw ChatStreamError(
        json['message'] is String ? json['message'] : 'Stream error',
      );
    final delta = json['delta'] ?? json['content'] ?? json['text'];
    return delta is String ? delta : '';
  } on FormatException {
    return data;
  }
}

Stream<String> sendChatRequest({
  required http.Client client,
  required Uri apiBaseUrl,
  required String message,
  Future<void>? abort,
}) async* {
  final uri = apiBaseUrl.replace(
    path: '${apiBaseUrl.path.replaceFirst(RegExp(r'/+$'), '')}/chat',
  );
  final request = http.AbortableRequest('POST', uri, abortTrigger: abort)
    ..headers.addAll({
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream',
    })
    ..bodyBytes = utf8.encode(jsonEncode({'message': message}));
  final response = await client.send(request);
  if (response.statusCode < 200 || response.statusCode >= 300) {
    unawaited(response.stream.listen(null).cancel().catchError((Object _) {}));
    throw ChatStreamError('HTTP ${response.statusCode}');
  }
  yield* readChatStream(response.stream);
}

class EmbeddableChatWidget extends StatefulWidget {
  const EmbeddableChatWidget({
    super.key,
    required this.apiBaseUrl,
    required this.brandName,
    this.brandLogo,
    this.client,
    this.defaultOpen = false,
    this.expanded,
    this.onExpandedChanged,
    this.bottomLeft = false,
    this.primary,
    this.onPrimary,
  });
  final Uri apiBaseUrl;
  final String brandName;
  final Widget? brandLogo;
  final http.Client? client;
  final bool defaultOpen, bottomLeft;
  final bool? expanded;
  final ValueChanged<bool>? onExpandedChanged;
  final Color? primary, onPrimary;
  @override
  State<EmbeddableChatWidget> createState() => _EmbeddedChatState();
}

class _EmbeddedChatState extends State<EmbeddableChatWidget> {
  late bool open = widget.defaultOpen;
  http.Client? _owned;
  final messages = <TesterMessage>[];
  Completer<void>? active;
  bool failed = false;
  int sequence = 0;
  void _toggle(bool next) {
    if (widget.expanded == null) setState(() => open = next);
    widget.onExpandedChanged?.call(next);
  }

  void _reset() {
    active?.complete();
    active = null;
    _owned?.close();
    _owned = null;
    messages.clear();
    failed = false;
  }

  @override
  void didUpdateWidget(EmbeddableChatWidget old) {
    super.didUpdateWidget(old);
    if (old.apiBaseUrl != widget.apiBaseUrl ||
        old.client != widget.client ||
        old.brandName != widget.brandName)
      _reset();
  }

  @override
  void dispose() {
    _reset();
    super.dispose();
  }

  Future<void> send(String text) async {
    if (active != null || text.trim().isEmpty) return;
    final abort = Completer<void>();
    setState(() {
      failed = false;
      active = abort;
      messages.add(TesterMessage(++sequence, TesterRole.user, text.trim()));
    });
    final id = ++sequence;
    var reply = '';
    try {
      await for (final delta in sendChatRequest(
        client: widget.client ?? (_owned ??= http.Client()),
        apiBaseUrl: widget.apiBaseUrl,
        message: text.trim(),
        abort: abort.future,
      )) {
        if (!mounted || active != abort) return;
        reply += delta;
        setState(() {
          if (messages.last.id == id) messages.removeLast();
          messages.add(TesterMessage(id, TesterRole.assistant, reply));
        });
      }
    } catch (_) {
      if (mounted && active == abort) setState(() => failed = true);
    } finally {
      if (mounted && active == abort) setState(() => active = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), tokens = MoleculeTheme.of(context);
    return Theme(
      data: theme.copyWith(
        colorScheme: theme.colorScheme.copyWith(
          primary: widget.primary,
          onPrimary: widget.onPrimary,
        ),
      ),
      child: ListenableBuilder(
        listenable: translations,
        builder: (context, _) {
          final title = t(
            'embeddableChatWidget.panel.headerLabel',
            values: {'brandName': widget.brandName},
            defaultValue: 'Chat with {{brandName}}',
          );
          return SafeArea(
            child: Align(
              alignment: widget.bottomLeft
                  ? Alignment.bottomLeft
                  : Alignment.bottomRight,
              child: Padding(
                padding: EdgeInsets.all(tokens.gap),
                child: !(widget.expanded ?? open)
                    ? FloatingActionButton(
                        heroTag: null,
                        tooltip: t(
                          'embeddableChatWidget.launcher.openLabel',
                          defaultValue: 'Open chat',
                        ),
                        onPressed: () => _toggle(true),
                        backgroundColor: Theme.of(context).colorScheme.primary,
                        foregroundColor: Theme.of(context)
                            .colorScheme
                            .onPrimary,
                        child: const Icon(Icons.chat_bubble_outline),
                      )
                    : Semantics(
                        container: true,
                        label: title,
                        child: ConstrainedBox(
                          constraints: BoxConstraints(
                            maxWidth: tokens.formWidth,
                            maxHeight: tokens.contentWidth,
                          ),
                          child: Card(
                            child: Padding(
                              padding: EdgeInsets.all(tokens.gap),
                              child: Column(
                                children: [
                                  ListTile(
                                    leading: widget.brandLogo,
                                    title: Text(title),
                                    trailing: IconButton(
                                      tooltip: t(
                                        'embeddableChatWidget.panel.closeLabel',
                                        defaultValue: 'Close chat',
                                      ),
                                      onPressed: () => _toggle(false),
                                      icon: const Icon(Icons.close),
                                    ),
                                  ),
                                  Expanded(
                                    child: ChatbotTester(
                                      key: ValueKey((
                                        widget.apiBaseUrl,
                                        widget.brandName,
                                        widget.client,
                                      )),
                                      messages: List.unmodifiable(messages),
                                      onSend: send,
                                      loading: active != null,
                                      loadingLabel: t(
                                        'embeddableChatWidget.panel.assistantTyping',
                                        defaultValue: 'Assistant is typing…',
                                      ),
                                      emptyState: Text(
                                        t(
                                          'embeddableChatWidget.panel.emptyState',
                                          defaultValue:
                                              'Ask a question to get started.',
                                        ),
                                      ),
                                      inputPlaceholder: t(
                                        'embeddableChatWidget.composer.placeholder',
                                        defaultValue: 'Type your message…',
                                      ),
                                      sendLabel: t(
                                        'embeddableChatWidget.composer.send',
                                        defaultValue: 'Send',
                                      ),
                                      error: failed
                                          ? Text(
                                              t(
                                                'embeddableChatWidget.error.streamError',
                                                defaultValue: 'Something went wrong. Please try again.',
                                              ),
                                            )
                                          : null,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
              ),
            ),
          );
        },
      ),
    );
  }
}

/// Mount above the current route. The returned callback removes this entry.
VoidCallback mountEmbeddableChatWidget(
  BuildContext context,
  EmbeddableChatWidget widget,
) {
  final overlay = Overlay.of(context);
  final entry = OverlayEntry(builder: (_) => Positioned.fill(child: widget));
  overlay.insert(entry);
  bool closed = false;
  return () {
    if (closed) return;
    closed = true;
    entry.remove();
    entry.dispose();
  };
}
