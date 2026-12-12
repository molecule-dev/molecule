# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/middleware/validation'

class RequestValidationTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/validation.mjs'))
  raise 'Published validation unavailable' unless status.success?

  REF = JSON.parse(output)
  API = Molecule::Middleware::Validation
  SCHEMAS = { params: API::ID_PARAM, body: API::PAGINATION, query: API::SEARCH_QUERY }.freeze

  def test_responses
    values = [API.paginated(['x'], 31, 2, 10), API.paginated([], 0, 1, 20), API.error('bad'), API.error('bad', [])]
    assert_equal REF['responses'], JSON.parse(JSON.generate(values))
  end

  def test_requests
    REF.fetch('rows').each do |row|
      status, _, body = run_case(row)
      assert_equal row['status'], status, row.inspect
      assert_equal row['body'], JSON.parse(body.join), row.inspect
    end
  end

  def run_case(row)
    kind = row.fetch('kind').to_sym
    request = { kind => row['input'] }
    middleware = API.new({ kind => SCHEMAS.fetch(kind) }, **options(row))
    middleware.call(request) { [200, {}, [JSON.generate(API.success(request[kind]))]] }
  end

  def options(row)
    return {} unless row['custom']

    { status: 422, body: ->(errors) { { fields: errors.map { |e| e[:field] } } } }
  end
end
