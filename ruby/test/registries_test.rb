# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule'

module RegistryAssertions
  Adapter = Data.define(:id, :value) do
    alias_method :kind, :id
  end

  private

  def capture
    yield
  rescue Molecule::Bond::ConfigurationError => e
    e.message
  end

  def git_state(api)
    [api.provider('b')&.value, api.provider?('b'), capture { api.require_provider('b').value },
     capture { api.require_provider('missing') }, api.providers.map(&:value)]
  end

  def external_trace(api)
    read = lambda do
      [api.external_state_providers?, api.external_state_provider('db')&.value, api.external_state_providers.keys]
    end
    trace = [api::ARCHIVE_FORMAT_VERSION, read.call]
    %w[db media db].each_with_index do |kind, index|
      api.register_external_state(Adapter.new(kind, index + 1))
      trace << read.call
    end
    trace
  end

  def singleton(api)
    [nil, 'one', 'two'].map do |value|
      api.provider = value if value
      [api.provider, api.provider?, capture { api.require_provider if api.respond_to?(:require_provider) }]
    end
  end

  def state(api, name)
    [api.optional_provider(name), api.provider?(name), capture { api.require_provider(name) }]
  end

  def named(api)
    trace = [state(api, 'one')]
    api.register('one', 'alpha')
    trace.push(state(api, 'one'), state(api, 'two'))
    api.register('two', 'beta')
    api.register('one', 'gamma')
    trace.push(state(api, 'one'), state(api, 'two'))
  end
end

class RegistriesTest < Minitest::Test
  include RegistryAssertions

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/registries.mjs'))
  raise 'Cannot load published registries' unless status.success?

  REFERENCE = JSON.parse(output)
  Adapter = Data.define(:id, :value) do
    alias_method :kind, :id
  end

  def teardown
    Molecule::Bond.reset
    Molecule::Bond.unexpect_bond('code-sandbox')
    Molecule::Bond.unexpect_bond('project-archive')
  end

  def test_code_sandbox
    load File.expand_path('../lib/molecule/registries/code_sandbox.rb', __dir__)
    api = Molecule::CodeSandbox
    trace = named(api)
    trace << state(api, nil)
    assert_raises(Molecule::Bond::ConfigurationError) { Molecule::Bond.validate_bonds }
    api.provider = 'explicit'
    assert_nil Molecule::Bond.validate_bonds
    trace.push(state(api, nil), state(api, 'one'))
    assert_equal REFERENCE.fetch('sandbox'), trace
  end

  def test_deploy_target
    require_relative '../lib/molecule/registries/deploy_target'
    api = Molecule::DeployTarget
    assert_equal REFERENCE.fetch('deploy'), named(api) << api.providers.to_a
  end

  def test_wearable
    require_relative '../lib/molecule/registries/wearable'
    api = Molecule::Wearable
    assert_equal REFERENCE.fetch('wearable'), named(api) << api.list_providers
    assert_equal 'beta', api.provider('two')
  end

  def test_project_archive
    load File.expand_path('../lib/molecule/registries/project_archive.rb', __dir__)
    api = Molecule::ProjectArchive
    assert_raises(Molecule::Bond::ConfigurationError) { Molecule::Bond.validate_bonds }
    assert_equal REFERENCE.fetch('archive'), singleton(api)
    assert_nil Molecule::Bond.validate_bonds
    assert_equal REFERENCE.fetch('external'), external_trace(api)
  end

  def test_paracrine
    require_relative '../lib/molecule/registries/paracrine'
    api = Molecule::Paracrine
    assert_equal REFERENCE.fetch('paracrine'), singleton(api)
    assert_equal REFERENCE.fetch('broadcast'), api::BROADCAST
    REFERENCE.fetch('ids').each { |id, valid| assert_equal valid, api.agent_id?(id) }
  end

  def test_staging
    require_relative '../lib/molecule/registries/staging'
    api = Molecule::Staging
    assert_equal REFERENCE.fetch('staging'), singleton(api)
    REFERENCE.fetch('slugs').each do |branch, max, expected|
      assert_equal expected, api.branch_to_slug(branch, max)
    end
  end

  def test_git_provider
    require_relative '../lib/molecule/registries/git_provider'
    api = Molecule::GitProvider
    trace = [git_state(api)]
    %w[b a b].each_with_index do |id, index|
      api.register(Adapter.new(id, index + 1))
      trace << git_state(api)
    end
    api.clear
    assert_equal REFERENCE.fetch('git'), trace << git_state(api)
  end
end
