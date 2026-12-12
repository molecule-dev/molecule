# frozen_string_literal: true

require_relative 'template/handlers'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-template (1.1.1).
      module Template
        ROUTES = [
          { method: 'post', path: '/resource-templates', handler: 'create', middlewares: ['authenticate'] },
          { method: 'get', path: '/resource-templates', handler: 'list', middlewares: ['authenticate'] },
          { method: 'get', path: '/resource-templates/:id', handler: 'read', middlewares: ['authenticate'] },
          { method: 'patch', path: '/resource-templates/:id', handler: 'update', middlewares: ['authenticate'] },
          { method: 'delete', path: '/resource-templates/:id', handler: 'del', middlewares: ['authenticate'] },
          { method: 'post', path: '/resource-templates/:id/instantiate', handler: 'instantiate',
            middlewares: ['authenticate'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def request_handler_map
            {
              'create' => Handlers.method(:create), 'list' => Handlers.method(:list),
              'read' => Handlers.method(:read), 'update' => Handlers.method(:update),
              'del' => Handlers.method(:del), 'instantiate' => Handlers.method(:instantiate)
            }
          end
        end
      end
    end
  end
end
