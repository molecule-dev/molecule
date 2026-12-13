import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

typedef ContactFormValues = ({String name, String email, String message});

class ContactForm extends StatelessWidget {
  const ContactForm({
    super.key,
    required this.onSubmit,
    this.title,
    this.description,
    this.submitLabel,
    this.successContent,
    this.extraFields,
  });
  final FutureOr<void> Function(ContactFormValues) onSubmit;
  final Widget? title, description, submitLabel, successContent, extraFields;
  @override
  Widget build(BuildContext context) => _Outreach(
    contact: true,
    submit: onSubmit,
    title: title,
    description: description,
    button: submitLabel,
    success: successContent,
    extra: extraFields,
  );
}

enum NewsletterLayout { inline, stacked }

class NewsletterSignup extends StatelessWidget {
  const NewsletterSignup({
    super.key,
    required this.onSubscribe,
    this.title,
    this.description,
    this.placeholder,
    this.buttonLabel,
    this.successContent,
    this.layout = NewsletterLayout.inline,
  });
  final FutureOr<void> Function(String) onSubscribe;
  final Widget? title, description, buttonLabel, successContent;
  final String? placeholder;
  final NewsletterLayout layout;
  @override
  Widget build(BuildContext context) => _Outreach(
    contact: false,
    submit: (v) => onSubscribe(v.email),
    title: title,
    description: description,
    button: buttonLabel,
    success: successContent,
    placeholder: placeholder,
    inline: layout == NewsletterLayout.inline,
  );
}

class _Outreach extends StatefulWidget {
  const _Outreach({
    required this.contact,
    required this.submit,
    this.title,
    this.description,
    this.button,
    this.success,
    this.extra,
    this.placeholder,
    this.inline = false,
  });
  final bool contact, inline;
  final FutureOr<void> Function(ContactFormValues) submit;
  final Widget? title, description, button, success, extra;
  final String? placeholder;
  @override
  State<_Outreach> createState() => _OutreachState();
}

class _OutreachState extends State<_Outreach> {
  final form = GlobalKey<FormState>();
  final email = TextEditingController(),
      name = TextEditingController(),
      message = TextEditingController();
  bool busy = false, submitted = false;
  String? error;
  @override
  void dispose() {
    name.dispose();
    email.dispose();
    message.dispose();
    super.dispose();
  }

  Future<void> send() async {
    if (busy || !form.currentState!.validate()) return;
    setState(() {
      busy = true;
      error = null;
    });
    try {
      await widget.submit((
        email: email.text,
        name: name.text,
        message: message.text,
      ));
      if (!mounted) return;
      name.clear();
      email.clear();
      message.clear();
      submitted = true;
    } catch (e) {
      if (!mounted) return;
      error = e is I18nError
          ? e.localized
          : widget.contact
          ? t(
              'contactForm.error.submissionFailed',
              defaultValue: 'Submission failed',
            )
          : t(
              'newsletter.error.subscriptionFailed',
              defaultValue: 'Subscription failed',
            );
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (submitted && widget.success != null)
      return Semantics(liveRegion: true, child: widget.success!);
    final theme = MoleculeTheme.of(context);
    String? requiredValue(String? v) => v == null || v.trim().isEmpty
        ? t('forms.required', defaultValue: 'Required')
        : null;
    final address = TextFormField(
      controller: email,
      enabled: !busy,
      keyboardType: TextInputType.emailAddress,
      autofillHints: const [AutofillHints.email],
      onFieldSubmitted: widget.contact ? null : (_) => send(),
      decoration: InputDecoration(
        labelText: t(
          widget.contact ? 'contactForm.label.email' : 'newsletter.label.email',
          defaultValue: 'Email',
        ),
        hintText: widget.contact
            ? t('contactForm.email', defaultValue: 'you@example.com')
            : widget.placeholder ??
                  t('newsletter.placeholder', defaultValue: 'Your email'),
      ),
      validator: (v) =>
          requiredValue(v) ??
          (RegExp(r'^[^\s@]+@[^\s@]+$').hasMatch(v!)
              ? null
              : t('forms.invalidEmail', defaultValue: 'Invalid email')),
    );
    final button = FilledButton(
      onPressed: busy ? null : send,
      child: busy
          ? Text(
              widget.contact
                  ? t('contactForm.sending', defaultValue: 'Sending…')
                  : t('newsletter.subscribing', defaultValue: 'Subscribing…'),
            )
          : widget.button ??
                Text(
                  widget.contact
                      ? t('contactForm.send', defaultValue: 'Send message')
                      : t('newsletter.subscribe', defaultValue: 'Subscribe'),
                ),
    );
    return LayoutBuilder(
      builder: (context, box) {
        final inline = widget.inline && box.maxWidth >= theme.formWidth;
        return Form(
          key: form,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: theme.gap,
            children: [
              ?widget.title,
              ?widget.description,
              if (widget.contact)
                TextFormField(
                  enabled: !busy,
                  controller: name,
                  validator: requiredValue,
                  decoration: InputDecoration(
                    labelText: t(
                      'contactForm.label.name',
                      defaultValue: 'Name',
                    ),
                    hintText: t('contactForm.name', defaultValue: 'Your name'),
                  ),
                ),
              if (inline)
                Row(
                  spacing: theme.smallGap,
                  children: [
                    Expanded(child: address),
                    button,
                  ],
                )
              else
                address,
              if (widget.contact)
                TextFormField(
                  enabled: !busy,
                  controller: message,
                  validator: requiredValue,
                  minLines: 3,
                  maxLines: null,
                  decoration: InputDecoration(
                    labelText: t(
                      'contactForm.label.message',
                      defaultValue: 'Message',
                    ),
                    hintText: t(
                      'contactForm.message',
                      defaultValue: 'How can we help?',
                    ),
                  ),
                ),
              ?widget.extra,
              if (error != null)
                Semantics(
                  liveRegion: true,
                  child: Text(
                    error!,
                    style: Theme.of(context).textTheme.bodyMedium
                        ?.copyWith(color: Theme.of(context).colorScheme.error),
                  ),
                ),
              if (!inline) button,
            ],
          ),
        );
      },
    );
  }
}
