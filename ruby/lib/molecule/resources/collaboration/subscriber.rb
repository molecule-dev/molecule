# frozen_string_literal: true

require_relative 'subscriber/handlers'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-subscriber (1.0.9).
      module Subscriber
        ROUTES = [
          { method: 'post', path: '/subscribers', handler: 'subscribe',
            middlewares: %w[requireAdmin rateLimitSubscribe] },
          { method: 'get', path: '/subscribers/confirm/:token', handler: 'confirm',
            middlewares: ['rateLimitConfirm'] },
          { method: 'post', path: '/subscribers/unsubscribe/:token', handler: 'unsubscribe',
            middlewares: ['rateLimitUnsubscribe'] },
          { method: 'get', path: '/subscribers', handler: 'list', middlewares: ['requireAdmin'] },
          { method: 'get', path: '/subscribers/:id', handler: 'read', middlewares: ['requireAdmin'] },
          { method: 'delete', path: '/subscribers/:id', handler: 'del', middlewares: ['requireAdmin'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def request_handler_map
            {
              'subscribe' => Handlers.method(:subscribe_as_admin),
              'confirm' => Handlers.method(:confirm), 'unsubscribe' => Handlers.method(:unsubscribe),
              'list' => Handlers.method(:list), 'read' => Handlers.method(:read), 'del' => Handlers.method(:del),
              'requireAdmin' => Utilities.require_admin
            }
          end
        end
      end
    end
  end
end
