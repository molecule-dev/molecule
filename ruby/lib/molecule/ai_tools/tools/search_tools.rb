# frozen_string_literal: true

require_relative '../backends/local'
require_relative '../core/part2_bridge'
require_relative '../core/utilities'
require_relative 'package_guards'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Implements `search_files`, `find_files`, `load_skill`, and `save_plan`.
        module SearchTools
          class << self
            def search_files(ctx, input)
              SearchFilesRunner.new(ctx, input).execute
            end

            def find_files(ctx, input)
              FindFilesRunner.new(ctx, input).execute
            end

            def load_skill(ctx, input)
              LoadSkillRunner.new(ctx, input).execute
            end

            def save_plan(ctx, input)
              SavePlanRunner.new(ctx, input).execute
            end
          end
        end

        # Grep-backed content search with extended-regex fallback and per-file secret redaction.
        class SearchFilesRunner
          def initialize(ctx, input)
            @ctx = ctx
            @pattern = Support.lookup(input, :pattern).to_s
            @path = ctx.resolve(Support.lookup(input, :path).to_s)
            @include = Support.lookup(input, :include)
            @context_lines = clamp_context(input)
          end

          def execute
            includes = @include ? UtilitiesGlobs.expand_brace_glob(@include.to_s) : []
            return { error: PackageGuards::INCLUDE_GLOB_ERROR } if includes.nil?

            symlink_err = @ctx.check_symlink(@path)
            return { error: symlink_err } if symlink_err

            run_search(includes)
          rescue StandardError => e
            handle_search_error(e)
          end

          private

          def clamp_context(input)
            raw = Support.numeric_value(Support.fetch_opt(input, :context, :contextLines))
            return 0 if raw.nil?

            raw.truncate.clamp(0, UtilitiesConstants::MAX_SEARCH_CONTEXT_LINES)
          end

          def run_search(includes)
            grep_args = build_grep_args(includes)
            cmd = "{ grep -E #{grep_args}; s=$?; if [ \"$s\" -eq 2 ]; then grep -F #{grep_args}; fi; } " \
                  '2>/dev/null || true'
            res = Backends::BackendAdapter.run(@ctx.backend, cmd, { timeout: PackageGuards::SEARCH_TIMEOUT_MS })
            output = UtilitiesRedaction.strip_control_chars(res[:stdout].strip)
            return { pattern: @pattern, path: @path, matches: [] } if output.empty?

            { pattern: @pattern, path: @path, matches: parse_matches(output) }
          end

          def build_grep_args(includes)
            glob_arg = includes.map { |pat| "--include=#{UtilitiesRedaction.shell_quote(pat)}" }.join(' ')
            ctx_arg = @context_lines.positive? ? "-C #{@context_lines}" : ''
            "-rnH #{glob_arg} #{ctx_arg} #{@ctx.grep_exclude_args(@path)} " \
              "--max-count=#{UtilitiesConstants::MAX_SEARCH_RESULTS} -- " \
              "#{UtilitiesRedaction.shell_quote(@pattern)} #{UtilitiesRedaction.shell_quote(@path)}"
          end

          def parse_matches(output)
            cap = if @context_lines.positive?
                    UtilitiesConstants::MAX_SEARCH_RESULTS * ((@context_lines * 2) + 2)
                  else
                    UtilitiesConstants::MAX_SEARCH_RESULTS
                  end
            output.split("\n", -1).first(cap).reject { |line| line == '--' }.map { |line| parse_line(line) }
          end

          def parse_line(line)
            if (hit = /\A(.+?):(\d+):(.*)\z/.match(line))
              entry = match_entry(hit)
              entry[:match] = true if @context_lines.positive?
              return entry
            end
            if @context_lines.positive? && (ctx = /\A(.+?)-(\d+)-(.*)\z/.match(line))
              return match_entry(ctx).merge(match: false)
            end

            { file: '', line: 0, content: @ctx.sanitize_file_content(line, '') }
          end

          def match_entry(hit)
            path, line, content = hit.captures
            { file: path, line: line.to_i, content: @ctx.sanitize_file_content(content, path) }
          end

          def handle_search_error(error)
            if UtilitiesPaths.command_timeout?(error)
              return { error: UtilitiesPaths.search_timeout_error(
                'search_files', @path, @pattern, PackageGuards::SEARCH_TIMEOUT_MS / 1000,
                'Give `path` the subdirectory you mean and narrow with `include` ' \
                '(e.g. "*.ts"), or use find_files with the directory in the pattern.'
              ) }
            end
            { error: "Search failed: #{error.message}" }
          end
        end

        # Glob/path finder with brace expansion and literal-prefix root narrowing.
        class FindFilesRunner
          def initialize(ctx, input)
            @ctx = ctx
            @pattern = Support.lookup(input, :pattern)
            @path = ctx.resolve(Support.lookup(input, :path).to_s)
            @find_root = @path
          end

          def execute
            return empty_pattern_error if !@pattern.is_a?(String) || @pattern.strip.empty?

            patterns = UtilitiesGlobs.expand_brace_glob(@pattern)
            return { error: PackageGuards::FIND_PATTERN_ERROR } if patterns.nil?

            symlink_err = @ctx.check_symlink(@path)
            return { error: symlink_err } if symlink_err

            run_find(patterns)
          rescue StandardError => e
            handle_find_error(e)
          end

          private

          def empty_pattern_error
            { error: 'find_files requires a non-empty "pattern" argument ' \
                     '(a filename or glob, e.g. "*.tsx" or "index.ts").' }
          end

          def run_find(patterns)
            find_args, missing_prefix = narrow_root_if_possible(patterns)
            cmd = "find #{UtilitiesRedaction.shell_quote(@find_root)} #{@ctx.find_prune_args(@find_root)} " \
                  "#{find_args} -print 2>/dev/null | head -#{UtilitiesConstants::MAX_FIND_RESULTS}"
            res = Backends::BackendAdapter.run(@ctx.backend, cmd, { timeout: PackageGuards::SEARCH_TIMEOUT_MS })
            build_find_result(res[:stdout].strip.split("\n").reject(&:empty?), missing_prefix)
          end

          def narrow_root_if_possible(patterns)
            prefixes = patterns.map { |pat| UtilitiesGlobs.literal_dir_prefix(pat, @path) }
            prefix_dir = prefixes.all? { |p| p == prefixes[0] } ? prefixes[0] : nil
            return [PackageGuards.find_args_for_patterns(patterns), nil] unless prefix_dir

            probe_prefix_dir(patterns, prefix_dir)
          end

          def probe_prefix_dir(patterns, prefix_dir)
            candidate = "#{@path.sub(%r{/+\z}, '')}/#{prefix_dir}"
            unless directory_exists?(candidate)
              return [PackageGuards.find_args_for_patterns(patterns),
                      "\"#{candidate}\" does not exist; searched all of #{@path}."]
            end
            @find_root = candidate
            args = PackageGuards.join_find_args(patterns.map do |pat|
              UtilitiesGlobs.find_path_args(pat.sub(%r{\A(?:\.?/)+}, '')[(prefix_dir.length + 1)..].to_s)
            end)
            [args, nil]
          end

          def directory_exists?(candidate)
            probe = Backends::BackendAdapter.run(@ctx.backend, "test -d #{UtilitiesRedaction.shell_quote(candidate)}",
                                                 { timeout: PackageGuards::SEARCH_TIMEOUT_MS })
            probe[:exitCode].zero?
          end

          def build_find_result(files, missing_prefix)
            miss_note = if files.empty? && @pattern.include?('/')
                          "\"#{@pattern}\" contains a \"/\", so it was matched against each file's PATH below " \
                            "#{@path} (a leading \"*/\" is implicit), not against the file name — no path matched " \
                            'it. list_files shows the real entries.'
                        end
            notes = [missing_prefix, miss_note].compact
            res = { pattern: @pattern, path: @path, files: }
            res[:note] = notes.join(' ') unless notes.empty?
            res
          end

          def handle_find_error(error)
            if UtilitiesPaths.command_timeout?(error)
              searched = @find_root == @path ? @path : "#{@find_root} (under #{@path})"
              return { error: UtilitiesPaths.search_timeout_error(
                'find_files', searched, @pattern, PackageGuards::SEARCH_TIMEOUT_MS / 1000,
                "Give `path` the directory you mean (a package's own folder rather than all of #{@path}) " \
                'or use list_files on it, and keep the pattern narrow.'
              ) }
            end
            { error: "Find failed: #{error.message}" }
          end
        end

        # Loads a skill markdown file by direct path or standard skill directory lookup.
        class LoadSkillRunner
          SEARCH_DIRS = %w[.agents/skills .claude/skills].freeze

          def initialize(ctx, input)
            @ctx = ctx
            @name = Support.lookup(input, :name).to_s
          end

          def execute
            return { error: 'Skill name is required.' } if @name.empty?
            return load_direct_path if @name.include?('/')

            search_standard_dirs
          end

          private

          def load_direct_path
            path = @ctx.resolve(@name)
            symlink_err = @ctx.check_symlink(path)
            return { error: symlink_err } if symlink_err

            content = Backends::BackendAdapter.read_file(@ctx.backend, path)
            { name: @name, path:, content: @ctx.sanitize_file_content(content, path) }
          rescue StandardError
            { error: "Skill not found at path: #{@name}" }
          end

          def search_standard_dirs
            SEARCH_DIRS.each do |dir|
              found = try_dir(dir)
              return found if found
            end
            { error: "Skill '#{@name}' not found. Searched .agents/skills/#{@name}/SKILL.md " \
                     "and .claude/skills/#{@name}/SKILL.md" }
          end

          def try_dir(dir)
            skill_path = "#{@ctx.root}/#{dir}/#{@name}/SKILL.md"
            return nil if @ctx.check_symlink(skill_path)

            content = Backends::BackendAdapter.read_file(@ctx.backend, skill_path)
            { name: @name, path: "#{dir}/#{@name}/SKILL.md",
              content: @ctx.sanitize_file_content(content, skill_path) }
          rescue StandardError
            nil
          end
        end

        # Validates and persists checklist plans under `.agents/plans/NN-slug-YYYY-MM-DD.md`.
        class SavePlanRunner
          def initialize(ctx, input)
            @ctx = ctx
            @name = Support.lookup(input, :name).to_s
            @content = Support.lookup(input, :content, :body, :plan, :markdown, :text)
            raw_pkgs = Support.lookup(input, :packages)
            @packages = raw_pkgs.is_a?(Array) ? raw_pkgs : []
          end

          def execute
            return empty_content_error if !@content.is_a?(String) || @content.strip.empty?
            return non_checklist_error unless /^\s*[-*] \[[ xX]\]/.match?(@content)

            write_plan
          rescue StandardError => e
            { error: "Failed to save plan: #{e.message}" }
          end

          private

          def empty_content_error
            { error: 'save_plan received no plan text. Put the full markdown plan in the `content` field — ' \
                     'a checklist with every actionable step as a `- [ ]` checkbox.' }
          end

          def non_checklist_error
            { error: 'Plan rejected: it must be a markdown checklist. Resend the SAME plan with every actionable ' \
                     'step as a `- [ ]` checkbox line (grouped under short headings) so each step can be marked ' \
                     '`- [x]` as it is completed.' }
          end

          def write_plan
            plans_dir = "#{@ctx.root}/.agents/plans"
            Backends::BackendAdapter.run(@ctx.backend, "mkdir -p #{UtilitiesRedaction.shell_quote(plans_dir)}")
            next_num = next_sequence_number(plans_dir)
            slug = @name.downcase.gsub(/[^a-z0-9]+/, '-')[0, 60]
            date = Time.now.utc.strftime('%Y-%m-%d')
            plan_path = "#{plans_dir}/#{format('%02d', next_num)}-#{slug}-#{date}.md"
            Backends::BackendAdapter.write_file(@ctx.backend, plan_path, @content)
            { path: plan_path, ok: true, content: @content, name: @name, packages: @packages }
          end

          def next_sequence_number(plans_dir)
            entries = Backends::BackendAdapter.read_dir(@ctx.backend, plans_dir)
            entries.reduce(1) do |acc, entry|
              match = /\A(\d+)-/.match(Support.lookup(entry, :name).to_s)
              match ? [acc, match[1].to_i + 1].max : acc
            end
          rescue StandardError
            1
          end
        end
      end
    end
  end
end
