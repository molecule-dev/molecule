# Molecule for Elixir

The Mix umbrella contains a supervised provider registry and API catalogs in
`molecule_core` and a Phoenix endpoint with Bandit in `molecule_web`.

Use OTP 27, Elixir 1.18 and Node 24.22.3. Internationalization uses ICU 67+ on BEAM dirty CPU schedulers. Install a C++17 compiler, Make, pkg-config and ICU development headers (on Debian and Ubuntu, `apt-get install build-essential pkg-config libicu-dev`). Date formatting uses UTC. The hosted PDF provider reads metadata locally using `pdfinfo` from `poppler-utils`. For the parity checks, start the services defined by the [elixir-parity job](../.github/workflows/ci.yml). The suite uses PostgreSQL with pgvector, MySQL, Redis, Memcached, RabbitMQ, Mailpit, Meilisearch, Typesense, Chroma and MinIO. From this directory run

```sh
npm ci --prefix reference --ignore-scripts
mix deps.get --check-locked
mix format --check-formatted
mix compile --warnings-as-errors
for script in scripts/*.mjs; do node "$script" --check || exit 1; done
```

The parity script runs the full ExUnit suite. It checks the passing case names and
source paths against [the evidence manifest](parity-evidence.json), then compares
[the inventory](parity.json) with the API workspaces. Omit `--check` to regenerate
a script's output. Catalog generation reads the TypeScript source tree. Runtime
comparisons use separately installed npm releases in `reference`.

For a local health check, run
`PHX_SERVER=true SECRET_KEY_BASE="$(mix phx.gen.secret)" mix phx.server`
and request `http://127.0.0.1:4000/health`.

## Optional model provider checks

`MOLECULE_VENDOR=1 mix test apps/molecule_core/test/ai_test.exs` checks the
authenticated model catalogs for OpenAI, xAI, Moonshot, DeepSeek, Alibaba
and Zhipu. Each requires its corresponding API key. Configure `HTTPS_PROXY`
and `SSL_CERT_FILE` when the environment uses a trusted corporate proxy.
The Anthropic contract uses a fixed local response and the published npm adapter.

## Provider interfaces

For core packages that delegate every operation to a provider, the TypeScript
drift check records argument order, optional parameters, callback names and
missing-provider errors. The Elixir compiler turns those contracts into
behaviours and public functions. Add an expectation for each required category
during startup and validate after all providers have been registered.

```elixir
Molecule.Weather.expect()
Molecule.Weather.set_provider(MyApp.Weather, timeout: 5000)
Molecule.Bond.validate!()
Molecule.Weather.get_forecast(location, 3)
```

The implementation module declares `@behaviour Molecule.Weather` and accepts
the registration options before the operation arguments. The core interface and
each adapter have separate manifest entries and test evidence.

## Network caches

Set the cache registration in the application configuration. A supervised Redis
provider can use the environment, or explicit connection options can select a
different target.

```elixir
config :molecule_core, providers: [
  {"cache", Molecule.Cache.Redis, [name: MyApp.Cache, key_prefix: "myapp:"]}
]
```

For Memcached, change the module to `Molecule.Cache.Memcached` and configure
`MEMCACHED_SERVERS` with a comma-separated list. The live conformance suite
uses two local Memcached nodes on ports 11211 and 11212. Every operation
checks the namespace version, so an external clear takes effect immediately.
The npm provider can cache that version for up to 30 seconds.

For a lazy connection, use the module's `default_provider/0` tuple as the
`"cache"` entry in `:bonds`. Both registration forms attach a noncritical
readiness check and a shutdown hook. Shutdown leaves an unused connection
unopened. Redis retries commands refused before dispatch and avoids replaying
writes after an in-flight disconnect.

## SQL data store

The selected Ecto repository supplies the pool and a default `datastore`
registration. Replace the store by registering a module and its options under
`"datastore"`. Filter and projection maps use the same string keys as npm.

```elixir
Molecule.Database.with_transaction(fn ->
  Molecule.Database.find_many("molecule_comments", %{
    "where" => [%{"field" => "target", "operator" => "=", "value" => "issue-1"}],
    "orderBy" => [%{"field" => "id", "direction" => "asc"}],
    "limit" => 20
  })
end)
```

Nested work in the same process uses the outer transaction. A spawned task
has a separate transaction context. The store rejects empty filters on bulk
updates and deletes. The database-specific entries remain partial while
migration, connection and dialect differences are under review.

## Release drift and live language checks

A verified package must match its exact workspace version on npm and pass all
listed ExUnit cases. When a new workspace version is awaiting publication,
record the workspace and available npm versions under `pendingPublication`
and mark the package partial. Keep the published comparisons and add tests
against the changed source. After publication, update the exact npm pin,
remove the pending metadata and rerun the contracts before restoring verified
status. The manifest check rejects any verified entry with pending metadata.

Set `MOLECULE_VENDOR=1` and run `mix test apps/molecule_core/test/translations_test.exs`
with `GOOGLE_TRANSLATE_API_KEY` and `DEEPL_API_KEY` to check the live target
language lists. Translation requests, generation prompts and AI moderation
use deterministic fixtures during conformance testing.

## Resource tags

Grant `manage` on `tag` to an administrator through the permissions provider.
Register an ownership check for each resource type that accepts tag writes.
Missing or failing resolvers deny access.

```elixir
Molecule.Tags.register("project", fn %{resourceId: id, userId: user_id} ->
  MyApp.Projects.owner?(id, user_id)
end)
```
