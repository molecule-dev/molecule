# frozen_string_literal: true

require 'json'
require_relative '../../registries/code_sandbox'
require_relative 'git_helper'

module Molecule
  module Providers
    module AgentRuntime
      # Internal marker raised when the caller's AbortSignal fires.
      class CancelledError < StandardError
        def initialize
          super('cancelled')
        end
      end

      # Shared validation, egress probing, redaction, and failure artifact helpers.
      module Shared
        REPO_DIR = GitHelper::REPO_DIR
        PROMPT_PATH = '/workspace/prompt.md'
        EGRESS_CANARY_HOST = 'example.com'
        GITHUB_REPO_URL_RE = %r{\Ahttps://github\.com/[\w.-]+/[\w.-]+(\.git)?\z}
        GITHUB_TOKEN_RE = /\A(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\z/
        PROBE_HOST_RE = /\A[a-z0-9.-]+\z/i
        TIMEOUT_RE = /timed? ?out|timeout|ETIMEDOUT/i
        TOKEN_ERR = 'GITHUB_TOKEN does not look like a GitHub token ' \
                    '(expected ghp_/gho_/ghu_/ghs_/github_pat_ followed by at least 20 more characters) — ' \
                    'refusing the run rather than placing a malformed credential into the sandbox.'

        module_function

        def validate_repo_and_token!(spec, env)
          repo_url = spec[:repoUrl].to_s
          unless GITHUB_REPO_URL_RE.match?(repo_url)
            raise 'repoUrl must be an https GitHub repo URL (https://github.com/owner/repo), ' \
                  "got: #{JSON.generate(repo_url[0, 100])}"
          end

          token = env['GITHUB_TOKEN'] || env[:GITHUB_TOKEN]
          raise TOKEN_ERR if token && !token.empty? && !GITHUB_TOKEN_RE.match?(token)
        end

        def assert_probe_safe_hosts!(hosts)
          hosts.each do |host|
            next if host.is_a?(String) && PROBE_HOST_RE.match?(host) && !host.include?('..')

            raise "allowedHosts entry #{JSON.generate(host.to_s[0, 100])} is not a bare hostname — " \
                  'refusing the run before it can reach the egress probe.'
          end
        end

        def assert_egress!(handle, allowed_hosts)
          canary = probe_host?(handle, EGRESS_CANARY_HOST)
          results = allowed_hosts.map { |host| probe_host?(handle, host) }
          failed = allowed_hosts.each_with_index.find { |_, idx| !results[idx] }&.first
          if failed
            raise "Egress pre-flight failed: #{failed} is on the run's allowlist but was not reachable — " \
                  'refusing to inject credentials into a sandbox whose network is not what the run assumed.'
          end
          return unless canary

          raise "Egress pre-flight failed: #{EGRESS_CANARY_HOST} is NOT on the run's allowlist " \
                'but was reachable — egress is not deny-by-default. Refusing to inject credentials.'
        end

        def probe_host?(handle, host)
          cmd = %(node -e "fetch('https://#{host}/').then(r => process.exit(0)).catch(() => process.exit(1))" ) \
                '--input-type=module 2>/dev/null'
          exec_code(handle.exec(cmd, { timeout: 15_000 })).zero?
        end

        def apply_and_verify_egress!(handle, allow_out)
          unless handle.respond_to?(:apply_network) || handle.respond_to?(:applyNetwork)
            raise 'sandbox provider cannot enforce per-run egress; refusing agent run'
          end

          handle.respond_to?(:apply_network) ? handle.apply_network(allow_out) : handle.applyNetwork(allow_out)
          assert_egress!(handle, allow_out)
        end

        def shell_quote(value) = "'#{value.to_s.gsub("'", "'\\\\''")}'"

        def write_prompt(handle, instructions)
          return handle.write_file(PROMPT_PATH, instructions) if handle.respond_to?(:write_file)

          handle.writeFile(PROMPT_PATH, instructions)
        end

        def redact(text, env)
          out = text.to_s.dup
          (env || {}).each_value { |val| out = out.gsub(val, '[REDACTED]') if val.is_a?(String) && val.length >= 8 }
          redact_generic_secrets(out)
        end

        def redact_generic_secrets(text)
          if defined?(Molecule::Core::AiTools) && Molecule::Core::AiTools.respond_to?(:redact_secrets)
            return Molecule::Core::AiTools.redact_secrets(text)
          end

          text
        end

        def timeout_error?(error) = TIMEOUT_RE.match?(error.is_a?(Exception) ? error.message : error.to_s)

        def aborted?(signal)
          return false if signal.nil?
          return signal.aborted? if signal.respond_to?(:aborted?)
          return signal.aborted if signal.respond_to?(:aborted)

          false
        end

        def abort_check!(signal)
          raise CancelledError if aborted?(signal)
        end

        def exec_code(res) = res[:exitCode] || res['exitCode'] || res[:exit_code] || 0
        def exec_stdout(res) = (res[:stdout] || res['stdout']).to_s
        def exec_stderr(res) = (res[:stderr] || res['stderr']).to_s

        def failure_status_and_label(error)
          return ['cancelled', 'cancelled by caller'] if error.is_a?(CancelledError)
          return ['timeout', 'task budget exhausted'] if timeout_error?(error)

          ['failed', 'run failed']
        end

        def failure_artifact(error, logs:, env:, sandbox_id:, compute_ms:)
          status, label = failure_status_and_label(error)
          raw_logs = "#{logs.join("\n")}\n[agent-run] #{label}: #{error.message}"
          out = { exitStatus: status, patch: '', logs: redact(raw_logs, env), computeMs: compute_ms }
          out[:sandboxId] = sandbox_id if sandbox_id
          out
        end

        def destroy_best_effort(provider, sandbox_id)
          provider.destroy(sandbox_id) if sandbox_id
        rescue StandardError
          nil
        end
      end
    end
  end
end
