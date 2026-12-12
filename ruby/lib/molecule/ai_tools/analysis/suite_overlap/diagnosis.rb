# frozen_string_literal: true

require_relative '../command_position'
require_relative '../no_test_run'
require_relative '../support'
require_relative 'redirects'

module Molecule
  module Core
    module AiTools
      module Analysis
        module SuiteOverlap
          # Shell environment variable extraction and injection for Playwright run commands.
          module RunEnv
            ENV_WORD = /(\A|[\s;&|(])(?:export[ \t]+|env[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|]+)/

            module_function

            def env_value_of(command, name)
              command.scan(ENV_WORD).each do |match|
                next unless match[1] == name

                return match[2].to_s.sub(/\A(['"])(.*)\1\z/m, '\2')
              end
              nil
            end

            def without_env_word(command, name)
              escaped = Support.escape_js_regexp(name)
              pattern = /(\A|[\s;&|(])(?:export[ \t]+|env[ \t]+)?#{escaped}=('[^']*'|"[^"]*"|[^\s;&|]+)/
              match = pattern.match(command)
              return command unless match

              remove_env_span(command, match.begin(0) + match[1].length, match.end(0))
            end

            def remove_env_span(command, start_pos, end_pos)
              left = trailing_ws_len(command[0...start_pos])
              chain_len = leading_chain_len(command[end_pos..])
              return splice_out(command, start_pos, end_pos + chain_len) if chain_len && left.positive?
              return splice_out(command, start_pos - left, end_pos) if left.positive?

              splice_out(command, start_pos, end_pos + leading_ws_len(command[end_pos..]))
            end

            def trailing_ws_len(text)
              /[ \t]*\z/.match(text.to_s)[0].length
            end

            def leading_ws_len(text)
              /\A[ \t]*/.match(text.to_s)[0].length
            end

            def leading_chain_len(text)
              match = /\A[ \t]*(?:&&|\|\||;)[ \t]*/.match(text.to_s)
              match ? match[0].length : nil
            end

            def splice_out(command, from, to)
              "#{command[0...from]}#{command[to..]}"
            end

            def with_run_env(command, settings = [])
              out, added = collect_env_updates(command, settings)
              return command if added.empty?

              insert_run_env(out, added.join(' '))
            end

            def collect_env_updates(command, settings)
              added = []
              out = command
              Array(settings).each do |setting|
                name = Support.fetch_key(setting, :name)
                value = Support.fetch_key(setting, :value)
                next if env_value_of(out, name) == value

                out = without_env_word(out, name)
                added << "#{name}=#{value}"
              end
              [out, added]
            end

            def insert_run_env(out, words)
              entry = CommandPosition.located_command_segments(out).find do |item|
                item[:segment] && Redirects::PLAYWRIGHT_RUN.match?(item[:segment][:text])
              end
              pos = entry&.dig(:assignmentOffset)
              pos.nil? ? "export #{words} && #{out}" : "#{out[0...pos]}#{words} #{out[pos..]}"
            end
          end

          # Diagnosis-vs-whole-suite classification and platform-proof launch predicates.
          module Diagnosis
            PLATFORM_PROOF = :'@molecule/api-ai-tools/platform-proof'
            NAMED_SELECTION = /\.(?:spec|test)\.[cm]?[jt]sx?\b|\.[cm]?[jt]sx?:\d+/
            FILTERED_SELECTION = /(?:\A|\s)(?:-g|--grep|--grep-invert|-G|--last-failed|--only-changed)\b/
            NARROWED_RUN = /(?:#{NAMED_SELECTION})|(?:#{FILTERED_SELECTION})/
            GREP_INVERT_VALUE = /(?:\A|[\s;&|(])(?:--grep-invert|-G)(?:=|\s+)(?:'([^']*)'|"([^"]*)"|([^\s;&|]+))/
            MAX_FAILURES_FLAG = /(?:\A|[\s;&|(])--max-failures(?![-\w])/
            MAX_FAILURES_VALUE = /(?:\A|[\s;&|(])--max-failures(?:=|\s+)(['"]?)(\d[\d_]*)/

            module_function

            def with_run_env(command, settings = [])
              RunEnv.with_run_env(command, settings)
            end

            def platform_proof_launch?(input)
              input.is_a?(Hash) && input[PLATFORM_PROOF] == true
            end

            def bounds_failures?(command)
              return false unless MAX_FAILURES_FLAG.match?(command)

              match = MAX_FAILURES_VALUE.match(command)
              return true if match.nil?

              match[2].delete('_').to_i != 0
            end

            def diagnosis_run?(command, context = nil)
              return true if bounds_failures?(command)

              run = playwright_run_text(command)
              return false if run.nil?
              return true if NoTestRun.command_runs_no_tests?(run)

              diagnosis_scope?(command, run, context)
            end

            def playwright_run_text(command)
              cleaned = SuiteOverlap.without_heredocs(command)
              seg = CommandPosition.command_segments(cleaned).find { |item| Redirects::PLAYWRIGHT_RUN.match?(item[:text]) }
              seg&.dig(:text)
            end

            def diagnosis_scope?(command, run, context)
              inverted = grep_invert_pattern(run)
              selection = inverted.nil? ? run : run.gsub(GREP_INVERT_VALUE, ' ')
              return !excused_platform_proof?(command, selection, context) if NARROWED_RUN.match?(selection)
              return false if inverted.nil?

              approved = context ? Array(Support.fetch_key(context, :approvedExclusions)) : []
              Support.matching_excluded_titles(inverted, approved).empty?
            end

            def excused_platform_proof?(command, selection, context)
              context && Support.fetch_key(context, :platformProof) == true &&
                NAMED_SELECTION.match?(selection) && !FILTERED_SELECTION.match?(selection) &&
                SuiteOverlap.suite_command_target(command) != 'local'
            end

            def grep_invert_pattern(run)
              last = run.scan(GREP_INVERT_VALUE).last
              return nil if last.nil?

              last[0] || last[1] || last[2]
            end
          end
        end
      end
    end
  end
end
