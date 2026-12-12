# frozen_string_literal: true

require_relative '../backends/local'
require_relative '../core/part2_bridge'
require_relative '../core/utilities_redaction'
require_relative '../core/utilities_running'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Process-global state shared across background exec/wait invocations.
        module TaskRegistry
          TASK_ID = /\Amol-bg-[a-z0-9]+-[a-z0-9]+\z/
          TASK_END_LOOK_MS = 3_000
          TASK_POLL_MS = 2_000
          TASK_OUTPUT_END_BYTES = 4_000

          @waited_by_task = {}
          @log_bytes_by_task = {}
          @output_file_by_task = {}
          @report_by_task = {}
          @detached_by_task = Set.new
          @inline_failures_by_task = Set.new
          @run_by_task = {}
          @diagnostic_step_by_task = {}
          @output_file_probed = Set.new
          @repeating_cause_noted = Set.new
          @mid_run_lead_noted = Set.new
          @backend_slots = ObjectSpace::WeakMap.new
          @launched_by_slot = {}
          @next_slot = 0

          class << self
            attr_reader :waited_by_task, :log_bytes_by_task, :output_file_by_task,
                        :report_by_task, :detached_by_task, :inline_failures_by_task,
                        :run_by_task, :diagnostic_step_by_task, :output_file_probed,
                        :repeating_cause_noted, :mid_run_lead_noted

            def stuck_after_ms
              val = Support.numeric_value(ENV.fetch('MOL_AI_BG_STUCK_AFTER_MS', nil))
              val&.positive? ? val : 5 * 60 * 1000
            end

            def repeating_cause_look_ms
              val = Support.numeric_value(ENV.fetch('MOL_AI_BG_CAUSE_LOOK_MS', nil))
              val&.positive? ? val : 10_000
            end

            def launched_set_for(backend)
              @launched_by_slot[@backend_slots[backend]]
            end

            def record_launched(backend, task_id)
              slot = @backend_slots[backend] || register_backend(backend)
              @launched_by_slot.fetch(slot).add(task_id)
            end

            def record_run(task_id, record)
              # Re-insert key so Ruby Hash insertion order stays newest-last if updated.
              @run_by_task[task_id] = record
            end

            def recent_run_ids(limit = 64)
              keys = @run_by_task.keys
              keys.length > limit ? keys.last(limit) : keys
            end

            private

            def register_backend(backend)
              @next_slot += 1
              slot = @next_slot
              @backend_slots[backend] = slot
              @launched_by_slot[slot] = Set.new
              ObjectSpace.define_finalizer(backend, cleanup_finalizer(@launched_by_slot, slot))
              slot
            end

            def cleanup_finalizer(map, slot)
              proc { map.delete(slot) }
            end
          end
        end

        # Stop scripts, ownership probes, report loading, and exit-state checks for background tasks.
        module TaskStateHelpers
          FILTERED_EXIT_NOTE = 'No exit code is reported for this run: a stage after the test runner produced ' \
                               'the pipeline’s code (or the code says 0 beside a failure in the tally), so read ' \
                               'the pass/fail tally in the log instead.'
          UNPLACED_KEPT_NOTE = 'The suite sits inside a `sh -c` string, so its stages cannot be placed in the ' \
                               'command’s own text; nothing follows the runner there, so the exit code above ' \
                               'is the run’s own — read the pass/fail tally in the log for the verdict.'
          UNPLACED_PIPED_NOTE = 'The suite sits inside a `sh -c` string, so its stages cannot be placed in the ' \
                                'command’s own text, and a stage after the runner may have produced the ' \
                                'pipeline’s code: none is reported, so read the pass/fail tally in the log instead.'

          class << self
            def read_playwright_run_report(backend, path, sanitize)
              text = Backends::BackendAdapter.read_file(backend, path)
              summary = Part2Bridge.call_part2(:Playwright, :Report, :summarize_playwright_report,
                                               text, { path:, sanitize: }) do
                { status: 'missing', path:, reason: 'report summarizer unavailable',
                  stats: nil, failures: [], omittedFailures: 0 }
              end
              Part2Bridge.call_part2(:Analysis, :ReportAttachmentRetention, :retain_playwright_artifacts,
                                     backend, summary) { summary }
            rescue StandardError => e
              missing_report(path, e)
            end

            def owned_task_ids(backend, ids)
              launched = TaskRegistry.launched_set_for(backend)
              owned = ids.select { |id| launched&.include?(id) }.to_set
              rest = ids.uniq.reject { |id| owned.include?(id) || !TaskRegistry::TASK_ID.match?(id) }
              return owned if rest.empty?

              probe_owned_tasks(backend, rest, owned)
            end

            def suite_exit_code_note(placement, reported)
              if Support.lookup(placement, :unplaced)
                return reported.nil? ? UNPLACED_PIPED_NOTE : UNPLACED_KEPT_NOTE
              end

              reported.nil? ? FILTERED_EXIT_NOTE : nil
            end

            def task_stop_file(task_id)
              "/tmp/#{task_id}.stop"
            end

            def task_stop_script(task_id)
              <<~SH
                # Stops background task #{task_id} and every process it started.
                R=$(cat /tmp/#{task_id}.pid 2>/dev/null)
                all() {
                  echo "$1"
                  k=$(cat /proc/"$1"/task/*/children 2>/dev/null) || k=$(pgrep -P "$1" 2>/dev/null)
                  for c in $k; do all "$c"; done
                }
                if [ -n "$R" ]; then
                  P=$(all "$R")
                  kill $P 2>/dev/null
                  sleep 1
                  kill -9 $P 2>/dev/null
                fi
                [ -s /tmp/#{task_id}.exit ] || echo 143 > /tmp/#{task_id}.exit
                exit 0
              SH
            end

            def task_stop_command(backend, task_id)
              fallback = "kill $(cat /tmp/#{task_id}.pid)"
              stop_file = task_stop_file(task_id)
              res = Backends::BackendAdapter.run(
                backend,
                "[ -s #{stop_file} ] && echo MOL_STOP_SCRIPT || { #{task_pids_command(task_id)}; }",
                { timeout: 10_000 }
              )
              parse_stop_command_stdout(res[:stdout], stop_file, fallback)
            rescue StandardError
              fallback
            end

            def registered_task_log_command(task_id)
              return nil unless TaskRegistry::TASK_ID.match?(task_id.to_s)

              UtilitiesRunning.running_log_read_command("/tmp/#{task_id}.log",
                                                        TaskRegistry.output_file_by_task[task_id])
            end

            def exit_code_in(raw)
              trimmed = raw.to_s.strip
              /\A\d+\z/.match?(trimmed) ? trimmed.to_i : nil
            end

            def task_end_state(backend, task_id)
              own = TaskRegistry.output_file_by_task[task_id]
              stdout = run_task_state_probe(backend, task_id, own)
              return { ended: false, exitCode: nil } if stdout.nil?

              interpret_task_state(stdout, TaskRegistry.detached_by_task.include?(task_id))
            end

            def output_ending(text)
              trimmed = text.to_s.rstrip
              return { ended: false, exitCode: nil } if trimmed.empty?

              marker = /(?:^|\n)EXIT=(\d+)\s*\z/.match(trimmed)
              return { ended: true, exitCode: marker[1].to_i } if marker
              return { ended: false, exitCode: nil } unless tally_last_line?(trimmed)

              summary = Part2Bridge.call_part2(:Analysis, :CutRun, :suite_summary, trimmed) { nil }
              { ended: Support.lookup(summary, :finished) == true, exitCode: nil }
            end
          end

          # Process ownership checks and the output of the task-state query.
          module ProcessProbe
            private

            def missing_report(path, error)
              detail = error.message.to_s.empty? ? '' : " (#{error.message})"
              { status: 'missing', path:, reason: "the run left no report at this path#{detail}",
                stats: nil, failures: [], omittedFailures: 0 }
            end

            def probe_owned_tasks(backend, rest, owned)
              cmd = "for i in #{rest.join(' ')}; do " \
                    '{ [ -e /tmp/$i.sh ] || [ -e /tmp/$i.log ] || [ -e /tmp/$i.pid ]; } && echo "MOL_OWN_TASK $i"; ' \
                    'done; echo MOL_OWN_TASKS_END'
              stdout = Backends::BackendAdapter.run(backend, cmd, { timeout: 5_000 })[:stdout]
              return owned.empty? ? nil : owned unless stdout.include?('MOL_OWN_TASKS_END')

              stdout.scan(/^MOL_OWN_TASK (\S+)$/) { |match| owned.add(match[0]) if rest.include?(match[0]) }
              owned
            rescue StandardError
              owned.empty? ? nil : owned
            end

            def task_pids_command(task_id)
              "R=$(cat /tmp/#{task_id}.pid 2>/dev/null); " \
                'all() { echo "$1"; for c in $(pgrep -P "$1" 2>/dev/null); do all "$c"; done; }; ' \
                'all "$R" | tr "\\n" " "'
            end

            def parse_stop_command_stdout(stdout, stop_file, fallback)
              return "sh #{stop_file}" if stdout.strip == 'MOL_STOP_SCRIPT'

              pids = stdout.split(/\s+/).grep(/\A\d+\z/)
              pids.empty? ? fallback : "kill #{pids.join(' ')}"
            end

            def task_state_command(task_id, own)
              tail = own ? own_output_command(own) : 'true'
              "P=$(cat /tmp/#{task_id}.pid 2>/dev/null); " \
                "if [ -z \"$P\" ] || [ ! -f /tmp/#{task_id}.sh ]; then S=unknown; " \
                'elif kill -0 "$P" 2>/dev/null; then S=alive; ' \
                "else S=gone; fi; c=$(cat /tmp/#{task_id}.exit 2>/dev/null); " \
                "case \"$c\" in ''|*[!0-9]*) X=unknown;; *) X=$c;; esac; " \
                "echo MOL_TASK_STATE \"$S\"; echo MOL_TASK_EXIT \"$X\"; #{tail}"
            end

            def own_output_command(path)
              "tail -c #{TaskRegistry::TASK_OUTPUT_END_BYTES} #{UtilitiesRedaction.shell_quote(path)} 2>/dev/null"
            end

            def run_task_state_probe(backend, task_id, own)
              Backends::BackendAdapter.run(backend, task_state_command(task_id, own), { timeout: 5_000 })[:stdout]
            rescue StandardError
              nil
            end

            def interpret_task_state(stdout, detached)
              lines = stdout.split("\n", -1).map { |line| line.sub(/\r\z/, '') }
              gone = lines.first == 'MOL_TASK_STATE gone'
              own_end = output_ending(lines.drop(2).join("\n"))
              return own_end if own_end[:ended] && (!own_end[:exitCode].nil? || gone)
              return { ended: true, exitCode: reported_exit_code(lines[1]) } if !detached && gone

              { ended: false, exitCode: nil }
            end

            def reported_exit_code(line)
              /\AMOL_TASK_EXIT (\d+)\z/.match(line.to_s)&.[](1)&.to_i
            end

            def tally_last_line?(trimmed)
              idx = trimmed.rindex("\n")
              last_line = (idx ? trimmed[(idx + 1)..] : trimmed).strip
              /\A\d+\s+(?:passed|failed|flaky|skipped|interrupted|timed out|did not run)\b/.match?(last_line) ||
                /\ATests\s+.+\(\d+\)\z/.match?(last_line) ||
                /\bExecuted files:\s*\d+/.match?(last_line)
            end
          end
          extend ProcessProbe
        end

        # Progress formatting, second-walk detection, and leading-sleep task peeking.
        module TaskProgressHelpers
          WALK_START = /^[ \t]*Running \d+ tests?\b/
          TALLY_STATUS = /^[ \t]*(\d+)[ \t]+(passed|failed|flaky|skipped|interrupted|timed out|did not run)\b[^\n]*/
          FINISHED_TALLY = /
            \b\d+[ \t]+(?:passed|failed)[ \t]+\(\d+(?:\.\d+)?(?:ms|s|m|h)\)|
            ^[ \t]*\d+[ \t]+flaky\b|
            ^[ \t]*Executed\ files:
          /x

          class << self
            def duration_text(milliseconds)
              secs = [0, (milliseconds / 1000.0).round].max
              return "#{secs} s" if secs < 90

              mins = secs / 60
              rem = secs % 60
              rem.positive? ? "#{mins} min #{rem} s" : "#{mins} min"
            end

            def task_started_at(task_id)
              part = task_id.to_s.split('-')[2].to_s
              return nil unless /\A[0-9a-z]+\z/i.match?(part)

              stamp = part.to_i(36)
              now = (Time.now.to_f * 1000).to_i
              stamp > now - (24 * 3_600_000) && stamp < now + 60_000 ? stamp : nil
            end

            def log_progress(log)
              last = log.to_s.scan(%r{\[(\d+)/(\d+)\]}).last
              return nil unless last

              done = last[0].to_i
              total = last[1].to_i
              total.positive? && done >= 0 && done <= total ? { done:, total: } : nil
            end

            def second_suite_walk(slice)
              header = slice.enum_for(:scan, WALK_START).map { Regexp.last_match }.last
              return nil unless header

              finished = FINISHED_TALLY.match(slice)
              return nil unless finished && finished.begin(0) <= header.begin(0)

              { tally: collect_prior_tally(slice, header.begin(0)) }
            end

            def wait_progress_clauses(opts)
              since_start = elapsed_since_start(opts[:taskId])
              clauses = [elapsed_clause(since_start, opts[:waitedMs])]
              second_walk = second_suite_walk(opts[:slice])
              append_growth_clause(clauses, opts, second_walk)
              append_second_walk_clause(clauses, second_walk)
              append_counter_clauses(clauses, opts, since_start, second_walk)
              clauses
            end

            def running_note(clauses)
              return '' if clauses.empty?

              joined = clauses.join('; ')
              "#{joined[0].upcase}#{joined[1..]}."
            end

            def background_task_state(backend, command, seconds, ceiling_ms)
              target = pick_peeked_task(backend, command)
              return nil unless target

              slice = read_task_slice(backend, target[:id])
              format_peeked_state(target, slice, seconds, ceiling_ms)
            end

            private

            def collect_prior_tally(slice, header_pos)
              seen = {}
              slice.enum_for(:scan, TALLY_STATUS).each do
                m = Regexp.last_match
                next if m.begin(0) >= header_pos

                seen[m[2].to_s] = { at: m.begin(0), text: m[0].strip.gsub(/\s+/, ' ') }
              end
              tally = format_tally(seen)
              tally.empty? ? 'its closing tally' : tally
            end

            def format_tally(seen)
              seen.values.sort_by { |v| v[:at] }.map { |v| v[:text] }.join(' / ')
            end
          end

          # Formats progress from elapsed time, output growth, and runner counters.
          module ProgressClauses
            private

            def elapsed_since_start(task_id)
              started = task_started_at(task_id)
              started.nil? ? nil : [0, (Time.now.to_f * 1000).to_i - started].max
            end

            def elapsed_clause(since_start, waited_ms)
              return "it has been running at least #{duration_text(waited_ms)}" if since_start.nil?

              "it has been running #{duration_text(since_start)}"
            end

            def append_growth_clause(clauses, opts, second_walk)
              return unless opts[:observationMs] >= TaskRegistry::TASK_POLL_MS && !second_walk

              if opts[:stillWriting]
                clauses << "its output is still growing (#{opts[:bytes]} bytes) — slow, not stuck"
              elsif !opts[:bytes].nil?
                clauses << "its log has not grown during this wait (#{opts[:bytes]} bytes)"
              end
            end

            def append_second_walk_clause(clauses, second_walk)
              return unless second_walk

              clauses << "the first walk in this command has finished (#{second_walk[:tally]}); the command " \
                         'started a second run in this command; collect its result to compare the executions'
            end

            def append_counter_clauses(clauses, opts, since_start, second_walk)
              counter = second_walk ? nil : log_progress(opts[:slice])
              return unless counter

              done, total = counter.values_at(:done, :total)
              clauses << "its log is at #{done} of #{total}"
              return unless since_start && done.positive? && done < total

              left_ms = ((since_start * (total - done)).to_f / done).round
              clauses << eta_clause(left_ms, opts[:ceilingMs])
            end

            def eta_clause(left_ms, ceiling_ms)
              if left_ms <= ceiling_ms
                "about #{duration_text(left_ms)} left at that rate — one more wait covers it"
              else
                waits = (left_ms.to_f / ceiling_ms).ceil
                "about #{duration_text(left_ms)} left at that rate (#{waits} more waits)"
              end
            end
          end

          extend ProgressClauses

          # Selects and describes the task referenced by a leading sleep.
          module TaskPeek
            private

            def pick_peeked_task(backend, command)
              newest = recent_owned_tasks(backend)
              named_id = newest.find { |id| command_names_task?(command, id) }
              return state_of_task(backend, named_id) if named_id

              newest.first(8).each do |id|
                st = state_of_task(backend, id)
                return st unless st[:ended]
              end
              nil
            end

            def recent_owned_tasks(backend)
              recent = TaskRegistry.recent_run_ids(64)
              return [] if recent.empty?

              owned = TaskStateHelpers.owned_task_ids(backend, recent)
              return [] if owned.nil? || owned.empty?

              recent.reverse.select { |id| owned.include?(id) }
            end

            def command_names_task?(command, task_id)
              return true if command.include?("/tmp/#{task_id}.log")

              own = TaskRegistry.output_file_by_task[task_id]
              !own.nil? && command.include?(own)
            end

            def state_of_task(backend, task_id)
              code = TaskRegistry.detached_by_task.include?(task_id) ? nil : read_exit_code(backend, task_id)
              return { id: task_id, ended: true, exitCode: code } unless code.nil?

              { id: task_id, **TaskStateHelpers.task_end_state(backend, task_id) }
            end

            def read_exit_code(backend, task_id)
              TaskStateHelpers.exit_code_in(Backends::BackendAdapter.read_file(backend, "/tmp/#{task_id}.exit"))
            rescue StandardError
              nil
            end

            def read_task_slice(backend, task_id)
              cmd = UtilitiesRunning.running_output_slice_command(
                "/tmp/#{task_id}.log", TaskRegistry.output_file_by_task[task_id]
              )
              Backends::BackendAdapter.run(backend, cmd, { timeout: 5_000 })[:stdout]
            rescue StandardError
              ''
            end

            def format_peeked_state(target, slice, seconds, ceiling_ms)
              lead = "Did not sleep #{seconds.round} s: background task `#{target[:id]}`"
              return format_live_peek(lead, target[:id], slice, ceiling_ms) unless target[:ended]

              format_ended_peek(lead, target, slice)
            end

            def format_live_peek(lead, task_id, slice, ceiling_ms)
              facts = wait_progress_clauses(
                { taskId: task_id, slice:, stillWriting: false, bytes: nil,
                  ceilingMs: ceiling_ms, waitedMs: 0, observationMs: 0 }
              )
              failures = slice.strip.empty? ? '' : '; the failures already in its log are in outputSoFar'
              { note: "#{lead} is live (#{facts.join('; ')})#{failures} — " \
                      "`wait_for_task #{task_id}` returns its result the moment it ends.",
                slice: }
            end

            def format_ended_peek(lead, target, slice)
              counter = log_progress(slice)
              progress = counter ? ", at #{counter[:done]} of #{counter[:total]} in its log" : ''
              failures = slice.strip.empty? ? '' : '; the failures in its log are in outputSoFar'
              verdict = ended_peek_verdict(target[:exitCode])
              { note: "#{lead} had already ended (#{verdict})#{progress}#{failures} — " \
                      "`wait_for_task #{target[:id]}` returns its result now.",
                slice: }
            end

            def ended_peek_verdict(code)
              code.nil? ? 'no exit code — its process is gone and its output recorded none' : "exit code #{code}"
            end
          end
          extend TaskPeek
        end
      end
    end
  end
end
