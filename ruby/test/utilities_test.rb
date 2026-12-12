# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule'

class UtilitiesTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/utilities.mjs'))
  raise 'Published utilities unavailable' unless status.success?

  REFERENCE = JSON.parse(output, symbolize_names: true, freeze: true)

  def test_rank
    REFERENCE.fetch(:ranks).each do |algorithm, item, context, expected|
      assert_in_delta expected, Molecule::RankScore.rank_score(algorithm, item, context), 1e-12
    end
    assert_raises(TypeError) { Molecule::RankScore.to_epoch_ms('invalid') }
    assert_raises(ArgumentError) { Molecule::RankScore.rank_score('invalid', {}, {}) }
  end

  def test_review
    now = Time.iso8601(REFERENCE.dig(:initial, :next_review))
    state = Molecule::SpacedRepetition.initial_sm2_state(now)
    assert_equal REFERENCE.fetch(:initial), state.merge(next_review: state.fetch(:next_review).iso8601(3))
    REFERENCE.fetch(:reviews).each do |grade, expected|
      state = Molecule::SpacedRepetition.review_sm2(state.freeze, grade, now:)
      assert_equal expected, state.merge(next_review: state.fetch(:next_review).iso8601(3))
    end
  end

  def test_slugs
    REFERENCE.fetch(:slugs).each do |input, settings, base, expected|
      options = { separator: settings.fetch(:separator, '-'), max_length: settings.fetch(:maxLength, 80) }
      assert_equal base, Molecule::Slug.slugify(input, **options)
      actual = Molecule::Slug.unique_slug(input, **options) { |slug| slug == base || slug.end_with?('2') }
      assert_equal expected, actual
    end
  end

  def test_slug_collisions
    attempts = []
    assert_raises(ArgumentError) do
      Molecule::Slug.unique_slug('item', always_suffix: true) { |candidate| attempts << candidate }
    end
    assert_equal ([11] * 5) + ([17] * 10), attempts.map(&:length)
  end

  def test_table_slug
    db = Object.new
    def db.find_one(_table, query)
      { id: 'existing' } if query[:slug] == 'post'
    end
    Molecule::Bond.bond(:database, db)
    assert_equal 'post-2', Molecule::Slug.unique_slug_in_table(:articles, :slug, 'post')
    assert_equal 'post', Molecule::Slug.unique_slug_in_table(:articles, :slug, 'post', exclude_id: 'existing')
  ensure
    Molecule::Bond.unbond(:database)
  end
end
