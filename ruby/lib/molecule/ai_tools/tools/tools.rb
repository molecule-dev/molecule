# frozen_string_literal: true

require_relative '../core/input_normalizer'
require_relative '../core/part2_bridge'
require_relative '../core/schemas'
require_relative 'edit_tool'
require_relative 'exec_tool'
require_relative 'file_context'
require_relative 'file_tools'
require_relative 'package_guards'
require_relative 'search_tools'
require_relative 'task_registry'
require_relative 'wait_tool'

module Molecule
  module Core
    module AiTools
      # Public tool factory and companion exports mirroring `src/tools.ts`.
      module Tools
        SUPPORTS_BACKGROUND_SCRIPT_PREPARATION = true
        BACKGROUND_SCRIPT_SHELL = ToolsInternal::ExecHelpers::BACKGROUND_SCRIPT_SHELL
        SPLIT_WORK_ADVICE = ToolsInternal::ExecHelpers::SPLIT_WORK_ADVICE
        SUITE_OVER_BUDGET_ADVICE = ToolsInternal::ExecHelpers::SUITE_OVER_BUDGET_ADVICE

        TOOL_HANDLERS = {
          list_files: ->(ctx, input) { ToolsInternal::FileTools.list_files(ctx, input) },
          read_file: ->(ctx, input) { ToolsInternal::FileTools.read_file(ctx, input) },
          write_file: ->(ctx, input) { ToolsInternal::FileTools.write_file(ctx, input) },
          edit_file: ->(ctx, input) { ToolsInternal::EditTool.edit_file(ctx, input) },
          search_files: ->(ctx, input) { ToolsInternal::SearchTools.search_files(ctx, input) },
          find_files: ->(ctx, input) { ToolsInternal::SearchTools.find_files(ctx, input) },
          create_directory: ->(ctx, input) { ToolsInternal::FileTools.create_directory(ctx, input) },
          rename_file: ->(ctx, input) { ToolsInternal::FileTools.rename_file(ctx, input) },
          delete_file: ->(ctx, input) { ToolsInternal::FileTools.delete_file(ctx, input) },
          exec_command: ->(ctx, input) { ToolsInternal::ExecTool.exec_command(ctx, input) },
          load_skill: ->(ctx, input) { ToolsInternal::SearchTools.load_skill(ctx, input) },
          wait_for_task: ->(ctx, input) { ToolsInternal::WaitTool.wait_for_task(ctx, input) },
          save_plan: ->(ctx, input) { ToolsInternal::SearchTools.save_plan(ctx, input) }
        }.freeze

        class << self
          def supports_background_script_preparation? = SUPPORTS_BACKGROUND_SCRIPT_PREPARATION
          alias supports_background_script_preparation supports_background_script_preparation?

          def read_playwright_run_report(backend, path, sanitize)
            ToolsInternal::TaskStateHelpers.read_playwright_run_report(backend, path, sanitize)
          end

          def task_stop_file(task_id) = ToolsInternal::TaskStateHelpers.task_stop_file(task_id)
          def task_stop_script(task_id) = ToolsInternal::TaskStateHelpers.task_stop_script(task_id)
          def task_stop_command(backend, task_id) = ToolsInternal::TaskStateHelpers.task_stop_command(backend, task_id)
          def molecule_dist_read_note(path) = ToolsInternal::PackageGuards.molecule_dist_read_note(path)

          def registered_task_log_command(task_id)
            ToolsInternal::TaskStateHelpers.registered_task_log_command(task_id)
          end

          def shell_installed_package_probe(run_fn = nil, &)
            ToolsInternal::PackageGuards.shell_installed_package_probe(run_fn, &)
          end

          def installed_package_write_refusal(path, probe = nil)
            ToolsInternal::PackageGuards.installed_package_write_refusal(path, probe)
          end

          def build_tools(backend, config = {})
            ctx = ToolsInternal::ToolContext.new(backend, config)
            inc = normalize_name_list(Support.lookup(config, :include))
            exc = normalize_name_list(Support.lookup(config, :exclude))
            Schemas::TOOL_SCHEMAS.each_with_object([]) do |(name, schema), tools|
              next if excluded_tool?(name.to_s, inc, exc)

              handler = TOOL_HANDLERS[name]
              next unless handler

              tools << build_one_tool(schema, ctx, handler)
            end
          end

          private

          def normalize_name_list(list)
            list.is_a?(Array) ? list.map(&:to_s) : nil
          end

          def excluded_tool?(name, inc, exc)
            (inc && !inc.include?(name)) || (exc&.include?(name) == true)
          end

          def build_one_tool(schema, ctx, handler)
            execute = InputNormalizer.guard_tool_execute(schema) { |input| handler.call(ctx, input) }
            { name: schema[:name], description: schema[:description], parameters: schema[:parameters], execute: }
          end
        end
      end
    end
  end
end
