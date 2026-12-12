# frozen_string_literal: true

require 'securerandom'
require 'time'
require_relative '../bond'
require_relative '../database'
require_relative '../i18n'
require_relative '../validation'
require_relative 'resource_schema'

module Molecule
  module Infrastructure
    module Resource
      # Non-mutating request overlay preserving original request methods and attributes.
      class AdaptedRequest
        def initialize(target, overrides)
          @target = target
          @overrides = overrides.transform_keys(&:to_sym)
        end

        def method_missing(name, *args, **kwargs, &)
          return @overrides[name] if args.empty? && kwargs.empty? && @overrides.key?(name)

          @target.public_send(name, *args, **kwargs, &)
        end

        def respond_to_missing?(name, include_private = false)
          @overrides.key?(name) || @target.respond_to?(name, include_private)
        end
      end

      # Shared validation, persistence, and error-formatting helpers for CRUD handlers.
      module HandlerHelpers
        module_function

        def validate_create(name, schema, create_props, id)
          now = Time.now.utc.iso8601(3)
          metadata = { 'id' => id || SecureRandom.uuid, 'createdAt' => now, 'updatedAt' => now }
          merged = (create_props || {}).transform_keys(&:to_s).merge(metadata)
          Validation.get_valid_props(name:, schema:, props: merged).transform_keys(&:to_s).merge(metadata)
        rescue StandardError => e
          validation_failure(e)
        end

        def persist_create(name, table_name, props)
          result = Database.create(table_name, props)
          raise "Failed to insert data into #{table_name}." unless affected?(result)

          { statusCode: 201, body: { props: } }
        rescue StandardError => e
          Bond.logger.error(e)
          operation_error(e, 'resource.error.unableToCreate', 'Unable to create {{name}}.', name)
        end

        def validate_update(name, schema, update_props)
          updated_at = Time.now.utc.iso8601(3)
          merged = (update_props || {}).transform_keys(&:to_s).merge('updatedAt' => updated_at)
          valid = Validation.get_valid_props(name:, schema:, props: merged)
          valid.transform_keys(&:to_s).merge('updatedAt' => updated_at)
        rescue StandardError => e
          validation_failure(e)
        end

        def persist_update(name, table_name, id, props)
          result = Database.update_by_id(table_name, id, props)
          raise "Unable to update #{table_name} by id: #{id}" unless affected?(result)

          { statusCode: 200, body: { props: } }
        rescue StandardError => e
          Bond.logger.error(e)
          operation_error(e, 'resource.error.unableToUpdate', 'Unable to update {{name}}.', name)
        end

        def resolve_read_record(table_name, id, props)
          return props if props && record_id(props) == id

          Database.find_by_id(table_name, id)
        rescue StandardError => e
          Bond.logger.error(e)
          nil
        end

        def execute_query(table_name, data)
          where = build_query_where(data)
          order_by = [{ field: data['orderBy'], direction: data['orderDirection'] }]
          options = { orderBy: order_by, limit: data['limit'] }
          options[:where] = where unless where.empty?
          rows = Database.find_many(table_name, options)
          rows.is_a?(Array) ? { statusCode: 200, body: rows } : bad_request_response
        rescue StandardError => e
          Bond.logger.error(e)
          bad_request_response
        end

        def build_query_where(data)
          where = []
          append_range(where, data['before'], '<')
          append_range(where, data['after'], '>')
          where
        end

        def append_range(where, range, operator)
          return unless range.is_a?(Hash)

          range.each { |field, value| where << { field: field.to_s, operator:, value: } unless value.to_s.empty? }
        end

        def query_validation_error(parsed)
          errors = parsed[:error][:issues].map { |e| "Query.#{e[:path].join('.')}: #{e[:message]}" }.join(', ')
          { statusCode: 400, body: { error: errors, errorKey: 'resource.error.badRequest' } }
        end

        def validation_failure(error)
          msg = error ? error.message : I18n.t('resource.error.unknownError', default: 'Unknown error.')
          { statusCode: 400, body: { error: msg, errorKey: 'resource.error.unknownError' } }
        end

        def operation_error(error, key, default, name)
          status = error.respond_to?(:status_code) && error.status_code ? error.status_code : 400
          { statusCode: status, body: { error: I18n.t(key, { name: }, default:), errorKey: key } }
        end

        def not_found_response
          { statusCode: 404,
            body: { error: I18n.t('resource.error.notFound', default: 'Not found.'),
                    errorKey: 'resource.error.notFound' } }
        end

        def bad_request_response
          { statusCode: 400,
            body: { error: I18n.t('resource.error.badRequest', default: 'Bad request.'),
                    errorKey: 'resource.error.badRequest' } }
        end

        def affected?(result)
          result.is_a?(Hash) && (result[:affected] || result['affected']).to_i.positive?
        end

        def record_id(record) = record.is_a?(Hash) ? (record[:id] || record['id']) : nil
      end

      # CRUD operation factories and structured handler adapters for @molecule/api-resource.
      module Handlers
        module_function

        def create(name:, table_name:, schema:)
          lambda do |props:, id: nil|
            validated = HandlerHelpers.validate_create(name, schema, props, id)
            validated.key?(:statusCode) ? validated : HandlerHelpers.persist_create(name, table_name, validated)
          end
        end

        def read(table_name:, **_unused)
          lambda do |id:, props: nil|
            record = HandlerHelpers.resolve_read_record(table_name, id, props)
            return { statusCode: 200, body: { props: record } } if record && HandlerHelpers.record_id(record) == id

            HandlerHelpers.not_found_response
          end
        end

        def query(table_name:, **_unused)
          lambda do |req|
            parsed = Schema.query_schema.safe_parse(req.query || {})
            return HandlerHelpers.query_validation_error(parsed) unless parsed[:success]

            HandlerHelpers.execute_query(table_name, parsed[:data])
          end
        end

        def update(name:, table_name:, schema:)
          lambda do |id:, props:|
            validated = HandlerHelpers.validate_update(name, schema, props)
            validated.key?(:statusCode) ? validated : HandlerHelpers.persist_update(name, table_name, id, validated)
          end
        end

        def del(name:, table_name:, **_unused)
          lambda do |id:|
            result = Database.delete_by_id(table_name, id)
            return HandlerHelpers.not_found_response unless HandlerHelpers.affected?(result)

            { statusCode: 200, body: { props: { id: } } }
          rescue StandardError => e
            Bond.logger.error(e)
            HandlerHelpers.operation_error(e, 'resource.error.unableToDelete', 'Unable to delete {{name}}.', name)
          end
        end

        def adapt_handler(handler, map_request: nil, map_response: nil)
          lambda do |req, res|
            overrides = map_request&.call(req, res)
            early = early_response(overrides)
            request = overrides && !early ? AdaptedRequest.new(req, overrides) : req
            response = early || handler.call(request, res)
            response && map_response ? map_response.call(response, request, res) : response
          end
        end

        def create_request_handler(handler, map_request: nil, map_response: nil)
          adapted = adapt_handler(handler, map_request:, map_response:)
          lambda do |req, res, next_fn|
            dispatch_response(adapted.call(req, res), res, next_fn)
          rescue StandardError => e
            Bond.logger.error(e)
            next_fn.call(I18n.t('resource.error.unknownError', default: 'Unknown error.'))
          end
        end

        def dispatch_response(response, res, next_fn)
          return next_fn.call unless response

          headers = response[:headers] || response['headers']
          res.set(headers) if headers
          res.status(response[:statusCode] || response['statusCode'])
          res.send(response.key?(:body) ? response[:body] : response['body'])
        end

        def early_response(overrides)
          return nil unless overrides.is_a?(Hash)

          overrides.key?(:response) ? overrides[:response] : overrides['response']
        end
      end
    end
  end
end
