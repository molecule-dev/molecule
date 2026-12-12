# frozen_string_literal: true

require_relative 'command_position'
require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CutRun
          # Runner closing-summary and progress parsing shared by cut-run detection.
          module SummaryParser
            ANNOUNCED_TOTAL = /^\s*Running\s+(\d+)\s+tests?\s+using\b/
            SUMMARY_STATUS = /^\s*(\d+)\s+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b/
            VITEST_TESTS = /^\s*Tests\s+(.+?)\s+\((\d+)\)\s*$/
            VITEST_STATUS = /(\d+)\s+(passed|failed|skipped|todo)\b/
            HURL_TALLY = /\bExecuted files:\s*\d+/
            RESTORED_TALLY = /\[run tally\]\s*([^\n]*)/
            RESTORED_STATUS = /(\d+)\s+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b/
            HURL_FILE_LINE = /^(?:Success|Failure)\s+(\S+)/
            PROGRESS_LINE = %r{^\s*\[(\d+)/(\d+)\]}

            module_function

            def suite_summary(text)
              return nil unless text.is_a?(String) && !text.empty?

              announced = last_announced_total(text)
              counts = read_playwright_counts(text)
              return build_playwright_summary(announced, counts) if counts[:saw]

              read_vitest_or_hurl_summary(text)
            end

            def last_announced_total(text)
              matches = text.scan(ANNOUNCED_TOTAL)
              matches.empty? ? nil : matches.last[0].to_i
            end

            def read_playwright_counts(text)
              counts = { accounted: 0, saw: false }
              add_statuses(text, SUMMARY_STATUS, counts)
              unless counts[:saw]
                text.scan(RESTORED_TALLY).each { |match| add_statuses(match[0].to_s, RESTORED_STATUS, counts) }
              end
              counts
            end

            def add_statuses(text, pattern, counts)
              text.scan(pattern).each do |match|
                counts[:saw] = true
                counts[:accounted] += match[0].to_i
              end
            end

            def build_playwright_summary(announced, counts)
              {
                announced: announced,
                accounted: counts[:accounted],
                finished: announced.nil? || counts[:accounted] >= announced
              }
            end

            def read_vitest_or_hurl_summary(text)
              vitest = text.scan(VITEST_TESTS).last
              if vitest
                total = vitest[1].to_i
                line = { accounted: 0, saw: true }
                add_statuses(vitest[0].to_s, VITEST_STATUS, line)
                return { announced: total, accounted: line[:accounted], finished: line[:accounted] >= total }
              end
              return { announced: nil, accounted: 0, finished: true } if HURL_TALLY.match?(text)

              nil
            end

            def run_progress(text, suite, summary)
              files = text.scan(HURL_FILE_LINE).map(&:first).uniq
              return { ran: files.length, total: nil, noun: 'files' } unless files.empty?
              return { ran: summary[:accounted], total: summary[:announced], noun: 'tests' } if summary&.[](:announced)

              progress = text.scan(PROGRESS_LINE).last
              return { ran: progress[0].to_i, total: progress[1].to_i, noun: 'tests' } if progress

              { ran: nil, total: nil, noun: suite ? 'tests' : 'files' }
            end

            def last_printed(text)
              text.split("\n", -1).reverse_each do |raw|
                line = raw.strip
                next if line.empty?

                return line.length > 180 ? "#{line[0, 177]}\u2026" : line
              end
              nil
            end
          end

          # Human-readable cut-run sentence formatter.
          module SentenceFormatter
            module_function

            def cut_run_sentence(run)
              by_text = stopped_by_phrase(run)
              advice = next_step_advice(run)
              lead = lead_phrase(run, by_text, advice)
              doing = run[:doing] ? " The last thing it was doing: #{run[:doing]}." : ''
              "#{lead}.#{doing}#{no_exit_code_phrase(run)}"
            end

            def stopped_by_phrase(run)
              case run[:stoppedBy]
              when 'tool-budget' then "this tool's limit"
              when 'command-timeout' then command_timeout_phrase(run)
              else 'a process kill outside this tool (no `timeout` of its own and no limit of this tool had fired)'
              end
            end

            def command_timeout_phrase(run)
              return "its own `timeout #{run[:seconds]}`" unless run[:background]

              "the command's own `timeout #{run[:seconds]}`, which killed it at #{run[:seconds]} s"
            end

            def next_step_advice(run)
              return 'do not run it in the background — the transform is stuck, not slow' if run[:inlineScript]
              return browser_probe_advice(run[:browserProbe]) if run[:browserProbe]
              return background_advice(run) if run[:background]

              'run it in the background (run_in_background + wait_for_task)'
            end

            def browser_probe_advice(probe)
              "do not run it in the background — the browser (`#{probe}`) is never closed, so it would hang " \
                'there too; close it in a `finally` block, or let the Playwright runner\'s browser fixture own it'
            end

            def background_advice(run)
              return 'send it again when you are ready' unless run[:stoppedBy] == 'command-timeout'

              'drop the `timeout` prefix and send it again — in the background a run is bounded by ' \
                "`wait_for_task` and the turn's deadline, not by this tool's ceiling, so the bound you wrote is " \
                'what killed it'
            end

            def lead_phrase(run, by_text, advice)
              return bounded_lead(run, by_text, advice) if !run[:ran].nil? && !run[:total].nil?
              return partial_lead(run, by_text, advice) unless run[:ran].nil?

              "This run was stopped after #{run[:seconds]}s (#{by_text}) before it finished; #{advice}"
            end

            def bounded_lead(run, by_text, advice)
              missing = run[:total] - run[:ran]
              verb = missing == 1 ? 'has' : 'have'
              "Ran #{run[:ran]} of #{run[:total]} #{run[:noun]} in #{run[:seconds]} s and was stopped " \
                "by #{by_text} \u2014 the #{missing} it never reached #{verb} not run; #{advice}"
            end

            def partial_lead(run, by_text, advice)
              "Ran #{run[:ran]} #{run[:noun]} in #{run[:seconds]} s and was stopped by #{by_text} " \
                "\u2014 the rest have not run; #{advice}"
            end

            def no_exit_code_phrase(run)
              return '' unless run[:exitCode].nil?

              ' It has no exit code of its own to report — the one this pipeline produced belongs to the filter, ' \
                'not to the run.'
            end
          end
        end
      end
    end
  end
end
