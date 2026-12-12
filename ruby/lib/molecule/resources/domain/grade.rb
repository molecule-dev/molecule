# frozen_string_literal: true

require_relative 'grade/handlers'

module Molecule
  module Resources
    module Domain
      # Ruby port of @molecule/api-resource-grade (1.0.9).
      module Grade
        ROUTES = [
          { method: 'post', path: '/grades', handler: 'create', middlewares: ['requireAdmin'] },
          { method: 'get', path: '/grades', handler: 'list', middlewares: ['authenticate'] },
          { method: 'get', path: '/grades/:id', handler: 'read', middlewares: ['authenticate'] },
          { method: 'patch', path: '/grades/:id', handler: 'update', middlewares: ['requireAdmin'] },
          { method: 'delete', path: '/grades/:id', handler: 'del', middlewares: ['requireAdmin'] },
          { method: 'get', path: '/enrollments/:enrollmentId/grade-average', handler: 'courseAverage',
            middlewares: ['authenticate'] },
          { method: 'get', path: '/users/:userId/gpa', handler: 'gpa', middlewares: ['requireSelfOrAdmin'] },
          { method: 'get', path: '/users/:userId/transcript', handler: 'transcript',
            middlewares: ['requireSelfOrAdmin'] }
        ].freeze

        class << self
          def prepare(db = nil)
            Support.register_locales('@molecule/api-locales-resource-grade')
            Support.apply_schema(SCHEMA_SQL, db)
          end

          def request_handler_map
            {
              'courseAverage' => AggregateHandlers.method(:course_average),
              'create' => Handlers.method(:create), 'del' => Handlers.method(:del),
              'gpa' => AggregateHandlers.method(:gpa), 'list' => Handlers.method(:list),
              'read' => Handlers.method(:read), 'transcript' => AggregateHandlers.method(:transcript),
              'update' => Handlers.method(:update), 'authenticate' => Authorizers.authenticate,
              'requireAdmin' => Authorizers.require_admin,
              'requireSelfOrAdmin' => Authorizers.require_self_or_admin
            }
          end
        end
      end
    end
  end
end
