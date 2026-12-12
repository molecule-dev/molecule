# frozen_string_literal: true

require_relative 'command_plan'
require_relative 'part2_bridge'
require_relative 'utilities_constants'
require_relative 'utilities_redaction'
require_relative 'utilities_running'
require_relative 'utilities_text'

module Molecule
  module Core
    module AiTools
      # Detects adjacent awaited clicks before state-wait timeouts in Playwright source frames.
      module PrecedingClickDetector
        TIMEOUT_ERROR_RE = /\A(?:TimeoutError:|(?:Error: )?Test timeout of |Error: expect\().*(?:exceeded|failed)/
        FRAME_LINE_RE = /^\s*(>)?\s*(\d+)\s*\|\s?(.*)$/
        ARGS_SRC = '(?:[^()\'"`;\n]|\'(?:\\\\.|[^\'\\\\])*\'|"(?:\\\\.|[^"\\\\])*"|`[^`$]*`)*'
        LITERAL_SRC = '(?:\'(?:\\\\.|[^\'\\\\])*\'|"(?:\\\\.|[^"\\\\])*"|`[^`$]*`)'
        OPTIONS_SRC = '\{[^{};]*\}'
        LOCATOR_SRC = [
          '(?:locator|getByRole|getByText|getByTestId)\\(',
          ARGS_SRC,
          '\\)(?:\\.(?:first|last)\\(\\)|\\.nth\\(\\d+\\))?'
        ].join.freeze
        PAGE_SRC = '([$A-Z_a-z][$\w]*)'
        WAIT_RE = Regexp.new(
          "\\Aawait\\s+#{PAGE_SRC}\\.(?:" \
          "waitForSelector\\(\\s*#{LITERAL_SRC}\\s*(?:,\\s*#{OPTIONS_SRC}\\s*)?\\)|" \
          "#{LOCATOR_SRC}\\.waitFor\\(\\s*(?:#{OPTIONS_SRC}\\s*)?\\));?\\z"
        )
        EXPECT_WAIT_RE = /\Aawait\s+expect\(#{PAGE_SRC}\.#{LOCATOR_SRC}\)\.toBeVisible\(\s*(?:#{OPTIONS_SRC}\s*)?\);?\z/
        CLICK_RE = Regexp.new(
          "\\Aawait\\s+#{PAGE_SRC}\\.(?:" \
          "(?:click|dblclick|tap)\\(#{ARGS_SRC}\\)|" \
          "#{LOCATOR_SRC}\\.(?:click|dblclick|tap)\\(#{ARGS_SRC}\\));?\\z"
        )

        class << self
          def detect(block)
            error = FailureSignatureParser.failure_error_line(FailureSignatureParser.failure_body(block)).to_s
            return nil unless TIMEOUT_ERROR_RE.match?(error)

            frame = parse_frame(block)
            failed = frame.index { |row| row[:failed] }
            return nil if failed.nil? || failed < 1

            wait = match_positive_wait(frame[failed][:code])
            wait ? find_preceding_click(block, frame, failed, wait[1]) : nil
          end

          private

          def parse_frame(block)
            block.split("\n", -1).filter_map do |line|
              match = FRAME_LINE_RE.match(line)
              { failed: !match[1].nil?, line: match[2].to_i, code: match[3].strip } if match
            end
          end

          def match_positive_wait(waiting)
            return nil if waiting.include?('...')

            wait = WAIT_RE.match(waiting) || EXPECT_WAIT_RE.match(waiting)
            return nil unless wait

            states = waiting.scan(/(?:\bstate|['"]state['"])\s*:\s*([^,}]+)/)
            states.all? { |st| /\A['"](?:visible|attached)['"]\z/.match?(st[0].strip) } ? wait : nil
          end

          def find_preceding_click(block, frame, failed, page_var)
            prev = failed - 1
            while prev >= 0
              return nil unless frame[prev][:line] == frame[prev + 1][:line] - 1

              action = frame[prev][:code]
              next prev -= 1 if action.empty? || action.start_with?('//')

              return build_click_result(block, frame[failed], frame[prev], page_var)
            end
            nil
          end

          def build_click_result(block, failed_row, prev_row, page_var)
            click = CLICK_RE.match(prev_row[:code])
            return nil unless click && click[1] == page_var

            res = { call: prev_row[:code].sub(/;\z/, '') }
            loc = /^\s*at\s+(\S+?):(\d+)(?::\d+)?\s*$/.match(block)
            res[:where] = "#{loc[1]}:#{prev_row[:line]}" if loc && loc[2].to_i == failed_row[:line]
            res
          end
        end
      end

      # Clusters unclaimed duration-only failure rows into shared-duration cause groups.
      module DurationCauseClusterer
        class << self
          def append(causes, text, named, filter)
            listed = FailureLogParser.failed_tests(text)
            named.concat(listed)
            claimed, proven = extract_claimed_keys(causes)
            unclaimed = select_unclaimed(listed, claimed, filter)
            cluster(unclaimed).each { |band| push_cause(causes, band, proven) }
          end

          private

          def extract_claimed_keys(causes)
            tests = causes.flat_map { |c| c[:tests] }
            [tests.to_set { |t| FailureLogParser.test_key(t) },
             tests.to_set { |t| FailureLogParser.retryless_test_key(t) }]
          end

          def select_unclaimed(listed, claimed, filter)
            FailureLogParser.distinct_tests(listed).select do |test|
              unclaimed_test?(test, claimed, filter)
            end
          end

          def unclaimed_test?(test, claimed, filter)
            key = FailureLogParser.test_key(test)
            !test[:seconds].nil? && !claimed.include?(key) && !filter[:flaky].include?(key) &&
              FailureLogParser.matching_excluded_titles(test[:title], filter[:excluded]).empty?
          end

          def cluster(unclaimed)
            unclaimed.each_with_object([]) do |test, groups|
              open = matching_band(groups, test[:seconds])
              open ? open[:tests] << test : groups << { seconds: test[:seconds], tests: [test] }
            end
          end

          def matching_band(groups, secs)
            band = [0.5, secs * 0.05].max
            groups.find { |g| (g[:seconds] - secs).abs <= [band, g[:seconds] * 0.05].max }
          end

          def push_cause(causes, band, proven)
            tests = band[:tests].reject { |t| proven.include?(FailureLogParser.retryless_test_key(t)) }
            return if tests.empty?

            causes << { message: nil, seconds: band[:seconds], tests:, evidence: [], kind: 'assertion' }
          end
        end
      end

      # Groups failure blocks and duration-only `✘` rows by cause, dropping flaky and excluded tests.
      module FailureCauseGrouper
        FLAKY_TALLY_LINE = /\A\s*[1-9]\d*\s+flaky\b/

        class << self
          def group(log, excluded = [], page_errors = [])
            text = log.gsub(FailureLogParser::ANSI_SGR, '')
            flaky_tests = flaky_tests_declared(text)
            flaky_keys = flaky_tests.to_set { |t| FailureLogParser.test_key(t) }
            by_msg, named = group_failure_blocks(text, flaky_keys, excluded)
            causes = build_message_causes(by_msg, build_page_showed_map(page_errors))
            DurationCauseClusterer.append(causes, text, named, { flaky: flaky_keys, excluded: })
            { causes: causes.sort_by { |c| -c[:tests].length },
              ignored: filter_ignored(named, excluded), flaky: flaky_tests }
          end

          private

          def flaky_tests_declared(text)
            tests = []
            under = false
            text.split("\n", -1).each do |line|
              next under = true if FLAKY_TALLY_LINE.match?(line)
              next unless under

              under = collect_flaky_heading?(tests, line)
            end
            FailureLogParser.distinct_tests(tests)
          end

          def collect_flaky_heading?(tests, line)
            heading = /\A\s+\[[^\]\n]+\]\s*›\s*(.+)\z/.match(line)&.[](1)
            return false unless heading

            parts = FailureLogParser.split_title_path(heading.sub(/[\s─]+\z/, ''))
            tests << { where: parts[:where], title: parts[:title], seconds: nil }
            true
          end

          def group_failure_blocks(text, flaky_keys, excluded)
            by_msg = {}
            named = []
            UtilitiesTruncation.failure_blocks(text).each do |block|
              record_block_group(block, by_msg, named, flaky_keys, excluded)
            end
            [by_msg, named]
          end

          def record_block_group(block, by_msg, named, flaky_keys, excluded)
            message = FailureSignatureParser.failure_message(block)
            return unless message

            test = FailureLogParser.block_header_test(block)
            return if flaky_keys.include?(FailureLogParser.test_key(test))

            named << test
            return unless FailureLogParser.matching_excluded_titles(test[:title], excluded).empty?

            group = by_msg[message]
            group ? group[:tests] << test : by_msg[message] = new_message_group(block, message, test)
          end

          def new_message_group(block, message, test)
            kind = Part2Bridge.call_part2(:Analysis, :FailureKind, :classify_run_failure, block) { nil }&.dig(:kind)
            body = FailureSignatureParser.failure_body(block)
            { tests: [test], evidence: FailureSignatureParser.failure_evidence(body, message),
              budget_ms: FailureSignatureParser.failure_budget_ms(block), kind: kind || 'assertion',
              preceding_click: PrecedingClickDetector.detect(block) }
          end

          def build_page_showed_map(page_errors)
            Array(page_errors).each_with_object({}) do |entry, map|
              items = Array(Support.lookup(entry, :items))
              map[Support.lookup(entry, :where)] = items unless items.empty?
            end
          end

          def build_message_causes(by_msg, showed_by)
            by_msg.filter_map do |message, grp|
              tests = FailureLogParser.distinct_tests(grp[:tests])
              next if tests.empty?

              build_cause_hash(message, tests, grp, showed_by)
            end
          end

          def build_cause_hash(message, tests, grp, showed_by)
            showed = tests.filter_map { |t| showed_by[t[:where]] }.first
            cause = { message:, seconds: nil, tests:, evidence: grp[:evidence], kind: grp[:kind] }
            cause[:budgetMs] = grp[:budget_ms] unless grp[:budget_ms].nil?
            cause[:pageShowed] = showed.dup if showed
            cause[:precedingClick] = grp[:preceding_click] if grp[:preceding_click]
            cause
          end

          def filter_ignored(named, excluded)
            FailureLogParser.distinct_tests(named).reject do |t|
              FailureLogParser.matching_excluded_titles(t[:title], excluded).empty?
            end
          end
        end
      end

      # Missing-landmark / shared-header detector over Playwright error-context snapshots.
      module MissingHeaderDetector
        NAVIGATION_SELECTOR = /
          (?:^|[\s>+~,(])nav(?=$|[\s.#:\[>+~,)])|
          \.navbar(?:-[a-z-]+)?(?![\w-])|
          \[role\s*=\s*['"]?navigation['"]?\]
        /ix
        HEADER_SELECTOR = /
          (?:^|[\s>+~,(])header(?=$|[\s.#:\[>+~,)])|
          \[role\s*=\s*['"]?banner['"]?\]
        /ix
        QUOTED_LOCATORS = [/locator\(\s*'([^']*)'/, /locator\(\s*"([^"]*)"/].freeze
        QUOTED_ROLE = /getByRole\(\s*(['"])(navigation|banner)\1/i
        HREF_FILTER = /\[(?:href|to)\s*=\s*(['"])([^'"]+)\1\]/
        LANDMARK_WORD = { 'navigation' => 'navigation', 'banner' => 'header' }.freeze

        class << self
          def required_landmark(selector)
            return 'navigation' if NAVIGATION_SELECTOR.match?(selector.to_s)
            return 'banner' if HEADER_SELECTOR.match?(selector.to_s)

            nil
          end

          def missing_header_note(log, page_errors = [])
            return nil if Array(page_errors).empty?

            failures = missing_landmark_failures(log.gsub(FailureLogParser::ANSI_SGR, ''))
            %w[navigation banner].each do |landmark|
              note = note_for_landmark(failures, landmark, page_errors)
              return note if note
            end
            nil
          end

          private

          def missing_landmark_failures(text)
            UtilitiesTruncation.failure_blocks(text).filter_map { |blk| landmark_failure_from_block(blk) }
          end

          def landmark_failure_from_block(block)
            where = FailureLogParser.block_header_test(block)[:where]
            needing = extract_selectors(block).reject { |sel| required_landmark(sel).nil? }
            return nil if needing.empty?

            landmark = needing.any? { |sel| required_landmark(sel) == 'navigation' } ? 'navigation' : 'banner'
            route = needing.filter_map { |sel| route_named_by_selector(sel) }.first
            { where:, landmark:, selectors: needing, route: }
          end

          def extract_selectors(block)
            words = FailureSignatureParser.failure_body(block).join("\n")
            sels = QUOTED_LOCATORS.flat_map { |pat| words.scan(pat).map(&:first) }
            words.scan(QUOTED_ROLE) { |m| sels << "[role=\"#{m[1]}\"]" }
            sels.uniq
          end

          def route_named_by_selector(selector)
            selector.scan(HREF_FILTER).each do |match|
              val = match[1].to_s
              next unless val.start_with?('/') && !val.start_with?('//')

              path = val.split(/[?#]/, 2).first.to_s
              return path.empty? ? '/' : path
            end
            nil
          end

          def note_for_landmark(failures, landmark, page_errors)
            route, group = single_route_landmark_group(failures, landmark)
            return nil unless route && snapshots_missing_landmark?(group, landmark, page_errors)

            format_missing_header(route, landmark, group)
          end

          def single_route_landmark_group(failures, landmark)
            needing = failures.select { |f| f[:landmark] == landmark }
            routes = needing.filter_map { |f| f[:route] }.uniq
            return [nil, []] unless routes.length == 1

            group = matching_route_failures(needing, routes[0])
            group.length >= 2 ? [routes[0], group] : [nil, []]
          end

          def matching_route_failures(needing, route)
            needing.select { |f| f[:route].nil? || f[:route] == route }
          end

          def snapshots_missing_landmark?(group, landmark, page_errors)
            group.all? do |failure|
              snap = page_snapshot_for(failure[:where], page_errors)
              landmarks = snap && Support.lookup(snap, :landmarks)
              !landmarks.nil? && Support.lookup(snap, :populated) == true && !Array(landmarks).include?(landmark)
            end
          end

          def page_snapshot_for(where, page_errors)
            exact = page_errors.find { |e| Support.lookup(e, :where) == where }
            return exact if exact

            page_errors.find do |entry|
              ew = Support.lookup(entry, :where).to_s
              (!where.empty? && ew.end_with?("/#{where}")) || (!ew.empty? && where.end_with?("/#{ew}"))
            end
          end

          def format_missing_header(route, landmark, group)
            named = group.flat_map { |f| f[:selectors] }.uniq.map { |sel| "`#{sel}`" }
            list = named.length <= 1 ? named[0].to_s : "#{named[0...-1].join(', ')} and #{named.last}"
            "The `#{route}` snapshots contain populated main content but no #{LANDMARK_WORD[landmark]} landmark. " \
              "These #{list} failures share the missing header; check whether the route actually renders its " \
              'shared header before changing authentication or the header component’s internals.'
          end
        end
      end

      # Formats individual cause summary lines with evidence, page errors, and preceding-click hints.
      module CauseLineFormatter
        FAILURE_EVIDENCE_CHARS = 200
        FORM_VALIDATION_RE = /\b(?:blank|required|invalid|must be)\b/i

        class << self
          def format(cause, index)
            prefix = cause[:kind] == 'connection' ? 'CONNECTION error, not the app’s — ' : ''
            "  #{index + 1}. #{prefix}#{signature_text(cause)} — #{count_and_tests(cause)}" \
              "#{evidence_tail(cause)}#{showed_tail(cause)}#{click_tail(cause)}"
          end

          private

          def count_and_tests(cause)
            all = cause[:tests]
            shown = all.first(UtilitiesConstants::FAILURE_CAUSE_TESTS_LISTED).map { |t| test_label(t) }
            more = all.length > shown.length ? ", … and #{all.length - shown.length} more" : ''
            files = unique_spec_count(all)
            "#{all.length} test#{'s' unless all.length == 1} in #{files} file#{'s' unless files == 1}: " \
              "#{shown.join(', ')}#{more}"
          end

          def test_label(test)
            test[:where].empty? ? test[:title] : test[:where]
          end

          def unique_spec_count(tests)
            tests.map { |t| FailureLogParser.spec_file(t[:where]) }.reject(&:empty?).uniq.length
          end

          def signature_text(cause)
            return "each after ~#{cause[:seconds]}s (a shared duration, not a proven cause)" if cause[:message].nil?

            msg = if cause[:budgetMs].nil?
                    cause[:message]
                  else
                    FailureSignatureParser.signature_with_budget(cause[:message], cause[:budgetMs])
                  end
            "`#{msg}`"
          end

          def evidence_tail(cause)
            body = cause[:evidence].reject { |line| cause[:message]&.include?(line) }
            return '' if body.empty?

            short = body.map { |line| clip_evidence(line) }
            "\n     #{short.join(' · ')}"
          end

          def showed_tail(cause)
            items = Array(cause[:pageShowed])
            return '' if items.empty?

            form = items.any? { |t| FORM_VALIDATION_RE.match?(t) }
            hint = form ? ' (the action ran before the form’s values had loaded)' : ''
            "\n     the page showed: #{items.map { |t| "`#{t}`" }.join(', ')}#{hint}"
          end

          def click_tail(cause)
            click = cause[:precedingClick]
            return '' unless click

            where = click[:where] ? " (#{click[:where]})" : ''
            "\n     The preceding awaited click returned: `#{clip_evidence(click[:call])}`#{where}. " \
              'If this is an optimistic toggle, its label/class can change while the first request is still pending. ' \
              'Check guards that ignore the next click: disable the control while pending or queue the next intent. ' \
              'Re-test both directions with a delayed first response before redeploying.'
          end

          def clip_evidence(text)
            text.length > FAILURE_EVIDENCE_CHARS ? "#{text[0, FAILURE_EVIDENCE_CHARS - 1]}…" : text
          end
        end
      end

      # Formats per-cause recaps, omitted-cause greps, and narrowed re-run commands.
      module FailureNoteFormatting
        FAILURE_CAUSES_OMITTED_CHARS = 800
        INVALID_NAV_ERROR = /Cannot navigate to invalid URL/i
        NETWORK_ERROR_TEXT = /\bnet::ERR_[A-Z0-9_]+\b/

        class << self
          def rerun_of_running_suite(run, locations, excluded = [])
            return nil if Array(locations).empty?

            cmd = Support.lookup(run, :command).to_s
            cwd = Support.lookup(run, :cwd)
            scoped = build_scoped_rerun(run, cmd, cwd, locations, excluded)
            return nil if scoped == cmd
            return scoped if cwd.nil? || cwd.to_s.empty? || command_has_cd?(cmd)

            "cd #{UtilitiesRedaction.shell_quote(cwd)} && #{scoped}"
          end

          def bounded_failure_recap(recap, tail = '')
            available = UtilitiesConstants::TOOL_RESULT_CHARS - tail.length
            return "#{recap}#{tail}" if recap.length <= available

            marker = "\n… (recap shortened; read the full log for the remaining detail) …\n"
            head = ((available - marker.length) * 0.6).floor
            tail_len = available - marker.length - head
            "#{recap[0, head]}#{marker}#{recap[-tail_len, tail_len]}#{tail}"
          end

          def failure_rerun_sentence(command, prefix)
            return '' if command.nil?
            return "#{prefix}`#{command}`" if command.length <= UtilitiesConstants::FAILURE_CAUSES_CHARS

            ' The narrowed re-run command was omitted to keep the recap within one tool result; ' \
              'use the original invocation restricted to the failing locations.'
          end

          def failure_titles_recap(titles)
            kept = []
            titles.each do |title|
              break if [*kept, title].join(', ').length > 700

              kept << title
            end
            omitted = titles.length - kept.length
            return kept.join(', ') if omitted.zero?

            sep = kept.empty? ? '' : ', '
            more = kept.empty? ? '' : 'more '
            "#{kept.join(', ')}#{sep}… (#{omitted} #{more}#{omitted == 1 ? 'name' : 'names'} omitted)"
          end

          def failure_cause_line(cause, index) = CauseLineFormatter.format(cause, index)

          def omitted_causes_recap(omitted, run, excluded)
            return '' if omitted.empty?

            all = omitted.filter_map { |c| first_test_ref(c) }
            fit_omitted_sentence(omitted.length, all, run, excluded)
          end

          private

          def build_scoped_rerun(run, cmd, cwd, locations, excluded)
            target = Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :suite_command_target, cmd) do
              Part2Fallbacks.suite_command_target(cmd)
            end
            Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :scoped_rerun_command,
                                   cmd, locations, excluded, Support.lookup(run, :config), cwd,
                                   Array(Support.lookup(run, :env)), { suiteSettings: target != 'local' }) { cmd }
          end

          def command_has_cd?(cmd)
            stripped = Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :without_heredocs, cmd) do
              Part2Fallbacks.without_heredocs(cmd)
            end
            segs = Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, stripped) { [] }
            segs.any? { |seg| Support.lookup(seg, :program) == 'cd' }
          end

          def first_test_ref(cause)
            first = cause[:tests].first
            return nil unless first

            first[:where].empty? ? first[:title] : first[:where]
          end

          def fit_omitted_sentence(count, all, run, excluded)
            keep = all.length
            loop do
              sentence = build_omitted_sentence(count, all.first(keep), all.length - keep, run, excluded)
              return sentence if sentence.length <= FAILURE_CAUSES_OMITTED_CHARS || keep <= 1

              keep = [1, keep / 2].max
            end
          end

          def build_omitted_sentence(count, named, dropped, run, excluded)
            listed = format_omitted_list(named, dropped)
            "\n  … and #{count} more cause#{'s' unless count == 1}#{listed} — " \
              "their bodies are past the part of this result the cut keeps.#{omitted_print_hint(named, run, excluded)}"
          end

          def format_omitted_list(named, dropped)
            return '' if named.empty?

            extra = dropped.positive? ? " (+#{dropped} more, also in the log)" : ''
            ": #{named.join(', ')}#{extra}"
          end

          def omitted_print_hint(named, run, excluded)
            log_path = Support.lookup(run, :log)
            if log_path && !named.empty?
              flags = named.map { |loc| "-e #{UtilitiesRedaction.shell_quote(loc)}" }.join(' ')
              return " Print them: `grep -n -A 40 #{flags} #{UtilitiesRedaction.shell_quote(log_path)}`."
            end
            rerun = run ? rerun_of_running_suite(run, named, excluded) : nil
            return " Print them by re-running just these: `#{rerun}`." if rerun
            return '' if named.empty?

            " Print one with `grep -n -A 40 -e #{UtilitiesRedaction.shell_quote(named[0])} <the run's log>`."
          end
        end
      end

      # Formats navigation-configuration failure notes when Playwright reports invalid navigation URLs.
      module InvalidNavCauseNote
        class << self
          def build(causes, run, excluded)
            total = causes.sum { |c| c[:tests].length }
            locations = SpecialCauseNotes.failure_locations(causes, [])
            config = Support.lookup(run, :config)
            named_cfg = command_names_config?(run)
            cmd = nav_rerun_command(run, config, named_cfg, locations, excluded)
            FailureNoteFormatting.bounded_failure_recap(
              nav_body_text(total, named_cfg, config, cmd, locations),
              FailureNoteFormatting.failure_rerun_sentence(cmd, 'Send exactly this: ')
            )
          end

          private

          def command_names_config?(run)
            return false unless run

            logical = CommandPlan.logical_command_text(Support.lookup(run, :command).to_s)
            segs = Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, logical) { [] }
            segs.any? { |seg| playwright_segment_with_config?(seg) }
          end

          def playwright_segment_with_config?(seg)
            %r{\A(?:playwright|@playwright/test)(?:@.+)?\z}.match?(Support.lookup(seg, :program).to_s) &&
              Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :names_suite_config,
                                     Support.lookup(seg, :text).to_s) { false }
          end

          def nav_rerun_command(run, config, named_cfg, locations, excluded)
            return nil unless run && config && !named_cfg

            FailureNoteFormatting.rerun_of_running_suite(run, locations, excluded) ||
              Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :with_suite_config,
                                     Support.lookup(run, :command).to_s, config) { nil }
          end

          def nav_body_text(total, named_cfg, config, cmd, locations)
            lead = if total == 1
                     'This failure is a navigation configuration failure: '
                   else
                     "Every one of these #{total} failures is the same navigation configuration failure: "
                   end
            "#{lead}Playwright reported `Cannot navigate to invalid URL` before loading the requested page. " \
              "Check the test's navigation URL, the runner's effective `use.baseURL` and its target environment. " \
              "#{nav_config_sentence(named_cfg, config)}#{nav_locations_clause(cmd, locations)}"
          end

          def nav_locations_clause(cmd, locations)
            return '' unless cmd && cmd.length > UtilitiesConstants::FAILURE_CAUSES_CHARS && !locations.empty?

            "Failing tests: #{locations.join(', ')}. "
          end

          def nav_config_sentence(named_cfg, config)
            if named_cfg
              return 'The command already names a Playwright config; ' \
                     'the error does not establish that it was omitted or that its base URL was unset. '
            end
            return "A previously recorded config is `#{config}`; a diagnostic rerun with it is below. " if config

            'The failure output does not establish whether a config was loaded; ' \
              'Playwright may discover one without a `--config` flag. '
          end
        end
      end

      # Special-case notes for invalid URL navigation, document network errors, and connection-only failures.
      module SpecialCauseNotes
        class << self
          def detect(log, causes, ctx)
            return InvalidNavCauseNote.build(causes, ctx[:run], ctx[:excluded]) if all_invalid_nav?(causes)

            net_note = detect_network_note(log, causes, ctx)
            return net_note if net_note

            connections = causes.select { |c| c[:kind] == 'connection' }
            connection_only_note(ctx[:total], connections) if !causes.empty? && connections.length == causes.length
          end

          def failure_locations(causes, regressed_specs)
            (causes.flat_map { |c| c[:tests].map { |t| t[:where] } }.reject(&:empty?) + Array(regressed_specs)).uniq
          end

          private

          def detect_network_note(log, causes, ctx)
            net = FailureNoteFormatting::NETWORK_ERROR_TEXT.match(log)&.[](0)
            return nil unless net && all_nav_timeouts?(causes)

            locations = failure_locations(causes, ctx[:regressed_specs])
            rerun = ctx[:run] ? FailureNoteFormatting.rerun_of_running_suite(ctx[:run], locations, ctx[:excluded]) : nil
            network_error_note(net, ctx[:total], locations, rerun)
          end

          def all_invalid_nav?(causes)
            causes.all? { |c| !c[:message].nil? && FailureNoteFormatting::INVALID_NAV_ERROR.match?(c[:message]) }
          end

          def all_nav_timeouts?(causes)
            !causes.empty? && causes.all? do |c|
              !c[:message].nil? && (/\bpage\.goto\b/.match?(c[:message]) || c[:message].include?('navigating to')) &&
                /timeout|timed out/i.match?(c[:message])
            end
          end

          def network_error_note(net, total, locations, rerun)
            failing = locations.empty? ? '' : ". Failing tests: #{locations.join(', ')}."
            body = "#{total} failure#{'s' unless total == 1} in this run, and every one is a `page.goto` " \
                   "that never loaded while the browser reported `#{net}` — the document request " \
                   'itself failed, so none of these is the app’s code or a selector. ' \
                   "Fix the server first#{network_error_detail(net)}#{failing}"
            FailureNoteFormatting.bounded_failure_recap(
              body, FailureNoteFormatting.failure_rerun_sentence(rerun, '. Then send exactly this: ')
            )
          end

          def network_error_detail(net)
            unless net == 'net::ERR_CONTENT_DECODING_FAILED'
              return ' (what the run hit, and why it refused the connection)'
            end

            ': a body whose gzip `content-encoding` no longer matches its bytes does this, and a ' \
              '`vite preview` over a build must be started with ' \
              '`MOL_E2E_PREVIEW_PLUGIN=0 npx vite preview --host 127.0.0.1 --port 4173 --strictPort`'
          end

          def connection_only_note(total, connections)
            at = failure_locations(connections, [])
            where = at.empty? ? '' : ": #{at.join(', ')}"
            files = at.length == 1 ? 'file once more as it is' : 'files once more as they are'
            FailureNoteFormatting.bounded_failure_recap(
              "#{total} failure#{'s' unless total == 1} in this run, and every one is a CONNECTION error — " \
              "the requests never reached the app, so nothing here is an app-code cause#{where}. " \
              "Send the same #{files}; if the failure repeats, read the app's own log (`read_logs`) — " \
              'a connection error is never a handler shape, a header or CORS.'
            )
          end
        end
      end

      # Builds recap header and tail sections for grouped failure recaps.
      module FailureRecapSections
        CONN_TAIL = ' the app’s code can produce, and re-send the connection error once as it is'

        class << self
          def header(log, causes, conns, ctx)
            missing = MissingHeaderDetector.missing_header_note(log, ctx[:page_errors])
            clipped = /\A…\((\d+) earlier (characters|bytes) omitted\)/.match(log)
            body = header_body(causes, conns, clipped, ctx[:total], ctx[:timed_out])
            missing.nil? ? body : "#{missing}\n#{body}"
          end

          def tail(grouped, causes, conns, ctx)
            locations = SpecialCauseNotes.failure_locations(causes, ctx[:regressed_specs])
            rerun = ctx[:run] ? FailureNoteFormatting.rerun_of_running_suite(ctx[:run], locations, ctx[:excluded]) : nil
            prompt = rerun_prompt_text(causes, ctx[:timed_out], ctx[:regressed_specs])
            FailureNoteFormatting.failure_rerun_sentence(rerun, prompt) +
              flaky_and_ignored_tail(grouped) + connection_mixed_tail(conns)
          end

          private

          def header_body(causes, conns, clipped, total, timed_out)
            return timeout_header(causes, clipped, timed_out) unless timed_out.empty?

            conn_tail = conns.empty? ? nil : CONN_TAIL
            return clipped_header(total, clipped, conn_tail) if clipped
            return "1 failure in this run — fix this cause before the next deploy:\n" if total == 1

            "#{total} failures in this run, grouped by cause — fix every cause below" \
              "#{conn_tail || ' before the next deploy'}:\n"
          end

          def timeout_header(causes, clipped, timed_out)
            lead = clipped ? 'These are the failures in the retained tail of the run. ' : ''
            extra = timed_out.length < causes.length ? " Use the other failures below to guide repairs.\n" : "\n"
            "#{lead}Playwright exhausted the whole-test time limit. The final operation shows where it stopped. " \
              'Re-run the timed-out tests on the same target with the original settings after this walk finishes. ' \
              "If a timeout repeats, inspect the native step timings before editing for it.#{extra}"
          end

          def clipped_header(total, clipped, conn_tail)
            "#{total} failure#{'s' unless total == 1} in the LAST part of this run’s log — its " \
              "first #{clipped[1]} #{clipped[2]} were clipped, so a cause that failed earlier is " \
              "missing here. Fix every cause below#{conn_tail}, and read the whole run log before concluding:\n"
          end

          def rerun_prompt_text(causes, timed_out, regressed_specs)
            return ' Re-run just these once they are fixed: ' if timed_out.empty?
            if timed_out.length == causes.length && Array(regressed_specs).empty?
              return ' Run the timed-out checks once more with '
            end

            ' After diagnosing the timeouts and repairing any other failures, verify with '
          end

          def flaky_and_ignored_tail(grouped)
            "#{format_flaky_tail(grouped[:flaky])}#{format_ignored_tail(grouped[:ignored])}"
          end

          def format_flaky_tail(items)
            names = items.map { |t| t[:where].empty? ? t[:title] : t[:where] }.reject(&:empty?).uniq
            return '' if names.empty?

            ' Flaky (failed once, passed on the config retry — the runner counts these as flaky, not ' \
              "as failures): #{FailureNoteFormatting.failure_titles_recap(names)}."
          end

          def format_ignored_tail(items)
            names = items.map { |t| t[:title].empty? ? t[:where] : t[:title] }.reject(&:empty?).uniq
            return '' if names.empty?

            " Ignored (excluded by the request): #{FailureNoteFormatting.failure_titles_recap(names)}."
          end

          def connection_mixed_tail(conns)
            return '' if conns.empty?

            ' The connection error is not app code: send that file once more as it is, and if it repeats, ' \
              "read the app's own log (`read_logs`) — it never reached the app."
          end
        end
      end

      # Composes full grouped failure-cause recaps within tool-result character budgets.
      module FailureCausesComposer
        class << self
          def compose(log, opts = {})
            excluded = opts[:excluded] || []
            page_errors = opts[:page_errors] || []
            grouped = FailureCauseGrouper.group(log, excluded, page_errors)
            ctx = build_context(grouped[:causes], opts)
            return nil if skip_recap?(ctx, log, opts[:displayed_log])

            SpecialCauseNotes.detect(log, grouped[:causes], ctx) || full_cause_recap(log, grouped, ctx)
          end

          private

          def build_context(causes, opts)
            { total: causes.sum { |c| c[:tests].length },
              timed_out: causes.reject { |c| c[:budgetMs].nil? },
              run: opts[:run], excluded: opts[:excluded] || [],
              page_errors: opts[:page_errors] || [], regressed_specs: opts[:regressed_specs] || [] }
          end

          def skip_recap?(ctx, log, displayed_log)
            ctx[:total].zero? ||
              (ctx[:timed_out].empty? && ctx[:total] == 1 &&
               log.length <= UtilitiesConstants::TOOL_RESULT_CHARS && displayed_log == log)
          end

          def full_cause_recap(log, grouped, ctx)
            causes = grouped[:causes]
            conns = causes.select { |c| c[:kind] == 'connection' }
            header = FailureRecapSections.header(log, causes, conns, ctx)
            tail = FailureRecapSections.tail(grouped, causes, conns, ctx)
            lines = pack_cause_lines(causes, header, tail)
            rest = causes[lines.length..] || []
            omitted = FailureNoteFormatting.omitted_causes_recap(rest, ctx[:run], ctx[:excluded])
            FailureNoteFormatting.bounded_failure_recap("#{header}#{lines.join("\n")}#{omitted}", tail)
          end

          def pack_cause_lines(causes, header, tail)
            room = cause_line_room(header, tail)
            lines = []
            used = 0
            causes.first(UtilitiesConstants::FAILURE_CAUSES_LISTED).each do |cause|
              line = FailureNoteFormatting.failure_cause_line(cause, lines.length)
              break if !lines.empty? && used + line.length + 1 > room

              lines << line
              used += line.length + 1
            end
            lines
          end

          def cause_line_room(header, tail)
            budget = UtilitiesConstants::TOOL_RESULT_CHARS - header.length - tail.length -
                     FailureNoteFormatting::FAILURE_CAUSES_OMITTED_CHARS
            [UtilitiesConstants::FAILURE_CAUSES_CHARS, budget].min
          end
        end
      end

      # Composes mid-run repeating-failure notes and top-level failure-cause public helpers.
      module UtilitiesCauses
        class << self
          def failures_by_cause(log, excluded = [])
            FailureCauseGrouper.group(log, excluded)[:causes]
          end

          def required_landmark(selector)
            MissingHeaderDetector.required_landmark(selector)
          end

          def missing_header_note(log, page_errors = [])
            MissingHeaderDetector.missing_header_note(log, page_errors)
          end

          def failure_causes_note(log, excluded = [], run = nil, page_errors = [], *rest)
            regressed_specs = rest[0] || []
            displayed_log = rest.length > 1 ? rest[1] : log
            FailureCausesComposer.compose(
              log,
              { excluded:, run:, page_errors:, regressed_specs:, displayed_log: }
            )
          end

          def rerun_of_running_suite(run, locations, excluded = [])
            FailureNoteFormatting.rerun_of_running_suite(run, locations, excluded)
          end

          def repeating_failure_note(found, opts)
            RepeatingNoteBuilder.new(found, opts).build
          end
        end
      end

      # Builds the mid-run repeating-failure note for `wait_for_task`.
      class RepeatingNoteBuilder
        def initialize(found, opts)
          @found = found
          @opts = opts
          @rows, @more = format_test_rows(found[:tests], found[:count])
          @first_at = found[:tests].first&.dig(:where).to_s
          @where = "task #{Support.fetch_opt(opts, :task_id, :taskId)}, log #{Support.lookup(opts, :log)}"
        end

        def build
          stop = UniversalCauseAnalyzer.early_return_cause(@found, Support.lookup(@opts, :universal))
          stop ? build_stop_note(stop) : build_keep_going_note
        end

        private

        def format_test_rows(tests, count)
          listed = tests.first(UtilitiesConstants::REPEATING_FAILURE_LISTED)
          rows = listed.map { |t| format_row(t) }.join("\n")
          [rows, count > listed.length ? "\n  … and #{count - listed.length} more" : '']
        end

        def format_row(test)
          label = [test[:where], test[:title]].reject(&:empty?).join(' › ')
          dur = test[:seconds].nil? ? '' : " (#{test[:seconds]}s)"
          "  ✘ #{label}#{dur}"
        end

        def reproduce_sentence
          return '' if @first_at.empty?

          " Read `#{@first_at}` and the code it drives now, and fix it: nothing may run against this " \
            'app while the run walks — a second run against the same app and database is refused — so ' \
            'run it alone once the run has ended.'
        end

        def build_stop_note(stop)
          span = format_file_span(stop[:files])
          return build_empty_page_stop(stop, span) if stop[:pageRendersNothing]

          stop_cmd = Support.lookup(@opts, :stop)
          "Every test this run has walked so far has failed the same way — all #{@found[:count]} of " \
            "them, #{signature_clause}#{span}, with nothing passing since the first:\n#{@rows}#{@more}\n" \
            'Every remaining test will fail the same way too, so walking the rest of this run only ' \
            "repeats this one cause. Stop it and fix that cause first: `exec_command: #{stop_cmd}`, " \
            "then run the whole suite again. It is still going (#{@where}).#{reproduce_sentence}"
        end

        def format_file_span(raw_files)
          files = Array(raw_files).map { |f| FailureLogParser.short_file(f) }
          return '' if files.empty?

          more = files.length > 4 ? ", … and #{files.length - 4} more" : ''
          " — across #{files.length} file#{'s' unless files.length == 1} (#{files.first(4).join(', ')}#{more})"
        end

        def build_empty_page_stop(stop, span)
          page_rows, more = format_test_rows(stop[:tests] || @found[:tests], stop[:count])
          page_err = stop[:pageError] ? " The page itself threw: `#{stop[:pageError]}`." : ''
          "Every test this run has walked so far has failed at its first locator — all #{stop[:count]} of " \
            "them#{span}, with nothing passing since the first:\n#{page_rows}#{more}\n" \
            'Each is waiting for an element the page never painted, so one cause explains all of ' \
            "them: the app is rendering NOTHING — its bundle throws while it loads, or it never mounts.#{page_err} " \
            'Every remaining test will fail the same way too, so walking the rest of this run only repeats this ' \
            "one cause. Stop it and fix that cause first: `exec_command: #{Support.lookup(@opts, :stop)}`, " \
            "then run the whole suite again. It is still going (#{@where}).#{reproduce_sentence}"
        end

        def signature_clause
          return "every one with `#{@found[:message]}`" unless @found[:message].nil?

          "each after ~#{@found[:seconds]}s — the same duration to within half a second"
        end

        def build_keep_going_note
          keep_going = 'Let the rest of the run finish — it is the only thing that will name the causes that ' \
                       'are NOT this one, and a run stopped at its first repeating cause costs a second whole ' \
                       "run to find them. It is still going (#{@where})."
          then_run = compute_then_run
          @found[:message].nil? ? build_duration_lead(keep_going, then_run) : build_proven_lead(keep_going, then_run)
        end

        def build_proven_lead(keep_going, then_run)
          action = lead_action('fix', 'it', 'Start fixing it now, while the run keeps walking.')
          "#{@found[:count]} different tests in this run have already failed the same way — #{signature_clause} — " \
            "so one cause is repeating:\n#{@rows}#{@more}\n#{action}#{reproduce_sentence} #{keep_going}#{then_run}"
        end

        def build_duration_lead(keep_going, then_run)
          action = lead_action('fixes', 'them', 'Start on them now, while the run keeps walking.')
          "#{@found[:count]} different tests in this run each failed after ~#{@found[:seconds]}s — the same " \
            'duration to within half a second. A shared duration is a lead, not a cause: a suite whose ' \
            'config sets a timeout spends that timeout on every failure that waits for anything, so ' \
            "different missing elements land on the same number. Read these failures before fixing one of them:\n" \
            "#{@rows}#{@more}\n#{action}#{reproduce_sentence} #{keep_going}#{then_run}"
        end

        def lead_action(noun, pronoun, live_action)
          return live_action unless Support.fetch_bool_opt(@opts, :edits_invalidate_run, :editsInvalidateRun, false)

          "Work out the #{noun} now: apply #{pronoun} when the run ends, not while it walks."
        end

        def compute_then_run
          run = Support.lookup(@opts, :run)
          rerun = !@first_at.empty? && run ? FailureNoteFormatting.rerun_of_running_suite(run, [@first_at]) : nil
          rerun && run_in_the_way?(run, rerun) ? "\nSend this once the run ends:\n  #{rerun}" : ''
        end

        def run_in_the_way?(run, rerun)
          measured = target_of(Support.lookup(run, :command).to_s)
          return true if measured.nil?

          target = target_of(rerun) || measured
          !Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :suite_run_in_the_way,
                                  { target: }, [{ runsSuite: true, target: measured }]) { true }.nil?
        end

        def target_of(command)
          Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :suite_command_target, command) do
            Part2Fallbacks.suite_command_target(command)
          end
        end
      end
    end
  end
end
