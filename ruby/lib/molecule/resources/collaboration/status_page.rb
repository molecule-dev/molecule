# frozen_string_literal: true

require_relative 'status_page/handlers'

module Molecule
  module Resources
    module Collaboration
      # Ruby port of @molecule/api-resource-status-page (1.0.13).
      module StatusPage
        RESOURCE = { name: 'Service', table_name: 'services' }.freeze
        READ_MAP = {
          'getStatus' => :get_status, 'listServices' => :list_services, 'getService' => :get_service,
          'listIncidents' => :list_incidents, 'getUptime' => :get_uptime
        }.freeze
        WRITE_MAP = {
          'createService' => :create_service, 'updateService' => :update_service,
          'deleteService' => :delete_service, 'createIncident' => :create_incident,
          'updateIncident' => :update_incident
        }.freeze

        ROUTES = [
          { method: 'get', path: '/status', middlewares: [], handler: 'getStatus' },
          { method: 'get', path: '/status/services', middlewares: [], handler: 'listServices' },
          { method: 'get', path: '/status/services/:id', middlewares: [], handler: 'getService' },
          { method: 'get', path: '/status/incidents', middlewares: [], handler: 'listIncidents' },
          { method: 'get', path: '/status/uptime', middlewares: [], handler: 'getUptime' },
          { method: 'post', path: '/status/services', middlewares: ['requireAdmin'], handler: 'createService' },
          { method: 'patch', path: '/status/services/:id', middlewares: ['requireAdmin'], handler: 'updateService' },
          { method: 'delete', path: '/status/services/:id', middlewares: ['requireAdmin'], handler: 'deleteService' },
          { method: 'post', path: '/status/incidents', middlewares: ['requireAdmin'], handler: 'createIncident' },
          { method: 'patch', path: '/status/incidents/:id', middlewares: ['requireAdmin'], handler: 'updateIncident' }
        ].freeze

        class << self
          def prepare(db = nil)
            Support.register_locales('status-page')
            Support.apply_schema(SCHEMA_SQL, db)
          end

          def wrap_handler(handler)
            lambda do |req, res|
              result = handler.call(req, res)
              return unless result

              res.set(result[:headers]) if result[:headers]
              res.status(result[:statusCode]).send_body(result[:body])
            end
          end

          def create_request_handler_map
            table = RESOURCE[:table_name]
            reads = READ_MAP.transform_values { |meth| wrap_handler(ReadHandlers.public_send(meth, table_name: table)) }
            writes = WRITE_MAP.transform_values do |meth|
              wrap_handler(WriteHandlers.public_send(meth, table_name: table))
            end
            { 'requireAdmin' => Validation.require_admin }.merge(reads, writes)
          end
        end
      end
    end
  end
end
