# frozen_string_literal: true

require_relative 'constants'
require_relative 'lexer'
require_relative 'splitter'
require_relative 'wrappers'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Redirect target extraction, leading assignments, and executed command enumeration.
          module Inspector
            HEREDOC_OP_RE = /(?:\A|\s)<<(?!<)-?/

            module_function

            def redirect_target_of(text, depths, program, args)
              return nil if HEREDOC_OP_RE.match?(text)
              return tee_target(args) if program == 'tee'

              last_stdout_redirect(text, depths)
            end

            def tee_target(args)
              target = args.find { |arg| !arg.start_with?('-') }
              target.nil? ? nil : WordLexer.unquoted_word(target)
            end

            def last_stdout_redirect(text, depths)
              last = nil
              text.enum_for(:scan, Constants::REDIRECT_AND_TARGET).each do
                md = Regexp.last_match
                word = WordLexer.unquoted_word(md[1].to_s)
                next unless depths.fetch(md.begin(0), 0).zero?
                next if word == File::NULL || word.start_with?('&')

                last = word
              end
              last
            end

            def leading_assignments(text)
              words = []
              pos = 0
              Constants::MAX_WRAPPERS.times do
                pos = skip_ws_and_continuations(text, pos)
                next pos += 1 if ['(', '{'].include?(text[pos])

                break unless (word = next_assignment_word(text, pos))

                words << word
                pos += word.length
              end
              { words: words, end: pos }
            end

            def next_assignment_word(text, pos)
              word = text[pos...WordLexer.shell_word_end(text, pos)].to_s
              Constants::ENV_ASSIGNMENT.match?(word) ? word : nil
            end

            def skip_ws_and_continuations(text, pos)
              while pos < text.length
                break unless whitespace_or_continuation?(text, pos)

                pos += text[pos] == '\\' ? 2 : 1
              end
              pos
            end

            def whitespace_or_continuation?(text, pos)
              (text[pos] == '\\' && text[pos + 1] == "\n") || /\s/.match?(text[pos])
            end

            def without_redirects(words)
              kept = []
              indexes = []
              idx = 0
              idx = consume_redirect_or_word(words, idx, kept, indexes) while idx < words.length
              { words: kept, index: indexes }
            end

            def consume_redirect_or_word(words, idx, kept, indexes)
              word = words[idx].to_s
              return idx + 2 if Constants::REDIRECT_OPERATOR.match?(word)
              return idx + 1 if Constants::REDIRECT_WORD.match?(word)

              kept << word
              indexes << idx
              idx + 1
            end

            def last_launcher_index(words)
              (words.length - 1).downto(0).find { |idx| Constants::LAUNCHERS.include?(WordLexer.program_name(words[idx])) }
            end

            def executed_commands_of(command, depth)
              return [] unless command.is_a?(String) && depth <= Constants::MAX_NESTING

              parsed = Splitter.split_command(command)
              out = collect_part_commands(parsed[:parts], depth)
              parsed[:substitutions].each do |sub|
                out.concat(executed_commands_of(command[sub[:start]...sub[:end]].to_s, depth + 1))
              end
              out
            end

            def collect_part_commands(parts, depth)
              out = []
              parts.each { |part| append_part_command(part, depth, out) unless part[:arithmetic] }
              out
            end

            def append_part_command(part, depth, out)
              words = WordLexer.segment_words(part[:text])
              placed = without_redirects(words)
              start = CommandStartWalker.command_start(placed[:words])
              return out.concat(executed_commands_of(start[:nested], depth + 1)) unless start[:nested].nil?

              build_executed_entry(words, placed, start, out)
            end

            def build_executed_entry(words, placed, start, out)
              pos = resolved_program_pos(placed[:words], start)
              return if pos.nil?

              program = start[:program] || WordLexer.program_name(placed[:words][pos])
              return if program.empty?

              args = words[((placed[:index][pos] || 0) + 1)..] || []
              out << { program: program, args: args, text: [program, *args].join(' ') }
            end

            def resolved_program_pos(words, start)
              words[start[:at]].nil? ? last_launcher_index(words) : start[:at]
            end
          end

          # Statement location, loop tracking, shell-scope attribution, and nested sh -c expansion.
          module Locator
            module_function

            def located_segments_of(command, depth)
              return [] unless command.is_a?(String) && depth <= Constants::MAX_NESTING

              parsed = Splitter.split_command(command)
              state = { subshells: parsed[:subshells], depth: depth, loops: 0, out: [] }
              parsed[:parts].each { |part| process_located_part(part, state) }
              state[:out]
            end

            def process_located_part(part, state)
              words = WordLexer.segment_words(part[:text])
              start = CommandStartWalker.command_start(words)
              repeated = advance_loop_depth(words, start, state)
              return if part[:arithmetic]

              emit_located_part(part, words, start, repeated, state)
            end

            def advance_loop_depth(words, start, state)
              state[:loops] += Wrappers.loops_opened(words)
              repeated = state[:loops].positive?
              state[:loops] = [0, state[:loops] - 1].max if words[start[:at]] == 'done' && start[:nested].nil?
              repeated
            end

            def emit_located_part(part, words, start, repeated, state)
              ctx = build_part_context(part, words, start, state[:subshells])
              return NestedExpander.expand(part, start, ctx, repeated, state) unless start[:nested].nil?

              if words[start[:at]].nil?
                state[:out] << assignment_only_entry(part, ctx) unless ctx[:assignments].empty?
              else
                state[:out] << command_entry(part, start, ctx, repeated)
              end
            end

            def build_part_context(part, words, start, subshells)
              leading = Inspector.leading_assignments(part[:text])
              placed = compute_offsets(part, words, start, leading)
              resolved = {
                assignments: (start[:env_reset] ? start[:bound] : leading[:words] + start[:bound]).uniq,
                program: resolved_program(words, start),
                args: words[(start[:at] + 1)..] || []
              }
              assemble_part_context(part, placed, subshells, resolved)
            end

            def assemble_part_context(part, placed, subshells, resolved)
              resolved.merge(
                placed: placed,
                shell_scope: compute_shell_scope(subshells, scope_offset(part, placed)),
                redirect: Inspector.redirect_target_of(part[:text], part[:depths], resolved[:program], resolved[:args])
              )
            end

            def resolved_program(words, start)
              words[start[:at]].nil? ? '' : (start[:program] || WordLexer.program_name(words[start[:at]]))
            end

            def scope_offset(part, placed)
              placed[:programOffset] || (part[:start] + (WordLexer.word_offset(part[:text], 0) || 0))
            end

            def compute_offsets(part, words, start, leading)
              {
                start: part[:start], end: part[:start] + part[:text].length,
                assignmentOffset: compute_env_offset(part, start, leading),
                programOffset: compute_program_offset(part, words, start)
              }
            end

            def compute_env_offset(part, start, leading)
              return part[:start] + leading[:end] if start[:env_insert].nil?

              part[:start] + (WordLexer.word_offset(part[:text], start[:env_insert]) || leading[:end])
            end

            def compute_program_offset(part, words, start)
              return nil if words[start[:at]].nil?

              part[:start] + (WordLexer.word_offset(part[:text], start[:at]) || 0)
            end

            def compute_shell_scope(subshells, scope_at)
              subshells.select { |sub| sub[:start] <= scope_at && scope_at < sub[:end] }
                       .sort_by { |sub| sub[:start] }
                       .map { |sub| "group:#{sub[:start]}" }
            end

            def assignment_only_entry(part, ctx)
              attach_scope(
                { segment: nil, assignments: ctx[:assignments], **ctx[:placed], programOffset: nil,
                  separator: part[:before], terminator: part[:after], redirectTarget: ctx[:redirect] },
                ctx[:shell_scope]
              )
            end

            def command_entry(part, start, ctx, repeated)
              segment = { program: ctx[:program], args: ctx[:args],
                          text: [ctx[:program], *ctx[:args]].join(' '), timeoutSeconds: start[:timeout_seconds] }
              segment[:repeated] = true if repeated
              attach_scope(
                { segment: segment, assignments: ctx[:assignments], **ctx[:placed],
                  separator: part[:before], terminator: part[:after], redirectTarget: ctx[:redirect] },
                ctx[:shell_scope]
              )
            end

            def attach_scope(entry, shell_scope)
              entry[:shellScope] = shell_scope unless shell_scope.empty?
              entry
            end
          end

          # Expands nested `sh -c` / `bash -c` entries with inherited scope and assignments.
          module NestedExpander
            module_function

            def expand(part, start, ctx, repeated, state)
              Locator.located_segments_of(start[:nested], state[:depth] + 1).each_with_index do |entry, idx|
                state[:out] << merge_nested_entry(part, ctx, entry, idx, repeated)
              end
            end

            def merge_nested_entry(part, ctx, entry, idx, repeated)
              entry.merge(
                **nested_segment_and_scope(part, ctx, entry, repeated),
                **nested_assignments(ctx, entry, idx),
                **nested_positions_and_flow(part, ctx, entry, idx)
              )
            end

            def nested_segment_and_scope(part, ctx, entry, repeated)
              seg = entry[:segment]
              seg = seg.merge(repeated: true) if repeated && seg
              {
                segment: seg,
                shellScope: ctx[:shell_scope] + ["shell:#{part[:start]}"] + Array(entry[:shellScope])
              }
            end

            def nested_assignments(ctx, entry, idx)
              inherited = entry[:sourceAssignments] || entry[:assignments]
              {
                assignments: (ctx[:assignments] + entry[:assignments]).uniq,
                sourceAssignments: (idx.zero? ? ctx[:assignments] : []) + inherited
              }
            end

            def nested_positions_and_flow(part, ctx, entry, idx)
              redirect = idx.zero? && entry[:redirectTarget].nil? ? ctx[:redirect] : entry[:redirectTarget]
              {
                start: nil, end: nil, assignmentOffset: nil, programOffset: nil,
                terminator: part[:after] == '&' ? '&' : entry[:terminator],
                redirectTarget: redirect,
                separator: idx.zero? ? part[:before] : entry[:separator]
              }
            end
          end
        end
      end
    end
  end
end
