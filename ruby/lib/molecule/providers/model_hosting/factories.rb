# frozen_string_literal: true

require_relative 'cloud_run'
require_relative 'docker'
require_relative 'koyeb'
require_relative 'modal'
require_relative 'runpod'

module Molecule
  module Providers
    # Lazy factories for all five model-hosting bond adapters.
    module ModelHosting
      FACTORIES = {
        'model-hosting-cloud-run' => [:'model-hosting', -> { CloudRun.new }],
        'model-hosting-docker' => [:'model-hosting', -> { Docker.new }],
        'model-hosting-koyeb' => [:'model-hosting', -> { Koyeb.new }],
        'model-hosting-modal' => [:'model-hosting', -> { Modal.new }],
        'model-hosting-runpod' => [:'model-hosting', -> { RunPod.new }]
      }.freeze
    end
  end
end
