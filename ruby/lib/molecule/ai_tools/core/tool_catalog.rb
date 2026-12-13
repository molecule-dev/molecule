# frozen_string_literal: true

require 'json'
require_relative 'part2_bridge'

module Molecule
  module Core
    module AiTools
      # Dynamic loader tool hash whose `:description` reflects currently deferred tools on each read.
      class DeferredLoaderTool < Hash
        PARAMS = {
          type: 'object',
          properties: {
            names: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              description: 'Exact tool names to load together, for example ["git_push", "git_pull"].'
            }
          },
          required: %w[names]
        }.freeze

        def initialize(description_fn, execute_fn)
          super()
          @description_fn = description_fn
          @execute_fn = execute_fn
          self[:name] = 'load_tools'
          self[:parameters] = PARAMS
          self[:execute] = execute_fn
        end

        def name = 'load_tools'
        def description = @description_fn.call
        def parameters = PARAMS

        def execute(input = nil)
          @execute_fn.call(input)
        end

        def [](key)
          return @description_fn.call if [:description, 'description'].include?(key)

          super
        end

        def fetch(key, *, &)
          return @description_fn.call if [:description, 'description'].include?(key)

          super
        end

        def to_h
          { name: 'load_tools', description: @description_fn.call, parameters: PARAMS, execute: @execute_fn }
        end

        def to_json(*)
          { name: 'load_tools', description: @description_fn.call, parameters: PARAMS }.to_json(*)
        end
      end

      # Provider-independent deferred tool catalog exposing initial tools, loader, and loaded tools.
      class DeferredToolCatalog
        attr_reader :loader

        def initialize(options)
          @available_fn = Support.lookup(options, :available)
          @initial_names = Set.new(Array(Support.fetch_opt(options, :initial_names, :initialNames)).map(&:to_s))
          @loaded = Set.new(Array(Support.fetch_opt(options, :loaded_names, :loadedNames)).map(&:to_s))
          @on_load = Support.fetch_opt(options, :on_load, :onLoad)
          @loader = DeferredLoaderTool.new(method(:loader_description), method(:execute_load))
        end

        def select
          tools = available_tools
          by_name = tools.to_h { |tool| [tool_name(tool), tool] }
          initial = tools.select { |tool| @initial_names.include?(tool_name(tool)) }
          extras = @loaded.filter_map { |name| by_name[name] unless @initial_names.include?(name) }
          [*initial, @loader, *extras]
        end

        def [](key)
          case key.to_sym
          when :loader then @loader
          when :select then method(:select)
          end
        end

        private

        def available_tools
          Array(@available_fn.call).reject { |tool| tool_name(tool) == 'load_tools' }
        end

        def tool_name(tool)
          tool.is_a?(Hash) ? Support.lookup(tool, :name).to_s : tool.name.to_s
        end

        def tool_description(tool)
          tool.is_a?(Hash) ? Support.lookup(tool, :description).to_s : tool.description.to_s
        end

        def loader_description
          deferred = available_tools.reject { |tool| @initial_names.include?(tool_name(tool)) }
          list = deferred.map { |tool| "#{tool_name(tool)}: #{summary_sentence(tool_description(tool))}" }.join('; ')
          'Load additional tools by exact name before calling them. Loading only exposes their ' \
            "schemas; it does not run them. They remain available for later requests. Other tools: #{list}"
        end

        def summary_sentence(text)
          first = text.split(/\n|(?<=[.!?])\s/, 2).first.to_s
          first[0, 160]
        end

        def execute_load(input)
          names = input.is_a?(Hash) ? Support.lookup(input, :names) : nil
          return invalid_names_error unless valid_names_array?(names)

          refused = unavailable_names(names)
          return unavailable_error(refused) unless refused.empty?

          names.each { |name| @loaded.add(name) }
          @on_load&.call(@loaded.to_a)
          { loaded: names.uniq, message: 'Schemas loaded. Call these tools with their declared arguments.' }
        end

        def valid_names_array?(names)
          names.is_a?(Array) && !names.empty? && names.all?(String)
        end

        def unavailable_names(names)
          permitted = available_tools.to_set { |tool| tool_name(tool) }
          names.reject { |name| permitted.include?(name) }
        end

        def invalid_names_error
          { error: 'names must be a nonempty array of exact tool names. Nothing was loaded.' }
        end

        def unavailable_error(refused)
          { error: "Tools unavailable in the current mode: #{refused.join(', ')}. Nothing was loaded." }
        end
      end

      # Factory module for deferred tool catalogs.
      module ToolCatalog
        module_function

        def create_deferred_tool_catalog(options)
          DeferredToolCatalog.new(options)
        end
      end
    end
  end
end
