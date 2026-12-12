# frozen_string_literal: true

module Molecule
  # Expose the registry without resolving any providers before initialization.
  class Middleware
    def initialize(app)
      @app = app
    end

    def call(env)
      env['molecule.bond'] = Bond
      @app.call(env)
    end
  end
end
