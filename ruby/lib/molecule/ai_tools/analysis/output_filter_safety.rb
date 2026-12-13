# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Safety checks for pipeline filter stages that tools may safely remove.
        module OutputFilterSafety
          OUTPUT_ONLY_FILTERS = %w[
            awk cat column cut egrep fgrep fmt fold grep head jq nl rg sed sort tail tr uniq wc
          ].to_set.freeze

          OUTPUT_REDIRECT = /\A(?:\d*|&)>>?(?!&)/
          SUBSTITUTION_RE = /\$\(|`|[<>]\(/
          SINGLE_QUOTED_RE = /\A'[^']*'\z/
          EXPANSION_RE = /\$[A-Za-z0-9_('"{?$!#*@-]/
          SED_IN_PLACE_RE = /\A(?:--in-place\b|-[A-Za-z]*i)/
          SAFE_AWK_FLAG_RE = /\A(?:-[Fv]|--(?:field-separator|assign)(?:=|\z)|--\z)/
          EXTERNAL_SCRIPT_FLAG_RE = /\A(?:-[fEiIl]|--(?:file|include|load))(?:=|\z|[^-])/
          SIDE_EFFECT_PROGRAM_RE = /\bsystem\s*\(|>|\bw\s+\S/

          module_function

          def output_only_filter?(segment)
            program = Support.fetch_key(segment, :program)
            args = Array(Support.fetch_key(segment, :args))
            return false unless OUTPUT_ONLY_FILTERS.include?(program)
            return false if unsafe_shell_args?(args)
            return false if program == 'sed' && args.any? { |arg| SED_IN_PLACE_RE.match?(arg) }

            !unsafe_awk_or_sed?(program, args)
          end

          singleton_class.alias_method(:is_output_only_filter, :output_only_filter?)

          def unsafe_shell_args?(args)
            args.any? { |arg| OUTPUT_REDIRECT.match?(arg) || SUBSTITUTION_RE.match?(arg) || expansion_arg?(arg) }
          end

          def expansion_arg?(arg)
            return false if SINGLE_QUOTED_RE.match?(arg)

            word = arg.end_with?('"') ? arg[0...-1] : arg
            EXPANSION_RE.match?(word) || word.include?('$[')
          end

          def unsafe_awk_or_sed?(program, args)
            return false unless %w[awk sed].include?(program)
            return true if program == 'awk' && unrecognized_awk_flag?(args)
            return true if args.any? { |arg| EXTERNAL_SCRIPT_FLAG_RE.match?(arg) }

            unsafe_script_body?(program, args)
          end

          def unrecognized_awk_flag?(args)
            args.any? { |arg| arg.start_with?('-') && !SAFE_AWK_FLAG_RE.match?(arg) }
          end

          def unsafe_script_body?(program, args)
            text = args.map { |arg| arg.gsub(/\A['"]|['"]\z/, '') }.join(' ')
            return true if SIDE_EFFECT_PROGRAM_RE.match?(text)
            return true if program == 'awk' && /\||@/.match?(text)

            program == 'sed' && /[ewW]/.match?(text)
          end
        end
      end
    end
  end
end
