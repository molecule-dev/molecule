# frozen_string_literal: true

require_relative 'filters'
require_relative 'discover_walk'

module Molecule
  module Utilities
    module GitWorkspace
      # Reads git metadata for a single candidate repository directory.
      module RepoDescriber
        module_function

        def describe_repo(exec, workspace_root, repo_dir, bare_candidate)
          layout = load_layout_or_raise(exec, repo_dir)
          return nil if bare_candidate && !layout[:bare]

          facts = read_repo_details(exec, repo_dir, layout)
          build_repo_record(workspace_root, repo_dir, layout[:bare], facts)
        end

        def load_layout_or_raise(exec, repo_dir)
          observed = Layout.read_repo_layout(exec, repo_dir)
          raise StandardError, "git rev-parse failed in #{repo_dir}: #{observed[:error]}" if observed[:error]

          observed[:layout]
        end

        def read_repo_details(exec, repo_dir, layout)
          head_sha = read_head_sha(exec, repo_dir)
          branch = read_head_branch(exec, repo_dir)
          remotes = parse_remotes(Git.stdout_of(Git.run_git(exec, %w[remote -v], repo_dir)))
          dirty = layout[:bare] ? false : read_dirty_flag(exec, repo_dir, layout[:workTree])
          containing = remotes_containing_head(exec, repo_dir, head_sha, remotes)
          { head_sha:, branch:, remotes:, dirty:, containing: }
        end

        def build_repo_record(workspace_root, repo_dir, bare, facts)
          {
            path: PathUtils.to_workspace_path(workspace_root, repo_dir) || '.',
            headSha: facts[:head_sha],
            branch: facts[:branch],
            remotes: facts[:remotes],
            bare:,
            dirty: facts[:dirty],
            headOnRemoteTrackingRef: !facts[:containing].empty?,
            remotesContainingHead: facts[:containing]
          }
        end

        def read_head_sha(exec, repo_dir)
          res = Git.run_git_allow_fail(exec, %w[rev-parse --verify HEAD], repo_dir)
          return nil unless Git.exit_code(res).zero?

          sha = Git.stdout_of(res).strip
          sha.empty? ? nil : sha
        end

        def read_head_branch(exec, repo_dir)
          res = Git.run_git_allow_fail(exec, %w[symbolic-ref --quiet --short HEAD], repo_dir)
          return nil unless Git.exit_code(res).zero?

          name = Git.stdout_of(res).strip
          name.empty? ? nil : name
        end

        def read_dirty_flag?(exec, repo_dir, work_tree)
          reading = Status.read_status(exec, repo_dir, work_tree)
          if reading[:failure]
            raise StandardError, "#{Status.describe_status_failure(reading[:failure])} (in #{repo_dir})"
          end

          !reading[:status][:entries].empty?
        end
        alias read_dirty_flag read_dirty_flag?
        module_function :read_dirty_flag

        def remotes_containing_head(exec, repo_dir, head_sha, remotes)
          return [] if head_sha.nil?

          remotes.filter_map do |remote|
            args = ['for-each-ref', '--contains', head_sha, '--count=1', '--format=%(refname)',
                    "refs/remotes/#{remote[:name]}/"]
            res = Git.run_git(exec, args, repo_dir)
            remote[:name] unless Git.stdout_of(res).strip.empty?
          end
        end

        def parse_remotes(stdout)
          remotes = stdout.split("\n").each_with_object({}) { |line, acc| record_remote(line, acc) }
          remotes.map { |name, url| { name:, url: } }
        end

        def record_remote(line, acc)
          tab = line.index("\t")
          return unless tab&.positive?

          name = line[0...tab]
          url = line[(tab + 1)..].sub(/\s+\((?:fetch|push)\)\s*\z/, '')
          acc[name] = url if !url.empty? && !acc.key?(name)
        end
      end

      # Stateful multi-pass discovery runner over a workspace root.
      class DiscoverRunner
        REASONS = DiscoverConstants::UNREADABLE_REASONS

        def initialize(exec, workspace_root, walker)
          @exec = exec
          @workspace_root = workspace_root
          @walker = walker
          @repos = []
          @unreadable = []
        end

        def run
          seeds = [{ dir: @workspace_root, depth: 0, nominate: true }]
          seeds = run_single_pass(seeds) until seeds.empty?
          { repos: sort_by_path(@repos), unreadable: sort_by_path(@unreadable) }
        end

        private

        def run_single_pass(seeds)
          walk = @walker.walk(seeds)
          @unreadable.concat(walk[:unreadable])
          re_seed = []
          walk[:repoDirs].each { |candidate| process_candidate(candidate, re_seed) }
          re_seed
        end

        def process_candidate(candidate, re_seed)
          described = RepoDescriber.describe_repo(@exec, @workspace_root, candidate[:dir], candidate[:bareCandidate])
          if described.nil?
            re_seed << { dir: candidate[:dir], depth: candidate[:depth], nominate: false }
          else
            @repos << described
          end
        rescue StandardError => e
          record_refused(candidate, e, re_seed)
        end

        def record_refused(candidate, error, re_seed)
          path = PathUtils.to_workspace_path(@workspace_root, candidate[:dir]) || '.'
          @unreadable << { path:, reason: "#{REASONS[:gitRefused]}: #{error.message}" }
          re_seed << { dir: candidate[:dir], depth: candidate[:depth], nominate: false } if candidate[:bareCandidate]
        end

        def sort_by_path(items)
          items.sort_by { |item| [item[:path] == '.' ? 0 : 1, item[:path]] }
        end
      end

      # Workspace polyrepo discovery combining filesystem walking and git inspection.
      module Discover
        module_function

        def discover_repos(exec, workspace_root, options = {})
          assert_readable_root(workspace_root)
          opts = options || {}
          skip_dirs = Set.new(opts[:skipDirs] || opts['skipDirs'] || DiscoverConstants::DEFAULT_SKIP_DIRS)
          max_depth = opts[:maxDepth] || opts['maxDepth'] || DiscoverConstants::DEFAULT_MAX_DEPTH
          walker = DirectoryWalker.new(exec, workspace_root, skip_dirs, max_depth)
          DiscoverRunner.new(exec, workspace_root, walker).run
        end

        def assert_readable_root(workspace_root)
          Dir.children(workspace_root)
        rescue SystemCallError => e
          raise StandardError,
                "cannot discover repos: workspaceRoot #{workspace_root} is not a readable directory " \
                "(#{e.message}). Refusing to report an empty workspace, which a caller " \
                'would read as "there is nothing here to archive".'
        end
      end
    end
  end
end
