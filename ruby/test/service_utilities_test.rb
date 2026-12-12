# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'tmpdir'
require_relative '../lib/molecule/utilities/staging_state'
require_relative '../lib/molecule/utilities/breach_check'

class ServiceUtilitiesTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/service_utilities.mjs'))
  raise 'Published utilities unavailable' unless status.success?

  REF = JSON.parse(output)
  Breach = Molecule::BreachCheck
  Response = Data.define(:code, :message, :body)

  def test_semantic
    path = File.join(__dir__, 'reference/semantic_search.rb')
    output, status = Open3.capture2(RbConfig.ruby, path, stdin_data: JSON.generate(REF['documents']))
    assert status.success?
    assert_equal REF['trace'], JSON.parse(output)
  end

  def test_staging
    Dir.mktmpdir do |root|
      state = Molecule::StagingState.new(root)
      trace = [state.path.delete_prefix("#{root}/"), state.load]
      allocate(state, trace)
      update(state, trace)
      assert_equal REF['staging'], JSON.parse(JSON.generate(trace))
    end
  end

  def test_breach
    @checks = []
    @cache = {}
    @sample = REF.fetch('sample')
    parts = Breach.sha1_split(@sample)
    assert_equal REF['parts'], parts.transform_keys(&:to_s)
    check_fetch(parts[:suffix])
    check_counts(parts[:suffix])
    check_failure
    assert_equal REF['checks'], JSON.parse(JSON.generate(@checks))
  end

  def get(key) = @cache[key]

  def set(key, value, ttl)
    @checks << [key, ttl]
    @cache[key] = value
  end

  private

  def allocate(state, trace)
    state.add_environment(slug: 'ruby', ports: { api: 9000, app: 9002, db: 9004 })
    trace.push(File.read(state.path), state.allocate_port(start: 9000, finish: 9005))
    trace << assert_raises(RuntimeError) { state.allocate_port(start: 9000, finish: 9004) }.message
  end

  def update(state, trace)
    state.add_environment(slug: 'ruby', ports: { api: 9001 })
    trace.push(state.environment('ruby'), state.environments)
    state.remove_environment('ruby')
    trace << state.environments
    File.write(state.path, 'bad json')
    trace << state.load
  end

  def check_fetch(suffix)
    fetch = lambda do |url, headers|
      @checks << [url, 'GET', headers]
      Response.new(200, 'OK', "bad\r\n#{suffix.downcase}:12\r\n")
    end
    opts = { padding: false, api_url: 'https://example.test///', user_agent: 'test', cache_ttl_ms: 10 }
    [{}, {}, opts].each { |options| @checks << Breach.new(fetch:, cache: self, **options).check_password(@sample) }
  end

  def check_counts(suffix)
    ['0', '-1', ' 003 ', 'bad', '12x'].each do |count|
      @checks << Breach.count_for_suffix("#{suffix}:#{count}", suffix)
    end
  end

  def check_failure
    client = Breach.new(fetch: ->(*) { Response.new(503, 'Unavailable', '') })
    @checks << assert_raises(RuntimeError) { client.check_password(@sample) }.message
  end
end
