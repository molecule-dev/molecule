# frozen_string_literal: true

require 'time'

module Molecule
  module Utilities
    module FormulaEngine
      # Comparison helpers for spreadsheet scalar cell values.
      module ValueComparison
        module_function

        def compare_values(left, right)
          return left if Values.error?(left)
          return right if Values.error?(right)
          return compare_numeric_like(left, right) if numeric_like?(left)
          return compare_numbers(Values.date_to_serial(left), Values.to_number(right)) if left.is_a?(Time)
          return compare_string(left, right) if left.is_a?(String)

          Values.make_error('#VALUE!')
        end

        def numeric_like?(val)
          val.is_a?(Numeric) || [true, false, nil].include?(val)
        end

        def compare_numeric_like(left, right)
          lnum = Values.to_number(left)
          return lnum if Values.error?(lnum)
          return -1 if right.is_a?(String)

          compare_numbers(lnum, Values.to_number(right))
        end

        def compare_numbers(lnum, rnum)
          return rnum if Values.error?(rnum)

          lnum <=> rnum
        end

        def compare_string(left, right)
          return 1 if numeric_like?(right) || right.is_a?(Time)
          return left.upcase <=> right.upcase if right.is_a?(String)

          Values.make_error('#VALUE!')
        end
      end

      # Value coercion and spreadsheet error helpers matching @molecule/api-formula-engine.
      module Values
        EXCEL_EPOCH = Time.utc(1899, 12, 30)
        MS_PER_DAY = 86_400_000.0
        SEC_PER_DAY = 86_400.0

        module_function

        def make_error(code, message = nil)
          message.nil? ? { type: 'error', code: } : { type: 'error', code:, message: }
        end

        def error?(value) = value.is_a?(Hash) && value[:type] == 'error'
        def first_error(values) = values.find { |val| error?(val) }
        def date_to_serial(date) = ((date.getutc.to_f - EXCEL_EPOCH.to_f) * 1000.0) / MS_PER_DAY
        def serial_to_date(serial) = Time.at(EXCEL_EPOCH.to_f + (serial.to_f * SEC_PER_DAY)).utc
        def compare_values(left, right) = ValueComparison.compare_values(left, right)

        def to_number(value)
          return value if error?(value)
          return 0 if value.nil?
          return value if value.is_a?(Numeric)

          to_number_coerced(value)
        end

        def to_number_coerced(value)
          return value ? 1 : 0 if [true, false].include?(value)
          return date_to_serial(value) if value.is_a?(Time)
          return parse_string_number(value) if value.is_a?(String)

          make_error('#VALUE!')
        end

        def to_string_value(value)
          return value if error?(value)
          return '' if value.nil?
          return value if value.is_a?(String)

          to_string_coerced(value)
        end

        def to_string_coerced(value)
          return format_number(value) if value.is_a?(Numeric)
          return value ? 'TRUE' : 'FALSE' if [true, false].include?(value)
          return value.getutc.iso8601(3) if value.is_a?(Time)

          make_error('#VALUE!')
        end

        def to_boolean(value)
          return value if error?(value)
          return value if [true, false].include?(value)
          return false if value.nil?
          return !value.zero? if value.is_a?(Numeric)
          return parse_string_boolean(value) if value.is_a?(String)

          make_error('#VALUE!')
        end

        def parse_string_number(text)
          stripped = text.strip
          return 0 if stripped.empty?

          num = !stripped.include?('_') && Float(stripped, exception: false)
          return num if num&.finite?

          make_error('#VALUE!', "Cannot coerce \"#{text}\" to number")
        end

        def format_number(num)
          return make_error('#NUM!') unless num.finite?

          int_val = num.to_i
          return int_val.to_s if num == int_val && num.abs < 1e21

          num.to_s
        end

        def parse_string_boolean(text)
          upper = text.strip.upcase
          return true if upper == 'TRUE'
          return false if upper == 'FALSE'

          make_error('#VALUE!', "Cannot coerce \"#{text}\" to boolean")
        end
      end
    end
  end
end
