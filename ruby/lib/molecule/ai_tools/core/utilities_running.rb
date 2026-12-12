# frozen_string_literal: true

require_relative 'command_plan'
require_relative 'part2_bridge'
require_relative 'utilities_constants'
require_relative 'utilities_redaction'
require_relative 'utilities_text'

module Molecule
  module Core
    module AiTools
      # Log parsing helpers shared by repeating-failure and failure-cause classifiers.
      module FailureLogParser
        ANSI_SGR = /\e\[[0-9;]*[A-Za-z]/
        LIST_RESULT_LINE = /^\s*([✓✘])\s+\d+\s+(?:\[[^\]\n]*\]\s*›\s*)?(.+?)\s+\((\d+(?:\.\d+)?)\s*(ms|s|m)\)\s*$/
        TITLE_LOCATION = /\A(.*?:\d+)(?::\d+)?\z/
        TEST_BUDGET_ERROR = /\A(?:Error: )?Test timeout of (\d+)ms exceeded\b/
        RETRY_ROW_SUFFIX = /\s*\(retry #\d+\)\z/
        RETRY_BODY_SEPARATOR = /^\s*Retry #\d+\b/
        THROWN_ERROR_LINE = /\A(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b/
        CLOSED_TARGET_LINE = /\AError: (?:page|locator)\.[^:]+: Target page, context or browser has been closed/
        WAIT_LINE = /\A-?\s*waiting for (?:locator\(|navigation|element|selector)/

        class << self
          def split_title_path(title_path)
            parts = title_path.to_s.split(' › ')
            loc = TITLE_LOCATION.match(parts[0].to_s.strip)&.[](1)
            return { where: '', title: parts.join(' › ').strip } unless loc

            { where: loc, title: parts.length > 1 ? parts.last.to_s.strip : '' }
          end

          def duration_seconds(value, unit)
            num = value.to_f
            return num / 1000.0 if unit == 'ms'

            unit == 'm' ? num * 60.0 : num
          end

          def failed_tests(log)
            result_rows(log).select { |row| row[:mark] == '✘' }
                            .map { |row| { where: row[:where], title: row[:title], seconds: row[:seconds] } }
          end

          def result_rows(log)
            log.split("\n", -1).filter_map { |line| parse_result_row(line) }
          end

          def result_marks(text)
            text.split("\n", -1).filter_map { |line| LIST_RESULT_LINE.match(line)&.[](1) }
          end

          def failure_block_tests(text)
            UtilitiesTruncation.failure_blocks(text).map { |blk| block_header_test(blk) }
          end

          def block_header_test(block)
            match = UtilitiesTruncation::FAILURE_BLOCK_HEADER.match(block.split("\n", 2).first.to_s)
            parts = split_title_path(match ? match[1] : '')
            { where: parts[:where], title: parts[:title], seconds: nil }
          end

          def test_key(test) = "#{test[:where]}|#{test[:title]}"
          def retryless_test_key(test) = "#{test[:where]}|#{test[:title].sub(RETRY_ROW_SUFFIX, '')}"
          def spec_file(where) = where.to_s.sub(/:\d+\z/, '')
          def short_file(file) = file.to_s.split('/').last(2).join('/')

          def distinct_tests(tests)
            seen = Set.new
            tests.select { |test| seen.add?(test_key(test)) }
          end

          def matching_excluded_titles(heading, excluded)
            haystack = normalize_title(heading)
            return [] if haystack.empty?

            Array(excluded).select do |title|
              needle = normalize_title(title)
              !needle.empty? && haystack.include?(needle)
            end
          end

          private

          def normalize_title(str) = str.to_s.gsub(/\s+/, ' ').strip.downcase

          def parse_result_row(line)
            match = LIST_RESULT_LINE.match(line)
            return nil unless match

            parts = split_title_path(match[2])
            { mark: match[1], where: parts[:where], title: parts[:title],
              seconds: duration_seconds(match[3], match[4]), retry: RETRY_ROW_SUFFIX.match?(parts[:title]) }
          end
        end
      end

      # Extracts normalized error signatures, evidence lines, and budgets from failure blocks.
      module FailureSignatureParser
        CODE_FRAME_LINE = /\A(?:at\s|\d+ \||>\s*\d+ \||\|)/
        ERROR_OR_TIMEOUT = /\A(?:(?:[A-Za-z_$][\w.$]*)?(?:Error|Exception)\b|Test timeout of \d+ms exceeded)/
        UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i

        class << self
          def failure_body(block)
            bodies = block.split(/^\s*Retry #\d+[^\n]*$/).each_with_index.map do |attempt, idx|
              filter_attempt_lines(attempt.split("\n", -1), idx.zero?)
            end
            bodies.find { |body| body.any? { |line| ERROR_OR_TIMEOUT.match?(line) } } ||
              bodies.find { |body| !body.empty? } || []
          end

          def failure_error_line(body)
            timeout = body.find { |line| FailureLogParser::TEST_BUDGET_ERROR.match?(line) }
            thrown = body.find { |line| primary_thrown_line?(line, timeout) }
            thrown || timeout || body.find { |line| !/\ARetry #\d+\b/.match?(line) }
          end

          def failure_detail(body)
            waited = body.find { |line| FailureLogParser::WAIT_LINE.match?(line) }
            return waited.sub(/\A-\s*/, '') if waited

            locator = body.find { |line| line.start_with?('Locator: ') }
            return nil unless locator

            [locator, body.find { |l| /\AExpected\b/.match?(l) }, body.find { |l| /\AReceived\b/.match?(l) }]
              .compact.join(' · ')
          end

          def failure_evidence(body, message)
            if message && /resolved to \d+ elements?/i.match?(message)
              elements = body.grep(/\A\d+\)\s/)
              return elements.first(2) unless elements.empty?
            end
            expected_received_or_locator(body, message)
          end

          def normalized_signature(str)
            str.gsub(/\b\d+(?:\.\d+)?\s*(?:ms|s|m)\b/, '<n>')
               .gsub(/\b(\d{1,3}(?:\.\d{1,3}){3}|localhost|0\.0\.0\.0):\d+/, '\1:<n>')
               .gsub(/\b\d{5,}\b/, '<n>')
               .gsub(UUID_RE, '<id>')
          end

          def failure_budget_ms(block)
            return nil unless block.include?('Test timeout of ')

            match = FailureLogParser::TEST_BUDGET_ERROR.match(failure_error_line(failure_body(block)).to_s)
            match ? match[1].to_i : nil
          end

          def signature_with_budget(message, budget_ms)
            message.sub('Test timeout of <n> exceeded', "Test timeout of #{budget_ms}ms exceeded")
          end

          def failure_message(block)
            body = failure_body(block)
            line = failure_error_line(body)
            return nil unless line

            detail = failure_detail(body)
            sig = detail && !line.include?(detail) ? "#{line} — #{detail}" : line
            normalized_signature(sig)
          end

          private

          def filter_attempt_lines(lines, first_attempt)
            slice = first_attempt ? lines[1..] || [] : lines
            slice.map { |line| line.gsub(FailureLogParser::ANSI_SGR, '').strip }
                 .reject { |line| ignored_body_line?(line) }
          end

          def ignored_body_line?(line)
            line.empty? || FailureLogParser::LIST_RESULT_LINE.match?(line) ||
              /\A\s*-\s+\d+\s+/.match?(line) || CODE_FRAME_LINE.match?(line) || line.start_with?('Error Context:')
          end

          def primary_thrown_line?(line, timeout)
            return false unless FailureLogParser::THROWN_ERROR_LINE.match?(line)
            return true unless timeout

            line != timeout && !FailureLogParser::CLOSED_TARGET_LINE.match?(line)
          end

          def expected_received_or_locator(body, message)
            exp = body.find { |line| /\AExpected\b/.match?(line) }
            rec = body.find { |line| /\AReceived\b/.match?(line) }
            return [exp, rec] if exp && rec

            collect_locator_evidence(body).reject { |line| message&.include?(line) }.first(2)
          end

          def collect_locator_evidence(body)
            [
              body.find { |line| FailureLogParser::WAIT_LINE.match?(line) }&.sub(/\A-\s*/, ''),
              body.find { |line| line.start_with?('Locator: ') },
              (body[1..] || []).find { |line| line.start_with?('Error: ') }
            ].compact
          end
        end
      end

      # Playwright CLI spec-file selection parsing helpers.
      module SpecSelectionParser
        PLAYWRIGHT_VALUE_FLAGS = Set.new(
          %w[-c -g -j -x --config --global-timeout --grep --grep-invert --max-failures --output
             --project --repeat-each --reporter --retries --shard --timeout --trace --ui-host
             --ui-port --workers]
        ).freeze
        SPEC_FILE_ARG = /\.(?:spec|test)\.[cm]?[jt]sx?(?::\d+(?::\d+)?)?\z/
        SPEC_LINE_ARG = /\A(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)(?::\d+)?\z/

        class << self
          def spec_files_selected(command)
            seg = find_playwright_segment(CommandPlan.logical_command_text(command))
            seg ? count_selected_files(Array(Support.lookup(seg, :args))[1..] || []) : nil
          end

          def selected_test_refs(command)
            seg = find_playwright_segment(command)
            return nil unless seg

            refs = []
            each_positional_arg(Array(Support.lookup(seg, :args))[1..] || []) do |token|
              match = SPEC_LINE_ARG.match(token)
              return nil unless match

              refs << { path: match[1], line: match[2].to_i }
            end
            refs.empty? ? nil : refs
          end

          def same_test_ref?(ref, where)
            match = /\A(.*\.(?:spec|test)\.[cm]?[jt]sx?):(\d+)\z/.match(where.to_s)
            return false unless match && match[2].to_i == ref[:line]

            path = match[1]
            path == ref[:path] || path.end_with?("/#{ref[:path]}") || ref[:path].end_with?("/#{path}")
          end

          private

          def find_playwright_segment(command)
            segs = Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, command) { [] }
            segs.find { |seg| /\Aplaywright\s+test\b/.match?(Support.lookup(seg, :text).to_s) }
          end

          def count_selected_files(args)
            files = Set.new
            each_positional_arg(args) do |token|
              return nil unless SPEC_FILE_ARG.match?(token)

              files.add(token.sub(/:\d+(?::\d+)?\z/, ''))
            end
            files.empty? ? nil : files.size
          end

          def each_positional_arg(args)
            skip_next = false
            args.each do |word|
              token = word.to_s.sub(/\A(['"])(.*)\1\z/, '\2')
              skip_next, consumed = consume_option_token(token, skip_next)
              yield token unless consumed
            end
          end

          def consume_option_token(token, skip_next)
            return [false, true] if skip_next
            return [false, false] unless token.start_with?('-')

            [!token.include?('=') && PLAYWRIGHT_VALUE_FLAGS.include?(token), true]
          end
        end
      end

      # Universal and empty-page cause analyzers for running suites.
      module UniversalCauseAnalyzer
        LOCATOR_WAIT = /waiting for locator\(|element\(s\) not found|toBeVisible\(\) failed/
        ELEMENT_FOUND = /
          locator\ resolved\ to\ (?:<|[1-9]\d*\ elements?\b)|
          element\ is\ (?:not\ (?:visible|enabled|stable|attached)\b|outside\ of\ the\ viewport)
        /x
        PAGE_ERROR_LINE = /^\s*(?:\[pageerror\]|pageerror:)\s*(.+)$/
        UNCAUGHT_PAGE_ERROR_LINE = /^\s*Uncaught(?:\s+Error)?:\s*(.+)$/
        CONNECTION_CAUSE = /\bpage\.goto\b[^\n]*\btimeout\b|\bnet::ERR_[A-Z0-9_]+\b|\bECONNREFUSED\b/i

        class << self
          def spec_files_selected(command) = SpecSelectionParser.spec_files_selected(command)

          def universal_cause(log, found, command = nil)
            text = log.gsub(FailureLogParser::ANSI_SGR, '')
            empty = empty_page_cause(text, found, command)
            return empty if empty
            return nil unless found

            check_signature_universal(text, found, command)
          end

          def early_return_cause(found, universal)
            return universal if universal && universal[:pageRendersNothing]
            return nil if found.nil? || found[:message].nil?

            universal
          end

          private

          def check_signature_universal(text, found, command)
            files = found[:tests].map { |t| FailureLogParser.spec_file(t[:where]) }.reject(&:empty?).uniq
            return nil unless universal_span_met?(found, files, command)
            return nil if found[:count] < named_failure_count(text) || passed_after_first_failure?(text)

            { count: found[:count], files: }
          end

          def universal_span_met?(found, files, command)
            unreachable = !found[:message].nil? && CONNECTION_CAUSE.match?(found[:message]) &&
                          found[:count] >= UtilitiesConstants::CONNECTION_CAUSE_TESTS
            return true if unreachable

            selected = command ? spec_files_selected(command) : nil
            cap = UtilitiesConstants::UNIVERSAL_CAUSE_FILES
            files.length >= (selected.nil? ? cap : [cap, selected].min)
          end

          def named_failure_count(text)
            [FailureLogParser.distinct_tests(FailureLogParser.failed_tests(text)).length,
             FailureLogParser.distinct_tests(FailureLogParser.failure_block_tests(text)).length].max
          end

          def passed_after_first_failure?(text)
            marks = FailureLogParser.result_marks(text)
            first = marks.index('✘')
            first.nil? || marks[first..].include?('✓')
          end

          def empty_page_cause(text, found, command)
            return nil if passed_after_first_failure?(text)

            blocks = UtilitiesTruncation.failure_blocks(text)
            empty_page_blocks?(blocks) ? build_empty_page_result(text, found, command) : nil
          end

          def empty_page_blocks?(blocks)
            !blocks.empty? &&
              blocks.all? { |blk| LOCATOR_WAIT.match?(blk) } &&
              blocks.none? { |blk| ELEMENT_FOUND.match?(blk) || !FailureSignatureParser.failure_budget_ms(blk).nil? }
          end

          def build_empty_page_result(text, found, command)
            tests = pick_longer_distinct_tests(text)
            return nil if targeted_rerun?(command, tests) || covered_by_signature?(found, tests)
            return nil if tests.length < UtilitiesConstants::EMPTY_PAGE_CAUSE_TESTS

            files = tests.map { |t| FailureLogParser.spec_file(t[:where]) }.reject(&:empty?).uniq
            files.length < UtilitiesConstants::UNIVERSAL_CAUSE_FILES ? nil : assemble_empty_page(text, tests, files)
          end

          def pick_longer_distinct_tests(text)
            by_list = FailureLogParser.distinct_tests(FailureLogParser.failed_tests(text))
            by_block = FailureLogParser.distinct_tests(FailureLogParser.failure_block_tests(text))
            by_block.length >= by_list.length ? by_block : by_list
          end

          def targeted_rerun?(command, tests)
            selected = command ? SpecSelectionParser.selected_test_refs(command) : nil
            return false if selected.nil? || tests.empty?

            tests.all? { |test| selected.any? { |ref| SpecSelectionParser.same_test_ref?(ref, test[:where]) } }
          end

          def covered_by_signature?(found, tests)
            !found.nil? && !found[:message].nil? && found[:count] >= tests.length
          end

          def assemble_empty_page(text, tests, files)
            err = extract_page_error(text)
            res = { count: tests.length, files:, pageRendersNothing: true, tests: }
            res[:pageError] = err if err
            res
          end

          def extract_page_error(text)
            match = PAGE_ERROR_LINE.match(text) || UNCAUGHT_PAGE_ERROR_LINE.match(text)
            msg = match&.[](1)&.strip
            msg && !msg.empty? ? msg : nil
          end
        end
      end

      # Inline failure-body inspection and final-attempt verification for running suites.
      module InlineFailureBodies
        class << self
          def log_shows_inline_failure_bodies?(log, excluded = [], options = {})
            exclude_budget = Support.fetch_bool_opt(options, :exclude_test_budget, :excludeTestBudget, false)
            bodies = find_bodies(log, excluded, options).select do |blk|
              !exclude_budget || FailureSignatureParser.failure_budget_ms(blk).nil?
            end
            emit_causes(bodies, Support.fetch_opt(options, :on_cause, :onCause))
            !bodies.empty?
          end

          private

          def find_bodies(log, excluded, options)
            text = log.gsub(FailureLogParser::ANSI_SGR, '')
            failed = FailureLogParser.distinct_tests(FailureLogParser.failed_tests(text))
                                     .to_set { |t| FailureLogParser.retryless_test_key(t) }
            return [] if failed.empty?

            select_matching_bodies(text, failed, excluded, options)
          end

          def select_matching_bodies(text, failed, excluded, options)
            blocks = UtilitiesTruncation.failure_blocks(text)
            final_only = Support.fetch_bool_opt(options, :final_only, :finalOnly, false)
            rows = final_only ? FailureLogParser.result_rows(text) : []
            no_retries = Support.fetch_bool_opt(options, :no_retries, :noRetries, false)
            ctx = { failed:, excluded:, final_only:, rows:, blocks:, no_retries: }
            blocks.select { |blk| body_matches?(blk, ctx) }
          end

          def body_matches?(block, ctx)
            match = UtilitiesTruncation::FAILURE_BLOCK_HEADER.match(block.split("\n", 2).first.to_s)
            return false unless match

            parts = FailureLogParser.split_title_path(match[1])
            return false unless title_included?(parts, ctx[:excluded])

            key = FailureLogParser.retryless_test_key(parts)
            ctx[:failed].include?(key) && (!ctx[:final_only] || failure_final?(ctx, key))
          end

          def title_included?(parts, excluded)
            heading = parts[:where].empty? ? parts[:title] : "#{parts[:where]} › #{parts[:title]}"
            FailureLogParser.matching_excluded_titles(heading, excluded).empty?
          end

          def failure_final?(ctx, key)
            return true if ctx[:no_retries] || retried_block_present?(ctx[:blocks], key)

            row_confirms_final?(ctx[:rows], key)
          end

          def row_confirms_final?(rows, key)
            last = rows.reverse_each.find { |row| FailureLogParser.retryless_test_key(row) == key }
            return false unless last
            return last[:mark] == '✘' if last[:retry]

            at = rows.index(last)
            (rows[(at + 1)..] || []).any? { |row| FailureLogParser.retryless_test_key(row) != key }
          end

          def retried_block_present?(blocks, key)
            blocks.any? do |blk|
              FailureLogParser.retryless_test_key(FailureLogParser.block_header_test(blk)) == key &&
                FailureLogParser::RETRY_BODY_SEPARATOR.match?(blk)
            end
          end

          def emit_causes(bodies, on_cause)
            return unless on_cause.respond_to?(:call)

            causes = bodies.filter_map { |blk| FailureSignatureParser.failure_message(blk) }.uniq
            causes.each { |cause| on_cause.call(cause) }
          end
        end
      end

      # Running-log shell commands, repeating-failure detection, and inline failure-body delegation.
      module UtilitiesRunning
        class << self
          def running_output_slice_command(log, own = nil)
            read = read_logs_cmd(log, own)
            "{ #{read} | grep -aE #{UtilitiesRedaction.shell_quote(UtilitiesConstants::RUNNING_FAILURE_LINE_RE)} " \
              "| head -#{UtilitiesConstants::RUNNING_FAILURE_LINES} | cut -c1-300; " \
              "echo; #{read} | tail -c #{UtilitiesConstants::RUNNING_TAIL_BYTES}; }"
          end

          def running_cause_command(log, own = nil, command = nil)
            read = read_logs_cmd(log, own)
            plan = command ? CommandPlan.command_plan(command) : nil
            if plan
              awk = UtilitiesRedaction.shell_quote(
                CommandPlan.command_plan_log_read(plan, UtilitiesConstants::COMMAND_PLAN_LOG_CHARS)
              )
              return "#{read} | awk #{awk}"
            end
            "#{read} | tail -c #{UtilitiesConstants::REPEATING_CAUSE_TAIL_BYTES}"
          end

          def running_log_read_command(log, own = nil)
            read = read_logs_cmd(log, own)
            "{ #{read} | wc -c; #{read} | tail -c #{UtilitiesConstants::RUNNING_LOG_READ_BYTES}; }"
          end

          def parse_running_log_read(stdout)
            match = /\A[\t ]*(\d+)[\t ]*\r?\n/.match(stdout.to_s)
            match ? { text: stdout[match[0].length..], bytes: match[1].to_i } : nil
          end

          def repeating_failure(log)
            text = log.gsub(FailureLogParser::ANSI_SGR, '')
            by_msg, with_body = group_repeating_messages(text)
            largest_message_group(by_msg) || repeating_duration_group(text, with_body)
          end

          def log_shows_inline_failure_bodies?(log, excluded = [], options = {})
            InlineFailureBodies.log_shows_inline_failure_bodies?(log, excluded, options)
          end
          alias log_shows_inline_failure_bodies log_shows_inline_failure_bodies?

          private

          def read_logs_cmd(log, own)
            extra = own ? " #{UtilitiesRedaction.shell_quote(own)}" : ''
            "cat #{log}#{extra} 2>/dev/null"
          end

          def group_repeating_messages(text)
            by_msg = Hash.new { |h, k| h[k] = [] }
            with_body = Set.new
            UtilitiesTruncation.failure_blocks(text).each do |block|
              msg = FailureSignatureParser.failure_message(block)
              next unless msg

              test = FailureLogParser.block_header_test(block)
              with_body.add(FailureLogParser.test_key(test))
              by_msg[msg] << test if FailureSignatureParser.failure_budget_ms(block).nil?
            end
            [by_msg, with_body]
          end

          def largest_message_group(by_msg)
            best_key, best_members = by_msg.transform_values { |m| FailureLogParser.distinct_tests(m) }
                                           .max_by { |_, members| members.length }
            return nil unless best_members && best_members.length >= UtilitiesConstants::REPEATING_FAILURE_MIN

            { count: best_members.length, message: best_key, seconds: nil, tests: best_members }
          end

          def repeating_duration_group(text, with_body)
            tests = bodyless_failed_tests(text, with_body)
            best = best_duration_cluster(tests)
            return nil if best.length < UtilitiesConstants::REPEATING_FAILURE_MIN

            mean = best.sum { |t| t[:seconds] } / best.length.to_f
            { count: best.length, message: nil, seconds: (mean * 10).round / 10.0, tests: best }
          end

          def bodyless_failed_tests(text, with_body)
            FailureLogParser.distinct_tests(FailureLogParser.failed_tests(text))
                            .reject { |t| t[:seconds].nil? || with_body.include?(FailureLogParser.test_key(t)) }
          end

          def best_duration_cluster(tests)
            tests.map do |item|
              band = [0.5, item[:seconds] * 0.05].max
              tests.select { |other| (other[:seconds] - item[:seconds]).abs <= band }
            end.max_by(&:length) || []
          end
        end
      end
    end
  end
end
