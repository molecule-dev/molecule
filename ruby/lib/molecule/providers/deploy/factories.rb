# frozen_string_literal: true

require_relative 'rollout_default'
require_relative 'fly_providers'
require_relative 'sandbox'
require_relative 's3_target'

module Molecule
  module Providers
    # Lazy factories for deploy-rollout and deploy-target adapters.
    module Deploy
      FACTORIES = {
        'deploy-rollout-default' => [:'deploy-rollout', -> { RolloutDefault.new }],
        'deploy-target-s3' => [:'deploy-target', -> { S3Target.from_env }]
      }.freeze
    end
  end
end
