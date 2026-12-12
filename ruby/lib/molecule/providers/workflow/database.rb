# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../../database'
require_relative '../../i18n'
require_relative 'registry'

module Molecule
  module Providers
    module Workflow
      # Row mappers and handler resolution helpers for the database workflow provider.
      module Helpers
        module_function

        def parse_maybe_json(value)
          value.is_a?(String) ? JSON.parse(value) : value
        end

        def to_workflow(row)
          { id: row['id'], name: row['name'], initialState: row['initialState'],
            states: parse_maybe_json(row['states']), createdAt: row['createdAt'], updatedAt: row['updatedAt'] }
        end

        def to_instance(row)
          { id: row['id'], workflowId: row['workflowId'], state: row['state'],
            data: parse_maybe_json(row['data']), createdAt: row['createdAt'], updatedAt: row['updatedAt'] }
        end

        def to_event(row)
          event = { id: row['id'], instanceId: row['instanceId'], action: row['action'],
                    fromState: row['fromState'], toState: row['toState'], createdAt: row['createdAt'] }
          parsed = parse_optional_json(row['data'])
          event[:data] = parsed unless parsed.nil?
          event
        end

        def parse_optional_json(raw)
          return nil if raw.nil? || raw == ''

          parse_maybe_json(raw)
        rescue JSON::ParserError
          nil
        end

        def resolve_guard(key)
          return nil if key.nil? || key.empty?

          msg = "Guard '{{guard}}' is referenced by this transition but no handler is registered. " \
                "Register it with registerGuard('{{guard}}', fn)."
          Registry.get_guard(key) || raise(error_text('workflow.error.guardNotRegistered', { guard: key }, msg))
        end

        def resolve_action(key)
          return nil if key.nil? || key.empty?

          msg = "Action handler '{{key}}' is referenced by this transition but no handler is registered. " \
                "Register it with registerAction('{{key}}', fn)."
          Registry.get_action(key) || raise(error_text('workflow.error.actionNotRegistered', { key: }, msg))
        end

        def resolve_hook(kind, key)
          return nil if key.nil? || key.empty?

          msg = "{{kind}} hook '{{key}}' is referenced by this state but no handler is registered. " \
                "Register it with registerHook('{{key}}', fn)."
          Registry.get_hook(key) || raise(error_text('workflow.error.hookNotRegistered', { kind:, key: }, msg))
        end

        def error_text(key, values, default) = Molecule::I18n.t(key, values, default:)
        def fetch(hash, key) = hash.key?(key) ? hash[key] : hash[key.to_s]
      end

      # Executes validated transitions, guards, hooks, actions, and event persistence.
      module TransitionRunner
        module_function

        def run(instance_row, workflow_row, action, data)
          states, current_state, transition_def = resolve_transition(workflow_row, instance_row['state'], action)
          context = build_context(instance_row, workflow_row, action, transition_def['target'], data)
          invoke_handlers(transition_def, current_state, states[transition_def['target']], context)
          persist_transition(instance_row, context, data)
        end

        def resolve_transition(workflow_row, state_name, action)
          states = Helpers.parse_maybe_json(workflow_row['states'])
          current = require_state(states, state_name)
          transition_def = require_action(current, state_name, action)
          [states, current, transition_def]
        end

        def require_state(states, state_name)
          return states[state_name] if states[state_name]

          raise Helpers.error_text('workflow.error.invalidState', { state: state_name },
                                   "State '{{state}}' not found in workflow definition")
        end

        def require_action(current, state_name, action)
          found = (current['transitions'] || {})[action.to_s]
          return found if found

          raise Helpers.error_text('workflow.error.invalidAction', { action:, state: state_name },
                                   "Action '{{action}}' is not available from state '{{state}}'")
        end

        def build_context(instance_row, workflow_row, action, to_state, data)
          existing = Helpers.parse_maybe_json(instance_row['data'])
          merged = data ? existing.merge(data.transform_keys(&:to_s)) : existing.dup
          { instanceId: instance_row['id'], workflowId: instance_row['workflowId'], action: action.to_s,
            fromState: instance_row['state'], toState: to_state, data: merged,
            workflow: Helpers.to_workflow(workflow_row) }
        end

        def invoke_handlers(transition_def, current_state, target_state, context)
          evaluate_guard(transition_def['guard'], context)
          on_exit = Helpers.resolve_hook('onExit', current_state['onExit'])
          action_fn = Helpers.resolve_action(transition_def['action'])
          on_enter = Helpers.resolve_hook('onEnter', target_state&.fetch('onEnter', nil))
          on_exit&.call(context)
          action_fn&.call(context)
          on_enter&.call(context)
        end

        def evaluate_guard(guard_key, context)
          guard_fn = Helpers.resolve_guard(guard_key)
          return unless guard_fn
          return if guard_fn.call(context)

          raise WorkflowGuardRejectedError.new(context[:instanceId], context[:action], guard_key)
        end

        def persist_transition(instance_row, context, raw_data)
          now = Time.now.utc.iso8601(3)
          update_instance(instance_row['id'], context, now)
          record_event(context, raw_data)
          { id: instance_row['id'], workflowId: instance_row['workflowId'], state: context[:toState],
            data: context[:data], createdAt: instance_row['createdAt'], updatedAt: now }
        end

        def update_instance(instance_id, context, now)
          Molecule::Database.update_by_id('workflow_instances', instance_id,
                                          { state: context[:toState], data: JSON.generate(context[:data]),
                                            updatedAt: now })
        end

        def record_event(context, raw_data)
          Molecule::Database.create('workflow_events',
                                    { instanceId: context[:instanceId], action: context[:action],
                                      fromState: context[:fromState], toState: context[:toState],
                                      data: raw_data ? JSON.generate(raw_data) : nil })
        end
      end

      # Database-backed workflow state machine using Molecule::Database DataStore.
      class Database
        def name = 'database'

        def create_workflow(definition)
          states = Helpers.fetch(definition, :states)
          result = Molecule::Database.create(
            'workflows',
            { name: Helpers.fetch(definition, :name),
              initialState: Helpers.fetch(definition, :initialState) || Helpers.fetch(definition, :initial_state),
              states: JSON.generate(states) }
          )
          Helpers.to_workflow(result.fetch(:data))
        end

        def get_workflow(workflow_id)
          row = Molecule::Database.find_by_id('workflows', workflow_id)
          row ? Helpers.to_workflow(row) : nil
        end

        def list_workflows
          rows = Molecule::Database.find_many('workflows', { orderBy: [{ field: 'createdAt', direction: 'desc' }] })
          rows.map { |row| Helpers.to_workflow(row) }
        end

        def start_instance(workflow_id, data = nil)
          workflow_row = require_workflow(workflow_id)
          result = Molecule::Database.create(
            'workflow_instances',
            { workflowId: workflow_id, state: workflow_row['initialState'], data: JSON.generate(data || {}) }
          )
          Helpers.to_instance(result.fetch(:data))
        end

        def get_instance(instance_id)
          row = Molecule::Database.find_by_id('workflow_instances', instance_id)
          row ? Helpers.to_instance(row) : nil
        end

        def transition(instance_id, action, data = nil)
          instance_row = require_instance(instance_id)
          workflow_row = require_workflow(instance_row['workflowId'])
          TransitionRunner.run(instance_row, workflow_row, action, data)
        end

        def get_state(instance_id) = require_instance(instance_id)['state']

        def get_history(instance_id)
          rows = Molecule::Database.find_many(
            'workflow_events',
            { where: [{ field: 'instanceId', operator: '=', value: instance_id }],
              orderBy: [{ field: 'createdAt', direction: 'asc' }] }
          )
          rows.map { |row| Helpers.to_event(row) }
        end

        def get_available_actions(instance_id)
          instance_row = require_instance(instance_id)
          workflow_row = require_workflow(instance_row['workflowId'])
          current_state = Helpers.parse_maybe_json(workflow_row['states'])[instance_row['state']]
          current_state ? (current_state['transitions'] || {}).keys : []
        end

        private

        def require_workflow(workflow_id)
          row = Molecule::Database.find_by_id('workflows', workflow_id)
          return row if row

          raise Helpers.error_text('workflow.error.workflowNotFound', { workflowId: workflow_id },
                                   "Workflow '{{workflowId}}' not found")
        end

        def require_instance(instance_id)
          row = Molecule::Database.find_by_id('workflow_instances', instance_id)
          return row if row

          raise Helpers.error_text('workflow.error.instanceNotFound', { instanceId: instance_id },
                                   "Workflow instance '{{instanceId}}' not found")
        end
      end
    end
  end
end
