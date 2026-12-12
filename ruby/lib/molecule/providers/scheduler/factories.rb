# frozen_string_literal: true

require_relative 'cloudflare'
require_relative 'default'
require_relative 'postgresql'

module Molecule
  module Providers
    # Lazy factories for scheduler providers.
    module Scheduler
      FACTORIES = {
        'scheduler-cloudflare' => [:scheduler, -> { Cloudflare.new }],
        'scheduler-default' => [:scheduler, -> { Default.new }],
        'scheduler-postgresql' => [:scheduler, -> { Postgresql.new }]
      }.freeze
    end
  end
end
