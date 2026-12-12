# frozen_string_literal: true

require 'minitest/autorun'
require_relative '../lib/molecule/providers'

class ProviderSelectionTest < Minitest::Test
  def teardown
    Molecule::Bond.reset
    Molecule::GitProvider.clear
  end

  def test_selection
    packages = %w[payments-capture http-fetch git-provider-github git-provider-gitlab]
    Molecule::Providers.install(packages.map { |name| "@molecule/api-#{name}" })
    assert_instance_of Molecule::Providers::HttpFetch, Molecule::HTTP.client
    assert_instance_of Molecule::Providers::PaymentsCapture, Molecule::Bond.require(:payments)
    assert_equal %w[github gitlab], Molecule::GitProvider.providers.map(&:id)
  end
end
