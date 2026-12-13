# frozen_string_literal: true

require_relative 'order/handlers'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-order (1.1.10).
      module Order
        ROUTES = [
          { method: 'post', path: '/orders', handler: 'create', middlewares: ['authenticate'] },
          { method: 'get', path: '/orders', handler: 'list', middlewares: ['authenticate'] },
          { method: 'get', path: '/orders/:id', handler: 'read', middlewares: ['authenticate'] },
          { method: 'put', path: '/orders/:id/status', handler: 'updateStatus', middlewares: ['authenticate'] },
          { method: 'post', path: '/orders/:id/cancel', handler: 'cancel', middlewares: ['authenticate'] },
          { method: 'post', path: '/orders/:id/refund', handler: 'refund', middlewares: ['authenticate'] },
          { method: 'get', path: '/orders/:id/history', handler: 'getHistory', middlewares: ['authenticate'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def merchant_authorizer=(authorizer)
            Authorizers.merchant_authorizer = authorizer
          end

          def merchant_authorizer = Authorizers.merchant_authorizer
          alias set_order_merchant_authorizer merchant_authorizer=
          alias get_order_merchant_authorizer merchant_authorizer

          def request_handler_map
            {
              'create' => CreateHandler.method(:create), 'list' => ReadHandlers.method(:list),
              'read' => ReadHandlers.method(:read), 'updateStatus' => LifecycleHandlers.method(:update_status),
              'cancel' => LifecycleHandlers.method(:cancel), 'refund' => LifecycleHandlers.method(:refund),
              'getHistory' => ReadHandlers.method(:get_history)
            }
          end
        end
      end
    end
  end
end
