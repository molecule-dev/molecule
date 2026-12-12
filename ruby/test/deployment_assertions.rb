# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

module DeploymentAssertions
  def check_capabilities
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/deployment.mjs'))
    assert status.success?
    JSON.parse(output, symbolize_names: true).each do |spec, caps, error|
      check_deployment(spec, caps, error)
    end
  end

  def check_deployment(spec, caps, error)
    check = -> { Molecule::ModelHosting.assert_deployable(spec, caps, 'local') }
    if error
      assert_equal error, assert_raises(ArgumentError, &check).message
    else
      assert_nil check.call
    end
  end
end
