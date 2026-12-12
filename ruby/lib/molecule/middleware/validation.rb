# frozen_string_literal: true

require 'json'
require_relative '../i18n'

module Molecule
  class Middleware
    # Parse request sections in order and replace them with only the validated properties.
    class Validation
      def self.paginated(data, total, page, per_page)
        { data:, pagination: { page:, perPage: per_page, total:, totalPages: total.fdiv(per_page).ceil,
                               hasMore: page * per_page < total } }
      end

      def self.success(data) = { data: }
      def self.error(message, errors = nil) = { error: message, errors: }.compact

      def initialize(schema, status: 400, body: nil)
        @schema = schema
        @status = status
        @body = body
      end

      def call(request)
        %i[body params query].each do |section|
          next unless @schema[section]

          result = @schema[section].safe_parse(request[section])
          return failure(result.fetch(:error).fetch(:issues)) unless result[:success]

          request[section] = result.fetch(:data)
        end
        yield
      end

      def failure(issues)
        errors = issues.map do |issue|
          { field: issue.fetch(:path).join('.'), message: issue.fetch(:message), code: issue.fetch(:code) }
        end
        body = if @body
                 @body.call(errors)
               else
                 Validation.error(I18n.t('validation.failed', {}, default: 'Validation failed'), errors)
               end
        [@status, { 'content-type' => 'application/json' }, [JSON.generate(body)]]
      end

      private :failure

      # A schema is immutable. Issues and coerced values are scoped to one request.
      class Schema
        UUID = /\A(?:
                  [\da-f]{8}-[\da-f]{4}-[1-8][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}
                  |00000000-0000-0000-0000-000000000000
                  |ffffffff-ffff-ffff-ffff-ffffffffffff
                )\z/ix

        def initialize(*fields)
          @fields = fields.freeze
        end

        def safe_parse(input)
          return invalid_object(input) unless input.is_a?(Hash)

          values = input.transform_keys(&:to_s)
          issues = []
          data = @fields.to_h { |key| [key, parse_field(key, values, issues)] }.compact
          return { success: true, data: } if issues.empty?

          { success: false, error: { issues: } }
        end

        private

        def invalid_object(value)
          issue = { path: [], code: 'invalid_type', message: "Invalid input: expected object, received #{type(value)}" }
          { success: false, error: { issues: [issue] } }
        end

        def parse_field(key, values, issues)
          case key
          when 'page', 'perPage' then positive(key, values.fetch(key, key == 'page' ? 1 : 20), issues)
          when 'order' then order(values.fetch(key, 'desc'), issues)
          else text(key, values, issues)
          end
        end

        def order(value, issues)
          return value if %w[asc desc].include?(value)

          issues << { path: ['order'], code: 'invalid_value', message: 'Invalid option: expected one of "asc"|"desc"' }
        end

        def text(key, values, issues)
          return unless key == 'id' || values.key?(key)

          value = values[key]
          unless value.is_a?(String)
            actual = values.key?(key) ? type(value) : 'undefined'
            return invalid_type(issues, key, 'string', actual)
          end
          if key == 'id' && !UUID.match?(value)
            issues << { path: [key], code: 'invalid_format', message: 'Invalid UUID' }
          end
          value
        end

        def type(value)
          case value
          when nil then 'null'
          when Array then 'array'
          when Numeric then 'number'
          when true, false then 'boolean'
          when String then 'string'
          else 'object'
          end
        end

        def invalid_type(issues, key, expected, actual)
          issues << { path: [key], code: 'invalid_type',
                      message: "Invalid input: expected #{expected}, received #{actual}" }
        end

        def number(value)
          return 1 if value == true
          return 0 if !value || value.to_s.strip.empty?

          value = value.join(',') if value.is_a?(Array)
          return Float::INFINITY if /\A[+-]?Infinity\z/.match?(value.to_s.strip)

          Float(value, exception: false)
        end

        def positive(key, value, issues)
          n = number(value)
          return invalid_type(issues, key, 'number', 'NaN') unless n
          return invalid_type(issues, key, 'number', 'Infinity') unless n.finite?
          return invalid_type(issues, key, 'int', 'number') unless n == n.to_i

          range(key, n, issues)
          n.to_i
        end

        def range(key, number, issues)
          if number <= 0
            issues << { path: [key], code: 'too_small', message: 'Too small: expected number to be >0' }
          elsif key == 'perPage' && number > 100
            issues << { path: [key], code: 'too_big', message: 'Too big: expected number to be <=100' }
          end
        end
      end

      PAGINATION = Schema.new('page', 'perPage', 'sort', 'order').freeze
      SEARCH_QUERY = Schema.new('page', 'perPage', 'sort', 'order', 'q').freeze
      ID_PARAM = Schema.new('id').freeze
    end
  end
end
