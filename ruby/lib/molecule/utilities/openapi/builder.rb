# frozen_string_literal: true

require_relative 'utilities'

module Molecule
  module Utilities
    module OpenApi
      # Converts a RouteDefinition into an OpenAPI 3.1 Operation hash.
      module OperationBuilder
        RESPONSE_INPUT_KEYS = %w[body description contentType headers].freeze

        module_function

        def route_to_operation(route)
          op = { responses: build_responses(Utilities.lookup(route, :response)) }
          copy_metadata(route, op)
          params = build_all_parameters(Utilities.lookup(route, :request))
          op[:parameters] = params unless params.empty?
          attach_body(Utilities.lookup(route, :request), op)
          op
        end

        def copy_metadata(route, operation)
          %i[summary description operationId security].each do |key|
            val = Utilities.lookup(route, key)
            operation[key] = val if val
          end
          tags = Utilities.lookup(route, :tags)
          operation[:tags] = tags.dup if tags.is_a?(Array) && !tags.empty?
          operation[:deprecated] = true if Utilities.lookup(route, :deprecated)
        end

        def build_all_parameters(req)
          return [] unless req.is_a?(Hash)

          schema_to_parameters(Utilities.lookup(req, :params), 'path', force_required: true) +
            schema_to_parameters(Utilities.lookup(req, :query), 'query') +
            schema_to_parameters(Utilities.lookup(req, :headers), 'header')
        end

        def schema_to_parameters(input, location, force_required: false)
          props, req_set = extract_object_props(input)
          return [] unless props

          props.map do |name, schema|
            build_param(name.to_s, location, schema, force_required || req_set.include?(name.to_s))
          end
        end

        def extract_object_props(input)
          return nil unless input

          json = to_json_schema(input)
          props = Utilities.lookup(json, :properties)
          return nil unless Utilities.lookup(json, :type) == 'object' && props.is_a?(Hash)

          [props, Set.new((Utilities.lookup(json, :required) || []).map(&:to_s))]
        end

        def build_param(name, location, schema, required)
          entry = { name:, in: location, required:, schema: }
          desc = Utilities.lookup(schema, :description)
          entry[:description] = desc if desc.is_a?(String)
          entry
        end

        def attach_body(req, operation)
          body = Utilities.lookup(req, :body)
          return unless body

          ctype = Utilities.lookup(req, :bodyContentType) || 'application/json'
          desc = Utilities.lookup(req, :bodyDescription)
          entry = { required: true, content: { ctype => { schema: to_json_schema(body) } } }
          entry[:description] = desc if desc
          operation[:requestBody] = entry
        end

        def build_responses(responses)
          return { '200' => { description: 'OK' } } unless responses.is_a?(Hash) && !responses.empty?

          responses.each_with_object({}) { |(code, val), out| out[code.to_s] = build_response(val) }
        end

        def build_response(val)
          return { description: 'OK' } if val.nil?

          if Utilities.zod_schema?(val) || Utilities.json_schema?(val)
            return { description: 'OK', content: { 'application/json' => { schema: to_json_schema(val) } } }
          end
          return build_response_input(val) if response_input?(val)

          { description: 'OK' }
        end

        def build_response_input(val)
          out = { description: Utilities.lookup(val, :description) || 'OK' }
          body = Utilities.lookup(val, :body)
          if body
            ctype = Utilities.lookup(val, :contentType) || 'application/json'
            out[:content] = { ctype => { schema: to_json_schema(body) } }
          end
          headers = Utilities.lookup(val, :headers)
          out[:headers] = headers if headers
          out
        end

        def response_input?(val)
          val.is_a?(Hash) && RESPONSE_INPUT_KEYS.any? { |key| Utilities.present_key?(val, key) }
        end

        def to_json_schema(input)
          return {} unless input
          return Utilities.zod_to_json_schema(input) if Utilities.zod_schema?(input)
          return input if Utilities.json_schema?(input)

          {}
        end
      end

      # OpenAPI 3.1 document builder and route registration helpers.
      module Builder
        EMPTY_COMPONENTS = { schemas: {}, parameters: {}, responses: {}, requestBodies: {}, securitySchemes: {} }.freeze

        module_function

        def define_open_api(spec)
          info = Utilities.lookup(spec, :info)
          unless Utilities.lookup(info, :title) && Utilities.lookup(info, :version)
            raise TypeError, 'defineOpenApi: info.title and info.version are required'
          end

          assemble_doc(spec, info)
        end

        def assemble_doc(spec, info)
          doc = { openapi: '3.1.0', info: info.dup }
          servers = Utilities.lookup(spec, :servers)
          doc[:servers] = servers if servers
          doc[:paths] = normalize_paths(Utilities.lookup(spec, :paths))
          doc[:components] = build_components(Utilities.lookup(spec, :components))
          attach_optional_root(spec, doc)
          doc
        end

        def attach_optional_root(spec, doc)
          security = Utilities.lookup(spec, :security)
          tags = Utilities.lookup(spec, :tags)
          doc[:security] = security if security
          doc[:tags] = tags if tags
        end

        def normalize_paths(raw_paths)
          (raw_paths || {}).each_with_object({}) do |(path, item), out|
            out[Utilities.normalize_path(path.to_s)] = item
          end
        end

        def build_components(raw)
          base = EMPTY_COMPONENTS.transform_values(&:dup)
          return base unless raw.is_a?(Hash)

          base.merge(raw.transform_keys(&:to_sym))
        end

        def add_route_to_doc(doc, route, operation)
          path = Utilities.normalize_path(Utilities.lookup(route, :path).to_s)
          method = Utilities.lookup(route, :method).to_sym
          paths = doc[:paths]
          existing = paths[path] || {}
          paths[path] = existing.merge(method => operation)
          doc
        end
      end
    end
  end
end
