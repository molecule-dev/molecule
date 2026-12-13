# frozen_string_literal: true

require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # Logical and inspection spreadsheet functions (IF, AND, OR, NOT, IFS, SWITCH, IFERROR, IS*).
      module LogicFunctions
        module_function

        def fn_if(args, _ctx)
          return Values.make_error('#VALUE!', 'IF requires 2 or 3 arguments') unless (2..3).cover?(args.length)

          cond = Values.to_boolean(Functions.as_scalar(args[0]))
          return cond if Values.error?(cond)
          return Functions.as_scalar(args[1]) if cond

          args.length == 3 ? Functions.as_scalar(args[2]) : false
        end

        def fn_and(args, _ctx)
          flat = Functions.flatten_all(args)
          return Values.make_error('#VALUE!', 'AND requires at least one argument') if flat.empty?

          reduce_boolean(flat, stop_on: false)
        end

        def fn_or(args, _ctx)
          flat = Functions.flatten_all(args)
          return Values.make_error('#VALUE!', 'OR requires at least one argument') if flat.empty?

          reduce_boolean(flat, stop_on: true)
        end

        def reduce_boolean(flat, stop_on:)
          flat.each do |val|
            bool = Values.to_boolean(val)
            return bool if Values.error?(bool)
            return stop_on if bool == stop_on
          end
          !stop_on
        end

        def fn_not(args, _ctx)
          return Values.make_error('#VALUE!', 'NOT requires exactly 1 argument') unless args.length == 1

          bool = Values.to_boolean(Functions.as_scalar(args[0]))
          Values.error?(bool) ? bool : !bool
        end

        def fn_ifs(args, _ctx)
          if args.length < 2 || args.length.odd?
            return Values.make_error('#VALUE!', 'IFS requires pairs of (condition, value)')
          end

          eval_ifs_pairs(args)
        end

        def eval_ifs_pairs(args)
          (0...args.length).step(2) do |idx|
            bool = Values.to_boolean(Functions.as_scalar(args[idx]))
            return bool if Values.error?(bool)
            return Functions.as_scalar(args[idx + 1]) if bool
          end
          Values.make_error('#N/A', 'IFS: no condition matched')
        end

        def fn_switch(args, _ctx)
          return Values.make_error('#VALUE!', 'SWITCH requires at least 3 arguments') if args.length < 3

          subject = Functions.as_scalar(args[0])
          return subject if Values.error?(subject)

          eval_switch_cases(subject, args)
        end

        def eval_switch_cases(subject, args)
          idx = 1
          while idx + 1 < args.length
            matched = match_switch_case(subject, args[idx], args[idx + 1])
            return matched.first if matched

            idx += 2
          end
          idx < args.length ? Functions.as_scalar(args[idx]) : Values.make_error('#N/A', 'SWITCH: no case matched')
        end

        def match_switch_case(subject, raw_cand, raw_res)
          cand = Functions.as_scalar(raw_cand)
          return [cand] if Values.error?(cand)

          cmp = Values.compare_values(subject, cand)
          [Functions.as_scalar(raw_res)] if !Values.error?(cmp) && cmp.zero?
        end

        def fn_iferror(args, _ctx)
          return Values.make_error('#VALUE!', 'IFERROR requires 2 arguments') unless args.length == 2

          val = Functions.as_scalar(args[0])
          Values.error?(val) ? Functions.as_scalar(args[1]) : val
        end

        def fn_iserror?(args, _ctx) = Values.error?(Functions.as_scalar(args[0]))
        def fn_isnumber?(args, _ctx) = Functions.as_scalar(args[0]).is_a?(Numeric)
        def fn_isblank?(args, _ctx) = Functions.as_scalar(args[0]).nil?

        alias fn_iserror fn_iserror?
        alias fn_isnumber fn_isnumber?
        alias fn_isblank fn_isblank?
        module_function :fn_iserror, :fn_isnumber, :fn_isblank
      end
    end
  end
end
