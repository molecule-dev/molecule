# frozen_string_literal: true

require_relative 'filters'

module Molecule
  module Utilities
    module GitWorkspace
      # Single-file git bundle creation and header verification.
      module Bundle
        module_function

        def bundle_repo(exec, repo_path, bundle_path)
          head = Git.run_git_allow_fail(exec, %w[rev-parse --verify HEAD], repo_path)
          assert_non_empty_repo(exec, repo_path) unless Git.exit_code(head).zero?
          Git.run_git(exec, ['bundle', 'create', '--', bundle_path, '--all'], repo_path)
          nil
        end

        def assert_non_empty_repo(exec, repo_path)
          refs = Git.run_git(exec, %w[for-each-ref --count=1 --format=%(refname) refs/], repo_path)
          return unless Git.stdout_of(refs).strip.empty?

          bare_res = Git.run_git_allow_fail(exec, %w[rev-parse --is-bare-repository], repo_path)
          if Git.exit_code(bare_res).zero? && Git.stdout_of(bare_res).strip == 'true'
            raise StandardError, empty_bare_error(repo_path)
          end

          raise StandardError, empty_repo_error(repo_path)
        end

        def empty_bare_error(repo_path)
          "cannot bundle #{repo_path}: it is an EMPTY BARE repository (no refs at all) — a mirror " \
            'created with git init --bare that nothing has been pushed to yet. It holds no objects ' \
            'and no refs, so there is genuinely nothing to archive: SKIP it. (checkpointRepo cannot ' \
            'help here — a bare repo has no working tree to commit.)'
        end

        def empty_repo_error(repo_path)
          "cannot bundle #{repo_path}: the repository has no commits (no refs and an unborn HEAD), " \
            'and git refuses to create an empty bundle. Checkpoint the working tree first ' \
            '(checkpointRepo) or skip this repo — there is nothing to archive.'
        end

        def verify_bundle?(exec, bundle_path, scratch_git_dir)
          Git.run_git_allow_fail(exec, ['init', '--bare', '--quiet', '--', scratch_git_dir])
          result = Git.run_git_allow_fail(exec, ["--git-dir=#{scratch_git_dir}", 'bundle', 'verify', '--', bundle_path])
          Git.exit_code(result).zero?
        end
      end

      # Bundle restoration helpers and HEAD resolution logic.
      module RestoreHelpers
        UNBORN_PLACEHOLDER = 'refs/heads/molecule-restore-unborn'

        module_function

        def parse_bundle_refs(stdout)
          stdout.split("\n").filter_map do |line|
            trimmed = line.strip
            space = trimmed.index(' ')
            next unless space&.positive?

            { sha: trimmed[0...space], name: trimmed[(space + 1)..].strip }
          end
        end

        def to_branch_ref(branch)
          if branch.to_s.strip.empty?
            raise StandardError,
                  'cannot restore: options.headBranch was empty. Pass the source repo\'s branch ' \
                  '(DiscoveredRepo.branch), or omit it entirely for a detached/unborn HEAD.'
          end

          branch.start_with?('refs/') ? branch : "refs/heads/#{branch}"
        end

        def reset_hard(exec, destination)
          args = %w[reset --hard --quiet]
          result = Git.run_git_allow_fail(exec, args, destination)
          return if Git.exit_code(result).zero?

          retry_reset_without_filters(exec, destination, args, result)
        end

        def retry_reset_without_filters(exec, destination, args, original)
          overrides = Filters.filter_overrides(Filters.configured_filter_drivers(exec, destination))
          raise Git.git_error(args, original, destination) if overrides.empty?

          retried = Git.run_git_allow_fail(exec, overrides + args, destination)
          raise Git.git_error(overrides + args, retried, destination) unless Git.exit_code(retried).zero?
        end

        def assert_empty_destination(destination)
          entries = Dir.children(destination)
          raise StandardError, non_empty_dest_error(destination, entries.length) unless entries.empty?
        rescue Errno::ENOENT
          nil
        rescue SystemCallError => e
          raise StandardError, unreadable_dest_error(destination, e)
        end

        def non_empty_dest_error(destination, count)
          noun = count == 1 ? 'entry' : 'entries'
          "cannot restore into #{destination}: the destination already exists and is not empty " \
            "(#{count} #{noun}). Restore into a new path — in a polyrepo workspace, restore parents before children."
        end

        def unreadable_dest_error(destination, err)
          "cannot restore into #{destination}: the destination could not be inspected (#{err.message}). " \
            'Restoring over a path this process cannot read risks overwriting whatever is there.'
        end

        def park_unborn_head(exec, destination, bundle_refs)
          born = Git.run_git_allow_fail(exec, %w[rev-parse --verify --quiet HEAD], destination)
          return unless Git.exit_code(born).zero?

          taken = bundle_refs.map { |ref| ref[:name] }
          placeholder = pick_unborn_placeholder(taken)
          Git.run_git(exec, ['symbolic-ref', 'HEAD', placeholder], destination)
        end

        def pick_unborn_placeholder(taken)
          candidate = UNBORN_PLACEHOLDER
          suffix = 2
          while taken.include?(candidate)
            candidate = "#{UNBORN_PLACEHOLDER}-#{suffix}"
            suffix += 1
          end
          candidate
        end
      end

      # Restores all refs and HEAD state from a self-contained git bundle.
      class Restorer
        def self.verify_bundle_restorable?(exec, bundle_path, scratch_dir)
          new(exec, bundle_path, scratch_dir, {}).restore
          true
        rescue StandardError
          false
        end

        def initialize(exec, bundle_path, destination, options = {})
          @exec = exec
          @bundle_path = bundle_path
          @destination = destination
          opts = options || {}
          @head_branch = opts[:headBranch] || opts['headBranch']
          @detached = opts[:detachedHead] == true || opts['detachedHead'] == true
        end

        def restore
          validate_options
          requested_ref = @head_branch.nil? ? nil : RestoreHelpers.to_branch_ref(@head_branch)
          RestoreHelpers.assert_empty_destination(@destination)
          bundle_refs = fetch_bundle_refs
          apply_head(bundle_refs, requested_ref)
          nil
        end

        private

        def validate_options
          return unless @detached && !@head_branch.nil?

          raise StandardError,
                "cannot restore #{@bundle_path} into #{@destination}: options.headBranch and " \
                'options.detachedHead describe different HEAD states, so only one may be given. A source ' \
                'repo is either on a branch (DiscoveredRepo.branch) or detached (branch === null).'
        end

        def fetch_bundle_refs
          Git.run_git(@exec, ['init', '--quiet', '--', @destination])
          fetch_args = ['fetch', '--update-head-ok', '--force', '--quiet', '--', @bundle_path, '+refs/*:refs/*']
          Git.run_git(@exec, fetch_args, @destination)
          listed = Git.run_git(@exec, ['bundle', 'list-heads', '--', @bundle_path], @destination)
          refs = RestoreHelpers.parse_bundle_refs(Git.stdout_of(listed))
          raise StandardError, empty_bundle_error if refs.empty?

          refs
        end

        def empty_bundle_error
          "cannot restore #{@bundle_path} into #{@destination}: the bundle lists NO refs. git bundle " \
            'create never writes an empty bundle, so this file is truncated or corrupt — it carries ' \
            'none of the repository\'s commits. Re-create it from the source repo; do NOT treat this ' \
            'as a successful restore.'
        end

        def apply_head(bundle_refs, requested_ref)
          bundle_head = bundle_refs.find { |ref| ref[:name] == 'HEAD' }
          return apply_detached(bundle_head) if @detached
          return apply_requested_branch(bundle_head, requested_ref) unless requested_ref.nil?
          return RestoreHelpers.park_unborn_head(@exec, @destination, bundle_refs) if bundle_head.nil?

          apply_guessed_head(bundle_refs, bundle_head)
        end

        def apply_detached(bundle_head)
          raise StandardError, detached_unborn_error if bundle_head.nil?

          Git.run_git(@exec, ['update-ref', '--no-deref', 'HEAD', bundle_head[:sha]], @destination)
          RestoreHelpers.reset_hard(@exec, @destination)
        end

        def detached_unborn_error
          "cannot restore #{@bundle_path} into #{@destination}: options.detachedHead was asked for, but " \
            'the bundle carries no HEAD — the source\'s HEAD was UNBORN, which is a different state ' \
            'again. Every ref HAS been restored; pass the unborn branch as headBranch, or omit both.'
        end

        def apply_requested_branch(bundle_head, requested_ref)
          exists = Git.run_git_allow_fail(@exec, ['rev-parse', '--verify', '--quiet', requested_ref], @destination)
          if Git.exit_code(exists).zero?
            Git.run_git(@exec, ['symbolic-ref', 'HEAD', requested_ref], @destination)
            RestoreHelpers.reset_hard(@exec, @destination)
            return
          end
          return Git.run_git(@exec, ['symbolic-ref', 'HEAD', requested_ref], @destination) if bundle_head.nil?

          raise StandardError, missing_branch_error(requested_ref)
        end

        def missing_branch_error(requested_ref)
          "cannot restore #{@bundle_path} into #{@destination}: options.headBranch asked for " \
            "#{requested_ref}, but the bundle carries no such ref. Every ref in the bundle HAS been " \
            'restored — nothing was lost — but HEAD was not moved. Pass the branch recorded for THIS ' \
            'repo (DiscoveredRepo.branch), or omit it to fall back to the best-effort guess.'
        end

        def apply_guessed_head(bundle_refs, bundle_head)
          branch = bundle_refs.find { |ref| ref[:name].start_with?('refs/heads/') && ref[:sha] == bundle_head[:sha] }
          if branch.nil?
            Git.run_git(@exec, ['update-ref', '--no-deref', 'HEAD', bundle_head[:sha]], @destination)
          else
            Git.run_git(@exec, ['symbolic-ref', 'HEAD', branch[:name]], @destination)
          end
          RestoreHelpers.reset_hard(@exec, @destination)
        end
      end
    end
  end
end
