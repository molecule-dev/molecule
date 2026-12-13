# frozen_string_literal: true

require_relative 'part2_bridge'
require_relative 'schemas'

module Molecule
  module Core
    module AiTools
      # Skill discovery over `.agents/skills/` and `.claude/skills/`.
      module SkillDiscovery
        SKILL_DIRS = %w[.agents/skills .claude/skills].freeze

        module_function

        def discover_skills(backend)
          root = backend_root(backend)
          SKILL_DIRS.each_with_object([]) { |dir, skills| collect_in_dir(backend, root, dir, skills) }
        end

        def backend_root(backend)
          return backend.project_root if backend.respond_to?(:project_root)
          return backend.projectRoot if backend.respond_to?(:projectRoot)

          Support.fetch_opt(backend, :project_root, :projectRoot).to_s
        end

        def call_backend(backend, snake, camel, *)
          return backend.public_send(snake, *) if backend.respond_to?(snake)
          return backend.public_send(camel, *) if backend.respond_to?(camel)

          Support.fetch_opt(backend, snake, camel)&.call(*)
        end

        def collect_in_dir(backend, root, skill_dir, skills)
          dir_path = "#{root}/#{skill_dir}"
          safe_read_dir(backend, dir_path).each { |entry| append_entry(backend, dir_path, skill_dir, entry, skills) }
        end

        def safe_read_dir(backend, dir_path)
          call_backend(backend, :read_dir, :readDir, dir_path) || []
        rescue StandardError
          []
        end

        def append_entry(backend, dir_path, skill_dir, entry, skills)
          return unless Support.lookup(entry, :type) == 'directory'

          entry_name = Support.lookup(entry, :name).to_s
          content = safe_read_file(backend, "#{dir_path}/#{entry_name}/SKILL.md")
          skills << parse_metadata(content, entry_name, "#{skill_dir}/#{entry_name}/SKILL.md") if content
        end

        def safe_read_file(backend, path)
          call_backend(backend, :read_file, :readFile, path)
        rescue StandardError
          nil
        end

        def parse_metadata(content, entry_name, rel_path)
          front = /\A---\n(.*?)\n---/m.match(content)
          return fallback_meta(content, entry_name, rel_path) unless front

          name = front[1][/^name:\s*(.+)$/, 1]&.strip || entry_name
          description = front[1][/^description:\s*(.+)$/, 1]&.strip || entry_name
          { name:, description:, path: rel_path }
        end

        def fallback_meta(content, entry_name, rel_path)
          heading = content[/^#\s+(.+)/, 1]&.strip || entry_name
          { name: entry_name, description: heading, path: rel_path }
        end
      end

      # Composable system prompt builder and project skill discovery for AI agents.
      module SystemPrompt
        TOOL_DESCRIPTIONS = {
          'list_files' => 'Browse the file tree',
          'read_file' => 'Read any source file',
          'write_file' => 'Create or overwrite files (full content)',
          'edit_file' => 'Make targeted search-and-replace edits (preferred for small changes)',
          'search_files' => 'Search for text patterns across files (grep)',
          'find_files' => 'Find files by name/glob pattern recursively (a pattern with "/" matches the path)',
          'create_directory' => 'Create directories (with parents)',
          'rename_file' => 'Rename or move files and directories',
          'delete_file' => 'Remove files',
          'exec_command' => 'Run shell commands (build checks, npm, verification)',
          'save_plan' => 'Save an implementation plan as markdown',
          'load_skill' => 'Load a skill guide for detailed reference on a topic'
        }.freeze

        CODING_RULES_SECTION = <<~MARKDOWN.chomp

          ## Coding Rules

          1. **Always read before editing.** Use read_file to understand the current content before making changes with edit_file or write_file. Never guess file contents.
          2. **Use edit_file for small changes.** When modifying a few lines in an existing file, use edit_file with precise search-and-replace. Use write_file only for new files or complete rewrites.
          3. **Implement fully.** Do not stop partway through a task. Do not describe remaining work — just do it. Do not ask "would you like me to continue?" — always continue.
          4. **Verify your changes.** After editing, use exec_command to run build checks or type-checks to catch errors immediately. Fix any errors before moving on.
          5. **Search before inventing.** Use search_files and find_files to discover existing patterns, utilities, and conventions before writing new code. Reuse what exists.
          6. **Keep changes minimal.** Fix what was asked. Do not refactor surrounding code, add comments to unchanged code, or "improve" things that weren't requested.

          ## Tool Argument Formatting

          When passing file content to write_file or edit_file, use real newlines in the JSON string value — NOT literal \\\\n escape sequences. Your tool arguments are JSON-parsed, so a JSON string `"line1\\nline2"` produces actual newlines. Never double-escape.

          For edit_file: each old_string must match **exactly once** in the file. If it matches 0 times, you have the wrong string. If it matches multiple times, include more surrounding context to make it unique.
        MARKDOWN

        class << self
          def discover_skills(backend)
            SkillDiscovery.discover_skills(backend)
          end

          def build_agent_prompt(ctx)
            sections = [identity_line(ctx)]
            append_tools_section(sections, ctx)
            sections << CODING_RULES_SECTION
            append_optional_sections(sections, ctx)
            sections.join("\n")
          end

          private

          def identity_line(ctx)
            agent = Support.fetch_opt(ctx, :agent_name, :agentName)
            root = Support.fetch_opt(ctx, :project_root, :projectRoot)
            "You are #{agent}, an AI coding agent with full access to the project at `#{root}`."
          end

          def append_tools_section(sections, ctx)
            names = Array(Support.lookup(ctx, :tools)).map(&:to_s)
            lines = names.filter_map { |name| tool_description_line(name) }
            sections << "\n## Available Tools\n\n#{lines.join("\n")}" unless lines.empty?
          end

          def tool_description_line(name)
            desc = TOOL_DESCRIPTIONS[name] || Schemas::TOOL_SCHEMAS[name.to_sym]&.dig(:description)
            desc ? "- **#{name}** — #{desc}" : nil
          end

          def append_optional_sections(sections, ctx)
            docs = Support.fetch_opt(ctx, :project_docs, :projectDocs)
            sections << "\n## Project Guidelines\n\n#{docs}" if docs && !docs.empty?
            append_discovered_skills(sections, Support.fetch_opt(ctx, :discovered_skills, :discoveredSkills))
            skills = Array(Support.lookup(ctx, :skills))
            sections << "\n## Reference\n\n#{skills.join("\n\n")}" unless skills.empty?
            Array(Support.fetch_opt(ctx, :custom_sections, :customSections)).each { |sec| sections << "\n#{sec}" }
          end

          def append_discovered_skills(sections, discovered)
            list = Array(discovered)
            return if list.empty?

            lines = list.map { |entry| format_skill_line(entry) }
            intro = 'The project has detailed skill guides. Use `load_skill` to read them when relevant:'
            sections << "\n## Available Skills\n\n#{intro}\n#{lines.join("\n")}"
          end

          def format_skill_line(entry)
            name = Support.lookup(entry, :name)
            desc = Support.lookup(entry, :description)
            path = Support.lookup(entry, :path)
            "- **#{name}** — #{desc} → `#{path}`"
          end
        end
      end
    end
  end
end
