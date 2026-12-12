import 'package:material_ui/material_ui.dart' hide Card;
import 'package:molecule_core/molecule_core.dart';

import 'auth_shell.dart';
import 'controls.dart';
import 'oauth.dart';

part 'auth_modal.dart';
part 'security.dart';

typedef ErrorLabel = String Function(Object error);
typedef LoginAction = Future<bool> Function(
  String email,
  String password,
  String? token,
);
typedef SignupAction = Future<void> Function(
  String username,
  String email,
  String password,
);
typedef PasswordAction = Future<void> Function(
  String currentPassword,
  String newPassword,
);

String _failure(Object error) =>
    t('auth.error.requestFailed', defaultValue: 'Request failed');

enum _Field {
  username,
  email,
  password,
  newPassword,
  currentPassword,
  token,
  resetToken,
  name;

  String get label => switch (this) {
    username => t('auth.username', defaultValue: 'Username'),
    email => t('auth.login.email', defaultValue: 'Email'),
    password => t('auth.login.password', defaultValue: 'Password'),
    newPassword => t(
      'settings.changePasswordModal.newPassword',
      defaultValue: 'New Password',
    ),
    currentPassword => t(
      'settings.changePasswordModal.currentPassword',
      defaultValue: 'Current Password',
    ),
    token => t(
      'auth.login.twoFactor',
      defaultValue: 'Two-Factor Token (If enabled)',
    ),
    resetToken => t(
      'auth.resetPassword.token',
      defaultValue: 'Password Reset Token',
    ),
    name => t('form.name', defaultValue: 'Name'),
  };

  String get hint => switch (this) {
    username => AutofillHints.newUsername,
    email => AutofillHints.email,
    password || currentPassword => AutofillHints.password,
    newPassword => AutofillHints.newPassword,
    token || resetToken => AutofillHints.oneTimeCode,
    name => AutofillHints.name,
  };

  bool get secret =>
      this == password ||
      this == newPassword ||
      this == currentPassword ||
      this == resetToken;

  String? validate(String? value) {
    final text = value?.trim() ?? '';
    if (text.isEmpty)
      return t('forms.required', defaultValue: 'This field is required');
    if (this == email && !RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$').hasMatch(text))
      return t('forms.invalidEmail', defaultValue: 'Invalid email address');
    if (this == username &&
        !RegExp(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$').hasMatch(text))
      return t('forms.invalidFormat', defaultValue: 'Invalid format');
    return null;
  }
}

typedef _Read = String Function(_Field field);

/// Keeps credentials local to a single autofill group. A challenge can add a
/// field to the existing group without losing the original login credentials.
class _AccountForm extends StatefulWidget {
  const _AccountForm({
    super.key,
    this.canSubmit = true,
    this.optionalName = false,
    this.emailFocus,
    required this.fields,
    required this.action,
    required this.submit,
    required this.errorLabel,
    this.initial = const {},
    this.success,
    this.newAccount = false,
  });
  final List<_Field> fields;
  final Future<bool> Function(_Read) action;
  final String submit;
  final ErrorLabel errorLabel;
  final Map<_Field, String> initial;
  final String? success;
  final bool newAccount, canSubmit, optionalName;
  final FocusNode? emailFocus;

  @override
  State<_AccountForm> createState() => _AccountFormState();
}

class _AccountFormState extends State<_AccountForm> {
  final _key = GlobalKey<FormState>();
  final _controllers = <_Field, TextEditingController>{};
  bool _pending = false;
  bool _challenge = false;
  Object? _error;
  bool _success = false;
  bool _showValidation = false;
  AuthFormState? _draft;
  bool _emailEdited = false;
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!widget.fields.contains(_Field.email)) return;
    final draft = AuthFormScope.maybeOf(context);
    if (_draft != draft) _emailEdited = false;
    _draft = draft;
    if (draft == null ||
        _emailEdited ||
        widget.initial.containsKey(_Field.email))
      return;
    final saved = draft.fields['email'] ?? '';
    final controller = _controllers.putIfAbsent(
      _Field.email,
      () => TextEditingController(),
    );
    if (controller.text != saved) controller.text = saved;
  }

  @override
  void dispose() {
    for (final controller in _controllers.values) {
      controller.dispose();
    }
    super.dispose();
  }

  String _read(_Field field) {
    final text = _controllers[field]?.text ?? '';
    return field.secret ? text : text.trim();
  }

  Future<void> _submit() async {
    if (_pending || !widget.canSubmit) return;
    if (!_key.currentState!.validate()) {
      setState(() => _showValidation = true);
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _showValidation = false;
      _pending = true;
      _error = null;
      _success = false;
    });
    try {
      final draft = _draft;
      final accepted = await widget.action(_read);
      if (accepted) draft?.clear();
      if (!mounted) return;
      if (!accepted) {
        _challenge = true;
      } else {
        _success = true;
        for (final field in _controllers.keys) {
          if (field.secret || field == _Field.token)
            _controllers[field]!.clear();
        }
      }
    } catch (error) {
      if (mounted) _error = error;
    } finally {
      if (mounted)
        setState(() {
          _pending = false;
        });
    }
  }

  @override
  Widget build(BuildContext context) {
    final fields = [...widget.fields, if (_challenge) _Field.token];
    return Form(
      key: _key,
      autovalidateMode: _showValidation
          ? AutovalidateMode.always
          : AutovalidateMode.disabled,
      child: AutofillGroup(
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: MoleculeTheme.of(context).gap,
          children: [
            for (final field in fields)
              Input(
                key: ValueKey(field),
                label: widget.optionalName && field == _Field.name
                    ? t(
                        "auth.modal.optionalName",
                        defaultValue: "Name (optional)",
                      )
                    : field.label,
                focusNode: field == _Field.email ? widget.emailFocus : null,
                enabled: !_pending,
                obscure: field.secret,
                validator: widget.optionalName && field == _Field.name
                    ? null
                    : field.validate,
                controller: _controllers.putIfAbsent(
                  field,
                  () => TextEditingController(text: widget.initial[field]),
                ),
                keyboardType: field == _Field.email
                    ? TextInputType.emailAddress
                    : null,
                autofillHints: [
                  widget.newAccount && field == _Field.password
                      ? AutofillHints.newPassword
                      : field.hint,
                ],
                onSubmitted: field == fields.last ? (_) => _submit() : null,
                onChanged: (value) {
                  if (field == _Field.email) {
                    _emailEdited = true;
                    _draft?.setField("email", value);
                  }
                  if (_success || _error != null)
                    setState(() {
                      _success = false;
                      _error = null;
                    });
                },
              ),
            if (_error != null)
              Semantics(
                liveRegion: true,
                child: Text(
                  widget.errorLabel(_error!),
                  style: Theme.of(context).textTheme.bodyMedium
                      ?.copyWith(color: Theme.of(context).colorScheme.error),
                ),
              ),
            if (_success && widget.success != null)
              Semantics(liveRegion: true, child: Text(widget.success!)),
            Button(
              label: widget.submit,
              onPressed: widget.canSubmit ? _submit : null,
              busy: _pending,
              showSpinner: false,
              loadingText: t('common.loading', defaultValue: 'Loading...'),
            ),
          ],
        ),
      ),
    );
  }
}

class LoginForm extends StatelessWidget {
  const LoginForm({
    super.key,
    required this.onLogin,
    this.errorLabel = _failure,
  });

  /// Return false for a two-factor challenge. Throw on invalid credentials.
  final LoginAction onLogin;
  final ErrorLabel errorLabel;
  @override
  Widget build(BuildContext context) => _AccountForm(
    fields: const [_Field.email, _Field.password],
    action: (read) => onLogin(
      read(_Field.email),
      read(_Field.password),
      read(_Field.token).isEmpty ? null : read(_Field.token),
    ),
    submit: t('auth.login.logIn', defaultValue: 'Log in'),
    errorLabel: errorLabel,
  );
}

class SignupForm extends StatelessWidget {
  const SignupForm({
    super.key,
    required this.onSignup,
    this.errorLabel = _failure,
  });
  final SignupAction onSignup;
  final ErrorLabel errorLabel;
  @override
  Widget build(BuildContext context) => _AccountForm(
    fields: const [_Field.username, _Field.email, _Field.password],
    newAccount: true,
    action: (read) async {
      await onSignup(
        read(_Field.username),
        read(_Field.email),
        read(_Field.password),
      );
      return true;
    },
    submit: t('auth.signup.createAccount', defaultValue: 'Create account'),
    errorLabel: errorLabel,
  );
}

class ForgotPassword extends StatelessWidget {
  const ForgotPassword({
    super.key,
    required this.onRequest,
    this.errorLabel = _failure,
  });
  final Future<void> Function(String email) onRequest;
  final ErrorLabel errorLabel;
  @override
  Widget build(BuildContext context) => _AccountForm(
    fields: const [_Field.email],
    action: (read) async {
      await onRequest(read(_Field.email));
      return true;
    },
    submit: t(
      'auth.forgotPassword.sendResetLink',
      defaultValue: 'Send reset link',
    ),
    success: t(
      'auth.forgotPassword.success',
      defaultValue: 'If an account with that email exists, a password reset link has been sent.',
    ),
    errorLabel: errorLabel,
  );
}

class ResetPassword extends StatelessWidget {
  const ResetPassword({
    super.key,
    required this.onReset,
    this.token = '',
    this.errorLabel = _failure,
  });
  final Future<void> Function(String token, String password) onReset;
  final String token;
  final ErrorLabel errorLabel;
  @override
  Widget build(BuildContext context) => _AccountForm(
    initial: {_Field.resetToken: token},
    fields: const [_Field.resetToken, _Field.newPassword],
    action: (read) async {
      await onReset(read(_Field.resetToken), read(_Field.newPassword));
      return true;
    },
    submit: t('auth.resetPassword.button', defaultValue: 'Reset password'),
    success: t(
      'auth.resetPassword.passwordUpdated',
      defaultValue: 'Password updated.',
    ),
    errorLabel: errorLabel,
  );
}

class SettingsPanel extends StatelessWidget {
  const SettingsPanel({
    super.key,
    required this.name,
    this.email,
    this.onProfile,
    this.sections = const [],
    required this.onSave,
    required this.onChangePassword,
    this.errorLabel = _failure,
  });
  final String name;
  final String? email;
  final Future<void> Function(String name, String email)? onProfile;
  final List<Widget> sections;
  final Future<void> Function(String name) onSave;
  final PasswordAction onChangePassword;
  final ErrorLabel errorLabel;

  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    spacing: MoleculeTheme.of(context).gap,
    children: [
      Card(
        title: t('settings.account', defaultValue: 'Account'),
        child: _AccountForm(
          initial: {
            _Field.name: name,
            if (onProfile != null) _Field.email: email ?? "",
          },
          fields: [_Field.name, if (onProfile != null) _Field.email],
          action: (read) async {
            if (onProfile != null) {
              await onProfile!(read(_Field.name), read(_Field.email));
            } else {
              await onSave(read(_Field.name));
            }
            return true;
          },
          submit: t('common.saveChanges', defaultValue: 'Save changes'),
          success: t(
            'common.profileSavedPeriod',
            defaultValue: 'Profile saved.',
          ),
          errorLabel: errorLabel,
        ),
      ),
      Card(
        title: t('settings.authentication', defaultValue: 'Authentication'),
        child: _AccountForm(
          fields: const [_Field.currentPassword, _Field.newPassword],
          action: (read) async {
            await onChangePassword(
              read(_Field.currentPassword),
              read(_Field.newPassword),
            );
            return true;
          },
          submit: t('settings.changePassword', defaultValue: 'Change password'),
          success: t(
            'auth.resetPassword.passwordUpdated',
            defaultValue: 'Password updated.',
          ),
          errorLabel: errorLabel,
        ),
      ),
      ...sections,
    ],
  );
}
