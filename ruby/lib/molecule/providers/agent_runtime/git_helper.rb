# frozen_string_literal: true

require 'base64'
require 'securerandom'

module Molecule
  module Providers
    module AgentRuntime
      # In-sandbox GIT_ASKPASS staging, repo cloning, and patch collection helpers.
      module GitHelper
        REPO_DIR = '/workspace/repo'
        GIT_TOKEN_USERNAME = 'x-access-token'

        module_function

        def build_askpass_helper(token, random_hex: nil)
          path = "/tmp/.mol-git-askpass-#{random_hex || SecureRandom.hex(16)}"
          b64 = Base64.strict_encode64(askpass_script(token))
          {
            path:,
            stageCommand: "printf %s '#{b64}' | base64 -d > #{path} && chmod 700 #{path}",
            cleanupCommand: "rm -f #{path}"
          }
        end

        def askpass_script(token)
          [
            '#!/bin/sh', 'case "$1" in',
            "  Username*) printf %s #{Shared.shell_quote(GIT_TOKEN_USERNAME)} ;;",
            "  *) printf %s #{Shared.shell_quote(token)} ;;", 'esac', ''
          ].join("\n")
        end

        def clone_repo!(handle, spec, env, budget_ms:, random_hex: nil)
          token = (env['GITHUB_TOKEN'] || env[:GITHUB_TOKEN]).to_s
          askpass = token.empty? ? nil : build_askpass_helper(token, random_hex:)
          stage_askpass!(handle, askpass) if askpass
          run_clone!(handle, spec, env, askpass, budget_ms)
          checkout_branch!(handle, spec[:baseBranch], askpass_prefix(askpass), env) if spec[:baseBranch]
        ensure
          cleanup_askpass(handle, askpass)
        end

        def askpass_prefix(askpass)
          askpass ? "GIT_ASKPASS=#{Shared.shell_quote(askpass[:path])} GIT_TERMINAL_PROMPT=0 " : ''
        end

        def stage_askpass!(handle, askpass)
          res = handle.exec(askpass[:stageCommand], { timeout: 5_000 })
          raise 'failed to stage the git credential helper inside the sandbox' unless Shared.exec_code(res).zero?
        end

        def run_clone!(handle, spec, env, askpass, budget_ms)
          cmd = "#{askpass_prefix(askpass)}git clone --depth 1 #{Shared.shell_quote(spec[:repoUrl])} #{REPO_DIR}"
          clone = handle.exec(cmd, { timeout: [180_000, budget_ms].min })
          return if Shared.exec_code(clone).zero?

          raw = Shared.exec_stderr(clone).empty? ? Shared.exec_stdout(clone) : Shared.exec_stderr(clone)
          raise "clone failed: #{Shared.redact(raw, env)[0, 300]}"
        end

        def checkout_branch!(handle, branch, prefix, env)
          quoted = Shared.shell_quote(branch)
          cmd = "cd #{REPO_DIR} && #{prefix}git fetch --depth 1 origin #{quoted} && git checkout #{quoted}"
          res = handle.exec(cmd, { timeout: 120_000 })
          return if Shared.exec_code(res).zero?

          raise "checkout #{branch} failed: #{Shared.redact(Shared.exec_stderr(res), env)[0, 200]}"
        end

        def cleanup_askpass(handle, askpass)
          handle.exec(askpass[:cleanupCommand], { timeout: 5_000 }) if askpass
        rescue StandardError
          nil
        end

        def collect_patch(handle)
          cmd = "cd #{REPO_DIR} && git add -A && (git diff --cached --stat && git diff --cached)"
          extract_patch(Shared.exec_stdout(handle.exec(cmd, { timeout: 60_000 })))
        end

        def extract_patch(stdout)
          idx = stdout.to_s.index('diff --git ')
          return '' unless idx

          stdout[idx..].sub(/\n*\z/, "\n")
        end
      end
    end
  end
end
