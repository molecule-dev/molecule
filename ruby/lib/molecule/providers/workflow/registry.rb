# frozen_string_literal: true

require_relative '../../i18n'

module Molecule
  module Providers
    module Workflow
      # Raised when a registered transition guard returns a falsy value.
      class WorkflowGuardRejectedError < StandardError
        attr_reader :instance_id, :action, :guard

        def initialize(instance_id, action, guard)
          @instance_id = instance_id
          @action = action
          @guard = guard
          message = Molecule::I18n.t(
            'workflow.error.guardRejected',
            { action:, instanceId: instance_id, guard: },
            default: "Transition '{{action}}' on instance '{{instanceId}}' was blocked by guard '{{guard}}'"
          )
          super(message)
        end
      end

      # Pluggable named registry for workflow guards, transition actions, and state hooks.
      module Registry
        @guards = {}
        @actions = {}
        @hooks = {}

        class << self
          def register_guard(key, handler = nil, &block)
            @guards[key.to_s] = handler || block
            nil
          end

          def register_action(key, handler = nil, &block)
            @actions[key.to_s] = handler || block
            nil
          end

          def register_hook(key, handler = nil, &block)
            @hooks[key.to_s] = handler || block
            nil
          end

          def get_guard(key) = @guards[key.to_s]
          def get_action(key) = @actions[key.to_s]
          def get_hook(key) = @hooks[key.to_s]

          def guard?(key) = @guards.key?(key.to_s)
          def action?(key) = @actions.key?(key.to_s)
          def hook?(key) = @hooks.key?(key.to_s)

          alias has_guard guard?
          alias has_action action?
          alias has_hook hook?

          def clear_workflow_handlers
            @guards.clear
            @actions.clear
            @hooks.clear
            nil
          end
        end
      end
    end
  end
end
