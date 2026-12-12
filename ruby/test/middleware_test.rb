# frozen_string_literal: true

require 'minitest/autorun'
require 'rack/mock'
require_relative '../lib/molecule'

class MiddlewareTest < Minitest::Test
  def test_swapping_a_bond_does_not_require_rebuilding_the_stack
    app = Molecule::Middleware.new(lambda do |env|
      [200, { 'content-type' => 'text/plain' }, [env.fetch('molecule.bond').require(:database).call]]
    end)
    request = Rack::MockRequest.new(app)
    %w[sqlite postgresql].each do |database|
      Molecule::Bond.bond(:database, -> { database })
      assert_equal database, request.get('/').body
    end
  ensure
    Molecule::Bond.unbond(:database)
  end
end
