# frozen_string_literal: true

require_relative 'providers/passwords'
require_relative 'providers/decisions/liquid'
require_relative 'providers/permissions/custom'
require_relative 'providers/permissions/casbin'
require_relative 'providers/oauth/factories'
require_relative 'oauth'
require_relative 'providers/transcripts/autodetect'
require_relative 'providers/http_fetch'
require_relative 'providers/config_env'
require_relative 'providers/i18n_simple'
require_relative 'providers/text_overlap'
require_relative 'providers/xml_sitemap'
require_relative 'providers/csv/provider'
require_relative 'providers/http_axios'
require_relative 'providers/payments_capture'
require_relative 'providers/geo'
require_relative 'providers/hosted/factories'
require_relative 'providers/classifiers'
require_relative 'providers/brave'
require_relative 'providers/git'
require_relative 'registries/git_provider'
require_relative 'providers/upload_factories'
require_relative 'providers/cache'
require_relative 'providers/redis_rate_limit'
require_relative 'providers/memory_cache'
require_relative 'providers/anthropic'
require_relative 'providers/chat'
require_relative 'providers/search/meilisearch'
require_relative 'providers/search/typesense'
require_relative 'providers/vector/memory'
require_relative 'providers/vector/pgvector'
require_relative 'providers/vector/chroma'
require_relative 'providers/queue'
require_relative 'providers/analytics'
require_relative 'providers/balancer'
require_relative 'providers/sendmail'
require_relative 'providers/embeddings/openai'
require_relative 'providers/embeddings/gemini'
require_relative 'providers/sms/twilio'
require_relative 'providers/sms/vonage'
require_relative 'providers/telemetry'
require_relative 'providers/markets'
require_relative 'providers/axiom/logger'
require_relative 'providers/secrets'
require_relative 'providers/vault'
require_relative 'providers/hooks/queued'
require_relative 'providers/weather/open_weather'
require_relative 'providers/weather/open_meteo'
require_relative 'providers/email'
require_relative 'providers/capture_network'
require_relative 'providers/console'
require_relative 'providers/notifications'
require_relative 'secrets'

module Molecule
  # Select native adapters from a generated application manifest.
  module Providers
    # A lazy factory keeps inactive adapters from binding clients or reading credentials.
    FACTORIES = {
      'permissions-custom' => [:permissions, -> { Permissions::Custom.new }],
      'permissions-casbin' => [:permissions, -> { Permissions::CasbinProvider.new }],
      'weather-open-meteo' => [:weather, -> { Weather::OpenMeteo.from_env }],
      'weather-openweather' => [:weather, -> { Weather::OpenWeather.from_env }],
      'web-search-brave' => [:'web-search', -> { Brave.new }],
      'upstream-balancer-default' => ['upstream-balancer', -> { Balancer.new }],
      'ai-embeddings-openai' => [:'ai-embeddings', -> { Embeddings::OpenAI.new }],
      'ai-embeddings-gemini' => [:'ai-embeddings', -> { Embeddings::Gemini.new }],
      **Hosted::FACTORIES,
      **Classifiers::FACTORIES,
      **Geo::FACTORIES,
      **Markets::FACTORIES,
      **Decisions::FACTORIES,
      'ai-decisions-liquid-d1' => [:'ai-decisions', -> { Decisions::Liquid.new }],
      **OAuth::FACTORIES,
      'payments-capture' => [:payments, -> { PaymentsCapture.new }],
      'two-factor-otplib' => [:'two-factor', lambda {
        require_relative 'providers/totp'
        Totp.new
      }],
      'http-fetch' => [:'http-client', -> { HttpFetch.new }],
      'config-env' => [:config, -> { ConfigEnv.new }],
      'i18n-simple' => [:i18n, -> { I18nSimple.new }],
      'text-provenance-overlap' => [:'text-provenance', -> { TextOverlap.new }],
      'sitemap-xml' => [:sitemap, -> { XmlSitemap.new }],
      'import-export-csv' => [:'import-export', -> { Csv::Provider.new }],
      'http-axios' => [:'http-client', -> { HttpAxios.new }],
      'git-provider-github' => [:'git-provider', -> { Git::GitHub.new }],
      'git-provider-gitea' => [:'git-provider', -> { Git::Gitea.new }],
      'git-provider-gitlab' => [:'git-provider', -> { Git::GitLab.new }],
      'git-provider-smolforge' => [:'git-provider', -> { Git::SmolForge.new }],
      'uploads-filesystem' => [:uploads, -> { UploadFactories.build(:filesystem) }],
      'uploads-mirror' => [:uploads, -> { UploadFactories.build(:mirror) }],
      'uploads-s3' => [:uploads, -> { UploadFactories.build(:s3) }],
      'uploads-encrypted' => [:uploads, -> { UploadFactories.build(:encrypted) }],
      'ai-vector-store-memory' => [:'ai-vector-store', -> { Vector::Memory.new }],
      'ai-vector-store-pgvector' => [:'ai-vector-store', -> { Vector::Pgvector.new }],
      'ai-vector-store-chroma' => [:'ai-vector-store', -> { Vector::Chroma.new }],
      'search-meilisearch' => [:search, -> { Search::Meilisearch.new }],
      'search-typesense' => [:search, -> { Search::Typesense.new }],
      'ai-anthropic' => [:ai, -> { Anthropic.new }],
      'encryption-aes' => [:encryption, -> { encryption_provider(:Aes) }],
      'encryption-webcrypto' => [:encryption, -> { encryption_provider(:WebCrypto) }],
      'password-bcrypt' => [:password, -> { Passwords.new }],
      'password-scrypt' => [:password, -> { Scrypt.new }],
      'cache-memory' => [:cache, -> { MemoryCache.new }],
      'rate-limit-memory' => [:'rate-limit', -> { MemoryRateLimit.new }],
      'rate-limit-redis' => [:'rate-limit', -> { RedisRateLimit.new }],
      'cache-redis' => [:cache, -> { RedisCache.connect }],
      'cache-memcached' => [:cache, -> { MemcachedCache.connect }],
      'queue-memory' => [:queue, -> { MemoryQueue.new }],
      'queue-redis' => [:queue, -> { RedisQueue.new }],
      'queue-rabbitmq' => [:queue, -> { RabbitQueue.new }],
      'activity-console' => [:'activity-sink', -> { ConsoleActivity.new }],
      'activity-http' => [:'activity-sink', -> { HttpActivity.new }],
      **TELEMETRY_FACTORIES,
      'error-tracking-console' => [:'error-tracking', -> { ConsoleErrors.new }],
      'notifications-slack' => [:notifications, -> { SlackNotifications.new }],
      'notifications-webhook' => [:notifications, -> { WebhookNotifications.new }],
      'emails-capture' => [:email, -> { Capture.new }],
      'channel-capture' => [:channel, -> { ChannelCapture.new }],
      'sms-capture' => [:sms, -> { SmsCapture.new }],
      'sms-twilio' => [:sms, -> { Sms::Twilio.new }],
      'sms-vonage' => [:sms, -> { Sms::Vonage.new }],
      **Hooks::FACTORIES,
      'push-capture' => [:'push-notifications', -> { PushCapture.new }],
      'emails-sendmail' => [:email, -> { Sendmail.new }],
      'emails-sendgrid' => [:email, -> { SendGrid.new }],
      'emails-resend' => [:email, -> { Resend.new }],
      'emails-ses' => [:email, -> { Ses.new }],
      'emails-mailgun' => [:email, -> { Mailgun.new }],
      'secrets-env' => [:secrets, -> { Environment.new }],
      'secrets-molecule' => [:secrets, -> { Vault.new }],
      'secrets-doppler' => [:secrets, -> { Doppler.new }]
    }.merge(Transcripts::FACTORIES).merge(Chat::VENDORS.keys.to_h do |name|
                                            ["ai-#{name}", [:ai, lambda {
                                              Chat.new(name)
                                            }]]
                                          end).freeze

    def self.encryption_provider(type)
      require_relative 'providers/encryption/aes'
      const_get(type, false).new(key: ENV.fetch('ENCRYPTION_KEY'))
    end

    def self.install(packages)
      packages.each do |package|
        slot, factory = FACTORIES[package.delete_prefix('@molecule/api-')]
        next unless factory

        Secrets.register_package(package)
        install_instance(slot, factory.call)
      end
    end

    def self.install_instance(slot, instance)
      return Molecule::OAuth.register(instance) if slot == :oauth
      return GitProvider.register(instance) if slot == :'git-provider'
      return Bond.bond(slot, instance.name, instance) if slot == :notifications

      Bond.bond(slot, instance)
    end
  end
end
