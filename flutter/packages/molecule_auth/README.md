# Molecule Auth

`AuthProvider` exposes the account operations in the Molecule users resource. Bind
one client per app, use `initialize()` at startup and listen to the provider for
profile or session changes. Call `restore()` to explicitly revalidate a session.

```dart
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';

Future<AuthProvider> configureAccount(Uri apiBase, TokenStore? storage) async {
  final client = AuthClient(apiBase: apiBase, tokenStore: storage);
  bond(authBond, client);
  await client.initialize();
  return getProvider(authBond);
}
```

On the web the default API base is the current origin's `/api/`. The server sets
an HttpOnly session cookie. The readable `mol_auth` cookie tells the client when
to request `GET /users/me`. Only a successful API response can establish a
session. Web ignores `TokenStore` and never exposes a bearer through
`accessToken`. Deployments using a different session hint can inject
`hasSessionHint`.

Native clients must set an absolute HTTP(S) API base, such as
`https://app.example/api/`. Use HTTPS for deployed apps. Credentials stay in
memory unless the app supplies a `TokenStore` such as `SecureTokenStore` from
`molecule_providers`. The client accepts rotated authorization headers. A 401
on an authenticated operation clears the local session. An unsuccessful
server logout other than a 401 raises an error and leaves the session available
for retry.

`login` returns false for a two-factor challenge. Resubmit with the user's
`twoFactorToken`. The setup response contains a sensitive enrollment secret.
Keep it out of persistent storage and logs. OAuth, two-factor and password
reset routes require their corresponding API providers. Open `oauthUri` in the
browser and exchange the callback code and state through `loginOAuth` in the
same cookie context. The native HTTP transport does not share cookies with an
external browser automatically.

Pass `httpClient` to replace the transport. Dispose the auth client and close
any caller-owned transport at shutdown.
