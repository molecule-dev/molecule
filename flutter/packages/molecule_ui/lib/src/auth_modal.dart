part of 'account.dart';

enum AuthModalMode { login, signup }

const defaultAuthPaths = {
  '/login': AuthModalMode.login,
  '/signup': AuthModalMode.signup,
};
const defaultUpgradePaths = {'/pricing', '/billing'};

String? _localPath(String? href, Uri origin) {
  if (href == null || href.isEmpty) return null;
  final uri = Uri.tryParse(href);
  if (uri == null) return null;
  final target = origin.resolveUri(uri);
  if (!['http', 'https'].contains(target.scheme) ||
      target.origin != origin.origin)
    return null;
  return target.path;
}

AuthModalMode? authModeForHref(
  String? href,
  Uri origin, {
  Map<String, AuthModalMode> paths = defaultAuthPaths,
}) => paths[_localPath(href, origin)];
String? upgradePathForHref(
  String? href,
  Uri origin, {
  Set<String> paths = defaultUpgradePaths,
}) {
  final path = _localPath(href, origin);
  return paths.contains(path) ? path : null;
}

/// Call from a routing or link callback. Await the upgrade page before
/// refreshing the account so that the caller sees the new subscription.
Future<bool> interceptAuthLink(
  String href, {
  required Uri origin,
  required Future<void> Function(AuthModalMode) openAuth,
  required Future<void> Function(String) openUpgrade,
  Future<void> Function()? refresh,
  VoidCallback? onUpgradeReturn,
  Map<String, AuthModalMode> authPaths = defaultAuthPaths,
  Set<String> upgradePaths = defaultUpgradePaths,
}) async {
  final mode = authModeForHref(href, origin, paths: authPaths);
  if (mode != null) {
    await openAuth(mode);
    return true;
  }
  final upgrade = upgradePathForHref(href, origin, paths: upgradePaths);
  if (upgrade == null) return false;
  await openUpgrade(upgrade);
  try {
    await refresh?.call();
  } finally {
    onUpgradeReturn?.call();
  }
  return true;
}

class AuthModal extends StatefulWidget {
  const AuthModal({
    super.key,
    required this.onLogin,
    required this.onSignup,
    required this.onClose,
    this.initialMode = AuthModalMode.signup,
    this.beforeAuth,
    this.onAuthenticated,
    this.refresh,
    this.isAuthenticated,
    this.captcha,
    this.captchaSolved = true,
    this.providers = const [],
    this.oauth,
    this.draft,
    this.errorLabel = _failure,
  });
  final LoginAction onLogin;
  final SignupAction onSignup;
  final VoidCallback onClose;
  final AuthModalMode initialMode;
  final VoidCallback? beforeAuth;
  final Future<void> Function()? onAuthenticated, refresh;
  final bool Function()? isAuthenticated;
  final Widget? captcha;
  final bool captchaSolved;
  final List<String> providers;
  final OAuthSelect? oauth;
  final AuthFormState? draft;
  final ErrorLabel errorLabel;
  @override
  State<AuthModal> createState() => _AuthModalState();
}

class _AuthModalState extends State<AuthModal> {
  late AuthModalMode mode = widget.initialMode;
  late final AuthFormState draft = widget.draft ?? AuthFormState();
  late final bool ownDraft = widget.draft == null;
  final focus = FocusNode();
  bool busy = false, success = false;
  bool get signup => mode == AuthModalMode.signup;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) focus.requestFocus();
    });
  }

  @override
  void dispose() {
    focus.dispose();
    if (ownDraft) draft.dispose();
    super.dispose();
  }

  Future<bool> _run(Future<bool> Function() authenticate) async {
    if (busy) return false;
    setState(() => busy = true);
    try {
      widget.beforeAuth?.call();
      if (!await authenticate() || !mounted) return false;
      draft.clear();
      try {
        await widget.refresh?.call();
      } catch (_) {
        if (widget.isAuthenticated?.call() != true) rethrow;
      }
      if (!mounted) return true;
      setState(() => success = true);
      await Future.wait([
        Future<void>.delayed(const Duration(seconds: 1)),
        if (widget.onAuthenticated != null) widget.onAuthenticated!(),
      ]);
      if (mounted) widget.onClose();
      return true;
    } catch (_) {
      if (mounted) setState(() => success = false);
      rethrow;
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return AuthFormScope(
      state: draft,
      child: AlertDialog(
        scrollable: true,
        title: Row(
          children: [
            Expanded(
              child: Text(
                signup
                    ? t(
                        'auth.modal.signupTitle',
                        defaultValue: 'Create your account',
                      )
                    : t('auth.modal.loginTitle', defaultValue: 'Log in'),
              ),
            ),
            IconButton(
              tooltip: MaterialLocalizations.of(context).closeButtonLabel,
              onPressed: busy ? null : widget.onClose,
              icon: const Icon(Icons.close),
            ),
          ],
        ),
        content: SizedBox(
          width: theme.formWidth,
          child: success
              ? Semantics(
                  liveRegion: true,
                  child: Text(
                    signup
                        ? t('auth.modal.signedUp', defaultValue: 'Signed up!')
                        : t('auth.modal.loggedIn', defaultValue: 'Logged in!'),
                  ),
                )
              : Column(
                  mainAxisSize: MainAxisSize.min,
                  spacing: theme.smallGap,
                  children: [
                    if (signup && widget.captcha != null) widget.captcha!,
                    _AccountForm(
                      key: ValueKey(mode),
                      optionalName: true,
                      emailFocus: focus,
                      newAccount: signup,
                      canSubmit: !busy && (!signup || widget.captchaSolved),
                      fields: [
                        if (signup) _Field.name,
                        _Field.email,
                        _Field.password,
                      ],
                      errorLabel: widget.errorLabel,
                      submit: signup
                          ? t('auth.login.signUp', defaultValue: 'Sign up')
                          : t('auth.login.logIn', defaultValue: 'Log in'),
                      action: (read) => _run(() async {
                        final email = read(_Field.email),
                            password = read(_Field.password);
                        if (signup) {
                          await widget.onSignup(
                            read(_Field.name),
                            email,
                            password,
                          );
                          return true;
                        }
                        final token = read(_Field.token);
                        return widget.onLogin(
                          email,
                          password,
                          token.isEmpty ? null : token,
                        );
                      }),
                    ),
                    if (widget.oauth != null)
                      IgnorePointer(
                        ignoring: busy,
                        child: AuthOAuthButtons(
                          providers: widget.providers,
                          redirect: (id) async {
                            await _run(() async {
                              await widget.oauth!(id);
                              return true;
                            });
                          },
                        ),
                      ),
                    TextButton(
                      onPressed: busy
                          ? null
                          : () {
                              setState(
                                () => mode = signup
                                    ? AuthModalMode.login
                                    : AuthModalMode.signup,
                              );
                              WidgetsBinding.instance.addPostFrameCallback((_) {
                                if (mounted) focus.requestFocus();
                              });
                            },
                      child: Text(
                        signup
                            ? t(
                                'auth.modal.switchLogin',
                                defaultValue: 'Already have an account? Log in',
                              )
                            : t(
                                'auth.modal.switchSignup',
                                defaultValue: "Don't have an account? Sign up",
                              ),
                      ),
                    ),
                  ],
                ),
        ),
      ),
    );
  }
}
