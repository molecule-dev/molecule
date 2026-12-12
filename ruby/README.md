# Molecule for Ruby

The `molecule-api` gem provides the provider registry, Rack middleware and Rails engine. The port is in progress. Check [the inventory](parity.json) for the status of an individual TypeScript package and [the evidence](parity-evidence.json) for the exact tests behind that status.

## Register a provider

Load the engine with `require 'molecule/rails'` before the Rails application initializes. In a Rails initializer, register providers by interface.

```ruby
require 'molecule/providers/memory_cache'

Molecule::Bond.bond(:cache, Molecule::Providers::MemoryCache.new(max_size: 500))
```

Application code can then resolve the provider by its interface.

```ruby
cache = Molecule::Bond.require(:cache)
cache.set('language', 'es', ttl: 300)
cache.get('language')
```

To use Redis, include the Redis gem, set `REDIS_URL`, and replace the initializer with the following.

```ruby
require 'molecule/providers/cache'

Molecule::Bond.bond(:cache, Molecule::Providers::RedisCache.connect)
```

Rack hosts can `require 'molecule'` and `use Molecule::Middleware` to access the registry through `env['molecule.bond']`. The Rails engine installs this middleware automatically. Mount the engine at `/api` in the host routes. The companion `mlcl create --type api --backend ruby` scaffold includes the Rails host, database setup, authentication and service registrations. Its `molecule.ruby.json` distinguishes installed packages from the packages injected into the app. A manually mounted engine exposes all implemented resource routes unless the host registers a `resource-routes` policy.

## Run the contracts

Use Ruby 3.3 or later, Bundler, Node 24, and the development libraries for libffi, ICU, libyaml, PostgreSQL, MySQL and SQLite. Run these commands from this directory.

```sh
bundle install
npm ci --ignore-scripts
for script in scripts/*.mjs; do node "$script" --check || exit 1; done
bundle exec rubocop
bundle exec ruby test/run.rb
```

The full suite needs isolated test services. Use the [ruby-parity workflow](../.github/workflows/ci.yml) for versions and environment settings. The suite creates databases and indexes, enqueues messages, and writes to object storage. Point it at disposable PostgreSQL with pgvector, MySQL, Redis, Memcached, RabbitMQ, Meilisearch, Typesense, Chroma, MinIO and Mailpit instances.

For a focused comparison without external services, run `bundle exec ruby test/decisions_test.rb`. The Node harness loads the published packages and supplies deterministic HTTP responses. The Ruby tests compare outgoing requests, results and failures. Vendor checks in `test/vendor` are separate and use live credentials.

## Update parity evidence

1. Merge the current `main` branch. Run the relevant sync scripts without `--check` to regenerate the affected catalogs.
2. Pin the published reference package at the workspace version. Implement the native behavior and compare it with npm in a named Minitest.
3. Record the implementation paths and passing cases in `parity-evidence.json`. Use `partial` for remaining behavior gaps. A missing entry is reported as `unported`.
4. Run `node scripts/parity.mjs`, inspect the inventory diff, then run all checks above. The evidence reporter fails the full suite if any listed case is absent, skipped, failing or has no assertions.

A verified package has passing evidence for the recorded contracts. A synthetic transport comparison does not establish vendor availability or account permissions.
