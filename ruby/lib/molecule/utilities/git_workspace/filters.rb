# frozen_string_literal: true

require_relative 'hermetic'

module Molecule
  module Utilities
    module GitWorkspace
      # Content filter driver enumeration and neutralisation overrides.
      module Filters
        FILTER_REGEX = '^filter\\..*\\.(clean|smudge|process|required)$'

        module_function

        def configured_filter_drivers(exec, repo_path)
          args = ['config', '--name-only', '--get-regexp', FILTER_REGEX]
          result = Git.run_git_allow_fail(exec, args, repo_path)
          return [] unless Git.exit_code(result).zero?

          parse_drivers(Git.stdout_of(result))
        end

        def parse_drivers(stdout)
          drivers = []
          stdout.split("\n").each do |line|
            name = extract_driver_name(line.strip)
            drivers << name if name && !drivers.include?(name)
          end
          drivers
        end

        def extract_driver_name(key)
          last_dot = key.rindex('.')
          return nil unless key.start_with?('filter.') && last_dot && last_dot > 'filter.'.length

          key[('filter.'.length)...last_dot]
        end

        def filter_overrides(drivers)
          drivers.flat_map do |driver|
            [
              '-c', "filter.#{driver}.process=",
              '-c', "filter.#{driver}.clean=",
              '-c', "filter.#{driver}.smudge=",
              '-c', "filter.#{driver}.required=false"
            ]
          end
        end
      end

      # Observed bareness and working-tree layout inspection.
      module Layout
        module_function

        def read_repo_layout(exec, repo_dir)
          result = Git.run_git_allow_fail(exec, %w[rev-parse --absolute-git-dir --git-dir], repo_dir)
          return { error: Git.single_line_detail(result) } unless Git.exit_code(result).zero?

          abs_dir, spelling = Git.stdout_of(result).split("\n").map(&:strip)
          return { error: "git rev-parse --absolute-git-dir printed nothing for #{repo_dir}" } if abs_dir.to_s.empty?

          build_layout(exec, repo_dir, abs_dir, spelling.to_s)
        end

        def build_layout(exec, repo_dir, abs_dir, spelling)
          canonical = Shell.real_path(exec, repo_dir)
          bare = canonical.nil? ? spelling == '.' : abs_dir == canonical
          work_tree = bare ? [] : ['-c', 'core.bare=false', "--work-tree=#{repo_dir}"]
          detached = bare ? read_detached_work_tree(exec, repo_dir) : nil
          { layout: { gitDir: abs_dir, bare:, workTree: work_tree, detachedWorkTree: detached } }
        end

        def read_detached_work_tree(exec, repo_dir)
          res = Git.run_git_allow_fail(exec, %w[config --get core.worktree], repo_dir)
          return nil unless Git.exit_code(res).zero?

          val = Git.stdout_of(res).strip
          val.empty? ? nil : val
        end
      end

      # Hermetic NUL-delimited working-tree status reader.
      module Status
        module_function

        def parse_porcelain_z(stdout)
          records = stdout.split("\0")
          entries = []
          index = 0
          index = consume_porcelain_record(records, index, entries) while index < records.length
          entries
        end

        def consume_porcelain_record(records, index, entries)
          record = records[index]
          return index + 1 if record.to_s.empty?

          if rename_or_copy?(record) && index + 1 < records.length
            entries << "#{record} <- #{records[index + 1]}"
            return index + 2
          end
          entries << record
          index + 1
        end

        def rename_or_copy?(record)
          record.start_with?('R', 'C')
        end

        def read_status(exec, repo_dir, work_tree)
          drivers = Filters.configured_filter_drivers(exec, repo_dir)
          overrides = Filters.filter_overrides(drivers)
          args = work_tree + %w[status --porcelain -z --untracked-files=all]
          result = Git.run_git_allow_fail(exec, overrides + args, repo_dir)
          return { failure: { args:, original: result, retried: nil, drivers: } } unless Git.exit_code(result).zero?

          { status: { entries: parse_porcelain_z(Git.stdout_of(result)), overrides:, drivers: } }
        end

        def describe_status_failure(failure)
          orig = Git.single_line_detail(failure[:original])
          return "git status --porcelain failed: #{orig}" if failure[:retried].nil?

          retried = Git.single_line_detail(failure[:retried])
          "git status --porcelain failed (#{orig}), and failed again with the " \
            "content filter(s) #{failure[:drivers].join(', ')} disabled (#{retried})"
        end
      end
    end
  end
end
