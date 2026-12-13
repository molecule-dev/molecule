# frozen_string_literal: true

require_relative 'aggregates'
require_relative 'logic'
require_relative 'math_date'
require_relative 'text'
require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # Built-in formula function registry and argument coercion helpers.
      module Functions
        BUILTIN_FUNCTIONS = {
          'SUM' => AggregateFunctions.method(:fn_sum),
          'AVERAGE' => AggregateFunctions.method(:fn_average),
          'AVG' => AggregateFunctions.method(:fn_average),
          'MIN' => AggregateFunctions.method(:fn_min),
          'MAX' => AggregateFunctions.method(:fn_max),
          'COUNT' => AggregateFunctions.method(:fn_count),
          'COUNTA' => AggregateFunctions.method(:fn_counta),
          'COUNTIF' => AggregateFunctions.method(:fn_countif),
          'SUMIF' => AggregateFunctions.method(:fn_sumif),
          'IF' => LogicFunctions.method(:fn_if),
          'AND' => LogicFunctions.method(:fn_and),
          'OR' => LogicFunctions.method(:fn_or),
          'NOT' => LogicFunctions.method(:fn_not),
          'IFS' => LogicFunctions.method(:fn_ifs),
          'SWITCH' => LogicFunctions.method(:fn_switch),
          'IFERROR' => LogicFunctions.method(:fn_iferror),
          'ISERROR' => LogicFunctions.method(:fn_iserror),
          'ISNUMBER' => LogicFunctions.method(:fn_isnumber),
          'ISBLANK' => LogicFunctions.method(:fn_isblank),
          'CONCAT' => TextFunctions.method(:fn_concat),
          'CONCATENATE' => TextFunctions.method(:fn_concat),
          'LEFT' => TextFunctions.method(:fn_left),
          'RIGHT' => TextFunctions.method(:fn_right),
          'MID' => TextFunctions.method(:fn_mid),
          'LEN' => TextFunctions.method(:fn_len),
          'TRIM' => TextFunctions.method(:fn_trim),
          'UPPER' => TextFunctions.method(:fn_upper),
          'LOWER' => TextFunctions.method(:fn_lower),
          'SUBSTITUTE' => TextFunctions.method(:fn_substitute),
          'ROUND' => MathFunctions.method(:fn_round),
          'ABS' => MathFunctions.method(:fn_abs),
          'MOD' => MathFunctions.method(:fn_mod),
          'POWER' => MathFunctions.method(:fn_power),
          'SQRT' => MathFunctions.method(:fn_sqrt),
          'INT' => MathFunctions.method(:fn_int),
          'CEILING' => MathFunctions.method(:fn_ceiling),
          'FLOOR' => MathFunctions.method(:fn_floor),
          'DATE' => DateFunctions.method(:fn_date),
          'TODAY' => DateFunctions.method(:fn_today),
          'NOW' => DateFunctions.method(:fn_now),
          'YEAR' => DateFunctions.method(:fn_year),
          'MONTH' => DateFunctions.method(:fn_month),
          'DAY' => DateFunctions.method(:fn_day),
          'DATEDIFF' => DateFunctions.method(:fn_datediff),
          'DATEDIF' => DateFunctions.method(:fn_datediff)
        }.freeze

        module_function

        def flatten_one(arg)
          arg.is_a?(Array) ? arg.dup : [arg]
        end

        def flatten_all(args)
          args.each_with_object([]) do |arg, out|
            arg.is_a?(Array) ? out.concat(arg) : out << arg
          end
        end

        def as_scalar(arg)
          return arg.empty? ? nil : arg.first if arg.is_a?(Array)

          arg
        end

        def as_scalar_number(arg)
          return arg.empty? ? 0 : as_scalar_number(arg.first) if arg.is_a?(Array)

          Values.to_number(arg)
        end
      end
    end
  end
end
