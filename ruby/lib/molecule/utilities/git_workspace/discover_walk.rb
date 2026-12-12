# frozen_string_literal: true

require_relative 'hermetic'

module Molecule
  module Utilities
    module GitWorkspace
      # Constants for workspace repository discovery.
      module DiscoverConstants
        DEFAULT_MAX_DEPTH = 6
        SKIPPED_PROBE_DEPTH = 2

        DEFAULT_SKIP_DIRS = %w[
          node_modules .git .pnpm-store .yarn bower_components __pycache__
        ].freeze

        UNREADABLE_REASONS = {
          gitRefused: 'git-refused',
          skippedDirectory: 'skipped-directory',
          depthLimit: 'depth-limit',
          unreadableDirectory: 'unreadable-directory',
          symlinkedDirectory: 'symlinked-directory'
        }.freeze
      end

      # Low-level filesystem probes used by repository discovery.
      module DiscoverProbes
        REASONS = DiscoverConstants::UNREADABLE_REASONS

        module_function

        def read_dir_entries(dir)
          Dir.children(dir).filter_map do |name|
            stat = File.lstat(File.join(dir, name))
            { name:, file: stat.file?, dir: stat.directory?, symlink: stat.symlink? }
          rescue Errno::ENOENT
            nil
          end
        end

        def looks_like_bare_repo?(entries)
          bare_entry?(entries, 'HEAD', :file) && bare_entry?(entries, 'objects', :dir)
        end

        def bare_entry?(entries, name, kind)
          entries.any? { |ent| ent[:name] == name && (ent[kind] || ent[:symlink]) }
        end

        def describe_symlinked_directory(exec, workspace_root, link_path)
          return nil unless readable_symlink_dir?(link_path)

          classify_symlink_target(exec, workspace_root, link_path)
        rescue SystemCallError => e
          "#{REASONS[:symlinkedDirectory]}: a symlink whose target could not be listed " \
          "(#{e.message}), so whatever it points at was NOT searched and will NOT be archived."
        end

        def readable_symlink_dir?(link_path)
          Dir.children(link_path)
          true
        rescue Errno::ENOTDIR, Errno::ENOENT
          false
        end

        def classify_symlink_target(exec, workspace_root, link_path)
          real_root = Shell.real_path(exec, workspace_root)
          real_target = Shell.real_path(exec, link_path)
          return unresolvable_symlink_reason if real_root.nil? || real_target.nil?
          return nil if PathUtils.inside?(real_root, real_target)

          outside_symlink_reason(real_target)
        end

        def unresolvable_symlink_reason
          "#{REASONS[:symlinkedDirectory]}: a symlinked directory whose target could not be resolved, " \
            'so it cannot be shown to lie inside the workspace. It was NOT searched.'
        end

        def outside_symlink_reason(real_target)
          "#{REASONS[:symlinkedDirectory]}: a symlinked directory pointing OUTSIDE the workspace " \
            "(#{real_target}). Symlinks are never followed, so its contents were NOT searched and are NOT " \
            'archived — the restored workspace will hold a dangling link. Archive the target separately, or ' \
            'confirm it holds no user work.'
        end

        def skipped_repo_reason(skipped_name)
          "#{REASONS[:skippedDirectory]}: a parent directory named '#{skipped_name}' is in skipDirs, " \
            'so this repository was NOT searched and will NOT be archived. Re-run discoverRepos with a ' \
            'narrower skipDirs if it holds user work.'
        end

        def depth_limit_reason(max_depth, count)
          noun = count == 1 ? 'subdirectory' : 'subdirectories'
          "#{REASONS[:depthLimit]}: the walk stopped at maxDepth=#{max_depth} with #{count} #{noun} " \
            'unexplored, so this search was NOT exhaustive. Raise maxDepth to search deeper.'
        end
      end

      # Breadth-first filesystem walker finding candidate repository directories.
      class DirectoryWalker
        REASONS = DiscoverConstants::UNREADABLE_REASONS

        def initialize(exec, workspace_root, skip_dirs, max_depth)
          @exec = exec
          @workspace_root = workspace_root
          @skip_dirs = skip_dirs
          @max_depth = max_depth
        end

        def walk(seeds)
          state = { repo_dirs: [], unreadable: [], queue: seeds.dup }
          visit_seed(state.fetch(:queue).shift, state) until state[:queue].empty?
          { repoDirs: state[:repo_dirs], unreadable: state[:unreadable] }
        end

        private

        def visit_seed(seed, state)
          entries = safe_entries(seed[:dir], state[:unreadable])
          return unless entries
          return if nominate_candidate?(seed, entries, state[:repo_dirs])

          check_symlinks(seed[:dir], entries, state[:unreadable])
          enqueue_children(seed, entries, state)
        end

        def safe_entries(dir, unreadable)
          DiscoverProbes.read_dir_entries(dir)
        rescue Errno::ENOENT, Errno::ENOTDIR
          nil
        rescue SystemCallError => e
          record_unreadable(unreadable, dir, "#{REASONS[:unreadableDirectory]}: #{e.message}")
          nil
        end

        def nominate_candidate?(seed, entries, repo_dirs)
          return false unless seed[:nominate]

          if entries.any? { |ent| ent[:name] == '.git' }
            repo_dirs << { dir: seed[:dir], depth: seed[:depth], bareCandidate: false }
            return false
          end
          return false unless DiscoverProbes.looks_like_bare_repo?(entries)

          repo_dirs << { dir: seed[:dir], depth: seed[:depth], bareCandidate: true }
          true
        end

        def check_symlinks(dir, entries, unreadable)
          entries.each do |ent|
            next unless ent[:symlink] && ent[:name] != '.git' && !@skip_dirs.include?(ent[:name])

            link_path = File.join(dir, ent[:name])
            reason = DiscoverProbes.describe_symlinked_directory(@exec, @workspace_root, link_path)
            record_unreadable(unreadable, link_path, reason) if reason
          end
        end

        def enqueue_children(seed, entries, state)
          descendable = entries.select { |ent| ent[:dir] && ent[:name] != '.git' }
          if seed[:depth] >= @max_depth
            record_depth_limit(seed[:dir], descendable.length, state[:unreadable])
            return
          end
          descendable.each { |ent| handle_child(seed, ent[:name], state) }
        end

        def record_depth_limit(dir, count, unreadable)
          return unless count.positive?

          record_unreadable(unreadable, dir, DiscoverProbes.depth_limit_reason(@max_depth, count))
        end

        def handle_child(seed, name, state)
          child = File.join(seed[:dir], name)
          if @skip_dirs.include?(name)
            probe_skipped(child, name, state[:unreadable])
          else
            state[:queue] << { dir: child, depth: seed[:depth] + 1, nominate: true }
          end
        end

        def probe_skipped(skipped_dir, skipped_name, unreadable)
          queue = [{ dir: skipped_dir, depth: 0 }]
          step_skipped(queue.shift, skipped_name, queue, unreadable) until queue.empty?
        end

        def step_skipped(item, skipped_name, queue, unreadable)
          entries = safe_entries(item[:dir], unreadable)
          return unless entries
          return record_skipped_repo(unreadable, item[:dir], skipped_name) if repo_marker?(entries)
          return if item[:depth] >= DiscoverConstants::SKIPPED_PROBE_DEPTH

          enqueue_subdirs(item, entries, queue)
        end

        def repo_marker?(entries)
          entries.any? { |ent| ent[:name] == '.git' } || DiscoverProbes.looks_like_bare_repo?(entries)
        end

        def record_skipped_repo(unreadable, dir, skipped_name)
          record_unreadable(unreadable, dir, DiscoverProbes.skipped_repo_reason(skipped_name))
        end

        def enqueue_subdirs(item, entries, queue)
          entries.each do |ent|
            next unless ent[:dir] && ent[:name] != '.git'

            queue << { dir: File.join(item[:dir], ent[:name]), depth: item[:depth] + 1 }
          end
        end

        def record_unreadable(unreadable, abs_path, reason)
          unreadable << { path: PathUtils.to_workspace_path(@workspace_root, abs_path) || '.', reason: }
        end
      end
    end
  end
end
