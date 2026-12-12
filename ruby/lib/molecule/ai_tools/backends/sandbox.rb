# frozen_string_literal: true

require_relative '../core/part2_bridge'
require_relative '../core/utilities_redaction'
require_relative 'local'
require_relative 'sandbox_file_operations'

module Molecule
  module Core
    module AiTools
      module Backends
        # Optional batched file operations mixed into SandboxBackend when `sandbox.exec` exists.
        module SandboxBatchedFileOps
          def read_file_for_update(path, symlink_root = nil)
            @file_ops.read_file_for_update(path, symlink_root)
          end

          def write_file_and_check(path, content, command)
            @file_ops.write_file_and_check(path, content, command)
          end

          def replace_file_and_check(path, content, command, symlink_root = nil)
            @file_ops.replace_file_and_check(path, content, command, symlink_root)
          end
        end

        # Sandbox execution backend delegating to an isolated sandbox instance (`backends/sandbox.ts`).
        class SandboxBackend
          attr_reader :project_root

          def initialize(sandbox, project_root = '/workspace')
            @sandbox = sandbox
            @project_root = project_root
            return unless sandbox_has_exec?(sandbox)

            @file_ops = SandboxFileOperations.sandbox_file_operations(self)
            extend(SandboxBatchedFileOps)
          end

          def read_file(path)
            BackendAdapter.read_file(@sandbox, path)
          end

          def write_file(path, content)
            BackendAdapter.write_file(@sandbox, path, content)
          end

          def delete_file(path)
            BackendAdapter.delete_file(@sandbox, path)
          end

          def read_dir(path)
            BackendAdapter.read_dir(@sandbox, path)
          end

          def run(command, opts = nil)
            full_command = build_full_command(command, opts)
            timeout = Support.lookup(opts, :timeout)
            result = invoke_sandbox_exec(full_command, { timeout: })
            { stdout: Support.lookup(result, :stdout).to_s,
              stderr: Support.lookup(result, :stderr).to_s,
              exitCode: Support.fetch_opt(result, :exit_code, :exitCode, 1).to_i }
          end

          private

          def sandbox_has_exec?(sandbox)
            return true if sandbox.respond_to?(:exec)

            sandbox.is_a?(Hash) && (sandbox.key?(:exec) || sandbox.key?('exec'))
          end

          def invoke_sandbox_exec(command, opts)
            return @sandbox.exec(command, opts) if @sandbox.respond_to?(:exec)

            fn = Support.lookup(@sandbox, :exec)
            raise NoMethodError, 'Sandbox does not implement exec' unless fn.respond_to?(:call)

            fn.call(command, opts)
          end

          def build_full_command(command, opts)
            cwd = Support.lookup(opts, :cwd)
            anchored = cwd && !cwd.to_s.empty? ? "cd #{UtilitiesRedaction.shell_quote(cwd)} && #{command}" : command
            budget_ms = Support.fetch_opt(opts, :budget_ms, :budgetMs)
            budget_seconds = budget_ms.is_a?(Numeric) && budget_ms.positive? ? [1, (budget_ms / 1000.0).round].max : 0
            return anchored unless budget_seconds.positive?

            "o=$(mktemp); e=$(mktemp); timeout -k 5 #{budget_seconds} bash -c " \
              "#{UtilitiesRedaction.shell_quote(anchored)} > \"$o\" 2> \"$e\" < /dev/null; " \
              'c=$?; cat "$o"; cat "$e" >&2; rm -f "$o" "$e"; exit $c'
          end
        end

        # Factory for the sandbox execution backend (`create_sandbox_backend`).
        module Sandbox
          class << self
            def create_sandbox_backend(sandbox, project_root = '/workspace')
              SandboxBackend.new(sandbox, project_root)
            end
          end
        end
      end
    end
  end
end
