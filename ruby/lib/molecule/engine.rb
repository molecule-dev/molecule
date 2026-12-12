# frozen_string_literal: true

require_relative 'middleware/cors'

module Molecule
  # Mount the registry after the application has loaded its initializers.
  class Engine < Rails::Engine
    middleware.use Middleware::Cors

    initializer 'molecule.middleware' do |app|
      app.middleware.use Middleware
    end

    config.after_initialize { Bond.validate_bonds }
  end
end
