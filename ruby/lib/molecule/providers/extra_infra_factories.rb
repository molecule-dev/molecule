# frozen_string_literal: true

module Molecule
  module Providers
    # Lazy factories for infrastructure, platform, messaging, commerce, and external service adapters.
    module ExtraInfraFactories
      def self.lazy(path, &block)
        lambda do
          require_relative path
          block.call
        end
      end

      FACTORIES = {
        'channel-discord' => [:channel, lazy('channels/discord') { Channels::Discord.new }],
        'channel-messenger' => [:channel, lazy('channels/messenger') { Channels::Messenger.new }],
        'channel-slack' => [:channel, lazy('channels/slack') { Channels::Slack.new }],
        'channel-telegram' => [:channel, lazy('channels/telegram') { Channels::Telegram.new }],
        'channel-whatsapp' => [:channel, lazy('channels/whatsapp') { Channels::WhatsApp.new }],
        'emails-inbound-agentmail' => [:'emails-inbound',
                                       lazy('emails_inbound/agentmail') { EmailsInbound::AgentMail.new }],
        'emails-inbound-mailgun' => [:'emails-inbound', lazy('emails_inbound/mailgun') { EmailsInbound::Mailgun.new }],
        'emails-inbound-ses' => [:'emails-inbound', lazy('emails_inbound/ses') { EmailsInbound::Ses.new }],
        'oauth-client-generic' => [:'oauth-client', lazy('oauth/client_generic') { OAuth::ClientGeneric.new }],
        'calendar-google' => [:calendar, lazy('calendar/google') { Calendar::Google.new }],
        'calendar-microsoft' => [:calendar, lazy('calendar/microsoft') { Calendar::Microsoft.new }],
        'wearable-fitbit' => [:wearable, lazy('wearable/fitbit') { Wearable::Fitbit.new }],
        'wearable-oura' => [:wearable, lazy('wearable/oura') { Wearable::Oura.new }],
        'flights-amadeus' => [:flights, lazy('amadeus/flights') { Amadeus::Flights.new }],
        'hotels-amadeus' => [:hotels, lazy('amadeus/hotels') { Amadeus::Hotels.new }],
        'travel-amadeus' => [:travel, lazy('amadeus/travel') { Amadeus::Travel.new }],
        'shipping-easypost' => [:shipping, lazy('shipping/easypost') { Shipping::EasyPost.new }],
        'shipping-shippo' => [:shipping, lazy('shipping/shippo') { Shipping::Shippo.new }],
        'video-meetings-zoom' => [:'video-meetings', lazy('video/zoom') { Video::Zoom.new }],
        'video-rooms-daily-co' => [:'video-rooms', lazy('video/daily_co') { Video::DailyCo.new }],
        'video-rooms-livekit' => [:'video-rooms', lazy('video/livekit') { Video::LiveKit.new }],
        'http-relay' => [:'http-relay', lazy('http_relay') { HttpRelay.new }],
        'external-auth-supabase' => [:'external-auth', lazy('supabase_auth') { SupabaseAuth.new }],
        'search-elasticsearch' => [:search, lazy('search/elasticsearch') { Search::Elasticsearch.new }],
        'drug-database-rxnorm' => [:'drug-database', lazy('drug_database/rxnorm') { DrugDatabase::RxNorm.new }],
        'nutrition-database-open-food-facts' => [
          :'nutrition-database',
          lazy('nutrition_database/open_food_facts') { NutritionDatabase::OpenFoodFacts.new }
        ],
        'audit-database' => [:audit, lazy('audit/database') { Audit::Database.new }],
        'audit-file' => [:audit, lazy('audit/file') { Audit::FileStore.new }],
        'feature-flags-database' => [:'feature-flags', lazy('feature_flags/database') { FeatureFlags::Database.new }],
        'instance-leadership-postgresql' => [:'instance-leadership',
                                             lazy('leadership/postgresql') { Leadership::Postgresql.new }],
        'multi-tenancy-schema' => [:'multi-tenancy', lazy('multi_tenancy/schema') { MultiTenancy::Schema.new }],
        'reporting-database' => [:reporting, lazy('reporting/database') { Reporting::Database.new }],
        'workflow-database' => [:workflow, lazy('workflow/database') { Workflow::Database.new }],
        'compliance-gdpr' => [:compliance, lazy('compliance/gdpr') { Compliance::Gdpr.new }],
        'content-markdown' => [:content, lazy('content/markdown') { Content::Markdown.new }],
        'paracrine-file' => [:paracrine, lazy('paracrine/file') { Paracrine::FileStore.new }],
        'logger-pino' => [:logger, lazy('loggers/pino') { Loggers::Pino.new }],
        'logger-winston' => [:logger, lazy('loggers/winston') { Loggers::Winston.new }],
        'queue-sqs' => [:queue, lazy('queue/sqs') { SqsQueueProvider.new }]
      }.freeze
    end
  end
end
