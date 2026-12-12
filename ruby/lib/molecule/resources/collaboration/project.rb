# frozen_string_literal: true

require_relative 'project/handlers'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-project (1.0.15).
      module Project
        ROUTES = [
          { method: 'post', path: '/projects', handler: 'create', middlewares: ['authenticate'] },
          { method: 'get', path: '/projects', handler: 'list', middlewares: ['authenticate'] },
          { method: 'get', path: '/projects/:id', handler: 'read', middlewares: ['authUser'] },
          { method: 'patch', path: '/projects/:id', handler: 'update', middlewares: ['authUser'] },
          { method: 'delete', path: '/projects/:id', handler: 'del', middlewares: ['authUser'] }
        ].freeze

        class << self
          def prepare(db = nil)
            Support.register_locales('project')
            Support.apply_schema(SCHEMA_SQL, db)
          end

          def project_type?(value) = Handlers.project_type?(value)
          alias is_project_type project_type?

          def request_handler_map
            {
              'create' => Handlers.method(:create), 'list' => Handlers.method(:list),
              'read' => Handlers.method(:read), 'update' => Handlers.method(:update),
              'del' => Handlers.method(:del), 'authUser' => Handlers.method(:auth_user)
            }
          end
        end
      end
    end
  end
end
