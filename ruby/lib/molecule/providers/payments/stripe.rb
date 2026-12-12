# frozen_string_literal: true

require 'digest'
require 'time'
require_relative '../../analytics'
require_relative '../../bond'
require_relative '../../payments'
require_relative 'stripe_api'
require_relative 'stripe_connect'

module Molecule
  module Providers
    module Payments
      # Stripe webhook event projection helpers for the PaymentProvider bond adapter.
      module StripeWebhookAdapter
        EVENT_MAP = {
          'customer.subscription.created' => 'created',
          'customer.subscription.updated' => 'renewed',
          'customer.subscription.deleted' => 'canceled',
          'customer.subscription.paused' => 'paused',
          'customer.subscription.resumed' => 'renewed',
          'customer.subscription.pending_update_applied' => 'renewed',
          'customer.subscription.pending_update_expired' => 'expired',
          'customer.subscription.trial_will_end' => 'trial_ending'
        }.freeze

        def handle_webhook_event(req, now: Time.now.to_i)
          raw, sig = extract_stripe_webhook(req)
          return nil unless raw && sig

          event = verify_webhook_signature(raw, sig, nil, now:)
          return { type: event[:type] } unless event[:type].start_with?('customer.subscription.')

          { type: EVENT_MAP.fetch(event[:type], event[:type]),
            subscription: project_webhook_sub(event[:type], event.dig(:data, :object) || {}) }
        rescue StandardError => e
          track_stripe_error('handleWebhookEvent', e)
          nil
        end

        private

        def extract_stripe_webhook(req)
          request = req.is_a?(Hash) ? req.transform_keys(&:to_sym) : {}
          raw = request[:rawBody] || request[:body]
          sig = read_connect_header(request[:headers], 'stripe-signature')
          [raw, sig]
        end

        def project_webhook_sub(event_type, sub)
          item = sub.dig(:items, :data, 0) || {}
          raw_status = sub[:status].is_a?(String) ? sub[:status] : nil
          base = webhook_item_fields(sub, item)
          base.merge(webhook_status_fields(event_type, sub, raw_status)).compact
        end

        def webhook_item_fields(sub, item)
          { customerId: sub[:customer]&.to_s, productId: item.dig(:price, :product)&.to_s,
            priceId: item.dig(:price, :id)&.to_s,
            expiresAt: unix_to_iso(item[:current_period_end] || sub[:current_period_end]) }
        end

        def webhook_status_fields(event_type, sub, raw_status)
          { autoRenews: webhook_renews?(event_type, sub), status: normalize_subscription_status(raw_status),
            isActive: %w[active trialing].include?(raw_status) }
        end

        def webhook_renews?(event_type, sub)
          event_type != 'customer.subscription.deleted' && !sub[:canceled_at] && !sub[:cancel_at_period_end]
        end

        def unix_to_iso(value)
          return nil unless value.is_a?(Numeric) && !value.zero?

          ms = value * 1000.0
          Time.at(value).utc.iso8601(3) if ms.finite? && ms.abs <= 8.64e15
        end

        def format_verified_stripe_sub(sub, norm, via_checkout)
          period_end = norm[:currentPeriodEnd]
          expires = period_end.positive? ? Time.at(Rational(period_end, 1000)).utc.iso8601(3) : nil
          customer = sub[:customer].is_a?(String) ? sub[:customer] : nil
          { productId: norm[:productId], priceId: sub.dig(:items, :data, 0, :price, :id)&.to_s,
            transactionId: norm[:subscriptionId], expiresAt: expires, autoRenews: norm[:willRenew],
            data: { customerId: customer, viaCheckoutSession: via_checkout }.compact }.compact
        end
      end

      # Stripe PaymentProvider adapter wrapping checkout, subscriptions, portal, cards and Connect.
      class Stripe
        include StripeApi
        include StripeConnect
        include StripeWebhookAdapter

        UPDATABLE_OR_OVER = %w[active trialing canceled incomplete_expired].freeze

        def provider_name = 'stripe'
        def verify_flow = 'subscription'
        def notification_flow = 'webhook'

        def verify_subscription(subscription_id, now_ms: (Time.now.to_f * 1000).floor)
          via_checkout = subscription_id.start_with?('cs_')
          resolved_id = via_checkout ? resolve_checkout_sub(subscription_id) : subscription_id
          return nil unless resolved_id

          sub = get_subscription(resolved_id)
          build_verified_stripe_sub(sub, via_checkout, now_ms) if sub
        rescue StandardError => e
          handle_adapter_error('verifySubscription', e, nil)
        end

        def update_subscription(**params)
          existing = find_stripe_record_field(params.fetch(:userId), :subscriptionId)
          if existing
            result = attempt_plan_change(existing, params)
            return result unless result.nil?
          end

          start_stripe_checkout(params)
        rescue StandardError => e
          handle_adapter_error('updateSubscription', e, { updated: false })
        end

        def cancel_subscription?(**params)
          sub_id = find_stripe_record_field(params.fetch(:userId), :subscriptionId)
          return false if sub_id.to_s.empty?

          sub = get_subscription(sub_id)
          return false unless sub

          !update_subscription_by_id(sub_id, { cancel_at_period_end: true }).nil?
        rescue StandardError => e
          handle_adapter_error('cancelSubscription', e, false)
        end
        alias cancel_subscription cancel_subscription?

        def create_portal_session(**params)
          return create_portal_session_raw(**params) if params.key?(:customerId)

          customer_id = find_stripe_record_field(params.fetch(:userId), :customerId)
          return nil if customer_id.to_s.empty?

          create_portal_session_raw(customerId: customer_id, returnUrl: params[:returnUrl])
        rescue StandardError => e
          handle_adapter_error('createPortalSession', e, nil)
        end

        private

        def handle_adapter_error(operation, error, fallback)
          track_stripe_error(operation, error)
          raise error if Molecule::Payments.config_not_configured_error?(error)

          fallback
        end

        def resolve_checkout_sub(session_id)
          get_checkout_session(session_id)[:subscription]
        end

        def build_verified_stripe_sub(sub, via_checkout, now_ms)
          norm = normalize_subscription(sub)
          return nil unless norm[:isActive]
          return nil if norm[:currentPeriodEnd].positive? && norm[:currentPeriodEnd] <= now_ms

          format_verified_stripe_sub(sub, norm, via_checkout)
        end

        def find_stripe_record_field(user_id, field)
          records = Bond.get('paymentRecords')
          return nil unless records

          records.find_by_user_id(user_id, 'stripe')&.dig(:data, field)
        end

        def attempt_plan_change(sub_id, params)
          sub = get_subscription(sub_id)
          status = sub[:status]
          return { updated: false } if status && !UPDATABLE_OR_OVER.include?(status)
          return nil unless sub.dig(:items, :data, 0, :id) && (status.nil? || %w[active trialing].include?(status))

          apply_plan_change(sub_id, sub.dig(:items, :data, 0, :id), params)
        end

        def apply_plan_change(sub_id, item_id, params)
          qty = [1, (params[:quantity] || 1).floor].max
          updated = update_subscription_by_id(sub_id, proration_behavior: 'always_invoice',
                                                      payment_behavior: 'error_if_incomplete',
                                                      items: [{ id: item_id, price: params.fetch(:newProductId),
                                                                quantity: qty }])
          return nil unless updated

          period_end = updated[:current_period_end]
          { updated: true, subscription: { expiresAt: unix_to_iso(period_end),
                                           autoRenews: !updated[:cancel_at_period_end] }.compact }
        end

        def start_stripe_checkout(params)
          redirects = Molecule::Payments.resolve_checkout_redirect_urls(provider: 'stripe',
                                                                        session_id_token: '{CHECKOUT_SESSION_ID}')
          user_id = params.fetch(:userId)
          price_id = params.fetch(:newProductId)
          qty = params[:quantity]
          idem = Digest::SHA256.hexdigest("checkout:#{user_id}:#{price_id}:#{qty || 1}:#{Time.now.to_i / 300}")
          session = create_checkout_session(priceId: price_id, quantity: qty, successUrl: redirects[:successUrl],
                                            cancelUrl: redirects[:cancelUrl], clientReferenceId: user_id,
                                            metadata: { userId: user_id }, idempotencyKey: idem)
          session[:id] && session[:url] ? { updated: false, checkoutUrl: session[:url] } : { updated: false }
        end
      end
    end
  end
end
