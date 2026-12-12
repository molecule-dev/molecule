# frozen_string_literal: true

require_relative 'inventory/reservation_handlers'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-inventory (1.0.9).
      module Inventory
        ROUTES = [
          { method: 'get', path: '/inventory/alerts', handler: 'getAlerts', middlewares: ['authenticate'] },
          { method: 'get', path: '/inventory/:productId', handler: 'getStock', middlewares: ['authenticate'] },
          { method: 'put', path: '/inventory/:productId', handler: 'updateStock',
            middlewares: ['requireInventoryAdmin'] },
          { method: 'post', path: '/inventory/:productId/reserve', handler: 'reserve', middlewares: ['authenticate'] },
          { method: 'delete', path: '/inventory/reservations/:reservationId', handler: 'release',
            middlewares: ['authenticate'] },
          { method: 'post', path: '/inventory/reservations/:reservationId/confirm', handler: 'confirm',
            middlewares: ['authenticate'] },
          { method: 'get', path: '/inventory/:productId/movements', handler: 'getMovements',
            middlewares: ['authenticate'] },
          { method: 'post', path: '/inventory/bulk', handler: 'bulkUpdate', middlewares: ['requireInventoryAdmin'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def request_handler_map
            {
              'getStock' => Handlers.method(:get_stock), 'updateStock' => Handlers.method(:update_stock),
              'reserve' => ReservationHandlers.method(:reserve), 'release' => ReservationHandlers.method(:release),
              'confirm' => ReservationHandlers.method(:confirm), 'getAlerts' => Handlers.method(:get_alerts),
              'getMovements' => Handlers.method(:get_movements), 'bulkUpdate' => BulkHandlers.method(:bulk_update),
              'requireInventoryAdmin' => Authorizers.require_inventory_admin
            }
          end
        end
      end
    end
  end
end
