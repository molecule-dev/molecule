# frozen_string_literal: true

require_relative 'yaml_serializer'
require_relative 'common_steps'
require_relative 'workflows'

module Molecule
  module CI
    # Public facade for @molecule/api-ci-github-actions parity.
    module GitHubActions
      module_function

      def to_yaml(config) = YamlSerializer.to_yaml(config)
      def generate_workflow(config) = YamlSerializer.generate_workflow(config)
      def workflow_path(name) = YamlSerializer.workflow_path(name)
      def common_steps = CommonSteps
      def workflows = Workflows
    end
  end
end
