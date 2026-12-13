# frozen_string_literal: true

require 'uri'

module Molecule
  module Core
    module AiTools
      # Shared option/hash lookup helpers used across Part 1 modules.
      module Support
        module_function

        def lookup(hash, *keys)
          return nil unless hash.is_a?(Hash)

          keys.each do |key|
            return hash[key] if hash.key?(key)

            str = key.to_s
            return hash[str] if hash.key?(str)

            sym = str.to_sym
            return hash[sym] if hash.key?(sym)
          end
          nil
        end

        def present_key?(hash, key)
          return false unless hash.is_a?(Hash)

          str = key.to_s
          sym = str.to_sym
          (hash.key?(sym) && !hash[sym].nil?) || (hash.key?(str) && !hash[str].nil?)
        end

        def fetch_opt(hash, snake, camel, default = nil)
          return default unless hash.is_a?(Hash)

          [snake, camel, snake.to_s, camel.to_s].each do |key|
            return hash[key] if hash.key?(key) && !hash[key].nil?
          end
          default
        end

        def fetch_bool_opt(hash, snake, camel, default)
          return default unless hash.is_a?(Hash)

          [snake, camel, snake.to_s, camel.to_s].each do |key|
            return hash[key] if hash.key?(key) && !hash[key].nil?
          end
          default
        end

        def numeric_value(val)
          return val.to_f if val.is_a?(Numeric) && val.to_f.finite?
          return nil unless val.is_a?(String) && !val.strip.empty?

          parsed = Float(val)
          parsed.finite? ? parsed : nil
        rescue ArgumentError
          nil
        end

        def posix_resolve(base, target = nil)
          raw = target.nil? ? base.to_s : join_posix(base.to_s, target.to_s)
          normalize_posix(raw)
        end

        def join_posix(base, target)
          target.start_with?('/') ? target : "#{base}/#{target}"
        end

        def normalize_posix(path)
          leading = path.start_with?('/')
          parts = path.split('/').each_with_object([]) { |seg, acc| apply_posix_segment(acc, seg, leading) }
          joined = parts.join('/')
          return leading ? "/#{joined}" : joined unless joined.empty?

          leading ? '/' : '.'
        end

        def apply_posix_segment(parts, seg, leading)
          return if seg.empty? || seg == '.'
          return parts << seg unless seg == '..'

          if parts.any? && parts.last != '..'
            parts.pop
          elsif !leading
            parts << '..'
          end
        end
      end

      # Lightweight fallbacks when Part 2 analysis/playwright modules are not yet loaded.
      module Part2Fallbacks
        DURATION_RE = /\A(\d+(?:\.\d+)?)([smhd]?)\z/
        DURATION_MULT = { '' => 1.0, 's' => 1.0, 'm' => 60.0, 'h' => 3600.0, 'd' => 86_400.0 }.freeze
        FAILURE_GROUPS = [
          /\b(?:\w*Error|AssertionError):/, /^\s*Locator:/,
          /^\s*[-+]?\s*Expected\b/, /^\s*[-+]?\s*Received\b/, /^\s*(?:- )?waiting for\b/
        ].freeze

        module_function

        def without_heredocs(command)
          command.gsub(/<<-?\s*(['"]?)(\w+)\1[\s\S]*?\n\s*\2\b/, ' ')
        end

        def duration_seconds(word)
          match = DURATION_RE.match(word.to_s)
          return nil unless match

          match[1].to_f * DURATION_MULT.fetch(match[2])
        end

        def bounded_failure_text(text, limit)
          plain = text.gsub(%r{\e\[[0-?]*[ -/]*[@-~]}, '')
          return plain if plain.length <= limit

          assemble_bounded_failure(plain.split("\n", -1), limit)
        end

        def assemble_bounded_failure(lines, limit)
          notice = "\n… [failure details truncated]"
          indexes = critical_line_indexes(lines)
          critical = format_critical_lines(lines, indexes, limit - notice.length)
          context = format_context_lines(lines, indexes, limit - critical.length - notice.length - 1)
          critical + (context.empty? ? '' : "\n#{context}") + notice
        end

        def critical_line_indexes(lines)
          selected = []
          FAILURE_GROUPS.each do |pattern|
            idx = lines.index { |line| pattern.match?(line) }
            selected << idx if idx && !selected.include?(idx)
          end
          selected.sort
        end

        def format_critical_lines(lines, indexes, budget)
          line_limit = [1, (budget / [1, indexes.length].max) - 1].max
          indexes.map do |idx|
            line = lines[idx]
            line.length <= line_limit ? line : "#{line[0, [0, line_limit - 1].max]}…"
          end.join("\n")
        end

        def format_context_lines(lines, indexes, room)
          return '' if room <= 0

          lines.each_with_index.reject { |_, i| indexes.include?(i) }.map(&:first).join("\n").strip[0, room] || ''
        end

        def suite_command_target(command)
          text = without_heredocs(command.to_s)
          match = /(?:\b(?:HOST|BASE_URL|PLAYWRIGHT_BASE_URL|E2E_BASE_URL)|--variable\s+host)\s*=\s*['"]?([^\s'"|;&]+)/i
                  .match(text)
          raw = match ? match[1] : text[%r{https?://[^\s'"|;&]+}i]
          return 'local' unless raw

          parse_target_host(raw.strip)
        end

        def parse_target_host(value)
          uri_str = value.match?(%r{\A[a-z][a-z0-9+.-]*://}i) ? value : "http://#{value}"
          uri = URI.parse(uri_str)
          host = uri.host.to_s.downcase
          return 'local' if host.empty? || /\A(?:localhost|127\.0\.0\.1|0\.0\.0\.0|::1|\[::1\])\z/.match?(host)

          uri.port && uri.port != uri.default_port ? "#{host}:#{uri.port}" : host
        rescue URI::InvalidURIError
          value.downcase
        end
      end

      # Dynamic dispatch bridge to Part 2 (`Analysis::*` and `Playwright::*`) with graceful fallback.
      module Part2Bridge
        CUT_AT_BUDGET = 'cut_at_budget'
        PLAYWRIGHT_REPORT_ENV = 'PLAYWRIGHT_JSON_OUTPUT_FILE'
        PLAYWRIGHT_REPORT_SUFFIX = '.playwright.json'
        MODULE_ALIASES = { PlaywrightReport: :Report, Report: :PlaywrightReport }.freeze

        @hooks = {}

        class << self
          attr_reader :hooks

          def register(name, callable = nil, &block)
            @hooks[name.to_sym] = callable || block
          end

          def call_part2(namespace, mod_name, method_name, *args, **kwargs)
            hook = @hooks[method_name.to_sym]
            return invoke_callable(hook, args, kwargs) if hook

            target, resolved_method = resolve_target(namespace, mod_name, method_name)
            return invoke_target(target, resolved_method, args, kwargs) if target

            yield if block_given?
          end

          def constant_part2(namespace, mod_name, const_name, fallback)
            mod = resolve_module(namespace, mod_name)
            return mod.const_get(const_name, false) if mod&.const_defined?(const_name, false)
            return AiTools.const_get(const_name, false) if AiTools.const_defined?(const_name, false)

            fallback
          end

          private

          def resolve_module(namespace, mod_name)
            candidate_namespaces(namespace).each do |ns_name|
              mod = lookup_in_namespace(ns_name, mod_name)
              return mod if mod
            end
            nil
          end

          def candidate_namespaces(namespace)
            alt = namespace == :Analysis ? :Playwright : :Analysis
            [namespace, alt]
          end

          def lookup_in_namespace(ns_name, mod_name)
            return nil unless AiTools.const_defined?(ns_name, false)

            ns = AiTools.const_get(ns_name, false)
            return ns if mod_name.nil?

            [mod_name, MODULE_ALIASES[mod_name]].compact.each do |name|
              return ns.const_get(name, false) if ns.const_defined?(name, false)
            end
            nil
          end

          def resolve_target(namespace, mod_name, method_name)
            candidates = candidate_methods(method_name)
            [resolve_module(namespace, mod_name), AiTools].compact.each do |mod|
              found = candidates.find { |name| mod.respond_to?(name) }
              return [mod, found] if found
            end
            [nil, nil]
          end

          def candidate_methods(method_name)
            raw = method_name.to_s
            stripped = raw.delete_prefix('is_').delete_suffix('?')
            [method_name.to_sym, :"#{raw}?", :"#{stripped}?", stripped.to_sym].uniq
          end

          def invoke_callable(callable, args, kwargs)
            kwargs.empty? ? callable.call(*args) : callable.call(*args, **kwargs)
          end

          def invoke_target(target, method_name, args, kwargs)
            kwargs.empty? ? target.public_send(method_name, *args) : target.public_send(method_name, *args, **kwargs)
          end
        end
      end
    end
  end
end
