# frozen_string_literal: true

require_relative 'shared'
require_relative 'pi/models'
require_relative 'pi/events'

module Molecule
  module Providers
    module AgentRuntime
      # Status evaluation, defaults, and command-line helpers for the Pi agent runtime.
      module PiRuntimeHelpers
        RUNTIME_ALLOWED_HOSTS = %w[
          github.com
          api.github.com
          codeload.github.com
          objects.githubusercontent.com
          registry.npmjs.org
        ].freeze
        DEFAULT_PI_CLI_PACKAGE = '@earendil-works/pi-coding-agent@1.0.0'
        PI_QUIET_ENV = { 'PI_OFFLINE' => '1', 'PI_SKIP_VERSION_CHECK' => '1', 'PI_TELEMETRY' => '0' }.freeze
        NODE_CHECK_CMD = 'node -e "const [a,b]=process.versions.node.split(\'.\').map(Number);' \
                         'process.exit(a>22||(a===22&&b>=19)?0:1)"'

        module_function

        def build_defaults(config)
          {
            timeoutMs: config.fetch(:timeoutMs, 600_000),
            cliPackage: config.fetch(:cliPackage, DEFAULT_PI_CLI_PACKAGE),
            defaultModel: config.fetch(:defaultModel, 'claude-sonnet-5-5'),
            setupSlackMs: config.fetch(:setupSlackMs, 240_000),
            approveProjectFiles: config[:approveProjectFiles] == true,
            tools: config[:tools],
            modelMap: PiModels::DEFAULT_MODEL_MAP.merge((config[:modelMap] || {}).transform_keys(&:to_s)),
            providers: PiModels::PI_PROVIDERS.merge((config[:providers] || {}).transform_keys(&:to_s))
          }
        end

        def pi_command(resolved, defaults)
          parts = ['pi', '--mode json', '--no-session', '--offline',
                   defaults[:approveProjectFiles] ? '--approve' : '--no-approve',
                   "--model #{Shared.shell_quote(resolved[:qualified])}"]
          parts << "--tools #{Shared.shell_quote(defaults[:tools].join(','))}" if defaults[:tools]&.any?
          parts.join(' ')
        end

        def resolve_exit_status(events, agent_code:, elapsed:, deadline:, resolved:)
          logs = []
          status = base_status(events, agent_code, elapsed, deadline, logs)
          expected = "#{resolved[:provider]}/#{PiModels.strip_thinking(resolved[:model])}"
          wrong = events[:answeredBy].reject { |who| who == expected }
          unless wrong.empty?
            status = 'failed'
            logs << "[agent-run] pi answered with #{wrong.join(', ')}, not the requested #{resolved[:qualified]}"
          end
          [status, logs]
        end

        def base_status(events, agent_code, elapsed, deadline, logs)
          unless events[:settled]
            logs << "[agent-run] pi ended before agent_settled (exit #{agent_code})"
            return elapsed >= deadline - 1000 ? 'timeout' : 'failed'
          end
          return 'cancelled' if events[:lastStopReason] == 'aborted'
          return 'failed' if failed_settled?(events, agent_code)

          'completed'
        end

        def failed_settled?(events, agent_code)
          events[:lastStopReason] == 'error' || events[:lastStopReason].nil? ||
            !events[:retryFailure].nil? || !agent_code.zero?
        end

        def tail_chars(text, max_len) = text.length > max_len ? text[-max_len..] : text
      end

      # Sandbox preparation and artifact formatting methods mixed into Pi.
      module PiExecution
        private

        def preflight!(spec, opts)
          env = opts[:env] || {}
          Shared.abort_check!(opts[:signal])
          Shared.validate_repo_and_token!(spec, env)
          resolved, key = resolve_model_and_key!(spec, env)
          allow_out = ([resolved[:access][:host]] + Pi::RUNTIME_ALLOWED_HOSTS + Array(spec[:allowedHosts])).uniq
          Shared.assert_probe_safe_hosts!(allow_out)
          [resolved, key, allow_out]
        end

        def resolve_model_and_key!(spec, env)
          model_id = spec[:model].to_s.empty? ? @defaults[:defaultModel] : spec[:model]
          resolved = PiModels.resolve_pi_model(model_id, @defaults[:modelMap], @defaults[:providers])
          [resolved, fetch_model_key!(resolved, env)]
        end

        def fetch_model_key!(resolved, env)
          key_env = resolved[:access][:keyEnv]
          key = env[key_env] || env[key_env.to_sym]
          return key unless key.to_s.empty?

          raise "#{key_env} is missing from opts.env — Pi needs it to call " \
                "#{resolved[:provider]} (#{resolved[:qualified]})."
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
          check_node_and_install!(handle, budget)
          Shared.abort_check!(opts[:signal])
        end

        def check_node_and_install!(handle, budget)
          node_check = handle.exec(PiRuntimeHelpers::NODE_CHECK_CMD, { timeout: 15_000 })
          raise 'pi CLI needs Node.js >= 22.19 in the sandbox image.' unless Shared.exec_code(node_check).zero?

          cmd = "npm install -g --ignore-scripts #{Shared.shell_quote(@defaults[:cliPackage])}"
          install = handle.exec(cmd, { timeout: [300_000, budget].min })
          return if Shared.exec_code(install).zero?

          raise "pi CLI install failed: #{Shared.redact_generic_secrets(Shared.exec_stderr(install))[0, 300]}"
        end

        def invoke_pi!(handle, ctx)
          Shared.write_prompt(handle, ctx[:spec][:instructions])
          deadline = remaining_deadline(ctx)
          agent_started = @now.call
          agent = handle.exec(pi_shell_cmd(ctx[:resolved]), { env: pi_exec_env(ctx), timeout: deadline })
          Shared.abort_check!(ctx[:opts][:signal])
          [agent, @now.call - agent_started, deadline]
        end

        def remaining_deadline(ctx)
          [30_000, (ctx[:spec][:timeoutMs] || @defaults[:timeoutMs]) - (@now.call - ctx[:started])].max
        end

        def pi_shell_cmd(resolved)
          "cd #{Shared::REPO_DIR} && cat #{Shared::PROMPT_PATH} | #{PiRuntimeHelpers.pi_command(resolved, @defaults)}"
        end

        def pi_exec_env(ctx)
          PiRuntimeHelpers::PI_QUIET_ENV.merge(ctx[:resolved][:access][:keyEnv] => ctx[:model_key])
        end

        def record_event_logs(events, agent, ctx)
          env = ctx[:opts][:env]
          events[:lines].each { |line| emit_log(ctx, Shared.redact(line, env)) }
          emit_text_and_anomalies(events, agent, ctx, env)
        end

        def emit_text_and_anomalies(events, agent, ctx, env)
          unless events[:lastText].empty?
            emit_log(ctx, Shared.redact(PiRuntimeHelpers.tail_chars(events[:lastText], 4000), env))
          end
          if events[:unparsed].positive?
            emit_log(ctx, "[agent-run] #{events[:unparsed]} non-JSON stdout record(s) ignored")
          end
          return if events[:sawSessionHeader]

          err_tail = PiRuntimeHelpers.tail_chars(Shared.redact(Shared.exec_stderr(agent), env), 1000)
          emit_log(ctx, "[agent-run] pi wrote no session header: #{err_tail}")
        end

        def emit_log(ctx, line)
          ctx[:logs] << line
          ctx[:opts][:onLog]&.call(line)
        rescue StandardError
          nil
        end
      end

      # Unattended Pi coding-agent runtime executing inside an ephemeral cloud sandbox.
      class Pi
        include PiExecution

        RUNTIME_ALLOWED_HOSTS = PiRuntimeHelpers::RUNTIME_ALLOWED_HOSTS
        DEFAULT_PI_CLI_PACKAGE = PiRuntimeHelpers::DEFAULT_PI_CLI_PACKAGE
        PI_PROVIDERS = PiModels::PI_PROVIDERS
        DEFAULT_MODEL_MAP = PiModels::DEFAULT_MODEL_MAP

        class << self
          def create_provider(config = {}, **) = new(**config.transform_keys(&:to_sym), **)
          def provider = @provider ||= new
          def split_jsonl_records(text) = PiEvents.split_jsonl_records(text)
          def summarize_pi_events(stdout) = PiEvents.summarize_pi_events(stdout)

          def resolve_pi_model(id, model_map = DEFAULT_MODEL_MAP, providers = PI_PROVIDERS)
            PiModels.resolve_pi_model(id, model_map, providers)
          end
        end

        def initialize(sandbox_provider: nil, now: nil, random_hex: nil, **config)
          @sandbox_provider = sandbox_provider
          @now = now || -> { (Time.now.to_f * 1000).to_i }
          @random_hex = random_hex
          @defaults = PiRuntimeHelpers.build_defaults(config)
        end

        def name = 'pi'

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
          ctx[:resolved], ctx[:model_key], allow_out = preflight!(ctx[:spec], ctx[:opts])
          handle = create_and_verify_sandbox!(ctx, allow_out)
          prepare_repo_and_cli!(handle, ctx[:spec], ctx[:opts])
          agent, elapsed, deadline = invoke_pi!(handle, ctx)
          build_artifact(handle, agent, elapsed, deadline, ctx)
        end

        def build_artifact(handle, agent, elapsed, deadline, ctx)
          events = PiEvents.summarize_pi_events(Shared.exec_stdout(agent))
          record_event_logs(events, agent, ctx)
          status, extra = PiRuntimeHelpers.resolve_exit_status(
            events, agent_code: Shared.exec_code(agent), elapsed:, deadline:, resolved: ctx[:resolved]
          )
          extra.each { |line| emit_log(ctx, line) }
          assemble_artifact(handle, events, status, ctx)
        end

        def assemble_artifact(handle, events, status, ctx)
          out = { exitStatus: status, patch: GitHelper.collect_patch(handle),
                  logs: Shared.redact(ctx[:logs].join("\n"), ctx[:opts][:env]),
                  sandboxId: ctx[:sandbox_id], computeMs: @now.call - ctx[:started] }
          out[:usage] = events[:usage] if events[:usage]
          out
        end
      end

      PiAgentRuntime = Pi
    end
  end
end
