# frozen_string_literal: true

require 'time'
require_relative '../validation'

module Molecule
  module Infrastructure
    module Resource
      # Lightweight schema primitives matching @molecule/api-resource's Zod helpers.
      module Schema
        ISO_DATETIME = /\A\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\z/

        # Validates a single field specification and appends structured issues.
        class Field
          attr_reader :options

          def initialize(type, **options)
            @type = type
            @options = options.freeze
          end

          def optional = self.class.new(@type, **@options, optional: true)

          def parse(value, path, issues)
            return default_or_nil(value) if value.nil? && (@options.key?(:default) || @options[:optional])

            dispatch_type(value, path, issues)
          end

          private

          def default_or_nil(value)
            @options.key?(:default) ? @options[:default] : value
          end

          def dispatch_type(value, path, issues)
            case @type
            when :string then validate_string(value, path, issues)
            when :number then validate_number(value, path, issues)
            when :object then validate_object(value, path, issues)
            else value
            end
          end

          def validate_string(value, path, issues)
            return add_issue(issues, path, "Expected string, received #{value.class}") unless value.is_a?(String)

            check_string_length_and_formats(value, path, issues)
            check_enum(value, path, issues)
            value
          end

          def check_string_length_and_formats(value, path, issues)
            min = @options[:min]
            add_issue(issues, path, "String must contain at least #{min} character(s)") if min && value.length < min
            check_string_format(:uuid, 'Invalid uuid', path, issues) { Validation.uuid?(value) }
            check_string_format(:email, 'Invalid email', path, issues) { Validation.email?(value) }
            check_string_format(:datetime, 'Invalid datetime', path, issues) { ISO_DATETIME.match?(value) }
          end

          def check_string_format(flag, message, path, issues)
            add_issue(issues, path, message) if @options[flag] && !yield
          end

          def check_enum(value, path, issues)
            allowed = @options[:enum]
            return unless allowed && !allowed.include?(value)

            add_issue(issues, path, "Invalid enum value. Expected #{allowed.join(' | ')}")
          end

          def validate_number(value, path, issues)
            num = coerce_number(value)
            return add_issue(issues, path, 'Expected number') unless num&.finite?

            check_number_bounds(num, path, issues)
            num == num.to_i ? num.to_i : num
          end

          def check_number_bounds(num, path, issues)
            min = @options[:min]
            max = @options[:max]
            add_issue(issues, path, "Number must be greater than or equal to #{min}") if min && num < min
            add_issue(issues, path, "Number must be less than or equal to #{max}") if max && num > max
          end

          def coerce_number(value)
            return value.to_f if value.is_a?(Numeric)
            return nil unless @options[:coerce] && !value.nil? && !value.to_s.strip.empty?

            Float(value.to_s.strip, exception: false)
          end

          def validate_object(value, path, issues)
            result = @options.fetch(:schema).safe_parse(value)
            return result[:data] if result[:success]

            result[:error][:issues].each { |item| issues << item.merge(path: path + item[:path]) }
            nil
          end

          def add_issue(issues, path, message)
            issues << { path:, message: }
            nil
          end
        end

        # Immutable object schema supporting extend, partial, pick, safe_parse and parse.
        class ObjectSchema
          attr_reader :shape

          def initialize(shape)
            @shape = shape.transform_keys(&:to_s).freeze
          end

          def safe_parse(input)
            return expected_object_error unless input.is_a?(Hash)

            parse_fields(input.transform_keys(&:to_s))
          end

          def parse(input) = Schema.validate(self, input)
          def extend(extra) = self.class.new(@shape.merge(extra.transform_keys(&:to_s)))
          def partial = self.class.new(@shape.transform_values(&:optional))
          def pick(keys) = self.class.new(keys.map(&:to_s).to_h { |k| [k, @shape.fetch(k)] })

          private

          def expected_object_error
            { success: false, error: { issues: [{ path: [], message: 'Expected object' }] } }
          end

          def parse_fields(raw)
            issues = []
            data = {}
            @shape.each { |key, field| assign_field(raw, key, field, data, issues) }
            issues.empty? ? { success: true, data: } : { success: false, error: { issues: } }
          end

          def assign_field(raw, key, field, data, issues)
            parsed = field.parse(raw[key], [key], issues)
            return if parsed.nil? && !raw.key?(key) && !field.options.key?(:default)

            data[key] = parsed
          end
        end

        # Validates standard resource { statusCode, body } responses.
        class ResponseSchema
          def initialize(props_schema)
            @props_schema = props_schema
          end

          def safe_parse(input)
            return fail_issue('Expected object') unless input.is_a?(Hash)

            raw = input.transform_keys(&:to_s)
            return fail_issue('statusCode must be a number', ['statusCode']) unless raw['statusCode'].is_a?(Numeric)

            validate_body(raw['body'], raw)
          end

          def parse(input) = Schema.validate(self, input)

          private

          def validate_body(body, raw)
            return validate_array_body(body, raw) if body.is_a?(Array)
            return fail_issue('Invalid body', ['body']) unless body.is_a?(Hash)

            validate_hash_body(body.transform_keys(&:to_s), raw)
          end

          def validate_array_body(body, raw)
            parsed = body.map { |item| @props_schema.safe_parse(item) }
            first_err = parsed.find { |res| !res[:success] }
            return first_err if first_err

            { success: true, data: { 'statusCode' => raw['statusCode'], 'body' => parsed.map { |r| r[:data] } } }
          end

          def validate_hash_body(body, raw)
            err = validate_hash_error(body) || validate_hash_props(body)
            return err if err

            { success: true, data: { 'statusCode' => raw['statusCode'], 'body' => body } }
          end

          def validate_hash_error(body)
            return nil unless body.key?('error') && !body['error'].nil? && !body['error'].is_a?(String)

            fail_issue('error must be string', %w[body error])
          end

          def validate_hash_props(body)
            return nil unless body.key?('props') && !body['props'].nil?

            res = @props_schema.safe_parse(body['props'])
            res[:success] ? nil : res
          end

          def fail_issue(message, path = [])
            { success: false, error: { issues: [{ path:, message: }] } }
          end
        end

        TIMESTAMP_RANGE = ObjectSchema.new(
          createdAt: Field.new(:string, optional: true),
          updatedAt: Field.new(:string, optional: true)
        ).freeze

        BASE_PROPS_SCHEMA = ObjectSchema.new(
          id: Field.new(:string, uuid: true),
          createdAt: Field.new(:string, datetime: true),
          updatedAt: Field.new(:string, datetime: true)
        ).freeze

        QUERY_SCHEMA = ObjectSchema.new(
          limit: Field.new(:number, coerce: true, min: 1, max: 10_000, default: 100),
          orderBy: Field.new(:string, enum: %w[createdAt updatedAt], default: 'updatedAt'),
          orderDirection: Field.new(:string, enum: %w[asc desc], default: 'desc'),
          before: Field.new(:object, schema: TIMESTAMP_RANGE, optional: true),
          after: Field.new(:object, schema: TIMESTAMP_RANGE, optional: true)
        ).freeze

        ID_PARAM_SCHEMA = ObjectSchema.new(id: Field.new(:string, min: 1)).freeze
        UUID_PARAM_SCHEMA = ObjectSchema.new(id: Field.new(:string, uuid: true)).freeze

        module_function

        def object(shape) = ObjectSchema.new(shape)
        def string(**) = Field.new(:string, **)
        def number(**) = Field.new(:number, **)
        def any(**) = Field.new(:any, **)
        def base_props_schema = BASE_PROPS_SCHEMA
        def query_schema = QUERY_SCHEMA
        def id_param_schema = ID_PARAM_SCHEMA
        def uuid_param_schema = UUID_PARAM_SCHEMA
        def response_schema(props_schema) = ResponseSchema.new(props_schema)

        def resource_schema(_props_schema = nil)
          ObjectSchema.new(name: string, tableName: string, schema: any)
        end

        def safe_parse(schema, data) = schema.safe_parse(data)
        def partial(schema) = schema.partial
        def pick(schema, keys) = schema.pick(keys)

        def validate(schema, data)
          result = schema.safe_parse(data)
          return result[:data] if result[:success]

          errors = result[:error][:issues].map { |e| "#{e[:path].join('.')}: #{e[:message]}" }.join(', ')
          raise ArgumentError, "Validation failed: #{errors}"
        end
      end
    end
  end
end
