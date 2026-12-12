# frozen_string_literal: true

require_relative '../command_position'
require_relative '../support'
require_relative 'posix_path'
require_relative 'redirects'

module Molecule
  module Core
    module AiTools
      module Analysis
        module SuiteOverlap
          # Positional Playwright test selection rewriting, directory resolution, and location normalization.
          module Selections
            LITERAL_DIR = %r{\A[A-Za-z0-9_./+-]+\z}
            LOCATION_LINE = /\A(.*?)(:\d+(?::\d+)?)\z/
            DOT_RELATIVE_SELECTION = %r{\A(?:\.\.?/)+[A-Za-z0-9_./+@-]*\z}

            module_function

            def playwright_statement(command)
              CommandPosition.located_command_segments(command).each do |located|
                seg = located[:segment]
                next unless seg && Redirects::PLAYWRIGHT_RUN.match?(seg[:text])

                return locate_after_runner(command, located)
              end
              nil
            end

            def locate_after_runner(command, located)
              offset = located[:programOffset]
              return nil if located[:start].nil? || located[:end].nil? || offset.nil?

              after = runner_subcommand_end(command, offset)
              after ? { start: located[:start], end: located[:end], afterRunner: after } : nil
            end

            def runner_subcommand_end(command, offset)
              words = command[offset..].enum_for(:scan, /\S+/).map { Regexp.last_match }
              subcommand = words[1]
              subcommand ? offset + subcommand.begin(0) + subcommand[0].length : nil
            end

            def suite_run_directory(command, cwd = nil)
              dirs = initial_dir_map(cwd)
              CommandPosition.located_command_segments(command).each do |located|
                found = step_dir_segment(dirs, located)
                return found unless found == :continue
              end
              nil
            end

            def initial_dir_map(cwd)
              root = cwd.is_a?(String) && cwd.start_with?('/') ? PosixPath.normalize(cwd) : nil
              { '' => root }
            end

            def step_dir_segment(dirs, located)
              key = inherit_scope_dir(dirs, located[:shellScope] || [])
              seg = located[:segment]
              return :continue if seg.nil?

              update_cd_dir(dirs, key, seg) if seg[:program] == 'cd'
              seg[:program] == 'playwright' && seg[:args][0] == 'test' ? dirs[key] : :continue
            end

            def inherit_scope_dir(dirs, scope)
              key = scope.join("\0")
              return key if dirs.key?(key)

              parent = scope[0...-1]
              parent = parent[0...-1] until dirs.key?(parent.join("\0"))
              dirs[key] = dirs[parent.join("\0")]
              key
            end

            def update_cd_dir(dirs, key, segment)
              words = Array(segment[:args]).map { |arg| Redirects.unquoted(arg) }
              words.shift while %w[-- -L -P].include?(words[0])
              target = words[0].to_s
              dirs[key] = resolve_cd_target(dirs[key], target)
            end

            def resolve_cd_target(current, target)
              return nil if target.empty? || target.start_with?('-', '~') || !LITERAL_DIR.match?(target)
              return PosixPath.normalize(target) if target.start_with?('/')
              return nil if current.nil?

              PosixPath.normalize(PosixPath.join(current, target))
            end

            def playwright_locations(locations, command, cwd = nil)
              base = suite_run_directory(command, cwd)
              Array(locations).map { |loc| normalize_location(loc, base) }
            end

            def normalize_location(location, base)
              match = LOCATION_LINE.match(location)
              file = match ? match[1] : ''
              suffix = match ? match[2] : ''
              return location unless file.start_with?('./', '../')

              resolved = base.nil? ? file.sub(%r{\A(?:\.{1,2}/)+}, '') : PosixPath.resolve(base, file)
              "#{resolved}#{suffix}"
            end

            def drop_superseded_selections(args, locations)
              return args if locations.empty?

              PositionalRewriter.rewrite_positional_selections(args) { nil }
            end

            def resolve_playwright_selection_paths(command, cwd = nil)
              run = playwright_statement(command)
              base = run ? suite_run_directory(command, cwd) : nil
              return command if run.nil? || base.nil?

              args = command[run[:afterRunner]...run[:end]].to_s
              resolved = PositionalRewriter.rewrite_positional_selections(args) { |w| resolve_selection_word(w, base) }
              "#{command[0...run[:afterRunner]]}#{resolved}#{command[run[:end]..]}"
            end

            def resolve_selection_word(word, base)
              raw = Redirects.unquoted(word)
              match = LOCATION_LINE.match(raw)
              file = match ? match[1] : raw
              suffix = match ? match[2] : ''
              return word unless DOT_RELATIVE_SELECTION.match?(file)

              Support.shell_quote("#{Support.escape_js_regexp(PosixPath.resolve(base, file))}#{suffix}")
            end
          end

          # Walks Playwright CLI arguments skipping flags and redirects to rewrite positional selection words.
          module PositionalRewriter
            SUITE_VALUE_FLAGS = %w[
              --add-reporter --browser -c --config --global-timeout -g --grep -G --grep-invert
              --last-failed-file --max-failures --output --repeat-each --reporter --retries
              --run-agents --shard --test-list --test-list-invert --timeout --trace --tsconfig
              --ui-host --ui-port --update-source-method -j --workers
            ].to_set.freeze

            SUITE_OPTIONAL_VALUE_FLAGS = %w[--debug --only-changed -u --update-snapshots].to_set.freeze
            SUITE_VARIADIC_VALUE_FLAGS = %w[--project].to_set.freeze

            module_function

            def rewrite_positional_selections(args, &)
              words = Redirects.scan_located_words(args, 0)
              edits = collect_positional_edits(words, &)
              apply_positional_edits(args, words, edits)
            end

            def collect_positional_edits(words, &)
              edits = {}
              pos = 0
              while pos < words.length
                delta, edit = step_positional_word(words, pos, &)
                edits[pos] = edit unless edit == :skip
                pos += delta
              end
              edits
            end

            def step_positional_word(words, pos)
              word = words[pos][:text]
              return [2, :skip] if Redirects::ARGUMENT_REDIRECT_OPERATOR.match?(word)
              return [1, :skip] if Redirects::ARGUMENT_REDIRECT.match?(word)
              return [flag_word_step(words, pos, word), :skip] if word.start_with?('-') && word != '-'

              [1, yield(word)]
            end

            def flag_word_step(words, pos, word)
              return 1 if word.include?('=')
              return optional_flag_step(words, pos) if SUITE_OPTIONAL_VALUE_FLAGS.include?(word)
              return variadic_flag_step(words, pos) if SUITE_VARIADIC_VALUE_FLAGS.include?(word)

              SUITE_VALUE_FLAGS.include?(word) ? 2 : 1
            end

            def optional_flag_step(words, pos)
              next_word = words[pos + 1]&.dig(:text)
              !next_word.nil? && !next_word.start_with?('-') ? 2 : 1
            end

            def variadic_flag_step(words, pos)
              cursor = pos + 1
              cursor += 1 while cursor < words.length && !words[cursor][:text].start_with?('-')
              cursor - pos
            end

            def apply_positional_edits(args, words, edits)
              out = +''
              cursor = 0
              words.each_with_index do |word, idx|
                next unless edits.key?(idx)

                cursor = splice_positional_edit(args, word, edits[idx], cursor, out)
              end
              "#{out}#{args[cursor..]}"
            end

            def splice_positional_edit(args, word, replacement, cursor, out)
              start_pos = word[:start]
              start_pos -= 1 while replacement.nil? && start_pos > cursor && /\s/.match?(args[start_pos - 1].to_s)
              out << args[cursor...start_pos].to_s
              out << replacement unless replacement.nil?
              word[:start] + word[:text].length
            end
          end
        end
      end
    end
  end
end
