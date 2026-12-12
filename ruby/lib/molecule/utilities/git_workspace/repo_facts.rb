# frozen_string_literal: true

require_relative 'filters'

module Molecule
  module Utilities
    module GitWorkspace
      # Working-tree audit helpers for hidden index bits and lost executable modes.
      module RepoModeAudit
        module_function

        def read_unattestable_paths(exec, repo_dir, work_tree)
          listed = Git.run_git_allow_fail(exec, work_tree + %w[ls-files -v -z], repo_dir)
          unless Git.exit_code(listed).zero?
            raise StandardError, "git ls-files -v failed: #{Git.single_line_detail(listed)}"
          end

          extract_hidden_paths(Git.stdout_of(listed))
        end

        def extract_hidden_paths(stdout)
          stdout.split("\0").filter_map do |record|
            next unless record.length >= 3 && record[1] == ' '

            tag = record[0]
            record[2..] if tag == 'S' || tag.between?('a', 'z')
          end
        end

        def read_lost_modes(exec, repo_dir, files)
          mode_cfg = Git.run_git_allow_fail(exec, %w[config --get core.fileMode], repo_dir)
          return [] unless Git.exit_code(mode_cfg).zero? && Git.stdout_of(mode_cfg).strip == 'false'

          find_executable_mismatches(exec, repo_dir, files)
        end

        def find_executable_mismatches(exec, repo_dir, files)
          args = [repo_dir, '-name', '.git', '-prune', '-o', '-type', 'f', '-perm', '-u+x', '-print0']
          executable = Shell.run_program(exec, 'find', args)
          raise StandardError, lost_modes_error(executable) unless Git.exit_code(executable).zero?

          non_exec = non_executable_set(files)
          Git.stdout_of(executable).split("\0").filter_map do |path|
            next if path.empty?

            rel = PathUtils.to_workspace_path(repo_dir, path)
            rel if rel && rel != '.' && non_exec.include?(rel)
          end
        end

        def lost_modes_error(executable)
          "this repository ignores file modes (core.fileMode=false) and the working tree's executable " \
            "bits could not be observed (#{Git.single_line_detail(executable)}), " \
            'so it cannot be said that no executable bit would be lost'
        end

        def non_executable_set(files)
          paths = files.select { |line| line.start_with?('100644 ') }.map { |line| line[(line.index("\t") + 1)..] }
          Set.new(paths)
        end
      end

      # Collects git facts for one repository directory.
      class RepoFactCollector
        def initialize(exec, repo_dir, layout, working_tree)
          @exec = exec
          @repo_dir = repo_dir
          @layout = layout
          @working_tree = working_tree
        end

        def collect
          refs_res = Git.run_git_allow_fail(@exec, ['for-each-ref', '--format=%(objectname) %(refname)'], @repo_dir)
          unless Git.exit_code(refs_res).zero?
            return { error: "git for-each-ref failed: #{Git.single_line_detail(refs_res)}" }
          end

          files = read_tracked_files
          return files if files.is_a?(Hash)

          status = read_worktree_status
          return status if status.is_a?(Hash)

          { facts: assemble_facts(refs_res, files, status) }
        end

        private

        def assemble_facts(refs_res, files, status)
          head_info = read_head_info
          @layout.slice(:bare, :gitDir, :detachedWorkTree).merge(
            headSha: head_info[:sha], head: head_info[:state],
            refs: Git.stdout_of(refs_res).split("\n").reject { |line| line.strip.empty? },
            files:, status:, unattestable: read_unattestable_if_worktree,
            lostModes: read_lost_modes_if_worktree(files)
          )
        end

        def read_unattestable_if_worktree
          @working_tree && !@layout[:bare] ? read_unattestable : []
        end

        def read_lost_modes_if_worktree(files)
          @working_tree && !files.nil? ? RepoModeAudit.read_lost_modes(@exec, @repo_dir, files) : []
        end

        def read_unattestable
          RepoModeAudit.read_unattestable_paths(@exec, @repo_dir, @layout[:workTree])
        end

        def read_head_info
          head = Git.run_git_allow_fail(@exec, %w[rev-parse --verify HEAD], @repo_dir)
          symbolic = Git.run_git_allow_fail(@exec, %w[symbolic-ref --quiet --short HEAD], @repo_dir)
          sha = Git.exit_code(head).zero? ? Git.stdout_of(head).strip : ''
          state = Git.exit_code(symbolic).zero? ? "branch:#{Git.stdout_of(symbolic).strip}" : 'detached'
          { sha: sha.empty? ? nil : sha, state: }
        end

        def read_tracked_files
          return nil if @layout[:bare]

          listed = Git.run_git_allow_fail(@exec, @layout[:workTree] + %w[ls-files -s -z], @repo_dir)
          unless Git.exit_code(listed).zero?
            return { error: "git ls-files -s failed: #{Git.single_line_detail(listed)}" }
          end

          Git.stdout_of(listed).split("\0").reject { |entry| entry.strip.empty? }
        end

        def read_worktree_status
          return nil if @layout[:bare]

          status = Status.read_status(@exec, @repo_dir, @layout[:workTree])
          return { error: Status.describe_status_failure(status[:failure]) } if status[:failure]

          status[:status][:entries]
        end
      end

      # Reads live or restored repository facts for reconstruction verification.
      module RepoFacts
        module_function

        def read_repo_facts(exec, repo_dir, working_tree: false)
          observed = Layout.read_repo_layout(exec, repo_dir)
          return observed if observed[:error]

          RepoFactCollector.new(exec, repo_dir, observed[:layout], working_tree).collect
        rescue StandardError => e
          { error: e.message }
        end
      end

      # Emptiness check and map conversion helpers for reconstruction verification.
      module RepoMaps
        module_function

        def provably_empty_repo?(exec, repo_dir)
          return false unless empty_refs_and_head?(exec, repo_dir)

          observed = Layout.read_repo_layout(exec, repo_dir)
          return false if observed[:error]
          return observed[:layout][:detachedWorkTree].nil? if observed[:layout][:bare]

          status = Status.read_status(exec, repo_dir, observed[:layout][:workTree])
          !status[:failure] && status[:status][:entries].empty?
        rescue StandardError
          false
        end

        def empty_refs_and_head?(exec, repo_dir)
          refs = Git.run_git_allow_fail(exec, %w[for-each-ref --count=1 --format=%(refname)], repo_dir)
          return false unless Git.exit_code(refs).zero? && Git.stdout_of(refs).strip.empty?

          head = Git.run_git_allow_fail(exec, %w[rev-parse --verify HEAD], repo_dir)
          !Git.exit_code(head).zero?
        end

        def to_ref_map(lines)
          lines.each_with_object({}) do |line, acc|
            space = line.index(' ')
            acc[line[(space + 1)..]] = line[0...space] if space&.positive?
          end
        end

        def to_file_map(lines)
          lines.each_with_object({}) do |line, acc|
            tab = line.index("\t")
            acc[line[(tab + 1)..]] = line[0...tab] if tab&.positive?
          end
        end
      end
    end
  end
end
