# frozen_string_literal: true

require_relative 'node_cron'
require_relative 'bullmq'

module Molecule
  module Providers
    # Lazy factories for cron providers.
    module Cron
      FACTORIES = {
        'cron-node-cron' => [:cron, -> { NodeCron.new }],
        'cron-bullmq' => [:cron, lambda {
          Bullmq.new(connection: { url: ENV.fetch('REDIS_URL', 'redis://localhost:6379') })
        }]
      }.freeze
    end
  end
end
