# frozen_string_literal: true

require 'uri'
require_relative 'bundle'
require_relative 'repo_facts'
require_relative 'enumerator'

module Molecule
  module Utilities
    module GitWorkspace
      # Constants for workspace reconstruction verification mismatches.
      module ReconstructionConstants
        MAX_REPORTED_FILES = 25

        RECONSTRUCTION_MISMATCH_KINDS = {
          unarchivedRepo: 'unarchived-repo',
          unverifiableRepo: 'unverifiable-repo',
          bundleUnrestorable: 'bundle-unrestorable',
          headMismatch: 'head-mismatch',
          refMismatch: 'ref-mismatch',
          contentMismatch: 'content-mismatch',
          unattestableContent: 'unattestable-content',
          uncommittedWork: 'uncommitted-work',
          enumerationIncomplete: 'enumeration-incomplete'
        }.freeze
      end

      # Pure tracked-file diffing and unattestable messaging helpers.
      module FileDiffComparator
        module_function

        def collect_file_diffs(live, copy)
          live_files = RepoMaps.to_file_map(live[:files])
          copy_files = RepoMaps.to_file_map(copy[:files])
          diffs = diff_live_vs_copy(live_files, copy_files)
          copy_files.each do |path, entry|
            next if live_files.key?(path)

            diffs << { path:, detail: "in the archive (#{entry}) but NOT tracked in the workspace" }
          end
          append_lost_mode_diffs(diffs, live[:lostModes])
        end

        def diff_live_vs_copy(live_files, copy_files)
          live_files.each_with_object([]) do |(path, entry), diffs|
            archived = copy_files[path]
            if archived.nil?
              diffs << { path:, detail: "tracked in the workspace (#{entry}) but NOT in the archive" }
            elsif archived != entry
              detail = "is '#{entry}' in the workspace but '#{archived}' in the archive " \
                       '(mode, content, or stage differs)'
              diffs << { path:, detail: }
            end
          end
        end

        def append_lost_mode_diffs(diffs, lost_modes)
          lost_modes.each do |path|
            detail = 'is EXECUTABLE in the workspace but the index records a non-executable mode, and this ' \
                     'repository ignores mode changes (core.fileMode=false), so the bit is in no bundle and ' \
                     'the restored file would not be executable'
            diffs << { path:, detail: }
          end
          diffs
        end

        def unattestable_detail
          'this tracked file carries a skip-worktree or assume-unchanged index bit, so git reports ' \
            'its INDEX entry and never looks at the file on disk: neither git status nor ls-files can ' \
            'show what it actually contains, and the archive holds only the committed version. Clear ' \
            'the bit (git update-index --no-skip-worktree --no-assume-unchanged -- <path>) and archive ' \
            'again, or confirm the working-tree copy is expendable.'
        end
      end

      # Working-tree, unattestable, and detached-worktree reporters for RepoComparator.
      module RepoWorktreeReporting
        private

        def compare_files(live, copy)
          return if live[:files].nil? || copy[:files].nil?

          differing = FileDiffComparator.collect_file_diffs(live, copy)
          kind = RepoComparator::KINDS[:contentMismatch]
          differing.first(RepoComparator::MAX_FILES).each do |diff|
            @mismatches << { kind:, path: in_repo(diff[:path]), detail: diff[:detail] }
          end
          append_file_overflow(kind, differing.length)
        end

        def append_file_overflow(kind, total)
          return unless total > RepoComparator::MAX_FILES

          extra = total - RepoComparator::MAX_FILES
          detail = "…and #{extra} further tracked file(s) differ (#{total} in total)"
          @mismatches << { kind:, path: @repo_path, detail: }
        end

        def report_unattestable(paths)
          paths.first(RepoComparator::MAX_FILES).each do |path|
            @mismatches << { kind: RepoComparator::KINDS[:unattestableContent],
                             path: in_repo(path), detail: FileDiffComparator.unattestable_detail }
          end
          return unless paths.length > RepoComparator::MAX_FILES

          extra = paths.length - RepoComparator::MAX_FILES
          detail = "…and #{extra} further file(s) carry a skip-worktree or assume-unchanged bit " \
                   "(#{paths.length} in total)"
          @mismatches << { kind: RepoComparator::KINDS[:unattestableContent], path: @repo_path, detail: }
        end

        def report_detached_worktree(live)
          return if live[:detachedWorkTree].nil?

          expanded = File.expand_path(live[:detachedWorkTree], live[:gitDir])
          wt_path = PathUtils.to_workspace_path(@workspace_root, expanded)
          return if wt_path && @archived_paths.include?(wt_path)

          detail = 'this repository IS its own git dir, but it configures a working tree elsewhere ' \
                   "(core.worktree=#{live[:detachedWorkTree]}) — that tree was not inspected here, no " \
                   'bundle carries its uncommitted state, and no archived repository covers it'
          @mismatches << { kind: RepoComparator::KINDS[:unattestableContent], path: @repo_path, detail: }
        end

        def report_uncommitted(status)
          return if status.nil? || status.empty?

          shown = status.first(RepoComparator::MAX_FILES).join('; ')
          detail = "the live repository has #{status.length} uncommitted or untracked change(s) that no bundle " \
                   "carries (#{shown}) — checkpointRepo did not run, or did not finish"
          @mismatches << { kind: RepoComparator::KINDS[:uncommittedWork], path: @repo_path, detail: }
        end
      end

      # Compares live and restored repository facts and records mismatches.
      class RepoComparator
        include RepoWorktreeReporting

        KINDS = ReconstructionConstants::RECONSTRUCTION_MISMATCH_KINDS
        MAX_FILES = ReconstructionConstants::MAX_REPORTED_FILES

        def initialize(workspace_root, repo_path, archived_paths, mismatches)
          @workspace_root = workspace_root
          @repo_path = repo_path
          @archived_paths = archived_paths
          @mismatches = mismatches
        end

        def compare(live, copy)
          compare_head(live, copy)
          compare_refs(live[:refs], copy[:refs])
          compare_files(live, copy)
          report_unattestable(live[:unattestable])
          report_detached_worktree(live)
          report_uncommitted(live[:status])
        end

        private

        def in_repo(path)
          @repo_path == '.' ? path : "#{@repo_path}/#{path}"
        end

        def compare_head(live, copy)
          if live[:headSha] != copy[:headSha]
            detail = "HEAD is #{live[:headSha] || '(unborn)'} in the workspace " \
                     "but #{copy[:headSha] || '(unborn)'} in the archive"
            @mismatches << { kind: KINDS[:headMismatch], path: @repo_path, detail: }
          end
          return unless live[:head] != copy[:head]

          detail = "HEAD is '#{live[:head]}' in the workspace but '#{copy[:head]}' in the archive — " \
                   'the commits match, but a restore would put the user on a different branch'
          @mismatches << { kind: KINDS[:headMismatch], path: @repo_path, detail: }
        end

        def compare_refs(live_lines, copy_lines)
          live_refs = RepoMaps.to_ref_map(live_lines)
          copy_refs = RepoMaps.to_ref_map(copy_lines)
          live_refs.each { |name, sha| check_live_ref(name, sha, copy_refs[name]) }
          copy_refs.each do |name, sha|
            next if live_refs.key?(name)

            detail = "#{name} (#{sha}) exists in the archive but NOT in the workspace"
            @mismatches << { kind: KINDS[:refMismatch], path: @repo_path, detail: }
          end
        end

        def check_live_ref(name, sha, archived_sha)
          if archived_sha.nil?
            detail = "#{name} (#{sha}) exists in the workspace but NOT in the archive"
            @mismatches << { kind: KINDS[:refMismatch], path: @repo_path, detail: }
          elsif archived_sha != sha
            detail = "#{name} is #{sha} in the workspace but #{archived_sha} in the archive"
            @mismatches << { kind: KINDS[:refMismatch], path: @repo_path, detail: }
          end
        end
      end

      # Coverage verification helpers checking independent repo enumeration.
      module CoverageVerifier
        private

        def verify_coverage
          enum = Enumerator.enumerate_repos(@exec, @workspace_root)
          report_incomplete(enum[:incomplete]) if enum[:incomplete]
          check_missing_archived(enum[:repoPaths])
          check_unarchived_paths(enum[:repoPaths])
        end

        def report_incomplete(reason)
          detail = "the independent enumeration of #{@workspace_root} did not complete (#{reason}), " \
                   'so it cannot be said that every repository was archived'
          @mismatches << { kind: ReconstructionVerifier::KINDS[:enumerationIncomplete], path: '.', detail: }
        end

        def check_missing_archived(found_paths)
          @archived_paths.each do |repo_path|
            next if found_paths.include?(repo_path)

            detail = 'the independent enumeration did not find this archived repository, so it is not ' \
                     'finding repositories at all — its report that nothing else is unarchived cannot be trusted'
            @mismatches << { kind: ReconstructionVerifier::KINDS[:enumerationIncomplete], path: repo_path, detail: }
          end
        end

        def check_unarchived_paths(found_paths)
          found_paths.to_a.sort.each do |repo_path|
            next if @archived_paths.include?(repo_path)
            next if Enumerator.belongs_to_archived_bare_repo?(@exec, @workspace_root, repo_path, @archived_bare)

            abs_dir = repo_path == '.' ? @workspace_root : File.join(@workspace_root, repo_path)
            next if RepoMaps.provably_empty_repo?(@exec, abs_dir)

            detail = 'a repository at this path was found by the gate\'s own filesystem enumeration but NO bundle ' \
                     'covers it. Releasing the workspace would delete it — archive it, or prove it holds nothing'
            @mismatches << { kind: ReconstructionVerifier::KINDS[:unarchivedRepo], path: repo_path, detail: }
          end
        end
      end

      # End-to-end workspace reconstruction safety gate.
      class ReconstructionVerifier
        include CoverageVerifier

        KINDS = ReconstructionConstants::RECONSTRUCTION_MISMATCH_KINDS

        def initialize(exec, workspace_root, restored, scratch_dir)
          @exec = exec
          @workspace_root = workspace_root
          @restored = restored
          @scratch_dir = scratch_dir
          @mismatches = []
          @archived_bare = {}
          @archived_paths = Set.new(restored.map { |entry| entry[:repoPath] || entry['repoPath'] })
          @checked_repos = 0
        end

        def verify
          Enumerator.assert_directory(@exec, @workspace_root, 'workspaceRoot')
          Enumerator.assert_directory(@exec, @scratch_dir, 'scratchDir')
          @restored.each { |archived| check_archived_repo(archived) }
          verify_coverage
          { ok: @mismatches.empty?, mismatches: @mismatches, checkedRepos: @checked_repos }
        end

        private

        def check_archived_repo(archived)
          repo_path = archived[:repoPath] || archived['repoPath']
          bundle_path = archived[:bundlePath] || archived['bundlePath']
          live = load_live_facts(repo_path, bundle_path)
          return unless live

          @archived_bare[repo_path] = live[:gitDir] if live[:bare]
          copy = restore_and_inspect(repo_path, bundle_path, live)
          return unless copy

          @checked_repos += 1
          RepoComparator.new(@workspace_root, repo_path, @archived_paths, @mismatches).compare(live, copy)
        end

        def load_live_facts(repo_path, bundle_path)
          live_dir = repo_path == '.' ? @workspace_root : File.join(@workspace_root, repo_path)
          res = RepoFacts.read_repo_facts(@exec, live_dir, working_tree: true)
          return res[:facts] unless res[:error]

          detail = "the live repository at #{live_dir} could not be inspected (#{res[:error]}), so its " \
                   "bundle #{bundle_path} could not be compared against anything"
          @mismatches << { kind: KINDS[:unverifiableRepo], path: repo_path, detail: }
          nil
        end

        def restore_and_inspect(repo_path, bundle_path, live)
          dest = File.join(@scratch_dir, repo_path == '.' ? '%2E' : URI.encode_uri_component(repo_path))
          return nil unless restore_succeeded?(repo_path, bundle_path, dest, live)

          copy = RepoFacts.read_repo_facts(@exec, dest, working_tree: false)
          return copy[:facts] unless copy[:error]

          detail = "the repository restored from #{bundle_path} could not be inspected (#{copy[:error]})"
          @mismatches << { kind: KINDS[:bundleUnrestorable], path: repo_path, detail: }
          nil
        end

        def restore_succeeded?(repo_path, bundle_path, dest, live)
          opts = restore_options(live)
          Restorer.new(@exec, bundle_path, dest, opts).restore
          true
        rescue StandardError => e
          detail = "#{bundle_path} did not restore into #{dest}: #{e.message}"
          @mismatches << { kind: KINDS[:bundleUnrestorable], path: repo_path, detail: }
          false
        end

        def restore_options(live)
          return { detachedHead: true } if live[:head] == 'detached' && !live[:headSha].nil?
          return {} if live[:head] == 'detached'

          { headBranch: live[:head].delete_prefix('branch:') }
        end
      end
    end
  end
end
