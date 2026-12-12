# frozen_string_literal: true

require_relative 'command_position'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Classifies runner invocations that only print information and run no tests.
        module NoTestRun
          RUNNERS = { 'playwright' => :playwright, 'vitest' => :vitest, 'hurl' => :hurl }.freeze
          PLAYWRIGHT_INFO_SUBCOMMANDS = %w[show-report show-trace codegen install merge-reports].freeze
          VITEST_LIST_SUBCOMMAND = 'list'

          NO_RUN_FLAGS = {
            playwright: [
              /(?:\A|\s)--list(?=\s|\z)/, /(?:\A|\s)--dry-run(?=\s|\z)/,
              /(?:\A|\s)--help(?=\s|\z)/, /(?:\A|\s)-h(?=\s|\z)/, /(?:\A|\s)--version(?=\s|\z)/
            ].freeze,
            vitest: [
              /(?:\A|\s)--list(?=\s|\z)/, /(?:\A|\s)--help(?=\s|\z)/,
              /(?:\A|\s)-h(?=\s|\z)/, /(?:\A|\s)--version(?=\s|\z)/
            ].freeze,
            hurl: [
              /(?:\A|\s)--help(?=\s|\z)/, /(?:\A|\s)-h(?=\s|\z)/, /(?:\A|\s)--version(?=\s|\z)/
            ].freeze
          }.freeze

          NO_TEST_PROGRAMS = %w(
            [ [[ : awk base64 basename case cat cd chmod chown column comm cp cut date df diff
            dirname do done du echo egrep else env esac export expr false fgrep fi file fold for
            grep head hostname id if jq kill less ln ls md5sum mkdir mktemp more mv nl od paste
            printf pwd readlink realpath rev rm rmdir seq set sha256sum sleep sort stat tac tail
            tee test then touch tr true type uname uniq unset until wait wc which while whoami xxd
          ).to_set.freeze

          HEREDOC_RE = /(?:\A|(?<=[\n;&|]))[^\n;&|]*<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/

          module_function

          def command_runs_no_tests?(command)
            return false unless command.is_a?(String) && !command.strip.empty?

            invocations = 0
            CommandPosition.command_segments(command.gsub(HEREDOC_RE, ' ')).each do |segment|
              outcome = classify_segment(segment)
              return false if outcome == :executes

              invocations += 1 if outcome == :info
            end
            invocations.positive?
          end

          singleton_class.alias_method(:command_runs_no_tests, :command_runs_no_tests?)

          def classify_segment(segment)
            program = segment[:program]
            runner = RUNNERS[program]
            return NO_TEST_PROGRAMS.include?(program) ? :ignored : :executes if runner.nil?

            informational?(runner, Array(segment[:args]).join(' ')) ? :info : :executes
          end

          def informational?(runner, after)
            first = after.lstrip.split(/\s+/).first.to_s
            return true if runner == :playwright && PLAYWRIGHT_INFO_SUBCOMMANDS.include?(first)
            return true if runner == :vitest && first == VITEST_LIST_SUBCOMMAND

            NO_RUN_FLAGS[runner].any? { |re| re.match?(after) }
          end
        end
      end
    end
  end
end
