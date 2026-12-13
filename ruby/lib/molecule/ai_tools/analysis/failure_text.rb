# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Analysis
        # Compacts a failure while prioritizing actionable diagnostic lines over call-log bulk.
        module FailureText
          ANSI_RE = %r{\e\[[0-?]*[ -/]*[@-~]}
          NOTICE = "\n\u2026 [failure details truncated]"
          ELLIPSIS = "\u2026"
          DIAGNOSTIC_GROUPS = [
            /\b(?:\w*Error|AssertionError):/,
            /\A\s*Locator:/,
            /\A\s*[-+]?\s*Expected\b/,
            /\A\s*[-+]?\s*Received\b/,
            /\A\s*(?:- )?waiting for\b/
          ].freeze

          module_function

          def bounded_failure_text(text, limit)
            plain = text.to_s.gsub(ANSI_RE, '')
            return plain if plain.length <= limit

            lines = plain.split("\n", -1)
            selected = select_diagnostic_indexes(lines)
            critical = format_critical_lines(lines, selected, limit)
            context = format_context_lines(lines, selected, limit - critical.length - NOTICE.length - 1)
            body = context.empty? ? critical : "#{critical}\n#{context}"
            "#{body}#{NOTICE}"
          end

          def select_diagnostic_indexes(lines)
            selected = Set.new
            DIAGNOSTIC_GROUPS.each do |pattern|
              idx = lines.index { |line| pattern.match?(line) }
              selected << idx if idx
            end
            selected
          end

          def format_critical_lines(lines, selected, limit)
            indexes = selected.to_a.sort
            line_limit = [1, ((limit - NOTICE.length) / [1, indexes.length].max) - 1].max
            indexes.map { |idx| clamp_line(lines[idx], line_limit) }.join("\n")
          end

          def clamp_line(line, line_limit)
            return line if line.length <= line_limit

            "#{line[0, [0, line_limit - 1].max]}#{ELLIPSIS}"
          end

          def format_context_lines(lines, selected, room)
            kept = lines.each_with_index.reject { |_line, idx| selected.include?(idx) }.map(&:first)
            kept.join("\n").strip[0, [0, room].max].to_s
          end
        end
      end
    end
  end
end
