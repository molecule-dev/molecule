# @molecule/api-bonds-default-hono

Default middleware, users, devices, and session bonds for a Molecule Hono API.
Call `setupDefaultBonds({ pool, store, env })` with the selected database and
call `mountDefaultRoutes` when creating the server.

Generate a persistent random `JWT_HMAC_SECRET` with at least 32 bytes of entropy.
Store the value in your runtime secret manager and use the same value across
instances. Existing Express deployments that use RS256 must continue using
their RS256 provider during migration or have users sign in again when switching
to HS256. Existing bcrypt password hashes remain usable.

Set `APP_ORIGIN` to the front end's origin for credentialed requests. Supply
`SESSION_SECRET` when a route explicitly signs cookies. Provide a real
`EmailTransport` for password-reset delivery and a shared rate limiter for
deployments with multiple server instances or Workers isolates.

For Workers, use the D1 bond with an explicit database binding. Apply schema
migrations before boot. Wire `@molecule/api-scheduler-cloudflare` to the Worker's
`scheduled` event when the application schedules background work.
