# frozen_string_literal: true

require 'json'
require_relative 'shared'

module Molecule
  module Providers
    module AgentRuntime
      # JSON output and usage extraction helpers for the Claude Code CLI.
      module ClaudeCodeHelpers
        RUNTIME_ALLOWED_HOSTS = %w[
          api.anthropic.com
          github.com
          api.github.com
          codeload.github.com
          objects.githubusercontent.com
          registry.npmjs.org
        ].freeze
        DEFAULT_CLI_PACKAGE = '@anthropic-ai/claude-code@2.1.289'
        DEFAULT_MODEL = 'claude-sonnet-5-5'

        module_function

        def model_flag(model)
          model && !model.empty? ? "--model #{Shared.shell_quote(model)}" : ''
        end

        def parse_claude_json(stdout)
          text = stdout.to_s
          start = text.index('{')
          return {} unless start

          JSON.parse(text[start..], symbolize_names: true)
        rescue JSON::ParserError
          {}
        end

        def first_usage(cli)
          usage_from_model_usage(cli[:modelUsage]) || usage_from_flat(cli[:usage])
        end

        def positive_tokens?(entry, in_key, out_key)
          entry.is_a?(Hash) && ((entry[in_key] || 0) + (entry[out_key] || 0)).positive?
        end

        def usage_from_model_usage(model_usage)
          return nil unless model_usage.is_a?(Hash)

          entry = model_usage.values.find { |u| positive_tokens?(u, :inputTokens, :outputTokens) }
          return nil unless entry

          { inputTokens: entry[:inputTokens] || 0, outputTokens: entry[:outputTokens] || 0,
            cacheReadTokens: entry[:cacheReadInputTokens],
            cacheCreationTokens: entry[:cacheCreationInputTokens] }.compact
        end

        def usage_from_flat(usage)
          return nil unless positive_tokens?(usage, :input_tokens, :output_tokens)

          { inputTokens: usage[:input_tokens] || 0, outputTokens: usage[:output_tokens] || 0,
            cacheReadTokens: usage[:cache_read_input_tokens],
            cacheCreationTokens: usage[:cache_creation_input_tokens] }.compact
        end

        def env_value(env, key) = env[key] || env[key.to_sym]

        def agent_env(env)
          out = { 'ANTHROPIC_API_KEY' => env_value(env, 'ANTHROPIC_API_KEY').to_s,
                  'GITHUB_TOKEN' => env_value(env, 'GITHUB_TOKEN').to_s }
          %w[ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN].each do |key|
            val = env_value(env, key)
            out[key] = val unless val.to_s.empty?
          end
          out
        end

        def tail_chars(text, max_len) = text.length > max_len ? text[-max_len..] : text
      end

      # Execution helpers mixed into ClaudeCode runtime.
      module ClaudeCodeExecution
        private

        def preflight!(spec, opts, allow_out)
          Shared.abort_check!(opts[:signal])
          Shared.validate_repo_and_token!(spec, opts[:env] || {})
          Shared.assert_probe_safe_hosts!(allow_out)
        end

        def create_and_verify_sandbox!(ctx, allow_out)
          handle = ctx[:provider].create({ projectId: "agent-run-#{@now.call.to_s(36)}", env: {},
                                           labels: { 'molecule.agent-run' => '1' } })
          ctx[:sandbox_id] = handle.respond_to?(:id) ? handle.id : handle[:id]
          Shared.apply_and_verify_egress!(handle, allow_out)
          Shared.abort_check!(ctx[:opts][:signal])
          handle
        end

        def prepare_repo_and_cli!(handle, spec, opts)
          budget = (spec[:timeoutMs] || @defaults[:timeoutMs]) + @defaults[:setupSlackMs]
          GitHelper.clone_repo!(handle, spec, opts[:env] || {}, budget_ms: budget, random_hex: @random_hex)
          Shared.abort_check!(opts[:signal])
          install_cli!(handle, budget)
          Shared.abort_check!(opts[:signal])
        end

        def install_cli!(handle, budget)
          install = handle.exec("npm install -g #{Shared.shell_quote(@defaults[:cliPackage])}",
                                { timeout: [300_000, budget].min })
          return if Shared.exec_code(install).zero?

          raise "claude CLI install failed: #{Shared.redact_generic_secrets(Shared.exec_stderr(install))[0, 300]}"
        end

        def invoke_cli!(handle, ctx)
          spec = ctx[:spec]
          Shared.write_prompt(handle, spec[:instructions])
          cmd = build_cli_command(spec[:model] || @defaults[:defaultModel])
          res = handle.exec(cmd, { env: ClaudeCodeHelpers.agent_env(ctx[:opts][:env] || {}),
                                   timeout: remaining_deadline(ctx) })
          Shared.abort_check!(ctx[:opts][:signal])
          res
        end

        def remaining_deadline(ctx)
          [30_000, (ctx[:spec][:timeoutMs] || @defaults[:timeoutMs]) - (@now.call - ctx[:started])].max
        end

        def build_cli_command(model)
          flag = ClaudeCodeHelpers.model_flag(model)
          "cd #{Shared::REPO_DIR} && cat #{Shared::PROMPT_PATH} | " \
            "claude -p --output-format json #{flag} --dangerously-skip-permissions"
        end
      end

      # Unattended Claude Code CLI runtime executing inside an ephemeral cloud sandbox.
      class ClaudeCode
        include ClaudeCodeExecution

        RUNTIME_ALLOWED_HOSTS = ClaudeCodeHelpers::RUNTIME_ALLOWED_HOSTS

        class << self
          def create_provider(config = {}, **) = new(**config.transform_keys(&:to_sym), **)
          def provider = @provider ||= new
        end

        def initialize(sandbox_provider: nil, now: nil, random_hex: nil, **config)
          @sandbox_provider = sandbox_provider
          @now = now || -> { (Time.now.to_f * 1000).to_i }
          @random_hex = random_hex
          @defaults = {
            timeoutMs: config[:timeoutMs] || 600_000,
            cliPackage: config[:cliPackage] || ClaudeCodeHelpers::DEFAULT_CLI_PACKAGE,
            defaultModel: config[:defaultModel] || ClaudeCodeHelpers::DEFAULT_MODEL,
            setupSlackMs: config[:setupSlackMs] || 240_000
          }
        end

        def name = 'claude-code'

        def run(spec, opts)
          ctx = init_run_context(spec, opts)
          execute_run(ctx)
        rescue StandardError => e
          Shared.failure_artifact(e, logs: ctx[:logs], env: ctx[:opts][:env],
                                     sandbox_id: ctx[:sandbox_id], compute_ms: @now.call - ctx[:started])
        ensure
          Shared.destroy_best_effort(ctx[:provider], ctx[:sandbox_id]) if ctx
        end

        private

        def init_run_context(spec, opts)
          {
            spec: spec.transform_keys(&:to_sym), opts: opts.transform_keys(&:to_sym),
            provider: @sandbox_provider || Molecule::CodeSandbox.require_provider,
            started: @now.call, logs: [], sandbox_id: nil
          }
        end

        def execute_run(ctx)
          allow_out = (RUNTIME_ALLOWED_HOSTS + Array(ctx[:spec][:allowedHosts])).uniq
          preflight!(ctx[:spec], ctx[:opts], allow_out)
          handle = create_and_verify_sandbox!(ctx, allow_out)
          prepare_repo_and_cli!(handle, ctx[:spec], ctx[:opts])
          build_artifact(handle, invoke_cli!(handle, ctx), ctx)
        end

        def build_artifact(handle, agent, ctx)
          cli = ClaudeCodeHelpers.parse_claude_json(Shared.exec_stdout(agent))
          record_cli_log(cli, agent, ctx)
          assemble_artifact(handle, cli, agent, ctx)
        end

        def assemble_artifact(handle, cli, agent, ctx)
          status = cli[:is_error] || !Shared.exec_code(agent).zero? ? 'failed' : 'completed'
          out = { exitStatus: status, patch: GitHelper.collect_patch(handle),
                  logs: Shared.redact(ctx[:logs].join("\n"), ctx[:opts][:env]),
                  sandboxId: ctx[:sandbox_id], computeMs: @now.call - ctx[:started] }
          usage = ClaudeCodeHelpers.first_usage(cli)
          out[:usage] = usage if usage
          out
        end

        def record_cli_log(cli, agent, ctx)
          raw_line = cli[:result] || Shared.exec_stdout(agent)
          line = Shared.redact(ClaudeCodeHelpers.tail_chars(raw_line, 4000), ctx[:opts][:env])
          ctx[:logs] << line
          ctx[:opts][:onLog]&.call(line)
        rescue StandardError
          nil
        end
      end

      ClaudeCodeAgentRuntime = ClaudeCode
    end
  end
end
