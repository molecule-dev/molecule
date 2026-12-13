# frozen_string_literal: true

module Molecule
  module Utilities
    module OpenApi
      # Shared schema detection, JSON Pointer resolution, and path normalization helpers.
      module Utilities
        JSON_SCHEMA_ARRAY_KEYS = %w[allOf oneOf anyOf enum].freeze

        module_function

        def zod_schema?(value)
          return false unless value
          return hash_zod_schema?(value) if value.is_a?(Hash)

          value.respond_to?(:safe_parse) && value.respond_to?(:parse) && value.respond_to?(:_def)
        end

        def hash_zod_schema?(value)
          (value[:safeParse] || value[:safe_parse]).respond_to?(:call) &&
            value[:parse].respond_to?(:call) && value[:_def].is_a?(Hash)
        end

        def json_schema?(value)
          return false unless value.is_a?(Hash)

          str = value.transform_keys(&:to_s)
          json_schema_scalar?(str) || json_schema_compound?(str) || str.key?('const')
        end

        def json_schema_scalar?(str)
          str['type'].is_a?(String) || str['$ref'].is_a?(String)
        end

        def json_schema_compound?(str)
          JSON_SCHEMA_ARRAY_KEYS.any? { |key| str[key].is_a?(Array) } ||
            str['properties'].is_a?(Hash) || str['items'].is_a?(Hash)
        end

        def resolve_ref(root, ref)
          return nil unless ref.is_a?(String) && ref.start_with?('#/')

          segments = ref[2..].split('/').map { |seg| seg.gsub('~1', '/').gsub('~0', '~') }
          traverse_segments(root, segments)
        end

        def traverse_segments(root, segments)
          current = root
          segments.each do |seg|
            return nil unless current.is_a?(Hash)

            key = current.key?(seg) ? seg : seg.to_sym
            return nil unless current.key?(key)

            current = current[key]
          end
          current
        end

        def normalize_path(path)
          path.gsub(/:([A-Za-z0-9_]+)/, '{\1}')
        end

        def zod_to_json_schema(schema)
          return strip_schema_tag(schema.to_json_schema) if schema.respond_to?(:to_json_schema)

          raise TypeError, 'zodToJsonSchema: pass a Zod 4 schema or a JSON Schema fragment' if zod_schema?(schema)
          return schema if json_schema?(schema)

          raise TypeError, 'zodToJsonSchema: input is neither a zod schema nor a JSON Schema fragment'
        end

        def strip_schema_tag(schema)
          return schema unless schema.is_a?(Hash)

          schema.reject { |key, _| key.to_s == '$schema' }
        end

        def lookup(hash, key)
          return nil unless hash.is_a?(Hash)
          return hash[key.to_sym] if hash.key?(key.to_sym)

          hash[key.to_s]
        end

        def present_key?(hash, key)
          hash.is_a?(Hash) && (hash.key?(key.to_sym) || hash.key?(key.to_s))
        end
      end
    end
  end
end
