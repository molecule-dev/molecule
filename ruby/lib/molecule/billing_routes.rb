# frozen_string_literal: true

require 'json'
require 'time'
require_relative 'bond'
require_relative 'logger'
require_relative 'payments'

module Molecule
  # Drop-in /billing/* Rack routes and define_tiers helper matching @molecule/api-billing-routes.
  module BillingRoutes
    DEFAULT_PROVIDER_NAME = 'stripe'

    # Read-only accessors over an ordered list of pricing tier definitions.
    class TierAccessors
      def initialize(tiers)
        raise ArgumentError, 'defineTiers: at least one tier is required.' if tiers.empty?

        @by_id = {}
        @ranks = {}
        tiers.each_with_index { |tier, index| register_tier(tier, index) }
        @tiers = tiers.dup.freeze
      end

      def pricing_tiers = @tiers
      alias get_pricing_tiers pricing_tiers

      def get_tier_by_id(id) = @by_id[id]

      def require_tier(id)
        @by_id.fetch(id) { raise KeyError, %(defineTiers: unknown tier id "#{id}".) }
      end

      def tier_at_least?(tier_id, minimum_id)
        rank = @ranks[tier_id]
        min_rank = @ranks[minimum_id]
        !rank.nil? && !min_rank.nil? && rank >= min_rank
      end
      alias tier_at_least tier_at_least?

      private

      def register_tier(tier, index)
        id = tier.fetch(:id)
        raise ArgumentError, %(defineTiers: duplicate tier id "#{id}".) if @by_id.key?(id)

        @by_id[id] = tier
        @ranks[id] = index
      end
    end

    # Pricing formatting, provider lookup, and plans-bond bridging helpers.
    module Helpers
      module_function

      def free_tier?(tier)
        !(tier && (tier[:priceMonthly].to_f.positive? || tier[:priceYearly].to_f.positive?))
      end

      def default_format_price(amount_minor, period)
        major = amount_minor / 100.0
        amount = major == major.to_i ? "$#{major.to_i}" : format('$%.2f', major)
        return amount if amount_minor.zero?

        period == 'year' ? "#{amount}/yr" : "#{amount}/mo"
      end

      def tier_to_pricing_entry(tier, format_price, purchasable)
        period = !tier[:priceYearly].nil? && tier[:priceMonthly].nil? ? 'year' : 'month'
        minor = (period == 'year' ? tier[:priceYearly] : tier[:priceMonthly]) || 0
        { key: tier[:id], name: tier[:name],
          prices: [{ period:, price: format_price.call(minor, period),
                     stripePriceId: purchasable ? tier[:stripePriceId] : nil }],
          limits: tier[:limits] || {} }
      end

      def resolve_provider(options)
        if options[:provider]
          return { name: options[:providerName] || DEFAULT_PROVIDER_NAME, provider: options[:provider] }
        end

        if options[:providerName]
          named = Bond.get('payments', options[:providerName])
          return named ? { name: options[:providerName], provider: named } : nil
        end

        pick_bonded_provider(Bond.get_all('payments').to_a)
      end

      def pick_bonded_provider(bonded)
        checkout = bonded.select { |_, prov| prov.respond_to?(:update_subscription) }
        picked = preferred_entry(checkout) || preferred_entry(bonded)
        picked ? { name: picked.first, provider: picked.last } : nil
      end

      def preferred_entry(entries)
        entries.length == 1 ? entries.first : entries.find { |name, _| name == DEFAULT_PROVIDER_NAME }
      end

      def bridge_plans_bond(tiers, options)
        plans_bond = Bond.get('plans')
        return unless plans_bond.respond_to?(:register_plans)

        provider_name = resolve_provider(options)&.dig(:name) || DEFAULT_PROVIDER_NAME
        mapped = tiers.get_pricing_tiers.each_with_object({}) do |tier, acc|
          acc[tier[:id]] = plan_record(tier, provider_name) unless tier[:stripePriceId].to_s.empty?
        end
        plans_bond.register_plans(mapped)
      rescue StandardError
        Logger.warn('billing-routes: failed to register tiers into the plans bond')
      end

      def plan_record(tier, provider_name)
        cents = tier[:priceMonthly] || tier[:priceYearly] || 0
        period = tier[:priceYearly] && !tier[:priceMonthly] ? 'year' : 'month'
        { planKey: tier[:id], platformKey: provider_name, platformProductId: tier[:stripePriceId],
          platformPriceIds: [tier[:stripePriceId]], alias: tier[:id], period:,
          price: format_tier_price(cents), autoRenews: cents.positive?, **plan_meta(tier, cents) }
      end

      def format_tier_price(cents) = "$#{cents.modulo(100).zero? ? cents / 100 : cents / 100.0}"

      def plan_meta(tier, cents)
        { title: tier[:name], description: (tier[:features] || []).join(', '),
          capabilities: { premium: cents.positive? } }
      end

      def warn_unpriced_paid_tiers(tiers, options)
        return if options[:getPricingTiers]

        paid = tiers.get_pricing_tiers.reject { |tier| free_tier?(tier) }
        return if paid.empty? || paid.any? { |tier| !tier[:stripePriceId].to_s.empty? }

        Logger.warn("billing-routes: no paid tier has a stripePriceId (#{paid.map { |t| t[:id] }.join(', ')})")
      end

      def safe_portal_return_url(body)
        origin = Molecule::Payments.resolve_app_origin.fetch(:appOrigin)
        path = extract_return_path(body, origin)
        safe = path.start_with?('/') && !path.start_with?('//') && !path.include?('\\') ? path : ''
        "#{origin}#{safe}"
      end

      def extract_return_path(body, origin)
        return body[:returnPath] if body[:returnPath].is_a?(String)
        return body[:returnUrl].delete_prefix(origin) if same_origin_url?(body[:returnUrl], origin)

        ''
      end

      def same_origin_url?(url, origin)
        url.is_a?(String) && url.start_with?("#{origin}/")
      end
    end

    # Read endpoints (GET /tiers, GET /status) for BillingRoutes::Router.
    module ReadHandlers
      private

      def handle_tiers
        purchasable = Helpers.resolve_provider(@options)&.dig(:provider).respond_to?(:update_subscription)
        return json_response(200, custom_tiers_payload(purchasable)) if @options[:getPricingTiers]

        formatter = @options[:formatPrice] || Helpers.method(:default_format_price)
        data = @tiers.get_pricing_tiers.map { |tier| Helpers.tier_to_pricing_entry(tier, formatter, purchasable) }
        json_response(200, { data: })
      end

      def custom_tiers_payload(purchasable)
        data = @options[:getPricingTiers].call.dup
        return { data: } if purchasable

        { data: data.map { |entry| strip_price_ids(entry) } }
      end

      def strip_price_ids(entry)
        entry.merge(prices: entry.fetch(:prices).map { |price| price.merge(stripePriceId: nil) })
      end

      def handle_status(env)
        user_id = resolve_user_id(env)
        return error_response(401, 'auth.unauthorized', 'Authentication required.') unless user_id

        custom = resolve_custom_status(user_id, env)
        return custom if custom

        json_response(200, default_user_status(user_id))
      rescue StandardError
        error_response(502, 'billing.statusFailed', 'Could not load billing status. Try again later.')
      end

      def resolve_custom_status(user_id, env)
        return nil unless @options[:resolveStatus]

        status = @options[:resolveStatus].call(user_id, env)
        status ? json_response(200, status) : nil
      end

      def default_user_status(user_id)
        store = Bond.get('datastore')
        return tier_snapshot(nil) unless store.respond_to?(:find_by_id)

        user = store.find_by_id('users', user_id)
        plan_key = active_plan_key(user)
        return tier_snapshot(nil) if plan_key.empty?

        tier = @tiers.get_tier_by_id(plan_key)
        tier ? tier_snapshot(tier) : plan_bond_status(plan_key)
      end

      def active_plan_key(user)
        return '' unless user.is_a?(Hash)

        key = user[:planKey].is_a?(String) ? user[:planKey] : ''
        expires = user[:planExpiresAt]
        expired = !expires.nil? && Time.parse(expires.to_s) < Time.now
        expired ? '' : key
      rescue ArgumentError
        key
      end

      def tier_snapshot(tier)
        shown = tier || @tiers.get_pricing_tiers.first || {}
        free = Helpers.free_tier?(shown)
        key = shown[:id]
        { planKey: key || 'free', category: free ? 'free' : (key || 'paid'), isFree: free }.merge(tier_meta(shown))
      end

      def tier_meta(shown)
        { name: shown[:name] || 'Free', limits: shown[:limits] || {} }
      end

      def plan_bond_status(plan_key)
        plan = Bond.get('plans')&.find_plan(plan_key)
        return tier_snapshot(nil) unless plan

        free = !plan.dig(:capabilities, :premium)
        { planKey: plan_key, category: free ? 'free' : plan_key, name: plan[:title] || plan_key,
          limits: {}, isFree: free }
      end
    end

    # Write endpoints (POST /checkout, POST /cancel, POST /portal) for BillingRoutes::Router.
    module WriteHandlers
      private

      def handle_checkout(env)
        user_id = resolve_user_id(env)
        return error_response(401, 'auth.unauthorized', 'Authentication required.') unless user_id

        price_id = parse_body(env)[:priceId]
        bad = validate_price_id(price_id)
        return bad if bad

        run_checkout(user_id, price_id)
      end

      def validate_price_id(price_id)
        if !price_id.is_a?(String) || price_id.empty?
          return error_response(400, 'billing.invalidPriceId', 'Body must include a non-empty priceId.')
        end
        return nil if valid_price_ids.include?(price_id)

        error_response(400, 'billing.unknownPriceId', %(Unknown priceId "#{price_id}".))
      end

      def run_checkout(user_id, price_id)
        provider = Helpers.resolve_provider(@options)&.dig(:provider)
        return unavailable_response unless provider.respond_to?(:update_subscription)

        result = provider.update_subscription(userId: user_id, newProductId: price_id)
        checkout_outcome(result)
      rescue StandardError => e
        config_error_response(e) || error_response(502, 'billing.checkoutFailed',
                                                   'Could not start checkout. Try again later.')
      end

      def checkout_outcome(result)
        return json_response(200, { checkoutUrl: result[:checkoutUrl] }) if result[:checkoutUrl]
        return json_response(200, { updated: true, subscription: result[:subscription] }) if result[:updated]

        error_response(502, 'billing.checkoutFailed', 'Could not start checkout. Try again later.')
      end

      def handle_cancel(env)
        user_id = resolve_user_id(env)
        return error_response(401, 'auth.unauthorized', 'Authentication required.') unless user_id

        provider = Helpers.resolve_provider(@options)&.dig(:provider)
        return unavailable_response unless provider.respond_to?(:cancel_subscription)

        ok = provider.cancel_subscription(userId: user_id)
        return json_response(200, { canceled: true }) if ok

        error_response(400, 'billing.cancelFailed', 'No active subscription to cancel.')
      rescue StandardError => e
        config_error_response(e) || error_response(502, 'billing.cancelFailed', 'No active subscription to cancel.')
      end

      def handle_portal(env)
        user_id = resolve_user_id(env)
        return error_response(401, 'auth.unauthorized', 'Authentication required.') unless user_id

        provider = Helpers.resolve_provider(@options)&.dig(:provider)
        return unavailable_response unless provider
        return portal_unsupported unless provider.respond_to?(:create_portal_session)

        run_portal(provider, user_id, parse_body(env))
      end

      def run_portal(provider, user_id, body)
        session = provider.create_portal_session(userId: user_id, returnUrl: Helpers.safe_portal_return_url(body))
        return json_response(200, { url: session[:url] }) if session&.dig(:url)

        error_response(502, 'billing.portalFailed', 'Could not create customer-portal session. Try again later.')
      rescue StandardError => e
        config_error_response(e) || error_response(502, 'billing.portalFailed',
                                                   'Could not create customer-portal session. Try again later.')
      end

      def portal_unsupported
        error_response(501, 'billing.portalNotSupported',
                       'The configured billing provider does not support customer-portal sessions.')
      end

      def unavailable_response
        error_response(503, 'billing.providerUnavailable', 'Billing provider unavailable. Try again later.')
      end
    end

    # Rack-compatible router serving /tiers, /status, /checkout, /cancel, and /portal.
    class Router
      include ReadHandlers
      include WriteHandlers

      def initialize(**options)
        @options = options
        @tiers = options.fetch(:tiers)
        Helpers.bridge_plans_bond(@tiers, @options)
        Helpers.warn_unpriced_paid_tiers(@tiers, @options)
      end

      def call(env)
        case [env['REQUEST_METHOD'], env['PATH_INFO']]
        when %w[GET /tiers] then handle_tiers
        when %w[GET /status] then handle_status(env)
        when %w[POST /checkout] then handle_checkout(env)
        when %w[POST /cancel] then handle_cancel(env)
        when %w[POST /portal] then handle_portal(env)
        else error_response(404, 'billing.notFound', 'Not found.')
        end
      end

      private

      def resolve_user_id(env)
        return @options[:resolveUserId].call(env) if @options[:resolveUserId]

        session = env['molecule.session']
        session.is_a?(Hash) ? (session[:userId] || session['userId']) : nil
      end

      def valid_price_ids
        @tiers.get_pricing_tiers.filter_map { |tier| tier[:stripePriceId] unless tier[:stripePriceId].to_s.empty? }
      end

      def parse_body(env)
        return env['molecule.body'].transform_keys(&:to_sym) if env['molecule.body'].is_a?(Hash)

        raw = env['rack.input']&.read.to_s
        raw.empty? ? {} : JSON.parse(raw, symbolize_names: true)
      rescue JSON::ParserError
        {}
      end

      def config_error_response(error)
        return nil unless Molecule::Payments.config_not_configured_error?(error)

        error_response(error.status_code, error.error_key, error.message)
      end

      def error_response(status, code, message) = json_response(status, { code:, message: })

      def json_response(status, payload)
        [status, { 'content-type' => 'application/json' }, [JSON.generate(payload)]]
      end
    end

    module_function

    def define_tiers(tiers) = TierAccessors.new(tiers)
    def create_billing_routes(**) = Router.new(**)
  end
end
