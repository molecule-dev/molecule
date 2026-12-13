# frozen_string_literal: true

require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # Criteria matching used by COUNTIF and SUMIF.
      module Criteria
        CRIT_RE = /\A(<=|>=|<>|<|>|=)?(.*)\z/m

        module_function

        def matches?(value, criteria)
          return false if Values.error?(value) || Values.error?(criteria)

          oper, rhs = parse_criteria(criteria)
          return match_wildcard?(value, rhs) if oper == '=' && rhs.is_a?(String) && /[*?]/.match?(rhs)

          apply_comparison?(oper, Values.compare_values(value, rhs))
        end

        def parse_criteria(criteria)
          text = criteria_string(criteria)
          match = CRIT_RE.match(text)
          [match[1] || '=', parse_rhs(match[2] || '')]
        end

        def criteria_string(criteria)
          return criteria if criteria.is_a?(String)
          return Values.format_number(criteria) if criteria.is_a?(Numeric)
          return criteria ? 'TRUE' : 'FALSE' if [true, false].include?(criteria)

          ''
        end

        def parse_rhs(raw)
          return true if raw.upcase == 'TRUE'
          return false if raw.upcase == 'FALSE'

          stripped = raw.strip
          num = !stripped.empty? && !stripped.include?('_') && Float(stripped, exception: false)
          num&.finite? ? num : raw
        end

        def match_wildcard?(value, pattern)
          return false unless value.is_a?(String)

          regex = Regexp.escape(pattern).gsub('\*', '.*').gsub('\?', '.')
          Regexp.new("\\A#{regex}\\z", Regexp::IGNORECASE).match?(value)
        end

        COMPARATORS = {
          '=' => lambda(&:zero?),
          '<>' => ->(cmp) { !cmp.zero? },
          '<' => lambda(&:negative?),
          '<=' => ->(cmp) { cmp <= 0 },
          '>' => lambda(&:positive?),
          '>=' => ->(cmp) { cmp >= 0 }
        }.freeze

        def apply_comparison?(oper, cmp)
          return false if Values.error?(cmp)

          fn = COMPARATORS[oper]
          fn ? fn.call(cmp) : false
        end
      end

      # Aggregate spreadsheet functions (SUM, AVERAGE, MIN, MAX, COUNT, COUNTA, COUNTIF, SUMIF).
      module AggregateFunctions
        module_function

        def numeric_entries(flat)
          out = []
          flat.each do |val|
            return { error: val } if Values.error?(val)

            num = coerce_aggregate_item(val)
            out << num unless num.nil?
          end
          out
        end

        def coerce_aggregate_item(val)
          return val if val.is_a?(Numeric)
          return Values.date_to_serial(val) if val.is_a?(Time)
          return val ? 1 : 0 if [true, false].include?(val)

          nil
        end

        def fn_sum(args, _ctx)
          nums = numeric_entries(Functions.flatten_all(args))
          return nums[:error] if nums.is_a?(Hash)

          nums.sum
        end

        def fn_average(args, _ctx)
          nums = numeric_entries(Functions.flatten_all(args))
          return nums[:error] if nums.is_a?(Hash)
          return Values.make_error('#DIV/0!') if nums.empty?

          nums.sum(0.0) / nums.length
        end

        def fn_min(args, _ctx)
          nums = numeric_entries(Functions.flatten_all(args))
          return nums[:error] if nums.is_a?(Hash)

          nums.empty? ? 0 : nums.min
        end

        def fn_max(args, _ctx)
          nums = numeric_entries(Functions.flatten_all(args))
          return nums[:error] if nums.is_a?(Hash)

          nums.empty? ? 0 : nums.max
        end

        def fn_count(args, _ctx)
          Functions.flatten_all(args).count { |val| val.is_a?(Numeric) || val.is_a?(Time) }
        end

        def fn_counta(args, _ctx)
          Functions.flatten_all(args).count { |val| !val.nil? && val != '' }
        end

        def fn_countif(args, _ctx)
          return Values.make_error('#VALUE!', 'COUNTIF requires exactly 2 arguments') unless args.length == 2

          range = Functions.flatten_one(args[0])
          crit = Functions.as_scalar(args[1])
          return crit if Values.error?(crit)

          count_matches(range, crit)
        end

        def count_matches(range, crit)
          count = 0
          range.each do |val|
            return val if Values.error?(val)

            count += 1 if Criteria.matches?(val, crit)
          end
          count
        end

        def fn_sumif(args, _ctx)
          return Values.make_error('#VALUE!', 'SUMIF requires 2 or 3 arguments') unless (2..3).cover?(args.length)

          match_range = Functions.flatten_one(args[0])
          crit = Functions.as_scalar(args[1])
          return crit if Values.error?(crit)

          sum_range = args.length == 3 ? Functions.flatten_one(args[2]) : match_range
          sum_matches(match_range, crit, sum_range)
        end

        def sum_matches(match_range, crit, sum_range)
          total = 0
          match_range.each_with_index do |val, idx|
            return val if Values.error?(val)
            next unless Criteria.matches?(val, crit)

            target = sum_range[idx]
            return target if Values.error?(target)

            num = coerce_aggregate_item(target)
            total += num unless num.nil?
          end
          total
        end
      end
    end
  end
end
