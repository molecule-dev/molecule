# frozen_string_literal: true

require_relative 'http'
require_relative 'mixpanel'
require_relative 'posthog'

module Molecule
  module Providers
    # Dispatch analytics events without passing provider credentials through application code.
    class Analytics
      def initialize(http: HTTP.new)
        @http = http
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
