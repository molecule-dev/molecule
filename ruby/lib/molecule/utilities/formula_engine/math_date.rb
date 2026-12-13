# frozen_string_literal: true

require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # Math spreadsheet functions (ROUND, ABS, MOD, POWER, SQRT, INT, CEILING, FLOOR).
      module MathFunctions
        module_function

        def fn_round(args, _ctx)
          num = Functions.as_scalar_number(args.fetch(0, 0))
          digits = args.length >= 2 ? Functions.as_scalar_number(args[1]) : 0
          err = Values.first_error([num, digits])
          return err if err

          factor = 10.0**digits.floor
          ((num * factor) + 0.5).floor.fdiv(factor)
        end

        def fn_abs(args, _ctx)
          num = Functions.as_scalar_number(args.fetch(0, 0))
          Values.error?(num) ? num : num.abs
        end

        def fn_mod(args, _ctx)
          return Values.make_error('#VALUE!', 'MOD requires 2 arguments') unless args.length == 2

          left = Functions.as_scalar_number(args[0])
          right = Functions.as_scalar_number(args[1])
          err = Values.first_error([left, right])
          return err if err
          return Values.make_error('#DIV/0!') if right.zero?

          left - (right * left.fdiv(right).floor)
        end

        def fn_power(args, _ctx)
          return Values.make_error('#VALUE!', 'POWER requires 2 arguments') unless args.length == 2

          base = Functions.as_scalar_number(args[0])
          exp = Functions.as_scalar_number(args[1])
          err = Values.first_error([base, exp])
          return err if err

          compute_power(base, exp)
        end

        def compute_power(base, exp)
          res = base.to_f**exp.to_f
          res.is_a?(Numeric) && res.finite? ? res : Values.make_error('#NUM!')
        rescue Math::DomainError
          Values.make_error('#NUM!')
        end

        def fn_sqrt(args, _ctx)
          num = Functions.as_scalar_number(args.fetch(0, 0))
          return num if Values.error?(num)
          return Values.make_error('#NUM!') if num.negative?

          Math.sqrt(num)
        end

        def fn_int(args, _ctx)
          num = Functions.as_scalar_number(args.fetch(0, 0))
          Values.error?(num) ? num : num.floor
        end

        def fn_ceiling(args, _ctx)
          num = Functions.as_scalar_number(args.fetch(0, 0))
          sig = args.length >= 2 ? Functions.as_scalar_number(args[1]) : 1
          err = Values.first_error([num, sig])
          return err if err
          return 0 if sig.zero?

          num.fdiv(sig).ceil * sig
        end

        def fn_floor(args, _ctx)
          num = Functions.as_scalar_number(args.fetch(0, 0))
          sig = args.length >= 2 ? Functions.as_scalar_number(args[1]) : 1
          err = Values.first_error([num, sig])
          return err if err
          return Values.make_error('#DIV/0!') if sig.zero?

          num.fdiv(sig).floor * sig
        end
      end

      # Date spreadsheet functions (DATE, TODAY, NOW, YEAR, MONTH, DAY, DATEDIFF/DATEDIF).
      module DateFunctions
        UNIT_DIVISORS = { 'D' => 86_400_000, 'H' => 3_600_000, 'MIN' => 60_000, 'S' => 1000 }.freeze

        module_function

        def fn_date(args, _ctx)
          return Values.make_error('#VALUE!', 'DATE requires 3 arguments') unless args.length == 3

          nums = args.map { |arg| Functions.as_scalar_number(arg) }
          return Values.first_error(nums) if Values.first_error(nums)

          build_utc_date(nums[0], nums[1].floor, nums[2].floor)
        end

        def build_utc_date(year_raw, month, day)
          base_year = year_raw < 100 ? year_raw.to_i + 1900 : year_raw.to_i
          adj_year, zero_month = ((base_year * 12) + (month - 1)).divmod(12)
          Time.utc(adj_year, zero_month + 1, 1) + ((day - 1) * 86_400)
        end

        def fn_today(_args, ctx)
          now = ctx[:now].call.getutc
          Time.utc(now.year, now.month, now.day)
        end

        def fn_now(_args, ctx) = ctx[:now].call.getutc

        def coerce_date(arg)
          val = Functions.as_scalar(arg)
          return val if Values.error?(val) || val.is_a?(Time)

          num = Values.to_number(val)
          Values.error?(num) ? num : Values.serial_to_date(num)
        end

        def fn_year(args, _ctx)
          date = coerce_date(args[0])
          Values.error?(date) ? date : date.getutc.year
        end

        def fn_month(args, _ctx)
          date = coerce_date(args[0])
          Values.error?(date) ? date : date.getutc.month
        end

        def fn_day(args, _ctx)
          date = coerce_date(args[0])
          Values.error?(date) ? date : date.getutc.day
        end

        def fn_datediff(args, _ctx)
          return Values.make_error('#VALUE!', 'DATEDIFF requires 3 arguments') unless args.length == 3

          start_date = coerce_date(args[0])
          end_date = coerce_date(args[1])
          unit_val = Functions.as_scalar(args[2])
          err = Values.first_error([start_date, end_date, unit_val])
          return err if err

          compute_datediff(start_date.getutc, end_date.getutc, unit_val.to_s.upcase)
        end

        def compute_datediff(start_date, end_date, unit)
          return ((end_date.to_f - start_date.to_f) * 1000.0).fdiv(UNIT_DIVISORS[unit]).truncate if UNIT_DIVISORS[unit]
          return month_diff(start_date, end_date) if unit == 'M'
          return year_diff(start_date, end_date) if unit == 'Y'

          Values.make_error('#NUM!', "Unknown unit: #{unit}")
        end

        def month_diff(start_date, end_date)
          months = ((end_date.year - start_date.year) * 12) + (end_date.month - start_date.month)
          end_date.day < start_date.day ? months - 1 : months
        end

        def year_diff(start_date, end_date)
          years = end_date.year - start_date.year
          before_anniv = end_date.month < start_date.month ||
                         (end_date.month == start_date.month && end_date.day < start_date.day)
          before_anniv ? years - 1 : years
        end
      end
    end
  end
end
