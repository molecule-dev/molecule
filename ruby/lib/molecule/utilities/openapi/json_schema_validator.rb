# frozen_string_literal: true

require 'json'
require_relative 'utilities'

module Molecule
  module Utilities
    module OpenApi
      # Primitive type and keyword validation helpers for JsonSchemaValidator.
      module JsonSchemaTypeChecks
        TYPE_VALIDATORS = {
          'object' => [Hash, :validate_object].freeze,
          'array' => [Array, :validate_array].freeze,
          'string' => [String, :validate_string].freeze,
          'number' => [Numeric, :validate_number].freeze,
          'integer' => [Numeric, :validate_number].freeze
        }.freeze

        TYPE_CHECKS = {
          'string' => ->(val) { val.is_a?(String) },
          'number' => ->(val) { val.is_a?(Numeric) && val.finite? },
          'integer' => ->(val) { val.is_a?(Integer) || (val.is_a?(Float) && val.finite? && val == val.to_i) },
          'boolean' => ->(val) { [true, false].include?(val) },
          'null' => lambda(&:nil?),
          'array' => ->(val) { val.is_a?(Array) },
          'object' => ->(val) { val.is_a?(Hash) }
        }.freeze

        private

        def validate_type_keywords(value, schema, path)
          klass, method_name = TYPE_VALIDATORS[Utilities.lookup(schema, :type)]
          send(method_name, value, schema, path) if klass && value.is_a?(klass)
        end

        def validate_object(obj, schema, path)
          str_obj = obj.transform_keys(&:to_s)
          check_required(str_obj, Utilities.lookup(schema, :required), path)
          check_properties(str_obj, Utilities.lookup(schema, :properties), path)
          check_additional(str_obj, schema, path)
        end

        def check_required(str_obj, required, path)
          (required || []).each do |key|
            push_issue(path + [key], 'required', 'invalid_type') unless str_obj.key?(key.to_s)
          end
        end

        def check_properties(str_obj, props, path)
          return unless props.is_a?(Hash)

          props.each do |key, sub|
            validate(str_obj[key.to_s], sub, path + [key.to_s]) if str_obj.key?(key.to_s)
          end
        end

        def check_additional(str_obj, schema, path)
          props = Utilities.lookup(schema, :properties)
          return unless Utilities.lookup(schema, :additionalProperties) == false && props.is_a?(Hash)

          allowed = Set.new(props.keys.map(&:to_s))
          str_obj.each_key do |key|
            push_issue(path + [key], 'unexpected property', 'unrecognized_keys') unless allowed.include?(key)
          end
        end

        def validate_array(arr, schema, path)
          items = Utilities.lookup(schema, :items)
          return unless items.is_a?(Hash)

          arr.each_with_index { |item, idx| validate(item, items, path + [idx]) }
        end

        def validate_string(str, schema, path)
          min_len = Utilities.lookup(schema, :minLength)
          max_len = Utilities.lookup(schema, :maxLength)
          pattern = Utilities.lookup(schema, :pattern)
          push_issue(path, "string shorter than #{min_len}", 'too_small') if min_len && str.length < min_len
          push_issue(path, "string longer than #{max_len}", 'too_big') if max_len && str.length > max_len
          return unless pattern && !Regexp.new(pattern).match?(str)

          push_issue(path, "does not match pattern #{pattern}", 'invalid_string')
        end

        def validate_number(num, schema, path)
          min_val = Utilities.lookup(schema, :minimum)
          max_val = Utilities.lookup(schema, :maximum)
          push_issue(path, "value < minimum #{min_val}", 'too_small') if min_val && num < min_val
          push_issue(path, "value > maximum #{max_val}", 'too_big') if max_val && num > max_val
        end

        def matches_type?(value, expected)
          check = TYPE_CHECKS[expected]
          check ? check.call(value) : false
        end
      end

      # Built-in JSON Schema validator for handcrafted OpenAPI schemas.
      class JsonSchemaValidator
        include JsonSchemaTypeChecks

        def initialize(section, root, issues)
          @section = section
          @root = root
          @issues = issues
        end

        def validate(value, schema, path = [])
          return validate_ref(value, schema, path) if Utilities.lookup(schema, :$ref)
          return if compositions_handled?(value, schema, path)
          return if literals_failed?(value, schema, path)
          return if type_failed?(value, schema, path)

          validate_type_keywords(value, schema, path)
        end

        private

        def push_issue(path, message, code)
          @issues << { in: @section, path: path.join('.'), message:, code: }
        end

        def validate_ref(value, schema, path)
          ref = Utilities.lookup(schema, :$ref)
          resolved = Utilities.resolve_ref(@root, ref)
          return validate(value, resolved, path) if resolved

          push_issue(path, "unresolvable $ref: #{ref}", 'unresolved_ref')
        end

        def compositions_handled?(value, schema, path)
          (Utilities.lookup(schema, :allOf) || []).each { |sub| validate(value, sub, path) }
          return any_of_handled?(value, Utilities.lookup(schema, :anyOf), path) if Utilities.lookup(schema, :anyOf)
          return one_of_handled?(value, Utilities.lookup(schema, :oneOf), path) if Utilities.lookup(schema, :oneOf)

          false
        end

        def any_of_handled?(value, branches, path)
          matched = branches.any? { |branch| branch_passes?(value, branch, path) }
          push_issue(path, 'value did not match any anyOf branch', 'invalid_union') unless matched
          true
        end

        def one_of_handled?(value, branches, path)
          count = branches.count { |branch| branch_passes?(value, branch, path) }
          unless count == 1
            push_issue(path, "value matched #{count} oneOf branches (expected exactly 1)", 'invalid_union')
          end
          true
        end

        def branch_passes?(value, branch, path)
          bag = []
          self.class.new(@section, @root, bag).validate(value, branch, path)
          bag.empty?
        end

        def literals_failed?(value, schema, path)
          if Utilities.present_key?(schema, :const) && value != Utilities.lookup(schema, :const)
            push_issue(path, "expected const #{JSON.generate(Utilities.lookup(schema, :const))}", 'invalid_literal')
            return true
          end
          enum_vals = Utilities.lookup(schema, :enum)
          return false unless enum_vals && !enum_vals.include?(value)

          push_issue(path, "expected one of #{enum_vals.join(', ')}", 'invalid_enum_value')
          true
        end

        def type_failed?(value, schema, path)
          expected = Utilities.lookup(schema, :type)
          return false unless expected && !matches_type?(value, expected)

          push_issue(path, "expected type #{expected}", 'invalid_type')
          true
        end
      end
    end
  end
end
