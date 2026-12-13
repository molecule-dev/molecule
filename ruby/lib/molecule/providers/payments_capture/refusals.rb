# frozen_string_literal: true

module Molecule
  module Providers
    class PaymentsCapture
      # Never record receipts or accept store notifications in a hosted checkout simulator.
      module Refusals
        HOSTED = 'This provider simulates a hosted-checkout vendor (verifyFlow "subscription").'

        def verify_receipt(_receipt, product)
          refuse('verifyReceipt', { productId: product },
                 "App Store receipts are signed by Apple and cannot be verified offline. #{HOSTED}")
        end

        def verify_purchase(_receipt, product)
          refuse('verifyPurchase', { productId: product },
                 "Google Play purchase tokens are issued by Google and cannot be verified offline. #{HOSTED}")
        end

        def parse_notification(body)
          refuse('parseNotification', { bodyType: body_type(body) },
                 'server-to-server store notifications come from Apple/Google. This provider delivers signed ' \
                 'webhooks instead (notificationFlow "webhook") — use handleWebhookEvent.')
        end

        private

        def body_type(body)
          case body
          when String then 'string'
          when Numeric then 'number'
          when true, false then 'boolean'
          else 'object'
          end
        end

        def refuse(method, args, reason)
          @records[:operations] << { method: method, args: args, outcome: 'refused', at: now }
          raise Error.new(:unsupported, "#{method} is not simulated by @molecule/api-payments-capture: #{reason}")
        end
      end
    end
  end
end
