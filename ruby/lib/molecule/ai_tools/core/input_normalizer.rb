# frozen_string_literal: true

require 'json'
require_relative 'part2_bridge'

module Molecule
  module Core
    module AiTools
      # Thrown from inside a handler when a refusal message is meant for the model verbatim.
      class ToolInputError < StandardError; end

      # Internal schema and alias helpers for InputNormalizer.
      module InputNormalizerHelpers
        PARAM_ALIASES = {
          'command' => %w[cmd shell script bash commandLine command_line run].freeze,
          'path' => %w[file filePath file_path filename file_name filepath target].freeze,
          'content' => %w[contents body text data source markdown fileContent file_content].freeze,
          'pattern' => %w[query regex search searchPattern search_pattern text].freeze,
          'old_path' => %w[from src source sourcePath source_path oldPath old].freeze,
          'new_path' => %w[to dest destination destinationPath destination_path newPath new].freeze,
          'name' => %w[skill skillName skill_name title planName plan_name].freeze,
          'cwd' => %w[dir directory workdir workingDirectory working_directory].freeze,
          'include' => %w[glob filePattern file_pattern].freeze
        }.freeze

        module_function

        def copy_raw_input(raw)
          return [{}, false] unless raw.is_a?(Hash)

          use_strings = raw.keys.any?(String) && raw.keys.none?(Symbol)
          [raw.dup, use_strings]
        end

        def schema_name(schema) = Support.lookup(schema, :name).to_s

        def schema_properties(schema)
          props = Support.lookup(Support.lookup(schema, :parameters), :properties)
          props.is_a?(Hash) ? props : {}
        end

        def schema_required(schema)
          Array(Support.lookup(Support.lookup(schema, :parameters), :required)).map(&:to_s)
        end

        def case_variants(key)
          camel = key.gsub(/_([a-z])/) { Regexp.last_match(1).upcase }
          snake = key.gsub(/([a-z0-9])([A-Z])/, '\1_\2').downcase
          [camel, snake].reject { |v| v == key }
        end

        def apply_aliases(input, declared, use_strings)
          declared_set = declared.to_set
          declared.each_with_object([]) do |key, aliased|
            next if Support.present_key?(input, key)

            pair = resolve_alias(input, key, declared_set, use_strings)
            aliased << pair if pair
          end
        end

        def resolve_alias(input, key, declared_set, use_strings)
          (case_variants(key) + (PARAM_ALIASES[key] || [])).each do |alias_name|
            next if declared_set.include?(alias_name) || !Support.present_key?(input, alias_name)

            write_key(input, key, Support.lookup(input, alias_name), use_strings)
            return "#{alias_name}→#{key}"
          end
          nil
        end

        def stringify_declared_strings(input, props, use_strings)
          props.each do |raw_key, spec|
            key = raw_key.to_s
            next unless Support.lookup(spec, :type) == 'string'

            val = Support.lookup(input, key)
            write_key(input, key, val.to_s, use_strings) if val.is_a?(Numeric) || val == true || val == false
          end
        end

        def write_key(input, key, value, use_strings)
          input[use_strings ? key : key.to_sym] = value
        end

        def find_missing_required(schema, input)
          schema_required(schema).select do |key|
            !Support.present_key?(input, key) || blank_required_string?(Support.lookup(input, key), key)
          end
        end

        def blank_required_string?(value, key)
          value.is_a?(String) && value.strip.empty? && key != 'content'
        end

        def visible_keys(input)
          input.keys.select { |k| k.is_a?(String) || k.is_a?(Symbol) }.map(&:to_s)
        end

        def build_example(required, props)
          required.to_h { |key| [key, "<#{Support.lookup(Support.lookup(props, key), :type) || 'value'}>"] }
        end
      end

      # Parameter-alias normalization and thrown-error guarding for AI tool handlers.
      module InputNormalizer
        PARAM_ALIASES = InputNormalizerHelpers::PARAM_ALIASES
        @warned = Set.new

        class << self
          def normalize_tool_input(schema, raw)
            input, use_strings = InputNormalizerHelpers.copy_raw_input(raw)
            props = InputNormalizerHelpers.schema_properties(schema)
            aliased = InputNormalizerHelpers.apply_aliases(input, props.keys.map(&:to_s), use_strings)
            InputNormalizerHelpers.stringify_declared_strings(input, props, use_strings)
            missing = InputNormalizerHelpers.find_missing_required(schema, input)
            warn_aliased(InputNormalizerHelpers.schema_name(schema), aliased)
            { input:, missing:, aliased: }
          end

          def missing_param_error(schema, input, missing)
            props = InputNormalizerHelpers.schema_properties(schema)
            sent = InputNormalizerHelpers.visible_keys(input)
            names = missing.map { |k| "\"#{k}\"" }.join(', ')
            example = InputNormalizerHelpers.build_example(InputNormalizerHelpers.schema_required(schema), props)
            "#{InputNormalizerHelpers.schema_name(schema)} needs " \
              "#{missing.length == 1 ? 'the parameter' : 'the parameters'} #{names}. " \
              "#{sent.empty? ? 'You sent no parameters. ' : "You sent: #{sent.join(', ')}. "}" \
              "Call it as #{JSON.generate(example)}. This is a parameter-name problem, not a broken tool — " \
              'retry the same call with the names above.'
          end

          def guard_tool_execute(schema, impl = nil, options = {}, &block)
            handler = impl || block
            redact = resolve_redactor(options)
            lambda do |raw = nil, *rest|
              norm = normalize_tool_input(schema, raw)
              invoke_guarded(schema, handler, norm, rest, redact)
            end
          end

          def guard_ai_tool(tool, options = {})
            schema = { name: tool_field(tool, :name), parameters: tool_field(tool, :parameters) }
            guarded = guard_tool_execute(schema, tool_field(tool, :execute), options)
            tool.merge(execute: guarded)
          end

          private

          def tool_field(tool, key)
            tool.is_a?(Hash) ? Support.lookup(tool, key) : tool.public_send(key)
          end

          def warn_aliased(name, aliased)
            return if aliased.empty?

            sig = "#{name}:#{aliased.join(',')}"
            return unless @warned.add?(sig)

            warn("[ai-tools] #{name} input normalized (#{aliased.join(', ')})")
          end

          def resolve_redactor(options)
            custom = Support.fetch_opt(options, :redact_error, :redactError)
            return custom if custom.respond_to?(:call)

            ->(msg) { defined?(Utilities) ? Utilities.redact_secrets(msg) : msg }
          end

          def invoke_guarded(schema, handler, norm, rest, redact)
            handler.call(norm[:input], *rest)
          rescue ToolInputError => e
            { error: e.message }
          rescue StandardError => e
            format_handler_error(schema, norm, e, redact)
          end

          def format_handler_error(schema, norm, error, redact)
            return { error: missing_param_error(schema, norm[:input], norm[:missing]) } unless norm[:missing].empty?

            sent = InputNormalizerHelpers.visible_keys(norm[:input]).join(', ')
            req = JSON.generate(InputNormalizerHelpers.schema_required(schema))
            { error: "#{InputNormalizerHelpers.schema_name(schema)} failed: #{redact.call(error.message.to_s)}. " \
                     "Parameters sent: #{sent.empty? ? '(none)' : sent}. " \
                     "This tool expects #{req} — check them and retry." }
          end
        end
      end
    end
  end
end
