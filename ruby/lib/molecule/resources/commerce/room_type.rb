# frozen_string_literal: true

require_relative 'room_type/handlers'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-room-type (1.0.9).
      module RoomType
        ROUTES = [
          { method: 'post', path: '/room-types', handler: 'create', middlewares: ['requireAdmin'] },
          { method: 'get', path: '/room-types', handler: 'list' },
          { method: 'get', path: '/room-types/:id', handler: 'read' },
          { method: 'patch', path: '/room-types/:id', handler: 'update', middlewares: ['requireAdmin'] },
          { method: 'delete', path: '/room-types/:id', handler: 'del', middlewares: ['requireAdmin'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def request_handler_map
            {
              'create' => Handlers.method(:create), 'list' => Handlers.method(:list),
              'read' => Handlers.method(:read), 'update' => Handlers.method(:update),
              'del' => Handlers.method(:del), 'requireAdmin' => Authorizers.require_admin
            }
          end
        end
      end
    end
  end
end
