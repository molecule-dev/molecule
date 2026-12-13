# frozen_string_literal: true

require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # String spreadsheet functions (CONCAT, LEFT, RIGHT, MID, LEN, TRIM, UPPER, LOWER, SUBSTITUTE).
      module TextFunctions
        module_function

        def fn_concat(args, _ctx)
          flat = Functions.flatten_all(args)
          err = Values.first_error(flat)
          return err if err

          parts = flat.map { |val| Values.to_string_value(val) }
          Values.first_error(parts) || parts.join
        end

        def fn_left(args, _ctx)
          text = Values.to_string_value(Functions.as_scalar(args[0]))
          return text if Values.error?(text)

          count = args.length >= 2 ? Functions.as_scalar_number(args[1]) : 1
          return count if Values.error?(count)
          return Values.make_error('#VALUE!') if count.negative?

          text[0, count.floor] || ''
        end

        def fn_right(args, _ctx)
          text = Values.to_string_value(Functions.as_scalar(args[0]))
          return text if Values.error?(text)

          count = args.length >= 2 ? Functions.as_scalar_number(args[1]) : 1
          return count if Values.error?(count)

          slice_right(text, count)
        end

        def slice_right(text, count)
          return Values.make_error('#VALUE!') if count.negative?
          return '' if count.zero?

          len = count.floor
          len >= text.length ? text : text[-len, len]
        end

        def fn_mid(args, _ctx)
          return Values.make_error('#VALUE!', 'MID requires 3 arguments') unless args.length == 3

          vals = [Values.to_string_value(Functions.as_scalar(args[0])),
                  Functions.as_scalar_number(args[1]), Functions.as_scalar_number(args[2])]
          err = Values.first_error(vals)
          return err if err

          slice_mid(*vals)
        end

        def slice_mid(text, start_num, len_num)
          return Values.make_error('#VALUE!') if start_num < 1 || len_num.negative?

          text[start_num.floor - 1, len_num.floor] || ''
        end

        def fn_len(args, _ctx)
          text = Values.to_string_value(Functions.as_scalar(args[0]))
          Values.error?(text) ? text : text.length
        end

        def fn_trim(args, _ctx)
          text = Values.to_string_value(Functions.as_scalar(args[0]))
          Values.error?(text) ? text : text.gsub(/\s+/, ' ').strip
        end

        def fn_upper(args, _ctx)
          text = Values.to_string_value(Functions.as_scalar(args[0]))
          Values.error?(text) ? text : text.upcase
        end

        def fn_lower(args, _ctx)
          text = Values.to_string_value(Functions.as_scalar(args[0]))
          Values.error?(text) ? text : text.downcase
        end

        def fn_substitute(args, _ctx)
          return Values.make_error('#VALUE!', 'SUBSTITUTE requires 3 or 4 arguments') unless (3..4).cover?(args.length)

          vals = args[0, 3].map { |arg| Values.to_string_value(Functions.as_scalar(arg)) }
          return Values.first_error(vals) if Values.first_error(vals)

          substitute_text(vals[0], vals[1], vals[2], args[3])
        end

        def substitute_text(text, old_text, new_text, inst_arg)
          return text if old_text.empty?
          return text.gsub(old_text, new_text) if inst_arg.nil?

          inst = Functions.as_scalar_number(inst_arg)
          return inst if Values.error?(inst)
          return Values.make_error('#VALUE!') if inst < 1

          replace_nth(text, old_text, new_text, inst.floor)
        end

        def replace_nth(text, old_text, new_text, target)
          count = 0
          idx = 0
          while (found = text.index(old_text, idx))
            count += 1
            return "#{text[0...found]}#{new_text}#{text[(found + old_text.length)..]}" if count == target

            idx = found + old_text.length
          end
          text
        end
      end
    end
  end
end
