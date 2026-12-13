# frozen_string_literal: true

require_relative 'server_default_express'
require_relative 'server_default_hono'
require_relative 'server_default_fastify'
require_relative 'server_default_nestjs'

module Molecule
  module Infrastructure
    # Namespace grouping Express, Hono, Fastify, and NestJS default server factories.
    module ServerDefault
    end
  end
end
