# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/payments'

class PaymentsTest < Minitest::Test
  API = Molecule::Payments

  def test_status_and_redirects
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/payments.mjs'))
    assert status.success?
    check_fixture(JSON.parse(output))
  end

  def check_fixture(fixture)
    assert_equal fixture.fetch('active'), fixture.fetch('statuses').map(&API.method(:active_status?))
    assert_equal fixture.fetch('tagged'), fixture.fetch('errors').map(&API.method(:config_not_configured_error?))
    fixture.fetch('redirects').each { |item| compare(item, fixture.fetch('paths')) }
  end

  def compare(item, paths)
    env = item.fetch('env')
    result = API.resolve_checkout_redirect_urls(provider: item.fetch('provider'),
                                                session_id_token: item.fetch('sessionIdToken'), env: env)
    assert_equal item.fetch('checkout'), result.transform_keys(&:to_s)
    assert_equal(item.fetch('billing'), paths.map { |path| API.resolve_billing_portal_return_url(path, env: env) })
  end
end
