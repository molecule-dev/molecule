# @molecule/api-external-auth-auth0

## 1.0.0

### Major Changes

- Initial release: Auth0 external-auth provider for molecule.dev — RS256 JWT verification against the tenant's public JWKS (no secret needed), plus a Management API client when the user connects AUTH0_CLIENT_ID and AUTH0_CLIENT_SECRET. REST via fetch, zero external dependencies.
