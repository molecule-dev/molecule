# frozen_string_literal: true

require_relative 'validation'

module Molecule
  module Resources
    module Collaboration
      module StatusPage
        # Public read handlers for @molecule/api-resource-status-page.
        module ReadHandlers
          module_function

          def get_status(table_name: 'services')
            lambda do |_req, _res = nil|
              services = Database.find_many(table_name, where: [{ field: 'enabled', operator: '=', value: true }],
                                                        orderBy: [{ field: 'name', direction: 'asc' }])
              statuses = services.map { |svc| service_status_summary(svc) }
              { statusCode: 200, body: { 'status' => overall_status(statuses), 'services' => statuses,
                                         'checkedAt' => Support.iso_now } }
            end
          end

          def list_services(table_name: 'services')
            lambda do |_req, _res = nil|
              services = Database.find_many(table_name, orderBy: [{ field: 'name', direction: 'asc' }])
              rows = services.map { |svc| svc.merge('latestCheck' => latest_check_for(svc['id'])) }
              { statusCode: 200, body: rows }
            end
          end

          def get_service(table_name: 'services')
            lambda do |req, _res = nil|
              id = req.param('id').to_s
              service = Database.find_by_id(table_name, id)
              return error_result(404, 'status.error.serviceNotFound', 'Service not found') unless service

              checks = Database.find_many('checks', where: [{ field: 'serviceId', operator: '=', value: id }],
                                                    orderBy: [{ field: 'checkedAt', direction: 'desc' }], limit: 50)
              { statusCode: 200, body: { 'props' => service.merge('recentChecks' => checks) } }
            end
          end

          def list_incidents(table_name: 'services')
            _unused = table_name
            lambda { |req, _res = nil|
              { statusCode: 200, body: Database.find_many('incidents', incident_query_opts(req.query)) }
            }
          end

          def incident_query_opts(qry)
            opts = { orderBy: [{ field: 'startedAt', direction: 'desc' }],
                     limit: Support.js_number_or(qry['limit'], 50).to_i.clamp(1, 1000),
                     offset: [Support.js_number_or(qry['offset'], 0).to_i, 0].max }
            opts[:where] = [{ field: 'status', operator: '=', value: qry['status'] }] if qry['status']
            opts
          end

          def get_uptime(table_name: 'services')
            _unused = table_name
            lambda do |req, _res = nil|
              opts = { orderBy: [{ field: 'serviceId', direction: 'asc' }] }
              if req.query['serviceId']
                opts[:where] =
                  [{ field: 'serviceId', operator: '=', value: req.query['serviceId'] }]
              end
              { statusCode: 200, body: Database.find_many('uptimeWindows', opts) }
            end
          end

          def latest_check_for(service_id)
            Database.find_many('checks', where: [{ field: 'serviceId', operator: '=', value: service_id }],
                                         orderBy: [{ field: 'checkedAt', direction: 'desc' }], limit: 1).first
          end

          def service_status_summary(svc)
            check = latest_check_for(svc['id'])
            { 'id' => svc['id'], 'name' => svc['name'], 'status' => check ? check['status'] : 'unknown',
              'latencyMs' => check ? check['latencyMs'] : nil }
          end

          def overall_status(statuses)
            return 'down' if statuses.any? { |s| s['status'] == 'down' }
            return 'degraded' if statuses.any? { |s| s['status'] == 'degraded' }

            'operational'
          end

          def error_result(code, key, fallback, vars = nil)
            { statusCode: code, body: { 'error' => I18n.t(key, vars, default: fallback), 'errorKey' => key } }
          end
        end

        # Admin-gated mutation handlers for @molecule/api-resource-status-page.
        module WriteHandlers
          module_function

          def create_service(table_name: 'services')
            ->(req, res) { handle_create_service(table_name, req, res) }
          end

          def update_service(table_name: 'services')
            ->(req, res) { handle_update_service(table_name, req, res) }
          end

          def delete_service(table_name: 'services')
            ->(req, res) { handle_delete_service(table_name, req, res) }
          end

          def create_incident(table_name: 'services')
            _unused = table_name
            ->(req, res) { handle_create_incident(req, res) }
          end

          def update_incident(table_name: 'services')
            _unused = table_name
            ->(req, res) { handle_update_incident(req, res) }
          end

          def handle_create_service(table_name, req, res)
            return forbidden_result unless Validation.status_admin?(res)

            parsed = Validation.parse_create_service(req.body)
            return validation_result(parsed[:issues]) unless parsed[:success]

            row = Database.create(table_name, parsed[:data])[:data]
            Support.track_analytics({ name: 'service.created', properties: { serviceId: row['id'] } })
            { statusCode: 201, body: { 'props' => row } }
          end

          def handle_update_service(table_name, req, res)
            return forbidden_result unless Validation.status_admin?(res)

            id = req.param('id').to_s
            return service_not_found unless Database.find_by_id(table_name, id)

            parsed = Validation.parse_update_service(req.body)
            return validation_result(parsed[:issues]) unless parsed[:success]

            save_service_update(table_name, id, parsed[:data])
          end

          def save_service_update(table_name, id, data)
            row = Database.update_by_id(table_name, id, data.merge('updatedAt' => Support.iso_now))[:data]
            Support.track_analytics({ name: 'service.updated', properties: { serviceId: id } })
            { statusCode: 200, body: { 'props' => row } }
          end

          def handle_delete_service(table_name, req, res)
            return forbidden_result unless Validation.status_admin?(res)

            id = req.param('id').to_s
            return service_not_found unless Database.find_by_id(table_name, id)

            Database.delete_by_id(table_name, id)
            Support.track_analytics({ name: 'service.deleted', properties: { serviceId: id } })
            { statusCode: 200, body: { 'props' => { 'id' => id } } }
          end

          def handle_create_incident(req, res)
            return forbidden_result unless Validation.status_admin?(res)

            parsed = Validation.parse_create_incident(req.body)
            return validation_result(parsed[:issues]) unless parsed[:success]
            return service_not_found unless Database.find_by_id('services', parsed[:data]['serviceId'])

            save_new_incident(parsed[:data])
          end

          def save_new_incident(data)
            row = Database.create('incidents', data)[:data]
            Support.track_analytics({ name: 'incident.created',
                                      properties: { incidentId: row['id'], serviceId: data['serviceId'] } })
            { statusCode: 201, body: { 'props' => row } }
          end

          def handle_update_incident(req, res)
            return forbidden_result unless Validation.status_admin?(res)

            id = req.param('id').to_s
            return incident_not_found unless Database.find_by_id('incidents', id)

            parsed = Validation.parse_update_incident(req.body)
            return validation_result(parsed[:issues]) unless parsed[:success]

            save_incident_update(id, parsed[:data])
          end

          def save_incident_update(id, data)
            row = Database.update_by_id('incidents', id, data.merge('updatedAt' => Support.iso_now))[:data]
            Support.track_analytics({ name: 'incident.updated',
                                      properties: { incidentId: id, status: data['status'] } })
            { statusCode: 200, body: { 'props' => row } }
          end

          def service_not_found = ReadHandlers.error_result(404, 'status.error.serviceNotFound', 'Service not found')
          def incident_not_found = ReadHandlers.error_result(404, 'status.error.incidentNotFound', 'Incident not found')

          def forbidden_result
            ReadHandlers.error_result(403, 'status.error.forbidden', 'Permission required to manage the status page')
          end

          def validation_result(issues)
            ReadHandlers.error_result(400, 'status.error.validationFailed', 'Validation failed: {{errors}}',
                                      { errors: Support.format_issues(issues) })
          end
        end
      end
    end
  end
end
