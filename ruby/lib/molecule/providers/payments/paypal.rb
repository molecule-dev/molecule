# frozen_string_literal: true

require 'digest'
require 'json'
require 'time'
require_relative '../../bond'
require_relative '../../payments'
require_relative 'paypal_client'

module Molecule
  module Providers
    module Payments
      # PayPal webhook normalization and event mapping helpers.
      module PayPalWebhooks
        EVENT_MAP = {
          'BILLING.SUBSCRIPTION.CREATED' => 'created', 'BILLING.SUBSCRIPTION.ACTIVATED' => 'created',
          'BILLING.SUBSCRIPTION.UPDATED' => 'renewed', 'BILLING.SUBSCRIPTION.RE-ACTIVATED' => 'renewed',
          'PAYMENT.SALE.COMPLETED' => 'renewed', 'BILLING.SUBSCRIPTION.CANCELLED' => 'canceled',
          'BILLING.SUBSCRIPTION.SUSPENDED' => 'paused', 'BILLING.SUBSCRIPTION.EXPIRED' => 'expired',
          'PAYMENT.SALE.REFUNDED' => 'refund', 'PAYMENT.SALE.REVERSED' => 'refund'
        }.freeze

        def handle_webhook_event(req)
          parsed = extract_webhook_request(req)
          return nil unless parsed

          event = verify_webhook_signature(**parsed)
          return nil unless event && !event[:type].to_s.empty?

          project_webhook_event(event[:type], event[:resource])
        rescue StandardError
          Bond.logger.error('PayPal bondAdapter handleWebhookEvent error')
          nil
        end

        private

        def extract_webhook_request(req)
          request = req.is_a?(Hash) ? req.transform_keys(&:to_sym) : {}
          raw = request[:rawBody] || request[:body]
          params = transmission_headers(request[:headers])
          return nil unless raw && params.values_at(:transmissionId, :transmissionTime, :transmissionSig, :certUrl).all?

          event = parse_webhook_body(raw)
          params.merge(webhookEvent: event) if event
        end

        def transmission_headers(hdrs)
          { authAlgo: read_paypal_header(hdrs, 'paypal-auth-algo') || '',
            certUrl: read_paypal_header(hdrs, 'paypal-cert-url'),
            transmissionId: read_paypal_header(hdrs, 'paypal-transmission-id'),
            transmissionSig: read_paypal_header(hdrs, 'paypal-transmission-sig'),
            transmissionTime: read_paypal_header(hdrs, 'paypal-transmission-time') }
        end

        def read_paypal_header(hdrs, name)
          return nil unless hdrs.is_a?(Hash)

          _, value = hdrs.find { |key, _| key.to_s.downcase == name }
          value.is_a?(Array) ? value.first : value
        end

        def parse_webhook_body(raw)
          return raw.transform_keys(&:to_sym) if raw.is_a?(Hash)

          JSON.parse(raw.to_s, symbolize_names: true)
        rescue JSON::ParserError
          nil
        end

        def project_webhook_event(event_type, resource)
          type = EVENT_MAP.fetch(event_type, event_type)
          if event_type.start_with?('BILLING.SUBSCRIPTION.')
            return { type:, subscription: subscription_fields(resource) }
          end
          return sale_webhook_event(type, resource) if event_type.start_with?('PAYMENT.SALE.')

          { type: event_type }
        end

        def sale_webhook_event(type, resource)
          agreement_id = resource[:billing_agreement_id]
          return { type: } unless agreement_id.is_a?(String) && !agreement_id.empty?

          { type:, subscription: subscription_fields(get_subscription(agreement_id)) }
        rescue StandardError
          { type: }
        end

        def subscription_fields(sub)
          plan_id = sub[:plan_id].is_a?(String) ? sub[:plan_id] : nil
          plan = plan_id ? try_get_plan(plan_id) : nil
          raw_status = sub[:status].is_a?(String) ? sub[:status] : nil
          base = { customerId: sub.dig(:subscriber, :payer_id), transactionId: sub[:id],
                   productId: plan&.dig(:product_id), priceId: plan_id }
          base.merge(subscription_timing_fields(sub, raw_status)).compact
        end

        def subscription_timing_fields(sub, raw_status)
          next_ms = parse_ms(sub.dig(:billing_info, :next_billing_time))
          { expiresAt: next_ms ? Time.at(Rational(next_ms, 1000)).utc.iso8601(3) : nil,
            autoRenews: raw_status == 'ACTIVE', status: normalize_subscription_status(raw_status),
            isActive: raw_status == 'ACTIVE' }
        end

        def verified_subscription_result(sub, plan, norm)
          end_ms = norm[:currentPeriodEnd]
          { productId: plan&.dig(:product_id) || norm[:productId], priceId: sub[:plan_id],
            transactionId: norm[:subscriptionId],
            expiresAt: end_ms ? Time.at(Rational(end_ms, 1000)).utc.iso8601(3) : nil,
            autoRenews: norm[:willRenew], data: verified_sub_data(sub, norm) }.compact
        end

        def verified_sub_data(sub, norm)
          { customerId: sub.dig(:subscriber, :payer_id), planId: sub[:plan_id],
            subscriptionId: norm[:subscriptionId], userId: sub[:custom_id],
            viaCheckoutSession: true }.compact
        end

        def format_completed_order(order)
          unit = Array(order[:purchase_units]).first || {}
          capture = Array(unit.dig(:payments, :captures)).first || {}
          { productId: unit[:reference_id] || unit[:custom_id] || '',
            transactionId: capture[:id] || order[:id], autoRenews: false,
            data: order_data_fields(order, unit) }
        end

        def order_data_fields(order, unit)
          { customerId: order.dig(:payer, :payer_id), orderId: order[:id],
            userId: unit[:custom_id], viaCheckoutSession: true }.compact
        end
      end

      # PayPal payment provider implementing subscriptions, orders, and webhooks.
      class PayPal
        include PayPalClient
        include PayPalWebhooks

        def initialize
          @cached_token = nil
        end

        def provider_name = 'paypal'
        def verify_flow = 'subscription'
        def notification_flow = 'webhook'

        def verify_subscription(subscription_id, now_ms: (Time.now.to_f * 1000).floor)
          if subscription_id.start_with?('I-')
            verify_billing_subscription(subscription_id, now_ms)
          else
            verify_one_time_order(subscription_id)
          end
        rescue StandardError => e
          raise if Molecule::Payments.config_not_configured_error?(e)

          Bond.logger.error('PayPal bondAdapter verifySubscription error')
          nil
        end

        def update_subscription(**params)
          user_id = params.fetch(:userId)
          new_product_id = params.fetch(:newProductId)
          existing = find_user_subscription_id(user_id)
          return revise_existing_subscription(existing, new_product_id) if existing

          start_checkout_subscription(user_id, new_product_id, params[:quantity] || 1)
        rescue StandardError => e
          raise if Molecule::Payments.config_not_configured_error?(e)

          Bond.logger.error('PayPal bondAdapter updateSubscription error')
          { updated: false }
        end

        def cancel_subscription?(target = nil, reason = nil, **params)
          return cancel_billing_subscription?(target, reason) if target.is_a?(String)

          uid = params[:userId] || (target.is_a?(Hash) ? target[:userId] : nil)
          cancel_user_subscription?(uid)
        end
        alias cancel_subscription cancel_subscription?

        private

        def try_get_plan(plan_id)
          get_plan(plan_id)
        rescue StandardError
          nil
        end

        def verify_billing_subscription(subscription_id, now_ms)
          sub = get_subscription(subscription_id)
          plan = sub[:plan_id] ? try_get_plan(sub[:plan_id]) : nil
          norm = normalize_subscription(sub, plan)
          return nil unless norm[:isActive] && (!norm[:currentPeriodEnd] || norm[:currentPeriodEnd] > now_ms)

          verified_subscription_result(sub, plan, norm)
        end

        def verify_one_time_order(order_id)
          order = get_order(order_id)
          order = capture_order(order_id) if order[:status] == 'APPROVED'
          return nil unless order[:status] == 'COMPLETED'

          format_completed_order(order)
        end

        def find_user_subscription_id(user_id)
          records = Bond.get('paymentRecords')
          return nil unless records

          payment = records.find_by_user_id(user_id, 'paypal')
          payment&.dig(:data, :subscriptionId)
        end

        def revise_existing_subscription(subscription_id, new_product_id)
          revised = revise_subscription(subscription_id, new_product_id)
          return { updated: false, checkoutUrl: revised[:approveUrl] } if revised[:approveUrl]

          sub = revised[:subscription]
          next_ms = parse_ms(sub.dig(:billing_info, :next_billing_time))
          expires = next_ms && next_ms.abs <= 8.64e15 ? Time.at(Rational(next_ms, 1000)).utc.iso8601(3) : nil
          { updated: true, subscription: { expiresAt: expires, autoRenews: sub[:status] == 'ACTIVE' }.compact }
        end

        def start_checkout_subscription(user_id, plan_id, quantity)
          redirects = Molecule::Payments.resolve_checkout_redirect_urls(provider: 'paypal')
          window = Time.now.to_i / 300
          key = Digest::SHA256.hexdigest("checkout:#{user_id}:#{plan_id}:#{quantity}:#{window}")[0, 36]
          session = create_subscription(planId: plan_id, returnUrl: redirects[:successUrl],
                                        cancelUrl: redirects[:cancelUrl], customId: user_id,
                                        quantity:, idempotencyKey: key)
          session[:id] && session[:url] ? { updated: false, checkoutUrl: session[:url] } : { updated: false }
        end

        def cancel_user_subscription?(user_id)
          sub_id = find_user_subscription_id(user_id)
          sub_id ? cancel_billing_subscription?(sub_id) : false
        rescue StandardError => e
          raise if Molecule::Payments.config_not_configured_error?(e)

          Bond.logger.error('PayPal bondAdapter cancelSubscription error')
          false
        end
      end
    end
  end
end
