# frozen_string_literal: true

require_relative 'json_schema_validator'
require_relative 'utilities'

module Molecule
  module Utilities
    module OpenApi
      # Runtime request validation against OpenAPI operations and attached schemas.
      module Validator
        @sources = ObjectSpace::WeakMap.new

        class << self
          def attach_operation_source(operation, source)
            @sources[operation] = source
            operation
          end

          def get_operation_source(operation)
            @sources[operation]
          end

          def annotate_operation(route, operation, root = nil)
            req = Utilities.lookup(route, :request) || {}
            attach_operation_source(operation, {
                                      params: Utilities.lookup(req, :params),
                                      query: Utilities.lookup(req, :query),
                                      headers: Utilities.lookup(req, :headers),
                                      body: Utilities.lookup(req, :body),
                                      root:
                                    })
          end

          def validate_request(operation, payload)
            source = get_operation_source(operation) || {}
            issues = []
            data = {}
            validate_all_sections(operation, payload, source, issues, data)
            issues.empty? ? { success: true, data: } : { success: false, errors: issues }
          end

          private

          def validate_all_sections(operation, payload, source, issues, data)
            { params: 'path', query: 'query', headers: 'header' }.each do |section, loc|
              schema = Utilities.lookup(source, section) || collect_parameter_schema(operation, loc)
              validate_slot(section.to_s, Utilities.lookup(payload, section) || {}, schema,
                            { root: source[:root], issues:, data:, key: section })
            end
            body_schema = Utilities.lookup(source, :body) || extract_body_schema(operation)
            validate_slot('body', Utilities.lookup(payload, :body), body_schema,
                          { root: source[:root], issues:, data:, key: :body })
          end

          def validate_slot(section, value, schema, ctx)
            return run_zod(section, value, schema, ctx) if Utilities.zod_schema?(schema)
            return store_data(ctx, value) unless Utilities.json_schema?(schema)

            JsonSchemaValidator.new(section, ctx[:root], ctx[:issues]).validate(value, schema)
            store_data(ctx, value) unless ctx[:issues].any? { |item| item[:in] == section }
          end

          def store_data(ctx, value)
            ctx[:data][ctx[:key]] = value
          end

          def run_zod(section, value, schema, ctx)
            res = invoke_safe_parse(schema, value)
            return ctx[:data][ctx[:key]] = res[:data] if res[:success]

            (res.dig(:error, :issues) || []).each do |issue|
              ctx[:issues] << { in: section, path: issue[:path].join('.'),
                                message: issue[:message], code: issue[:code] }
            end
          end

          def invoke_safe_parse(schema, value)
            return schema.safe_parse(value) unless schema.is_a?(Hash)

            (schema[:safeParse] || schema[:safe_parse]).call(value)
          end

          def collect_parameter_schema(operation, location)
            all = Utilities.lookup(operation, :parameters) || []
            params = all.select { |prm| Utilities.lookup(prm, :in) == location }
            return nil if params.empty?

            build_param_object(params)
          end

          def build_param_object(params)
            props = params.to_h { |prm| [Utilities.lookup(prm, :name), Utilities.lookup(prm, :schema) || {}] }
            req = params.filter_map { |prm| Utilities.lookup(prm, :name) if Utilities.lookup(prm, :required) }
            req.empty? ? { type: 'object', properties: props } : { type: 'object', properties: props, required: req }
          end

          def extract_body_schema(operation)
            content = Utilities.lookup(Utilities.lookup(operation, :requestBody), :content)
            Utilities.lookup(Utilities.lookup(content, 'application/json'), :schema)
          end
        end
      end
    end
  end
end
