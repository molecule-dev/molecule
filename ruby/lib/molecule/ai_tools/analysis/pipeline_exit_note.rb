# frozen_string_literal: true

require_relative 'command_position'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Explains when a shell pipeline's exit code belongs to a trailing filter instead of a checker.
        module PipelineExitNote
          PIPEFAIL_SHELLS = %w[ash bash dash ksh sh zsh].to_set.freeze
          OUTPUT_ONLY_FILTERS = %w[
            awk cat column cut egrep fgrep fmt fold grep head jq nl rg sed sort tail tr uniq wc
          ].to_set.freeze

          CHECKERS = [
            {
              name: 'tsc',
              runs: ->(program, _text) { %w[tsc vue-tsc].include?(program) },
              failures: lambda do |output|
                errors = output.scan(/\berror TS\d+/).length
                return errors if errors.positive?

                found = /\bFound (\d+) errors?/.match(output)
                found ? found[1].to_i : 0
              end,
              label: ->(count) { PipelineExitNote.plural(count, 'type error', 'type errors') }
            },
            {
              name: 'eslint',
              runs: ->(program, _text) { program == 'eslint' },
              failures: lambda do |output|
                problems = /\u2716\s*(\d+)\s+problems?/.match(output)
                problems ? problems[1].to_i : 0
              end,
              label: ->(count) { PipelineExitNote.plural(count, 'lint problem', 'lint problems') }
            },
            {
              name: 'vitest',
              runs: ->(program, _text) { program == 'vitest' },
              failures: ->(output) { PipelineExitNote.failed_tally(output) },
              label: ->(count) { PipelineExitNote.plural(count, 'failing test', 'failing tests') }
            },
            {
              name: 'playwright',
              runs: ->(_program, text) { /\Aplaywright\s+test\b/.match?(text) },
              failures: ->(output) { PipelineExitNote.failed_tally(output) },
              label: ->(count) { PipelineExitNote.plural(count, 'failing test', 'failing tests') }
            }
          ].freeze

          module_function

          def plural(count, one, many)
            "#{count} #{count == 1 ? one : many}"
          end

          def failed_tally(output)
            tallies = output.scan(/\b(\d+) failed\b/)
            tallies.empty? ? 0 : tallies.last[0].to_i
          end

          def guarded_by_pipefail?(segments)
            segments.any? do |seg|
              (seg[:program] == 'set' || PIPEFAIL_SHELLS.include?(seg[:program])) &&
                Array(seg[:args]).include?('pipefail')
            end
          end

          def pipeline_exit_code_note(command, exit_code, output)
            running = CommandPosition.located_command_segments(command).reject { |entry| entry[:segment].nil? }
            return nil unless unguarded_pipeline?(running)

            checker_seg, last_seg = piped_checker_pair(running)
            return nil unless checker_seg

            format_note(checker_seg, last_seg, exit_code, output.to_s)
          end

          def piped_checker_pair(running)
            segments = running.map { |entry| entry[:segment] }
            checker_at = last_checker_index(segments)
            return nil unless checker_at && running[checker_at + 1]&.dig(:separator).to_s.strip == '|'

            [segments[checker_at], segments.last]
          end

          def unguarded_pipeline?(running)
            return false if running.length < 2
            return false unless running.any? { |entry| entry[:separator].to_s.strip == '|' }

            !guarded_by_pipefail?(running.map { |entry| entry[:segment] })
          end

          def last_checker_index(segments)
            (segments.length - 1).downto(0).find { |idx| find_checker(segments[idx]) }
          end

          def find_checker(segment)
            CHECKERS.find { |checker| checker[:runs].call(segment[:program], segment[:text]) }
          end

          def format_note(checker_segment, last_segment, exit_code, output)
            checker = find_checker(checker_segment)
            failures = checker[:failures].call(output)
            return masked_failure_note(last_segment, checker, failures) if exit_code.zero? && failures.positive?

            return unless !exit_code.zero? && failures.zero? && OUTPUT_ONLY_FILTERS.include?(last_segment[:program])

            "the exit code #{exit_code} is the last stage's (#{last_segment[:program]}), " \
              "not #{checker[:name]}'s \u2014 the checker printed no errors"
          end

          def masked_failure_note(last_segment, checker, failures)
            "the exit code 0 is the last stage's (#{last_segment[:program]}), " \
              "not #{checker[:name]}'s \u2014 the output carries #{checker[:label].call(failures)}"
          end
        end
      end
    end
  end
end
