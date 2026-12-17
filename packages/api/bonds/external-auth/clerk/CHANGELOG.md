# @molecule/api-external-auth-clerk

## 1.0.0

### Major Changes

- Initial release: Clerk external-auth provider for molecule.dev — verifies Clerk session tokens against the instance JWKS with node:crypto (the public publishable key is enough, no secret needed) and reaches the Clerk Backend API through fetch for user lookup and management once CLERK_SECRET_KEY is connected.
