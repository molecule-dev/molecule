# frozen_string_literal: true

module Molecule
  module Providers
    class PaymentsCapture
      # Setup intents and portal sessions.
      module Cards
        def refund(amount: nil, reason: nil, **params)
          sub = subscription(params.fetch(:subscriptionId))
          cancel = params.fetch(:cancelSubscription, true)
          result = refund_record(sub, amount, cancel)
          result[:reason] = reason if reason
          if cancel && sub[:status] != 'canceled'
            sub.merge!(status: 'canceled', canceledAt: seconds, cancelAtPeriodEnd: false)
          end
          @records[:refunds] << result
          copy(result)
        end

        def create_portal_session(**params)
          user = params.fetch(:userId)
          customer_id = customer(user)
          return log('createPortalSession', params, nil) unless customer_id

          url = params[:returnUrl] || Molecule::Payments.resolve_billing_portal_return_url
          result = { id: ledger.next_id('bps'), url: }
          @records[:portalSessions] << result.merge(userId: user, customerId: customer_id, createdAt: now)
          log('createPortalSession', params, result)
        end

        def create_setup_intent(**params)
          metadata = params[:metadata] || {}
          customer_id = params[:customerId] || new_customer(metadata[:userId])
          fetch_record(:customers, customer_id, 'customer')
          save_intent(params, metadata, customer_id)
        rescue Error
          log('createSetupIntent', params, false)
          raise
        end

        def confirm_setup_intent(id, **card)
          intent = fetch_record(:setupIntents, id, 'SetupIntent')
          ensure_state(intent, 'SetupIntent', 'requires_payment_method')
          attach(intent, card)
        end

        def get_payment_method(id)
          method = find(:paymentMethods, id)
          log('getPaymentMethod', { providerPaymentMethodId: id }, method&.except(:createdAt)&.compact)
        end

        def detach_payment_method(id)
          method = find(:paymentMethods, id)
          attached = !method&.fetch(:customerId).nil?
          method[:customerId] = nil if attached
          log('detachPaymentMethod', { providerPaymentMethodId: id }, attached)
        end

        private

        def refund_record(sub, amount, cancel)
          price = @catalog.fetch(sub[:priceId], {})
          { id: ledger.next_id('re'), subscriptionId: sub[:id], currency: price[:currency] || 'usd',
            amount: amount || price[:unitAmount]&.*(sub[:quantity]), canceledSubscription: cancel, createdAt: now }
        end

        def expiration_year = Time.at(seconds).utc.year + 3

        def save_intent(params, metadata, customer_id)
          id = ledger.next_id('seti')
          result = { id: id, clientSecret: "#{id}_secret_capture", customerId: customer_id }
          @records[:setupIntents] << result.merge(status: 'requires_payment_method', metadata: copy(metadata),
                                                  createdAt: now)
          log('createSetupIntent', params, result)
        end

        def attach(intent, card)
          method = { id: ledger.next_id('pm'), customerId: intent[:customerId], brand: 'visa',
                     last4: '4242', expMonth: 12, expYear: expiration_year, createdAt: now }
          method.merge!(card.slice(:brand, :last4, :expMonth, :expYear).compact)
          @records[:paymentMethods] << method
          intent.merge!(status: 'succeeded', paymentMethodId: method[:id])
          copy(method)
        end
      end
    end
  end
end
