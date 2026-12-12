# frozen_string_literal: true

require 'openssl'

module Molecule
  module Providers
    class PaymentsCapture
      # Stripe-shaped capture payloads and event projections.
      module Payloads
        private

        def parse_event(type, object)
          return { type: type } unless type.start_with?('customer.subscription.')

          { type: Webhooks::EVENTS.fetch(type.delete_prefix('customer.subscription.'), type), subscription: event_info(type, object) }
        end

        def event_info(type, object)
          item = object.dig(:items, :data, 0) || {}
          data = { customerId: object[:customer]&.to_s, productId: item.dig(:price, :product)&.to_s,
                   priceId: item.dig(:price, :id)&.to_s, status: Webhooks::STATES.fetch(object[:status], 'unknown'),
                   isActive: Molecule::Payments.active_status?(object[:status]), autoRenews: renews?(type, object),
                   expiresAt: expiry(item[:current_period_end] || object[:current_period_end]) }
          data.compact
        end

        def renews?(type, obj)
          type != 'customer.subscription.deleted' && !obj[:cancel_at_period_end] &&
            (!obj[:canceled_at] || obj[:canceled_at].zero?)
        end

        def expiry(value)
          Time.at(value).utc.iso8601(3) if value.is_a?(Numeric) && !value.zero? && value.abs <= 8.64e12
        end

        def webhook_object(input)
          return subscription_object(subscription(input[:subscriptionId])) if input[:subscriptionId]
          if input[:checkoutSessionId]
            return session_object(fetch_record(:checkoutSessions, input[:checkoutSessionId],
                                               'checkout session'))
          end
          return input[:object] if input[:object]

          raise Error.new(:invalidState,
                          'buildWebhookRequest needs a subscriptionId, a checkoutSessionId or an explicit object.')
        end

        def session_object(session)
          { id: session[:id], object: 'checkout.session', mode: 'subscription', status: session[:status],
            payment_status: session[:status] == 'complete' ? 'paid' : 'unpaid', customer: session[:customerId],
            subscription: session[:subscriptionId], client_reference_id: session[:userId],
            metadata: session.slice(:userId),
            url: session[:url], success_url: session[:successUrl], cancel_url: session[:cancelUrl],
            created: session[:createdAt].div(1000), livemode: false }
        end

        def subscription_object(sub)
          { id: sub[:id], object: 'subscription', customer: sub[:customerId], status: sub[:status],
            cancel_at_period_end: sub[:cancelAtPeriodEnd], canceled_at: sub[:canceledAt],
            current_period_start: sub[:currentPeriodStart], current_period_end: sub[:currentPeriodEnd],
            start_date: sub[:createdAt].div(1000), livemode: false, metadata: sub.slice(:userId),
            items: { object: 'list', data: [subscription_item(sub)] } }
        end

        def subscription_item(sub)
          price = @catalog.fetch(sub[:priceId], {})
          { id: sub[:itemId], object: 'subscription_item', quantity: sub[:quantity],
            current_period_start: sub[:currentPeriodStart], current_period_end: sub[:currentPeriodEnd],
            price: { id: sub[:priceId], object: 'price', product: sub[:productId], unit_amount: price[:unitAmount],
                     currency: price[:currency] || 'usd', recurring: { interval: price[:interval] || 'month' } } }
        end
      end

      # Verify the original bytes before parsing the event.
      module Webhooks
        include Payloads

        HEADER = 'stripe-signature'
        DEVELOPMENT_KEY = 'whsec_capture_dev_secret'
        EVENTS = { 'created' => 'created', 'updated' => 'renewed', 'resumed' => 'renewed',
                   'pending_update_applied' => 'renewed', 'deleted' => 'canceled', 'paused' => 'paused',
                   'pending_update_expired' => 'expired', 'trial_will_end' => 'trial_ending' }.freeze
        STATES = { 'active' => 'active', 'canceled' => 'canceled', 'incomplete' => 'pending',
                   'incomplete_expired' => 'expired', 'past_due' => 'past_due', 'paused' => 'paused',
                   'trialing' => 'trialing', 'unpaid' => 'past_due' }.freeze

        def webhook_secret
          @options[:webhook_secret] || ENV['PAYMENTS_CAPTURE_WEBHOOK_SECRET'].to_s.then do |v|
            v.empty? ? DEVELOPMENT_KEY : v
          end
        end

        def build_webhook_request(type:, secret: webhook_secret, **input)
          object = webhook_object(input)
          event = { id: ledger.next_id('evt'), object: 'event', created: input.fetch(:signedAt, now).div(1000),
                    type: type, livemode: false, pending_webhooks: 1, request: { id: nil, idempotency_key: nil },
                    data: { object: object } }
          body = JSON.generate(event)
          signature = "t=#{event[:created]},v1=#{digest(body, secret, event[:created])}"
          @records[:webhookEvents] << { id: event[:id], type: type, rawBody: body, signature: signature,
                                        createdAt: now }
          { rawBody: body, body: body, headers: { HEADER => signature, 'content-type' => 'application/json' },
            event: event }
        end

        def handle_webhook_event(request)
          request = (request || {}).transform_keys(&:to_sym)
          raw = request[:rawBody] || request[:body]
          signature = read_signature(request[:headers])
          return reject_delivery(signature) unless signed?(raw, signature)

          require_secret
          return reject_delivery(signature) unless valid_signature?(raw, signature)

          deliver(JSON.parse(raw, symbolize_names: true), signature)
        rescue JSON::ParserError
          reject_delivery(signature)
        end

        private

        def signed?(raw, signature)
          raw.is_a?(String) && !raw.empty? && signature.is_a?(String) && !signature.empty?
        end

        def read_signature(headers)
          Array(headers&.find { |key, _| key.to_s.casecmp?(HEADER) }&.last).first
        end

        def require_secret
          return unless ENV['NODE_ENV'] == 'production' || ENV['RAILS_ENV'] == 'production'
          return unless webhook_secret == DEVELOPMENT_KEY

          raise 'Set PAYMENTS_CAPTURE_WEBHOOK_SECRET before serving webhook requests in production.'
        end

        def digest(body, secret, timestamp)
          OpenSSL::HMAC.hexdigest('SHA256', secret, "#{timestamp}.#{body}")
        end

        def valid_signature?(body, header)
          parts = header.split(',').map { |part| part.split('=', 2).map(&:strip) }
          stamp = Integer(parts.reverse.assoc('t')&.last, 10, exception: false)
          return false unless recent?(stamp)

          expected = digest(body, webhook_secret, stamp)
          parts.any? { |key, value| key == 'v1' && OpenSSL.secure_compare(expected, value.to_s) }
        end

        def recent?(stamp)
          tolerance = @options.fetch(:webhook_tolerance_seconds, 300)
          stamp && !webhook_secret.empty? && (!tolerance.positive? || (seconds - stamp).abs <= tolerance)
        end

        def reject_delivery(signature, id = nil)
          @records[:webhookDeliveries] << { verified: false, receivedAt: now,
                                            result: nil }.merge({ eventId: id }.compact)
          log('handleWebhookEvent', { signed: !signature.to_s.empty? }, nil)
        end

        def deliver(event, signature)
          return reject_delivery(signature) unless event.is_a?(Hash)
          return reject_delivery(signature, event[:id]) unless event[:type].is_a?(String)

          record_delivery(event, parse_event(event[:type], event.dig(:data, :object) || {}))
        end

        def record_delivery(event, result)
          @records[:webhookDeliveries] << { verified: true, type: event[:type], eventId: event[:id],
                                            result: result, receivedAt: now }.compact
          log('handleWebhookEvent', { type: event[:type] }, result)
        end
      end
    end
  end
end
