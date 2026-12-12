# frozen_string_literal: true

require 'json'

module Molecule
  # Tier and plan enforcement for API requests.
  module Entitlements
    # Authenticate upstream and store the verified session in the Rack environment.
    class Gate
      def initialize(app, &rule)
        @app = app
        @rule = rule
      end

      def call(env)
        id = env.dig('molecule.session', :userId)
        if id.to_s.empty?
          return reject_request(401, error: Entitlements.translate(:unauthenticated, 'Authentication required.'))
        end

        tier = Entitlements.effective_tier(id)
        denial = @rule.call(tier, id, env)
        return @app.call(env) unless denial

        status, options = denial
        reject_request(status, Entitlements.build_limit_error(category: tier[:category], **options))
      end

      private

      def reject_request(status, body)
        [status, { 'content-type' => 'application/json' }, [JSON.generate(body)]]
      end
    end

    def self.require_category(app, *allowed)
      Gate.new(app) do |tier|
        [403, { limit_type: 'category', current_limit: 0 }] unless allowed.include?(tier[:category])
      end
    end

    def self.require_category_at_least(app, minimum)
      Gate.new(app) do |tier|
        rank = provider.category_rank(tier[:category])
        required = provider.category_rank(minimum)
        [403, { limit_type: 'categoryAtLeast', current_limit: rank || 0 }] unless required && rank && rank >= required
      end
    end

    def self.enforce_limit(app, limit_type:, get_limit:, get_current:, status: 403)
      Gate.new(app) do |tier, id, env|
        limit = get_limit.call(tier[:limits])
        if get_current.call(id, env) >= limit
          [status, { limit_type:, current_limit: limit, resolve_upgraded_limit: get_limit }]
        end
      end
    end
  end
end
