# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-workflow.
  module Workflow
    extend Core

    bond_type 'workflow', error: "Workflow provider not configured. Bond one first using bond('workflow', provider)."

    def self.create_workflow(definition)
      provider.create_workflow(definition)
    end

    def self.get_workflow(workflow_id)
      provider.get_workflow(workflow_id)
    end

    def self.list_workflows
      provider.list_workflows
    end

    def self.start_instance(workflow_id, data = nil)
      provider.start_instance(workflow_id, data)
    end

    def self.get_instance(instance_id)
      provider.get_instance(instance_id)
    end

    def self.transition(instance_id, action, data = nil)
      provider.transition(instance_id, action, data)
    end

    def self.get_state(instance_id)
      provider.get_state(instance_id)
    end

    def self.get_history(instance_id)
      provider.get_history(instance_id)
    end

    def self.get_available_actions(instance_id)
      provider.get_available_actions(instance_id)
    end
  end
end
