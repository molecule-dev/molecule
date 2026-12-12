# frozen_string_literal: true

require 'uri'
require_relative '../../analytics'
require_relative '../../bond'
require_relative 'stripe_http'

module Molecule
  module Providers
    module Payments
      # Stripe off-session charges and payment method helpers.
      module StripeOffSession
        def charge_off_session(**options)
          amount = validate_charge_amount(options.fetch(:amountCents))
          pm_id = options[:paymentMethodId] || resolve_default_payment_method(options.fetch(:customerId))
          return no_saved_card_result unless pm_id

          execute_off_session_intent(options, amount, pm_id)
        end

        private

        def validate_charge_amount(amount_cents)
          amount = amount_cents.is_a?(Numeric) && amount_cents.finite? ? amount_cents.round : 0
          raise 'chargeOffSession requires a positive amountCents' unless amount.positive?

          amount
        end

        def resolve_default_payment_method(customer_id)
          default_pm = fetch_customer_default_pm(customer_id)
          return default_pm if default_pm

          list = StripeHttp.request('GET', '/v1/payment_methods',
                                    params: { customer: customer_id, type: 'card', limit: 1 })
          list[:data]&.first&.dig(:id)
        end

        def fetch_customer_default_pm(customer_id)
          cust = StripeHttp.request('GET', "/v1/customers/#{URI.encode_uri_component(customer_id)}")
          return nil if cust[:deleted]

          pm = cust.dig(:invoice_settings, :default_payment_method)
          pm.is_a?(String) ? pm : pm&.dig(:id)
        rescue StandardError => e
          track_stripe_error('chargeOffSession', e)
          nil
        end

        def no_saved_card_result
          { id: nil, status: 'failed', amountCents: 0, failureMessage: 'No saved card on file for this customer.' }
        end

        def execute_off_session_intent(options, amount, pm_id)
          intent = StripeHttp.request('POST', '/v1/payment_intents',
                                      params: off_session_params(options, amount, pm_id),
                                      idempotency_key: options.fetch(:idempotencyKey))
          project_payment_intent(intent, amount)
        rescue StripeCardError => e
          handle_card_decline(e)
        rescue StandardError => e
          report_stripe_failure('chargeOffSession', e)
        end

        def off_session_params(options, amount, pm_id)
          { customer: options.fetch(:customerId), amount:, currency: options.fetch(:currency, 'usd'),
            payment_method: pm_id, off_session: true, confirm: true,
            automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
            description: options[:description], metadata: options[:metadata] }.compact
        end

        def project_payment_intent(intent, amount)
          if intent[:status] == 'succeeded'
            received = intent[:amount_received]
            return { id: intent[:id], status: 'succeeded', amountCents: received.to_i.positive? ? received : amount }
          end

          status = intent[:status] == 'requires_action' ? 'requires_action' : 'failed'
          { id: intent[:id], status:, amountCents: 0, failureMessage: intent.dig(:last_payment_error, :message),
            declineCode: intent.dig(:last_payment_error, :decline_code) }.compact
        end

        def handle_card_decline(error)
          track_stripe_error('chargeOffSession', error)
          intent = error.payment_intent || {}
          status = intent[:status] == 'requires_action' ? 'requires_action' : 'failed'
          { id: intent[:id], status:, amountCents: 0, declineCode: error.decline_code,
            failureMessage: error.message }.compact
        end
      end

      # Stripe setup intents, saved card management, and usage overages.
      module StripeBillingOps
        include StripeOffSession

        def create_setup_intent(**options)
          customer_id = options[:customerId] || create_stripe_customer(options)
          body = { customer: customer_id, payment_method_types: ['card'], usage: 'off_session',
                   metadata: options[:metadata] }.compact
          intent = StripeHttp.request('POST', '/v1/setup_intents', params: body,
                                                                   idempotency_key: options[:idempotencyKey])
          raise 'Stripe SetupIntent missing client_secret' if intent[:client_secret].to_s.empty?

          { id: intent[:id], clientSecret: intent[:client_secret], customerId: customer_id }
        rescue StandardError => e
          report_stripe_failure('createSetupIntent', e)
        end

        def retrieve_payment_method(payment_method_id)
          pm = StripeHttp.request('GET', "/v1/payment_methods/#{URI.encode_uri_component(payment_method_id)}")
          card = pm[:card]
          return nil unless card

          customer = pm[:customer].is_a?(String) ? pm[:customer] : pm.dig(:customer, :id)
          { id: pm[:id], customerId: customer, brand: card[:brand], last4: card[:last4],
            expMonth: card[:exp_month], expYear: card[:exp_year] }.compact
        rescue StandardError => e
          track_stripe_error('retrievePaymentMethod', e)
          nil
        end
        alias get_payment_method retrieve_payment_method

        def detach_payment_method?(payment_method_id)
          StripeHttp.request('POST', "/v1/payment_methods/#{URI.encode_uri_component(payment_method_id)}/detach")
          true
        rescue StandardError => e
          track_stripe_error('detachPaymentMethod', e)
          false
        end
        alias detach_payment_method detach_payment_method?

        def report_usage_overage(**options)
          meta = (options[:metadata] || {}).merge(overagePriceId: options.fetch(:priceId))
          body = { customer: options.fetch(:customerId), amount: options.fetch(:amountCents).round,
                   currency: options.fetch(:currency, 'usd'), description: options[:description],
                   subscription: options[:subscriptionId], metadata: meta }.compact
          item = StripeHttp.request('POST', '/v1/invoiceitems', params: body,
                                                                idempotency_key: options.fetch(:idempotencyKey))
          { id: item[:id], amountCents: item[:amount] }
        rescue StandardError => e
          report_stripe_failure('reportUsageOverage', e)
        end

        private

        def create_stripe_customer(options)
          idem = options[:idempotencyKey] ? "#{options[:idempotencyKey]}:customer" : nil
          body = { metadata: options[:metadata] }.compact
          StripeHttp.request('POST', '/v1/customers', params: body, idempotency_key: idem).fetch(:id)
        end

        def report_stripe_failure(operation, error)
          track_stripe_error(operation, error)
          raise error
        end

        def track_stripe_error(operation, error)
          Molecule::Analytics.track_bond_failure(bond: 'payments-stripe', operation:, error:)
          Bond.logger.error("Error in Stripe #{operation}")
        end
      end

      # Stripe subscription status and payload normalizers.
      module StripeNormalization
        STATUS_MAP = {
          'active' => 'active', 'canceled' => 'canceled', 'incomplete' => 'pending',
          'incomplete_expired' => 'expired', 'past_due' => 'past_due', 'paused' => 'paused',
          'trialing' => 'trialing', 'unpaid' => 'past_due'
        }.freeze

        def normalize_subscription_status(raw_status)
          STATUS_MAP.fetch(raw_status.to_s, 'unknown')
        end

        def normalize_subscription(subscription)
          { provider: 'stripe', subscriptionId: subscription[:id],
            productId: subscription.dig(:items, :data, 0, :price, :product).to_s,
            status: normalize_subscription_status(subscription[:status]),
            isActive: %w[active trialing].include?(subscription[:status]),
            willRenew: !subscription[:cancel_at_period_end],
            **stripe_period_ms(subscription), rawData: subscription }.compact
        end

        private

        def stripe_period_ms(sub)
          { currentPeriodStart: sub[:current_period_start].to_i * 1000,
            currentPeriodEnd: sub[:current_period_end].to_i * 1000,
            canceledAt: sub[:canceled_at] ? sub[:canceled_at] * 1000 : nil }
        end

        def to_subscription_result(sub)
          raw_items = sub.dig(:items, :data) || []
          first = raw_items.first || {}
          { id: sub[:id], status: sub[:status], customer: extract_customer_id(sub[:customer]),
            items: { data: raw_items.map { |item| map_subscription_item(item) } },
            **subscription_periods(first, sub),
            cancel_at_period_end: sub[:cancel_at_period_end], canceled_at: sub[:canceled_at] }
        end

        def subscription_periods(first, sub)
          { current_period_start: first[:current_period_start] || sub[:current_period_start] || 0,
            current_period_end: first[:current_period_end] || sub[:current_period_end] || 0 }
        end

        def extract_customer_id(customer)
          customer.is_a?(String) ? customer : customer&.dig(:id)
        end

        def map_subscription_item(item)
          price = item[:price]
          mapped_price = if price
                           prod = price[:product].is_a?(String) ? price[:product] : nil
                           { id: price[:id], product: prod }.compact
                         end
          { id: item[:id], quantity: item[:quantity], price: mapped_price }.compact
        end
      end

      # Core Stripe REST operations for checkout, subscriptions, and billing portal.
      module StripeApi
        include StripeBillingOps
        include StripeNormalization

        def create_checkout_session(**options)
          session = StripeHttp.request('POST', '/v1/checkout/sessions',
                                       params: checkout_session_params(options),
                                       idempotency_key: options[:idempotencyKey])
          { id: session[:id], url: session[:url] }
        rescue StandardError => e
          report_stripe_failure('createCheckoutSession', e)
        end

        def create_portal_session_raw(**options)
          ret = options[:returnUrl] || ENV.fetch('APP_ORIGIN', nil) || ENV.fetch('ORIGIN', nil)
          body = { customer: options.fetch(:customerId), return_url: ret }.compact
          session = StripeHttp.request('POST', '/v1/billing_portal/sessions', params: body)
          { id: session[:id], url: session[:url] }
        rescue StandardError => e
          track_stripe_error('createPortalSession', e)
          nil
        end

        def get_checkout_session(session_id)
          session = StripeHttp.request('GET', "/v1/checkout/sessions/#{URI.encode_uri_component(session_id)}")
          sub = session[:subscription].is_a?(String) ? session[:subscription] : session.dig(:subscription, :id)
          { id: session[:id], url: session[:url], subscription: sub }.compact
        rescue StandardError => e
          report_stripe_failure('getCheckoutSession', e)
        end

        def get_subscription(subscription_id)
          sub = StripeHttp.request('GET', "/v1/subscriptions/#{URI.encode_uri_component(subscription_id)}",
                                   params: { expand: ['items.data'] })
          to_subscription_result(sub)
        rescue StandardError => e
          report_stripe_failure('getSubscription', e)
        end

        def cancel_subscription_by_id(subscription_id)
          sub = StripeHttp.request('DELETE', "/v1/subscriptions/#{URI.encode_uri_component(subscription_id)}")
          to_subscription_result(sub)
        rescue StandardError => e
          report_stripe_failure('cancelSubscription', e)
        end

        def update_subscription_by_id(subscription_id, params)
          sub = StripeHttp.request('POST', "/v1/subscriptions/#{URI.encode_uri_component(subscription_id)}", params:)
          to_subscription_result(sub)
        rescue StandardError => e
          report_stripe_failure('updateSubscription', e)
        end

        def verify_webhook_signature(payload, signature, secret_override = nil, now: Time.now.to_i)
          StripeHttp.verify_webhook_signature(payload, signature, secret_override, now:)
        end

        private

        def checkout_session_params(options)
          qty = [1, (options[:quantity] || 1).floor].max
          { mode: 'subscription', payment_method_types: ['card'],
            line_items: [{ price: options.fetch(:priceId), quantity: qty }],
            success_url: options.fetch(:successUrl), cancel_url: options.fetch(:cancelUrl),
            customer: options[:customerId], client_reference_id: options[:clientReferenceId],
            metadata: options[:metadata],
            subscription_data: options[:metadata] ? { metadata: options[:metadata] } : nil }.compact
        end
      end
    end
  end
end
