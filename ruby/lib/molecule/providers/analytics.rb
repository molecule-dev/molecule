# frozen_string_literal: true

require_relative 'http'

module Molecule
  module Providers
    # Dispatch analytics events without passing provider credentials through application code.
    class Analytics
      def initialize(http: HTTP.new)
        @http = http
      end
    end

    # Mixpanel event ingestion.
    class Mixpanel < Analytics
      def track(name:, user_id: nil, anonymous_id: nil, properties: {})
        props = properties.merge(token: ENV.fetch('MIXPANEL_TOKEN'), distinct_id: user_id || anonymous_id).compact
        @http.call(:post, 'https://api.mixpanel.com/track', json: [{ event: name, properties: props }])
      end
    end

    # PostHog event ingestion.
    class PostHog < Analytics
      def track(name:, user_id: nil, anonymous_id: nil, properties: {})
        host = ENV.fetch('POSTHOG_HOST', 'https://us.i.posthog.com').delete_suffix('/')
        json = { api_key: ENV.fetch('POSTHOG_API_KEY'), event: name,
                 properties: properties.merge(distinct_id: user_id || anonymous_id || 'anonymous') }
        @http.call(:post, "#{host}/capture/", json:)
      end
    end

    # Axiom dataset event ingestion.
    class Axiom < Analytics
      def track(name:, user_id: nil, anonymous_id: nil, properties: {})
        dataset = URI.encode_www_form_component(ENV.fetch('AXIOM_DATASET'))
        headers = { 'Authorization' => "Bearer #{ENV.fetch('AXIOM_TOKEN')}" }
        json = [properties.merge(name:, userId: user_id, anonymousId: anonymous_id).compact]
        @http.call(:post, "https://api.axiom.co/v1/datasets/#{dataset}/ingest", headers:, json:)
      end
    end
  end
end
