# frozen_string_literal: true

require_relative '../bond'
require_relative '../entitlements'
require_relative '../i18n'
require_relative 'server_exchange'

module Molecule
  module Infrastructure
    module BondsDefault
      # Plan catalogue derivation from pricing tiers for Express billing routes.
      module PlanDerivation
        module_function

        def derive_plans(tiers, plan_keys)
          keys = plan_keys.transform_keys(&:to_s)
          tiers.each_with_object({}) { |tier, derived| collect_tier(tier, keys, derived) }
        end

        def collect_tier(tier, keys, derived)
          tier_key = tier[:key] || tier['key']
          Array(tier[:prices] || tier['prices']).each do |price|
            price_id = price[:stripePriceId] || price['stripePriceId']
            next if price_id.to_s.empty?

            register_one(derived, { tier:, tier_key:, price:, price_id:, keys: })
          end
        end

        def register_one(derived, info)
          period = (info[:price][:period] || info[:price]['period']) == 'year' ? 'year' : 'month'
          lookup = "#{info[:tier_key]}#{period == 'year' ? 'Yearly' : 'Monthly'}"
          plan_key = info[:keys][lookup]
          return warn_missing_key(lookup, info[:tier_key], period, info[:price_id]) unless plan_key

          derived[plan_key] = build_entry(plan_key, period, info)
        end

        def warn_missing_key(lookup, tier_key, period, price_id)
          Bond.logger.warn(%(billing: no planKeys entry "#{lookup}" for tier "#{tier_key}" (#{period}) — ) \
                           "its Stripe price #{price_id} cannot grant a plan")
        end

        def build_entry(plan_key, period, info)
          title = info[:tier][:name] || info[:tier]['name'] || info[:tier_key]
          { planKey: plan_key, platformKey: 'stripe', platformProductId: '',
            platformPriceIds: [info[:price_id]], alias: period == 'year' ? 'yearly' : 'monthly',
            period:, price: info[:price][:price] || info[:price]['price'] || '',
            autoRenews: true, title:, titleKey: '', description: title, descriptionKey: '',
            capabilities: { premium: true } }
        end
      end

      # Default Stripe-backed /billing router from @molecule/api-bonds-default-express.
      module ExpressBilling
        @registered_plans = {}

        class << self
          def registered_plans = @registered_plans.dup
          def reset_registered_plans_for_tests = @registered_plans.clear

          def register_plans_from_tiers(get_pricing_tiers, plan_keys)
            derived = PlanDerivation.derive_plans(get_pricing_tiers.call, plan_keys)
            return if derived.empty?

            @registered_plans.merge!(derived)
            plan_service = Bond.get('plans')
            plan_service.register_plans(derived) if plan_service.respond_to?(:register_plans)
          rescue StandardError => e
            Bond.logger.error('billing: failed to register plans from pricing tiers', { error: e })
          end

          def create_billing_router(get_pricing_tiers:, plan_keys:)
            register_plans_from_tiers(get_pricing_tiers, plan_keys)
            router = ServerExchange::Router.new
            router.post('/checkout') { |req, res, _nxt| handle_checkout(req, res, get_pricing_tiers, plan_keys) }
            router.post('/cancel') { |_req, res, _nxt| handle_cancel(res) }
            router.get('/status') { |_req, res, _nxt| handle_status(res, plan_keys) }
            router.get('/tiers') { |_req, res, _nxt| res.json({ data: get_pricing_tiers.call }) }
            router
          end

          private

          def handle_checkout(req, res, get_pricing_tiers, plan_keys)
            register_plans_from_tiers(get_pricing_tiers, plan_keys)
            price_id = validate_checkout_price_id(req, res)
            return unless price_id

            user_id = ensure_user(res)
            return unless user_id
            return unknown_price_id(res, price_id) unless valid_price_ids(get_pricing_tiers).include?(price_id)

            execute_checkout(res, user_id, price_id)
          end

          def validate_checkout_price_id(req, res)
            body = req.body.is_a?(Hash) ? req.body.transform_keys(&:to_s) : {}
            price_id = body['priceId']
            return price_id if price_id.is_a?(String) && !price_id.empty?

            res.status(400).json({ error: I18n.t('validation.failed', default: 'Validation failed') })
            nil
          end

          def valid_price_ids(get_pricing_tiers)
            get_pricing_tiers.call.flat_map { |t| Array(t[:prices] || t['prices']) }
                             .filter_map { |p| p[:stripePriceId] || p['stripePriceId'] }
                             .reject { |id| id.to_s.empty? }
          end

          def execute_checkout(res, user_id, price_id)
            provider = Bond.get('payments', 'stripe')
            return provider_unavailable(res) unless provider.respond_to?(:update_subscription)

            respond_checkout_result(res, provider.update_subscription(userId: user_id, newProductId: price_id))
          end

          def respond_checkout_result(res, result)
            url = result[:checkoutUrl] || result['checkoutUrl']
            return res.json({ checkoutUrl: url }) if url
            if result[:updated] || result['updated']
              return res.json({ updated: true, subscription: result[:subscription] || result['subscription'] })
            end

            res.status(502).json(
              error: I18n.t('billing.error.checkoutFailed', default: 'Could not start checkout. Try again later.')
            )
          end

          def handle_cancel(res)
            user_id = ensure_user(res)
            return unless user_id

            provider = Bond.get('payments', 'stripe')
            return provider_unavailable(res) unless provider.respond_to?(:cancel_subscription)
            return res.json({ canceled: true }) if provider.cancel_subscription(userId: user_id)

            res.status(400).json(
              error: I18n.t('billing.error.cancelFailed', default: 'No active subscription to cancel.')
            )
          end

          def handle_status(res, plan_keys)
            user_id = ensure_user(res)
            return unless user_id

            tier = Entitlements.effective_tier(user_id)
            free_key = plan_keys[:free] || plan_keys['free']
            res.json(planKey: tier[:planKey], category: tier[:category], name: tier[:name],
                     limits: tier[:limits], isFree: tier[:planKey] == free_key)
          end

          def ensure_user(res)
            session = (res.locals || {})[:session] || (res.locals || {})['session']
            uid = session.is_a?(Hash) ? (session[:userId] || session['userId']) : nil
            return uid if uid

            res.status(401).json({ error: I18n.t('auth.unauthorized', default: 'Unauthorized') })
            nil
          end

          def unknown_price_id(res, price_id)
            msg = I18n.t('billing.error.unknownPriceId', { priceId: price_id },
                         default: 'Unknown priceId "{{priceId}}".')
            res.status(400).json({ error: msg })
          end

          def provider_unavailable(res)
            msg = I18n.t('billing.error.providerUnavailable',
                         default: 'Billing provider unavailable. Try again later.')
            res.status(503).json({ error: msg })
          end
        end
      end
    end
  end
end
