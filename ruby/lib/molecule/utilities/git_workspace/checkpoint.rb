# frozen_string_literal: true

require_relative 'filters'

module Molecule
  module Utilities
    module GitWorkspace
      # Pre-checkpoint validation guards (message, layout, and in-progress operations).
      module CheckpointGuard
        IN_PROGRESS_STATES = [
          { entry: 'MERGE_HEAD', operation: 'merge',
            how_to_finish: 'git merge --continue / git merge --abort' }.freeze,
          { entry: 'REBASE_HEAD', operation: 'rebase',
            how_to_finish: 'git rebase --continue / git rebase --abort' }.freeze,
          { entry: 'rebase-merge', operation: 'interactive or merge-based rebase',
            how_to_finish: 'git rebase --continue / git rebase --abort' }.freeze,
          { entry: 'rebase-apply', operation: 'rebase or patch application (git am)',
            how_to_finish: 'git rebase --abort, or git am --abort' }.freeze,
          { entry: 'CHERRY_PICK_HEAD', operation: 'cherry-pick',
            how_to_finish: 'git cherry-pick --continue / git cherry-pick --abort' }.freeze,
          { entry: 'BISECT_LOG', operation: 'bisect', how_to_finish: 'git bisect reset' }.freeze
        ].freeze

        module_function

        def assert_message(repo_path, message)
          return unless message.to_s.strip.empty?

          raise StandardError,
                "cannot checkpoint #{repo_path}: a non-empty commit message is required " \
                '(git rejects an empty message)'
        end

        def load_worktree_layout(exec, repo_path)
          observed = Layout.read_repo_layout(exec, repo_path)
          if observed[:error]
            raise StandardError, "cannot checkpoint #{repo_path}: git rev-parse failed (#{observed[:error]})"
          end
          raise StandardError, bare_repo_error(repo_path) if observed[:layout][:bare]

          observed[:layout]
        end

        def bare_repo_error(repo_path)
          "cannot checkpoint #{repo_path}: it is a BARE repository (no working tree), so there is " \
            'nothing to stage and nothing to commit. Do not skip it — a bare repo still holds refs ' \
            'and objects that exist nowhere else; bundle it directly with bundleRepo.'
        end

        def assert_no_operation_in_progress(exec, repo_path)
          args = ['rev-parse', *IN_PROGRESS_STATES.flat_map { |st| ['--git-path', st[:entry]] }]
          res = Git.run_git(exec, args, repo_path)
          paths = Git.stdout_of(res).split("\n").map(&:strip).reject(&:empty?)
          raise Git.git_error(args, res, repo_path) unless paths.length == IN_PROGRESS_STATES.length

          IN_PROGRESS_STATES.each_with_index { |st, idx| check_state_path(repo_path, paths[idx], st) }
        end

        def check_state_path(repo_path, raw_path, state)
          state_path = File.expand_path(raw_path, repo_path)
          return unless path_exists?(state_path)

          raise StandardError,
                "cannot checkpoint #{repo_path}: a #{state[:operation]} is in progress (#{state_path} exists). " \
                "An unfinished #{state[:operation]} is unfinished USER WORK, not a checkpoint — committing now " \
                "would commit conflict markers and a half-applied state onto the user's branch. " \
                "Finish or abandon it first (#{state[:how_to_finish]}), then archive."
        end

        def path_exists?(path)
          File.stat(path)
          true
        rescue Errno::ENOENT, Errno::ENOTDIR
          false
        rescue SystemCallError => e
          raise StandardError,
                "could not determine whether #{path} exists (#{e.message}); " \
                'refusing to assume no git operation is in progress'
        end
      end

      # Commits uncommitted work hermetically without hook or filter vetoes.
      module Checkpoint
        FALLBACK_AUTHOR_NAME = 'molecule.dev archiver'
        FALLBACK_AUTHOR_EMAIL = 'archiver@molecule.dev'
        NO_HOOKS_PATH = Hermetic::NO_HOOKS_PATH
        IN_PROGRESS_STATES = CheckpointGuard::IN_PROGRESS_STATES

        module_function

        def checkpoint_repo(exec, repo_path, message)
          CheckpointGuard.assert_message(repo_path, message)
          layout = CheckpointGuard.load_worktree_layout(exec, repo_path)
          CheckpointGuard.assert_no_operation_in_progress(exec, repo_path)
          return nil unless dirty_tree?(exec, repo_path, layout[:workTree])

          stage_and_commit(exec, repo_path, layout[:workTree], message)
        end

        def dirty_tree?(exec, repo_path, work_tree)
          reading = Status.read_status(exec, repo_path, work_tree)
          raise_status_error(repo_path, work_tree, reading[:failure]) if reading[:failure]

          !reading[:status][:entries].empty?
        end

        def raise_status_error(repo_path, work_tree, failure)
          if failure[:retried].nil?
            raise Git.git_error(work_tree + %w[status --porcelain], failure[:original], repo_path)
          end

          raise filter_error(repo_path, 'reading the working tree status', failure)
        end

        def filter_error(repo_path, step, failure)
          orig = Git.single_line_detail(failure[:original])
          retried = Git.single_line_detail(failure[:retried])
          StandardError.new(
            "cannot checkpoint #{repo_path}: #{step} failed under the content filter(s) " \
            "#{failure[:drivers].join(', ')} (#{orig}), and failed again with those filters " \
            "disabled (#{retried}). The uncommitted work is NOT archived. Install the filter's " \
            'tool (git-lfs is the usual one) in the archival environment, or resolve the error above — ' \
            'committing now would archive content that only some files\' filters had processed.'
          )
        end

        def stage_and_commit(exec, repo_path, work_tree, message)
          overrides = Filters.filter_overrides(Filters.configured_filter_drivers(exec, repo_path))
          stage_all(exec, repo_path, overrides, work_tree)
          return nil unless staged_changes?(exec, repo_path, overrides, work_tree)

          run_commit(exec, repo_path, overrides, work_tree, message)
          Git.stdout_of(Git.run_git(exec, %w[rev-parse --verify HEAD], repo_path)).strip
        end

        def stage_all(exec, repo_path, overrides, work_tree)
          args = overrides + work_tree + %w[add -A]
          res = Git.run_git_allow_fail(exec, args, repo_path)
          raise Git.git_error(args, res, repo_path) unless Git.exit_code(res).zero?
        end

        def staged_changes?(exec, repo_path, overrides, work_tree)
          res = Git.run_git_allow_fail(exec, overrides + work_tree + %w[diff --cached --quiet], repo_path)
          code = Git.exit_code(res)
          return false if code.zero?
          raise Git.git_error(%w[diff --cached --quiet], res, repo_path) if code > 1

          true
        end

        def run_commit(exec, repo_path, overrides, work_tree, message)
          args = overrides + fallback_identity(exec, repo_path) + work_tree +
                 ['-c', "core.hooksPath=#{NO_HOOKS_PATH}", 'commit', '--no-verify', '--no-gpg-sign', '-m', message]
          res = Git.run_git_allow_fail(exec, args, repo_path)
          raise Git.git_error(args, res, repo_path) unless Git.exit_code(res).zero?
        end

        def fallback_identity(exec, repo_path)
          identity = []
          identity.push('-c', "user.name=#{FALLBACK_AUTHOR_NAME}") if read_config(exec, repo_path, 'user.name').empty?
          if read_config(exec, repo_path, 'user.email').empty?
            identity.push('-c', "user.email=#{FALLBACK_AUTHOR_EMAIL}")
          end
          identity
        end

        def read_config(exec, repo_path, key)
          res = Git.run_git_allow_fail(exec, ['config', '--get', key], repo_path)
          Git.exit_code(res).zero? ? Git.stdout_of(res).strip : ''
        end
      end
    end
  end
end
