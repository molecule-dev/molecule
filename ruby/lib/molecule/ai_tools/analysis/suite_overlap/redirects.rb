# frozen_string_literal: true

require_relative '../command_position'

module Molecule
  module Core
    module AiTools
      module Analysis
        module SuiteOverlap
          # Rewrites suite-run stdout redirects, tee targets, and postlude log readers to fresh siblings.
          module Redirects
            PLAYWRIGHT_RUN = %r{\A(?:@playwright/test|playwright)(?:@\S+)?\s+test(?=\s|\z)}
            FILE_REDIRECT = /(\A|\s)(&>>?|1?>>?)(\s*)(?:'([^']+)'|"([^"]+)"|([^\s;&|]+))/
            DEVICE_TARGET = %r{\A/dev/}
            ARGUMENT_WORD = /"(?:\\.|[^"\\])*"|'[^']*'|\S+/
            ARGUMENT_REDIRECT = /\A(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)(?:&?\d+|-|[^\s;&|()<>]*)?\z/
            ARGUMENT_REDIRECT_OPERATOR = /\A(?:\d*|&)(?:<<<|<<-?|>>?\|?|<>|>&|<&)\z/
            FILE_READERS = Set.new(%w[cat head tail]).freeze
            GREP_READERS = Set.new(%w[egrep fgrep grep]).freeze
            GREP_PATTERN_FLAGS = Set.new(%w[-e --regexp -f --file]).freeze
            GREP_ATTACHED_FLAG = /\A(?:--(?:regexp|file)=|-[ef].)/

            module_function

            def unquoted(word)
              word.to_s.gsub(/\A['"]|['"]\z/, '')
            end

            def word_spans(command)
              command.enum_for(:scan, ARGUMENT_WORD).map do
                md = Regexp.last_match
                { start: md.begin(0), end: md.end(0) }
              end
            end

            def inside_word?(offset, words)
              words.any? { |word| offset > word[:start] && offset < word[:end] }
            end

            def apply_text_edits(command, edits)
              out = command
              edits.sort_by { |edit| -edit[:start] }.each do |edit|
                out = "#{out[0...edit[:start]]}#{edit[:text]}#{out[edit[:end]..]}"
              end
              out
            end

            def redirect_runner_outputs_to_fresh_files(command)
              statements = RunnerStatements.runner_output_statements(command)
              return command if statements.nil?

              words = word_spans(command)
              fresh = {}
              edits = collect_writer_edits(command, statements, words, fresh)
              edits.concat(PostludeReaders.fresh_report_read_edits(command, statements, fresh))
              apply_text_edits(command, edits)
            end

            def collect_writer_edits(command, statements, words, fresh)
              edits = []
              statements.each do |stmt|
                text = command[stmt[:start]...stmt[:end]].to_s
                edits.concat(fresh_redirect_edits(text, stmt[:start], words, fresh))
                edits.concat(fresh_tee_edits(text, stmt[:start], fresh)) if stmt[:tee]
              end
              edits
            end

            def fresh_redirect_edits(statement, offset, words, fresh)
              edits = []
              statement.enum_for(:scan, FILE_REDIRECT).each do
                edit = build_redirect_edit(Regexp.last_match, offset, words, fresh)
                edits << edit if edit
              end
              edits
            end

            def build_redirect_edit(match, offset, words, fresh)
              target = match[4] || match[5] || match[6].to_s
              return nil if skipped_redirect_match?(match, offset, words, target)

              start_pos = redirect_target_offset(match, offset)
              rewritten = "#{target}.rerun.log"
              fresh[target] = rewritten
              { start: start_pos, end: start_pos + target.length, text: rewritten }
            end

            def skipped_redirect_match?(match, offset, words, target)
              inside_word?(offset + match.begin(0) + match[1].to_s.length, words) || skipped_redirect_target?(target)
            end

            def redirect_target_offset(match, offset)
              quote = match[4].nil? && match[5].nil? ? 0 : 1
              prefix_len = match[1..3].sum { |part| part.to_s.length }
              offset + match.begin(0) + prefix_len + quote
            end

            def skipped_redirect_target?(target)
              target.empty? || DEVICE_TARGET.match?(target) ||
                target.start_with?('&', '(') || /\A\d+\z/.match?(target)
            end

            def fresh_tee_edits(statement, offset, fresh)
              words = scan_located_words(statement, offset)
              program = words.index { |word| unquoted(word[:text]).sub(%r{/+\z}, '').split('/').last == 'tee' }
              return [] if program.nil?

              words[(program + 1)..].filter_map { |word| build_tee_edit(word, fresh) }
            end

            def build_tee_edit(word, fresh)
              bare = unquoted(word[:text])
              return nil if bare.empty? || bare.start_with?('-') || DEVICE_TARGET.match?(bare)

              quote = /\A['"]/.match?(word[:text]) ? 1 : 0
              rewritten = "#{bare}.rerun.log"
              fresh[bare] = rewritten
              { start: word[:start] + quote, end: word[:start] + word[:text].length - quote, text: rewritten }
            end

            def scan_located_words(text, offset)
              text.enum_for(:scan, ARGUMENT_WORD).map do
                md = Regexp.last_match
                { text: md[0], start: offset + md.begin(0) }
              end
            end
          end

          # Finds the Playwright test statement and any downstream tee pipeline stages.
          module RunnerStatements
            module_function

            def runner_output_statements(command)
              located = CommandPosition.located_command_segments(command)
              pos = located.index { |entry| entry[:segment] && Redirects::PLAYWRIGHT_RUN.match?(entry[:segment][:text]) }
              return nil if pos.nil?

              first = place_output_statement(command, located[pos], false)
              return nil if first.nil?

              collect_pipeline_stages(command, located, pos, [first])
            end

            def place_output_statement(command, entry, tee)
              return nil if entry.nil? || entry[:start].nil? || entry[:end].nil?

              boundary = CommandPosition.statement_boundary(command, entry[:start], entry[:end])
              { start: entry[:start], end: boundary ? boundary[:textEnd] : entry[:end], tee: tee }
            end

            def collect_pipeline_stages(command, located, pos, statements)
              ((pos + 1)...located.length).each do |idx|
                entry = located[idx]
                break unless entry && entry[:separator] == '|'

                stage = place_output_statement(command, entry, entry.dig(:segment, :program) == 'tee')
                statements << stage if stage
              end
              statements
            end
          end

          # Updates postlude cat/head/tail/grep commands reading the run's redirected log file.
          module PostludeReaders
            module_function

            def fresh_report_read_edits(command, statements, fresh)
              return [] if fresh.empty?

              after = statements.map { |stmt| stmt[:end] }.max
              edits = []
              CommandPosition.located_command_segments(command).each do |entry|
                edits.concat(edits_for_reader_entry(command, entry, after, fresh))
              end
              edits
            end

            def edits_for_reader_entry(command, entry, after, fresh)
              segment = entry[:segment]
              return [] unless eligible_reader_entry?(entry, segment, after)

              words, start_idx = locate_reader_operands(command, entry)
              return [] if start_idx.nil?

              scan_reader_operands(words, start_idx, Redirects::GREP_READERS.include?(segment[:program]), fresh)
            end

            def locate_reader_operands(command, entry)
              words = Redirects.scan_located_words(command[entry[:start]...entry[:end]].to_s, entry[:start])
              prog_idx = words.index { |word| word[:start] == entry[:programOffset] }
              [words, prog_idx ? prog_idx + 1 : nil]
            end

            def eligible_reader_entry?(entry, segment, after)
              return false if segment.nil? || entry[:start].nil? || entry[:end].nil?
              return false if entry[:start] < after || entry[:programOffset].nil?

              Redirects::FILE_READERS.include?(segment[:program]) ||
                Redirects::GREP_READERS.include?(segment[:program])
            end

            def scan_reader_operands(words, start_idx, grep, fresh)
              state = { idx: start_idx, pattern_pending: grep, edits: [] }
              step_reader_operand(words, grep, fresh, state) while state[:idx] < words.length
              state[:edits]
            end

            def step_reader_operand(words, grep, fresh, state)
              word = words[state[:idx]]
              return state[:idx] += 2 if Redirects::ARGUMENT_REDIRECT_OPERATOR.match?(word[:text])
              return state[:idx] += 1 if Redirects::ARGUMENT_REDIRECT.match?(word[:text])

              flag = Redirects.unquoted(word[:text])
              return step_reader_flag(flag, grep, state) if flag.start_with?('-') && flag != '-'

              step_reader_file(word, flag, fresh, state)
            end

            def step_reader_flag(flag, grep, state)
              if grep && Redirects::GREP_PATTERN_FLAGS.include?(flag)
                state[:pattern_pending] = false
                state[:idx] += 2
                return
              end
              state[:pattern_pending] = false if grep && Redirects::GREP_ATTACHED_FLAG.match?(flag)
              state[:idx] += 1
            end

            def step_reader_file(word, bare, fresh, state)
              state[:idx] += 1
              return state[:pattern_pending] = false if state[:pattern_pending]

              target = fresh[bare]
              append_reader_edit(word, target, state) if target
            end

            def append_reader_edit(word, target, state)
              quote = /\A['"]/.match?(word[:text]) ? 1 : 0
              state[:edits] << {
                start: word[:start] + quote,
                end: word[:start] + word[:text].length - quote,
                text: target
              }
            end
          end
        end
      end
    end
  end
end
