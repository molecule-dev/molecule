# Molecule for Elixir

The Mix umbrella contains a supervised provider registry and API catalogs in
`molecule_core` and a Phoenix endpoint with Bandit in `molecule_web`.

Use OTP 27, Elixir 1.18 and Node 24.22.3. For the parity checks, start the services defined by the [elixir-parity job](../.github/workflows/ci.yml). The suite uses PostgreSQL with pgvector, MySQL, Redis, Memcached, RabbitMQ, Mailpit, Meilisearch, Typesense, Chroma and MinIO. From this directory run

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
