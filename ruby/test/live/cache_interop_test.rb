# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'securerandom'
require_relative '../../lib/molecule/providers/memory_cache'

class CacheInteropTest < Minitest::Test
  P = Molecule::Providers

  def setup
    @prefix = "test:#{SecureRandom.uuid}:"
  end

  def test_memory
    now = 0
    @client = P::MemoryCache.new(max_size: 3, clock: -> { now })
    results = operations
    @client.set_many({ 'a' => 1, 'b' => 2, 'c' => 3 })
    @client.get('a')
    @client.set('d', 4)
    assert_equal npm('memory'), results << @client.get_many(%w[a b c d])
    @client.set('expiry', 'value', ttl: 3)
    now = 3
    refute @client.has?('expiry')
  end

  def test_redis
    external('redis', P::RedisCache)
  end

  def test_memcached
    external('memcached', P::MemcachedCache)
  end

  private

  def external(name, adapter)
    @client = adapter.connect(prefix: @prefix)
    @client.ping
    observed = operations
    assert_equal npm(name), observed
    check_shared(name)
  ensure
    @client&.clear
    @client&.close
  end

  def check_shared(name)
    assert_equal({ 'text' => 'hello' }, @client.get('node'))
    @client.invalidate_tag('node')
    refute @client.has?('node')
    @client.set('ruby', [42], ttl: 60, tags: ['ruby'])
    assert_equal [{ 'ruby' => [42], 'sibling' => false }, { 'sibling' => false }], npm(name, 'read')
    refute @client.has?('ruby')
    assert_equal false, @client.get('sibling')
  end

  def operations
    results = tags
    results << @client.get_or_set('a') { 99 }
    results << @client.get_or_set('d') { false }
    results << @client.delete_many(%w[b d missing])
    @client.clear
    results << @client.has?('a')
  end

  def tags
    @client.set_many({ 'a' => false, 'b' => nil, 'c' => { 'number' => 2 } }, tags: %w[old shared], ttl: 40)
    results = [@client.get_many(%w[a b c missing])]
    @client.set('b', 'new', tags: ['new'])
    @client.invalidate_tag('old')
    results << @client.get_many(%w[a b c])
    @client.set('a', 1)
    @client.invalidate_tag('shared')
    results << @client.get_many(%w[a b c])
  end

  def npm(name, mode = 'write')
    file = File.expand_path('../reference/cache-providers.mjs', __dir__)
    output, status = Open3.capture2('node', file, name, @prefix, mode)
    assert status.success?
    JSON.parse(output)
  end
end
