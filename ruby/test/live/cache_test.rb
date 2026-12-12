# frozen_string_literal: true

require 'minitest/autorun'
require 'securerandom'
require_relative '../../lib/molecule/providers/cache'

class CacheTest < Minitest::Test
  def test_redis
    exercise(Molecule::Providers::RedisCache)
  end

  def test_memcached
    exercise(Molecule::Providers::MemcachedCache)
  end

  private

  def exercise(provider)
    prefix = "contract:#{SecureRandom.uuid}:"
    first = provider.connect(prefix:)
    second = provider.connect(prefix:)
    check_clients(first, second)
  ensure
    first&.close
    second&.close
  end

  def check_clients(first, second)
    first.set_many({ 'flag' => false, 'number' => 42 }, ttl: 30)
    assert_equal({ 'flag' => false, 'number' => 42 }, second.get_many(%w[flag number missing]))
    assert_equal 1, first.delete_many(%w[number missing])
    assert_equal false, second.get_or_set('flag') { flunk }
    second.clear
    refute first.has?('flag')
  end
end
