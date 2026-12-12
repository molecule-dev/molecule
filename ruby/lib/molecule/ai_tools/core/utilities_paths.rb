# frozen_string_literal: true

require_relative 'part2_bridge'
require_relative 'utilities_constants'
require_relative 'utilities_redaction'

module Molecule
  module Core
    module AiTools
      # Glob validation, brace expansion, and `find` predicate construction.
      module UtilitiesGlobs
        class << self
          def valid_glob?(pattern)
            %r{\A[A-Za-z0-9@*?._/()\[\]-]+\z}.match?(pattern.to_s)
          end
          alias is_valid_glob valid_glob?

          def expand_brace_glob(pattern)
            open = pattern.index('{')
            return valid_glob?(pattern) ? [pattern] : nil unless open

            close = matching_single_brace_close(pattern, open)
            close ? expand_alternatives(pattern, open, close) : nil
          end

          def find_pattern_args(pattern)
            pattern.include?('/') ? find_path_args(pattern) : "-name #{UtilitiesRedaction.shell_quote(pattern)}"
          end

          def find_path_args(pattern)
            paths = path_pattern_variants(pattern).map { |pat| "-path #{UtilitiesRedaction.shell_quote("*/#{pat}")}" }
            paths.length == 1 ? paths[0] : "\\( #{paths.join(' -o ')} \\)"
          end

          def literal_dir_prefix(pattern, root = nil)
            stripped = pattern.sub(%r{\A(?:\.?/)+}, '')
            first_glob = stripped.index(/[?*\[]/)
            return nil unless first_glob

            at = stripped[0...first_glob].rindex('/')
            at&.positive? ? check_prefix_scope(stripped[0...at], root) : nil
          end

          private

          def matching_single_brace_close(pattern, open)
            close = pattern.index('}', open + 1)
            return nil unless close

            next_open = pattern.index('{', open + 1)
            return nil if next_open && next_open < close

            pattern.index('}', close + 1) ? nil : close
          end

          def expand_alternatives(pattern, open, close)
            alts = pattern[(open + 1)...close].split(',', -1)
            return nil if alts.length > UtilitiesConstants::MAX_BRACE_GLOB_ALTERNATIVES || alts.any?(&:empty?)

            expanded = alts.map { |alt| "#{pattern[0...open]}#{alt}#{pattern[(close + 1)..]}" }
            expanded.all? { |pat| valid_glob?(pat) } ? expanded : nil
          end

          def check_prefix_scope(prefix, root)
            return prefix if prefix.include?('/')
            return nil if root.nil? || !%r{\A@[^/*?\[]+\z}.match?(prefix)

            root.sub(%r{/+\z}, '').split('/').last == 'node_modules' ? prefix : nil
          end

          def path_pattern_variants(pattern)
            rooted = pattern.sub(%r{\A(?:\.?/)+}, '')
            out = []
            expand_double_stars([{ text: rooted, from: 0 }], out)
            out.uniq
          end

          def expand_double_stars(pending, out)
            until pending.empty?
              item = pending.pop
              at = item[:text].index('**/', item[:from])
              next out << item[:text] unless at

              pending.push({ text: item[:text], from: at + 3 })
              pending.push({ text: "#{item[:text][0...at]}#{item[:text][(at + 3)..]}", from: at })
            end
          end
        end
      end

      # Workspace path resolution and tool input/error helpers.
      module UtilitiesPaths
        class << self
          def resolve_path(path, project_root)
            root = Support.posix_resolve(project_root)
            return root if ['', '/'].include?(path)

            resolved = rooted_path(path, root)
            inside_root?(resolved, root) ? resolved : root
          end

          def outside_root?(path, project_root)
            return false if ['', '/'].include?(path)

            root = Support.posix_resolve(project_root)
            !inside_root?(rooted_path(path, root), root)
          end
          alias is_outside_root outside_root?

          def command_starts_with_cd_into?(command, directory, project_root)
            located = Part2Bridge.call_part2(:Analysis, :CommandPosition, :located_command_segments, command) { [] }
            first = located.first
            return false unless leading_top_level_cd?(first)

            args = Array(Support.lookup(Support.lookup(first, :segment), :args))
            return false unless args.length == 1

            rooted_path(without_quotes(args[0].to_s), project_root) == rooted_path(directory, project_root)
          end
          alias command_starts_with_cd_into command_starts_with_cd_into?

          def command_timeout?(error)
            msg = error.is_a?(Exception) ? error.message.to_s : error.to_s
            /deadline[_ ]?exceeded|timed out|timeout/i.match?(msg)
          end
          alias is_command_timeout command_timeout?

          def search_timeout_error(tool, searched, pattern, seconds, hint)
            "#{tool} timed out after #{seconds}s searching #{searched} for \"#{pattern}\" — the sandbox stopped the " \
              "command at its deadline, so there is no result (this is not an empty directory). #{hint}"
          end

          def path_arg_error(path, tool)
            return nil if path.is_a?(String) && !path.strip.empty?

            "#{tool} requires a non-empty \"path\" argument (a file path relative to the project root, " \
              'e.g. "api/src/handlers/index.ts").'
          end

          def empty_call_error(input, tool)
            return nil unless input.nil? || (input.is_a?(Hash) && input.empty?)

            "#{tool} arrived with no arguments at all — the call was cut short, usually a truncated response. " \
              'Send the whole call again.'
          end

          def directory_read_hint(message, path)
            return nil unless /EISDIR|is a directory/i.match?(message.to_s)

            "#{path} is a directory, not a file. Use list_files to see its contents, " \
              'then read_file a specific file inside it.'
          end

          private

          def rooted_path(path, project_root)
            clean = path.to_s.delete("\0")
            Support.normalize_posix(clean.start_with?('/') ? clean : "#{project_root}/#{clean}")
          end

          def inside_root?(resolved, root)
            resolved == root || resolved.start_with?(root == '/' ? '/' : "#{root}/")
          end

          def leading_top_level_cd?(first)
            return false unless first

            seg = Support.lookup(first, :segment)
            return false unless seg && Support.lookup(seg, :program) == 'cd'

            Array(Support.lookup(first, :shellScope)).empty? &&
              ['&&', ';', "\n", ''].include?(Support.lookup(first, :terminator).to_s)
          end

          def without_quotes(word)
            quote = word[0]
            ["'", '"'].include?(quote) && word.length >= 2 && word.end_with?(quote) ? word[1...-1] : word
          end
        end
      end
    end
  end
end
