# frozen_string_literal: true

module Molecule
  # Mount the registry after the application has loaded its initializers.
  class Engine < Rails::Engine
    initializer 'molecule.middleware' do |app|
      app.middleware.use Middleware
    end

    config.after_initialize { Bond.validate_bonds }
  end
end
