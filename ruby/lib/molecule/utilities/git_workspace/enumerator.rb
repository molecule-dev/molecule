# frozen_string_literal: true

require_relative 'hermetic'

module Molecule
  module Utilities
    module GitWorkspace
      # Independent `find`-based workspace repository enumerator.
      module Enumerator
        BARE_MARKERS = %w[HEAD objects].freeze
        GIT_OWNED_SUBDIRS = %w[modules worktrees].freeze

        module_function

        def git_owned_path?(path)
          segments = path.split('/')
          return true if segments.last == '.git'

          git_index = segments.index('.git')
          !git_index.nil? && GIT_OWNED_SUBDIRS.include?(segments[git_index + 1].to_s)
        end

        def to_literal_find_pattern(path)
          path.gsub(/[\\*?\[\]]/) { |ch| "\\#{ch}" }
        end

        def assert_directory(exec, path, label)
          probe = Shell.run_program(exec, 'find', [path, '-maxdepth', '0', '-type', 'd', '-print'])
          return if Git.exit_code(probe).zero? && !Git.stdout_of(probe).strip.empty?

          raise StandardError,
                "cannot verify workspace reconstruction: #{label} #{path} could not be confirmed as a " \
                "readable directory (#{Git.single_line_detail(probe)}). " \
                "This check needs a working 'find' in the executor's environment — without it the " \
                'independent enumeration would silently report that nothing is unarchived.'
        end

        def enumerate_repos(exec, workspace_root)
          args = [
            workspace_root, '-depth', '(', '-name', '.git', '-o', '-name', 'HEAD',
            '-o', '-name', 'objects', '-o', '-path', to_literal_find_pattern(workspace_root), ')', '-print0'
          ]
          found = Shell.run_program(exec, 'find', args)
          records = Git.stdout_of(found).split("\0").reject(&:empty?)
          repo_paths = extract_repo_paths(workspace_root, records)
          { repoPaths: repo_paths, incomplete: incomplete_reason(found, records, workspace_root) }
        end

        def extract_repo_paths(workspace_root, records)
          repo_paths = Set.new
          bare_markers = Hash.new { |hash, key| hash[key] = Set.new }
          records.each { |entry| classify_record(workspace_root, entry, repo_paths, bare_markers) }
          bare_markers.each do |path, markers|
            repo_paths.add(path) if BARE_MARKERS.all? { |marker| markers.include?(marker) }
          end
          repo_paths
        end

        def classify_record(workspace_root, entry, repo_paths, bare_markers)
          workspace_path = PathUtils.to_workspace_path(workspace_root, entry)
          return if workspace_path.nil? || workspace_path == '.'

          segments = workspace_path.split('/')
          name = segments.last
          parent = segments.length == 1 ? '.' : segments[0...-1].join('/')
          return if git_owned_path?(parent)

          name == '.git' ? repo_paths.add(parent) : bare_markers[parent].add(name)
        end

        def incomplete_reason(found, records, workspace_root)
          unless Git.exit_code(found).zero?
            return "find exited #{Git.exit_code(found)}: #{Git.single_line_detail(found)}"
          end
          return nil if records.last == workspace_root

          "the walk's output did not end with its own start path (#{workspace_root}), so it was " \
            'truncated in transit — the executor capped it, and an incomplete list of repositories ' \
            'would read as "nothing else is unarchived"'
        end

        def belongs_to_archived_bare_repo?(exec, workspace_root, repo_path, archived_bare_repos)
          enclosing = archived_bare_repos.select do |bare_path, _|
            bare_path == '.' || repo_path.start_with?("#{bare_path}/")
          end
          return false if enclosing.empty?

          git_dir = Git.run_git_allow_fail(exec, %w[rev-parse --absolute-git-dir], File.join(workspace_root, repo_path))
          return false unless Git.exit_code(git_dir).zero?

          answer = Git.stdout_of(git_dir).strip
          enclosing.values.include?(answer)
        end
      end
    end
  end
end
