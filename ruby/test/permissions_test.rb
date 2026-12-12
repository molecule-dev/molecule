# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'tempfile'
require_relative '../lib/molecule/providers'

class PermissionsTest < Minitest::Test
  Rules = Molecule::Providers::Permissions
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/permissions.mjs'))
  raise 'Published permissions unavailable' unless status.success?

  REF = JSON.parse(output.lines.last, symbolize_names: true)

  def test_custom = exercise(Rules::Custom.new, :custom)
  def test_strict = exercise(Rules::Custom.new(wildcards: false), :strict)
  def test_casbin = exercise(Rules::CasbinProvider.new, :casbin)

  def test_loaded_policy
    Tempfile.create('policy') do |file|
      file.puts "p, admin, manage, tag\ng, claire, admin"
      file.flush
      policy = Rules::CasbinProvider.new(policyPath: file.path)
      assert policy.can('claire', 'manage', 'tag')
      refute policy.can('claire', 'read', 'tag')
      policy.revoke('claire', 'admin')
      refute policy.can('claire', 'manage', 'tag')
      assert_includes File.read(file.path), 'g, claire, admin'
    end
  end

  def test_copies
    provider = Rules::Custom.new
    mutate_copies(provider)
    refute provider.can('user', 'edit', 'tag')
    assert provider.can('user', 'edit', 'tag', owner: 'user')
  end

  private

  def mutate_copies(provider)
    rule = { action: 'edit', resource: 'tag', conditions: { owner: 'user' } }
    role = provider.create_role(name: 'editor', permissions: [rule])
    provider.assign('user', 'editor')
    rule[:conditions][:owner] = 'another'
    role[:permissions].first[:conditions].clear
    provider.get_roles('user').first[:permissions].clear
    provider.get_permissions('editor').first[:conditions].clear
  end

  def exercise(provider, name)
    expected = REF[:reference].fetch(name)
    REF[:operations].zip(expected[:results]).each do |op, result|
      assert_equal [result], [invoke(provider, *op)], "#{name} #{op}"
    end
    actual = provider.create_role(name: 'generated', permissions: [{ action: 'read', resource: 'tag' }])
    compare_generated(expected[:generated], actual)
  end

  def compare_generated(expected, actual)
    [expected, actual].each do |role|
      assert_match(/\Aperm-\d{13}-[a-z0-9]{6}\z/, role[:permissions].first.delete(:id))
    end
    assert_equal expected, actual
  end

  def invoke(provider, method, *)
    provider.public_send(method.gsub(/[A-Z]/) { |c| "_#{c.downcase}" }, *)
  rescue RuntimeError => e
    { error: e.message }
  end
end
