# frozen_string_literal: true

require_relative 'git_workspace/hermetic'
require_relative 'git_workspace/filters'
require_relative 'git_workspace/discover_walk'
require_relative 'git_workspace/discover'
require_relative 'git_workspace/checkpoint'
require_relative 'git_workspace/bundle'
require_relative 'git_workspace/head_on_remote'
require_relative 'git_workspace/repo_facts'
require_relative 'git_workspace/enumerator'
require_relative 'git_workspace/reconstruction'

module Molecule
  module Utilities
    # Polyrepo git workspace discovery, checkpointing, bundling, and verification.
    module GitWorkspace
      DEFAULT_SKIP_DIRS = DiscoverConstants::DEFAULT_SKIP_DIRS
      UNREADABLE_REASONS = DiscoverConstants::UNREADABLE_REASONS
      RECONSTRUCTION_MISMATCH_KINDS = ReconstructionConstants::RECONSTRUCTION_MISMATCH_KINDS

      module_function

      def default_exec
        Git.default_exec
      end

      def discover_repos(exec, workspace_root, options = {})
        Discover.discover_repos(exec, workspace_root, options)
      end

      def checkpoint_repo(exec, repo_path, message)
        Checkpoint.checkpoint_repo(exec, repo_path, message)
      end

      def bundle_repo(exec, repo_path, bundle_path)
        Bundle.bundle_repo(exec, repo_path, bundle_path)
      end

      def verify_bundle?(exec, bundle_path, scratch_git_dir)
        Bundle.verify_bundle?(exec, bundle_path, scratch_git_dir)
      end

      def verify_bundle_restorable?(exec, bundle_path, scratch_dir)
        Restorer.verify_bundle_restorable?(exec, bundle_path, scratch_dir)
      end

      def restore_repo(exec, bundle_path, destination, options = {})
        Restorer.new(exec, bundle_path, destination, options).restore
      end

      def head_on_remote?(exec, repo_path, remote, options = {})
        HeadOnRemote.head_on_remote?(exec, repo_path, remote, options)
      end

      def verify_workspace_reconstruction(exec, workspace_root, restored, scratch_dir)
        ReconstructionVerifier.new(exec, workspace_root, restored, scratch_dir).verify
      end
    end
  end
end
