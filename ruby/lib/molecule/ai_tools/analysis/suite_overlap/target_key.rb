# frozen_string_literal: true

require 'uri'
require_relative '../command_position'
require_relative '../support'

module Molecule
  module Core
    module AiTools
      module Analysis
        module SuiteOverlap
          # Extracts and normalizes suite target host keys from shell commands.
          module TargetKey
            NAMED_TARGET_RE = /(?:\b(?:HOST|BASE_URL|PLAYWRIGHT_BASE_URL|E2E_BASE_URL)|
                                 --variable\s+host)\s*=\s*['"]?([^\s'"|;&]+)/ix
            BARE_URL_RE = %r{https?://[^\s'"|;&]+}i
            SCHEME_RE = %r{\A[a-z][a-z0-9+.-]*://}i
            LOCAL_HOST_RE = /\A(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|\[::1\])\z/

            module_function

            def suite_command_target(command)
              text = SuiteOverlap.without_heredocs(Support.logical_command_text(command))
              named = NAMED_TARGET_RE.match(text)&.[](1) || BARE_URL_RE.match(text)&.[](0)
              return 'local' unless named

              normalize_target_value(named.strip)
            end

            def normalize_target_value(value)
              uri = URI.parse(SCHEME_RE.match?(value) ? value : "http://#{value}")
              host = uri.host.to_s.downcase
              return value.downcase if host.empty?
              return 'local' if LOCAL_HOST_RE.match?(host)

              format_host_port(uri, host)
            rescue URI::InvalidURIError
              value.downcase
            end

            def format_host_port(uri, host)
              uri.port && uri.port != uri.default_port ? "#{host}:#{uri.port}" : host
            end

            def playwright_command_target(command, last = nil)
              steps = CommandPosition.located_command_segments(command)
              runner = select_playwright_runner(steps, last)
              return suite_command_target(command) if runner.nil?

              inherited = inherited_env_steps(steps, runner)
              prefix = runner_env_prefix(command, runner)
              entries = [prefix] + inherited.reverse.map do |step|
                step.dig(:segment, :text) || step[:assignments].join(' ')
              end
              suite_command_target(entries.join('; '))
            end

            def select_playwright_runner(steps, last)
              runners = steps.select do |step|
                step.dig(:segment, :program) == 'playwright' && step[:segment][:args][0] == 'test'
              end
              last ? runners.last : runners.first
            end

            def inherited_env_steps(steps, runner)
              runner_idx = steps.index(runner)
              runner_scope = Array(runner[:shellScope])
              steps[0...runner_idx].select do |step|
                scope = Array(step[:shellScope])
                scope.each_with_index.all? { |item, idx| item == runner_scope[idx] } &&
                  (step[:segment].nil? || step[:segment][:program] == 'export')
              end
            end

            def runner_env_prefix(command, runner)
              if !runner[:start].nil? && !runner[:programOffset].nil?
                command[runner[:start]...runner[:programOffset]].to_s
              else
                runner[:assignments].join(' ')
              end
            end
          end
        end
      end
    end
  end
end
