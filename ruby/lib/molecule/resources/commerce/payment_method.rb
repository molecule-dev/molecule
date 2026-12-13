# frozen_string_literal: true

require_relative 'router'
require_relative 'payment_method/handlers'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-payment-method (1.0.8).
      module PaymentMethod
        ROUTES = [
          { method: 'post', path: '/me/payment-methods/setup-intent', handler: 'createSetupIntent',
            middlewares: %w[authenticate rateLimitSetupIntent] },
          { method: 'get', path: '/me/payment-methods', handler: 'listPaymentMethods', middlewares: ['authenticate'] },
          { method: 'put', path: '/me/payment-methods/:id/default', handler: 'setDefaultPaymentMethod',
            middlewares: ['authenticate'] },
          { method: 'delete', path: '/me/payment-methods/:id', handler: 'deletePaymentMethod',
            middlewares: ['authenticate'] }
        ].freeze

        class << self
          def prepare(db = nil)
            Service.register_secrets
            Support.apply_schema(SCHEMA_SQL, db)
          end

          def authenticate_middleware
            lambda do |_req, res, nxt|
              return Support.send_unauthorized(res) unless Support.session_user_id(res)

              nxt.call
            end
          end

          def request_handler_map
            {
              'authenticate' => authenticate_middleware,
              'rateLimitSetupIntent' => RateLimiter.middleware('payment-method:setup-intent',
                                                               Support.method(:session_user_id)),
              'createSetupIntent' => Handlers.method(:create_setup_intent),
              'listPaymentMethods' => Handlers.method(:list_payment_methods),
              'setDefaultPaymentMethod' => Handlers.method(:set_default_payment_method),
              'deletePaymentMethod' => Handlers.method(:delete_payment_method)
            }
          end
        end
      end
    end
  end
end
