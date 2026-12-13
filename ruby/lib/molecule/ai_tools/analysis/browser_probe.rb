# frozen_string_literal: true

require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Closed-world static detector for standalone Playwright probes that launch a browser and never close it.
        module BrowserProbe
          LAUNCH_RE = /
            (?<![\w$.])(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=
            \s*await\s+(?:([A-Za-z_$][\w$]*)\s*\.\s*)?(chromium|firefox|webkit)\s*\.\s*launch\s*\(
          /x

          SAFE_BROWSER_METHOD = %w[
            newPage newContext version isConnected contexts browserType on once off addListener
            removeListener removeAllListeners eventNames listenerCount rawListeners setMaxListeners
            getMaxListeners prependListener prependOnceListener startTracing stopTracing
          ].join('|')

          EXPLICIT_EXIT_RE = /\bprocess\s*\.\s*exit\s*\(/
          THROW_RE = /(?<![\w$.])throw\b/
          INDIRECT_CODE_RE = /\b(?:eval|new\s+Function)\s*\(|\bimport\s*\(/
          PERSISTENT_INTENT_RE = /
            \bsetInterval\s*\(|\bwhile\s*\(\s*true\s*\)|\bfor\s*\(\s*;\s*;\s*\)|
            \bprocess\s*\.\s*(?:on|once)\s*\(|
            \.\s*(?:connectOverCDP|launchServer|launchPersistentContext|connect)\s*\(|\.\s*listen\s*\(
          /x
          DISPOSAL_SCOPE_RE = /\b(?:await\s+)?using\s+[A-Za-z_$][\w$]*\s*=/
          ANY_CLEANUP_RE = /
            \.\s*(?:close|disconnect|dispose)\s*\(|
            [A-Za-z_$][\w$]*\s*\[\s*['"](?:close|disconnect|dispose)['"]\s*\]
          /x

          # Import provenance and cleanup-helper inspection for BrowserProbe.
          module Provenance
            CLEANUP_HINT_RE = /cleanup|teardown|close|dispose|shutdown|quit/i
            PLAYWRIGHT_PACKAGE = '(?:playwright-core|playwright|@playwright/test)'

            module_function

            def playwright_engine?(code, qualifier, engine)
              return !locally_declared?(code, engine) && named_binding?(code, engine) if qualifier.nil?

              !locally_declared?(code, qualifier) &&
                (named_binding?(code, qualifier) || namespace_binding?(code, qualifier))
            end

            def locally_declared?(code, name)
              /\b(?:const|let|var|function|class)\s+#{Support.escape_js_regexp(name)}(?![\w$])/.match?(code)
            end

            def named_binding?(code, name)
              import_re = /\bimport\s*\{([^}]*)\}\s*from\s*['"]#{PLAYWRIGHT_PACKAGE}['"]/
              req_re = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*['"]#{PLAYWRIGHT_PACKAGE}['"]\s*\)/
              [import_re, req_re].any? do |pattern|
                code.scan(pattern).any? { |match| match[0].to_s.split(',').any? { |part| part.strip == name } }
              end
            end

            def namespace_binding?(code, name)
              import_re = /\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*['"]#{PLAYWRIGHT_PACKAGE}['"]/
              req_re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*
                        require\s*\(\s*['"]#{PLAYWRIGHT_PACKAGE}['"]\s*\)/x
              code.scan(import_re).any? { |match| match[0] == name } ||
                code.scan(req_re).any? { |match| match[0] == name }
            end

            def imports_cleanup_helper?(code)
              import_hit = code.scan(/\bimport\s+([^;]*?)\s+from\s*['"]([^'"]+)['"]/).any? do |names, mod|
                CLEANUP_HINT_RE.match?(names.to_s) || CLEANUP_HINT_RE.match?(mod.to_s)
              end
              import_hit || code.scan(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/).any? do |match|
                CLEANUP_HINT_RE.match?(match[0])
              end
            end
          end

          module_function

          def standalone_browser_leak(source)
            return nil unless source.is_a?(String) && !source.strip.empty?

            code = Support.code_with_module_specifiers(source)
            return nil if excluded_probe_source?(code)

            find_leaking_launch(code)
          end

          def browser_probe_refusal(probe, budget_seconds, piped = nil)
            script = Support.fetch_key(probe, :script)
            variable = Support.fetch_key(probe, :variable)
            base = "`#{script}` binds the launched browser to `#{variable}`. This probe launches a browser " \
                   'and never closes it, so Node will stay alive after its last statement. Put the page work in ' \
                   "try { \u2026 } finally { await #{variable}.close() }, or use a Playwright test whose browser " \
                   'fixture is cleaned up by the runner. Run in the foreground it would hold this tool for its ' \
                   "whole #{budget_seconds} s budget and return nothing."
            return base unless piped

            "#{base} Its `| tail` pipe would also withhold its output until it exits: " \
              'run it without the pipe so its progress streams.'
          end

          def browser_probe_over_budget_advice(probe)
            script = Support.fetch_key(probe, :script)
            variable = Support.fetch_key(probe, :variable)
            "`#{script}` binds the launched browser to `#{variable}`. This probe launches a browser " \
              'and never closes it, so Node will stay alive after its last statement. It is not a bigger ' \
              'unit to split, and starting it in the background only moves the hang. Put the page work in ' \
              "try { \u2026 } finally { await #{variable}.close() }, or use a Playwright test whose browser " \
              'fixture is cleaned up by the runner.'
          end

          def excluded_probe_source?(code)
            EXPLICIT_EXIT_RE.match?(code) || top_level_throw?(code) || INDIRECT_CODE_RE.match?(code) ||
              PERSISTENT_INTENT_RE.match?(code) || DISPOSAL_SCOPE_RE.match?(code) ||
              ANY_CLEANUP_RE.match?(code) || Provenance.imports_cleanup_helper?(code)
          end

          def find_leaking_launch(code)
            code.enum_for(:scan, LAUNCH_RE).each do
              match = Regexp.last_match
              return { variable: match[1] } if leaking_launch_match?(code, match)
            end
            nil
          end

          def leaking_launch_match?(code, match)
            variable = match[1]
            return false if variable.to_s.empty? || match[3].to_s.empty?
            return false unless brace_depth_at(code, match.begin(0)).zero? && starts_line?(code, match.begin(0))
            return false unless Provenance.playwright_engine?(code, match[2], match[3])

            closed_world_references?(code, variable)
          end

          def closed_world_references?(code, variable)
            escaped = Support.escape_js_regexp(variable)
            total = code.scan(/(?<![\w$.])#{escaped}(?![\w$])/).length
            direct = code.scan(/(?<![\w$.])#{escaped}\s*\.\s*(?:#{SAFE_BROWSER_METHOD})\s*\(/).length
            total == direct + 1
          end

          def brace_depth_at(code, offset)
            depth = 0
            offset.times do |idx|
              char = code[idx]
              depth += 1 if char == '{'
              depth = [0, depth - 1].max if char == '}'
            end
            depth
          end

          def top_level_throw?(code)
            code.enum_for(:scan, THROW_RE).any? { brace_depth_at(code, Regexp.last_match.begin(0)).zero? }
          end

          def starts_line?(code, offset)
            (offset - 1).downto(0) do |idx|
              char = code[idx]
              return true if char == "\n"
              return false unless /\s/.match?(char)
            end
            true
          end
        end
      end
    end
  end
end
