# frozen_string_literal: true

module Molecule
  module Providers
    # The official Ruby client owns batching and the delivery worker.
    class PostHog
      def self.create_client(api_key: ENV.fetch('POSTHOG_API_KEY',
                                                nil), host: ENV.fetch('POSTHOG_HOST', nil), flush_at: 20,
                             flush_interval: 10_000, test_mode: false)
        if api_key.to_s.empty?
          warn '[analytics] POSTHOG_API_KEY is not set — analytics is disabled.'
          return
        end

        require 'posthog'
        ::PostHog::Client.new(api_key:, host:, batch_size: flush_at, flush_interval_seconds: flush_interval / 1000.0,
                              test_mode:)
      end

      def initialize(client: nil, group_type: ENV.fetch('POSTHOG_GROUP_TYPE', 'company'), **)
        @client = client || self.class.create_client(**)
        @group_type = group_type
      end

      def identify(user)
        properties = { email: user[:email], name: user[:name] }.compact.merge(user[:traits] || {})
        @client&.identify(distinct_id: user[:user_id], properties:)
        nil
      end

      def track(name:, user_id: nil, anonymous_id: nil, timestamp: nil, properties: nil)
        fields = { distinct_id: user_id || anonymous_id || 'anonymous', event: name,
                   properties: properties&.dup, timestamp: }.compact
        @client&.capture(fields)
        nil
      end

      def page(view)
        properties = { '$current_url': view[:url], '$pathname': view[:path], '$referrer': view[:referrer],
                       page_name: view[:name], page_category: view[:category] }.compact
        track(name: '$pageview', user_id: view[:user_id], anonymous_id: view[:anonymous_id],
              properties: properties.merge(view[:properties] || {}))
      end

      def group(id, traits = nil)
        @client&.group_identify({ group_type: @group_type, group_key: id, properties: traits&.dup }.compact)
        nil
      end

      def reset = nil
      def flush = @client&.flush
      def shutdown = @client&.shutdown
    end
  end
end
