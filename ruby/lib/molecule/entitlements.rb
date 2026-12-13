# frozen_string_literal: true

require_relative 'database'
require_relative 'entitlements/plans'
require_relative 'entitlements/gate'

module Molecule
  # The host owns the tier definitions and can replace the registry without replacing the gates.
  module Entitlements
    Bond.expect_bond(:entitlements)

    def self.translate(key, message, **values)
      I18n.t("entitlements.error.#{key}", values, default: message)
    end

    # Categories may cover multiple price points. The first matching tier supplies the upgrade limit.
    class Registry
      attr_reader :default_tier, :all_tiers

      def initialize(tiers:, default_plan_key:, category_order:)
        @tiers = tiers.transform_keys(&:to_s)
        @default_tier = @tiers.fetch(default_plan_key.to_s) { missing(default_plan_key) }
        @order = category_order
        @ranks = @order.each_with_index.to_h
        @tiers.each { |key, tier| validate(key, tier.fetch(:category)) }
        @all_tiers = @tiers.values
      end

      def find_tier(key) = key.nil? ? default_tier : @tiers.fetch(key.to_s, default_tier)
      def category_rank(category) = @ranks[category]

      def next_category(category)
        rank = category_rank(category)
        @order[rank + 1] if rank
      end

      private

      def missing(key)
        message = 'defineTiers: defaultPlanKey "{{planKey}}" not found in tiers record.'
        raise ArgumentError, Entitlements.translate(:missingDefaultTier, message, planKey: key)
      end

      def validate(key, category)
        return if @ranks.key?(category)

        message = 'defineTiers: tier "{{planKey}}" has category "{{category}}" which is not in categoryOrder.'
        raise ArgumentError, Entitlements.translate(:missingCategory, message, planKey: key, category:)
      end
    end

    class << self
      def provider=(instance)
        Bond.bond(:entitlements, instance)
      end

      def provider? = Bond.bonded?(:entitlements)
      def define_tiers(**) = Registry.new(**)

      def provider
        Bond.require(:entitlements)
      rescue Bond::ConfigurationError
        message = 'Entitlements provider not configured. Call setProvider(tierRegistry) at startup.'
        raise Bond::ConfigurationError, translate(:noProvider, message)
      end

      def effective_tier(user_id)
        registry = provider
        return registry.default_tier if user_id.to_s.empty?

        registry.find_tier(cached_plan_key(user_id))
      end

      def build_limit_error(limit_type:, category:, current_limit:, **options)
        target = provider.next_category(category)
        data = { limitType: limit_type, currentLimit: current_limit, currentTier: category }
        data[:error] = options[:message] || limit_message(data)
        data[:upgradedLimit] = upgrade(target, options[:resolve_upgraded_limit])
        data[:upgradeTier] = target
        data[:requiresSignup] = category == 'anonymous'
        data[:retryAfter] = options[:retry_after] unless options[:retry_after].nil?
        data
      end

      private

      def upgrade(target, resolver)
        return unless target && resolver

        tier = provider.all_tiers.find { |item| item[:category] == target }
        value = resolver.call(tier[:limits]) if tier
        value if value.is_a?(Numeric)
      end

      def limit_message(data)
        if data[:currentTier] == 'anonymous'
          translate(:limitExceededSignup, 'Limit reached ({{currentLimit}}). Create a free account for more.', **data)
        else
          translate(:limitExceeded, 'Limit reached ({{currentLimit}}). Upgrade your plan for more.', **data)
        end
      end
    end
  end
end
