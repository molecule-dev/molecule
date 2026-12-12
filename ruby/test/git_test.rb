# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/git'

class GitTest < Minitest::Test
  Git = Molecule::Providers::Git
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/git.mjs'))
  raise 'Published Git providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  REPO = REF.fetch(:repo)
  INPUT = { host: REF.fetch(:hosts).first, token: 'sample' }.freeze

  def setup
    @calls = []
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, **options)
    @calls << [url, options]
    raise Molecule::HTTP::Error.new('status', request: {}, response: { status: @reply }) if @reply.is_a?(Integer)

    { data: @reply }
  end

  def test_github = exercise(Git::GitHub.new)
  def test_gitea = exercise(Git::Gitea.new)
  def test_gitlab = exercise(Git::GitLab.new)
  def test_smolforge = exercise(Git::SmolForge.new)

  private

  def exercise(provider)
    @provider = provider
    expected = REF.fetch(:results).fetch(provider.id.to_sym)
    compare(expected)
  end

  def compare(expected)
    assert_equal expected.fetch(:metadata), metadata
    assert_equal expected.fetch(:bases), bases
    assert_equal expected.fetch(:list), listing
    assert_equal expected.fetch(:single), singles
    assert_equal expected.fetch(:calls), JSON.parse(JSON.generate(@calls), symbolize_names: true)
  end

  def metadata
    [@provider.id, @provider.label, @provider.default_host, @provider.auth,
     @provider.basic_auth_username, @provider.api_headers(nil).transform_keys(&:to_sym)]
  end

  def bases = [@provider.default_host, *REF.fetch(:hosts)].map(&method(:base))

  def base(host)
    @provider.api_base_for_host(host)
  rescue ArgumentError => e
    e.message
  end

  def listing
    @reply = [REPO, {}, REPO.merge(statistics: nil, private: nil, visibility: nil, updated_at: nil)]
    @reply = { repositories: @reply } if @provider.id == 'smolforge'
    @provider.list_repositories(**INPUT, page: 2, per_page: 14)
  end

  def singles
    item = @provider.id == 'smolforge' ? { repository: REPO } : REPO
    [item, {}, nil, 404, 500].map do |reply|
      @reply = reply
      @provider.get_repository(**INPUT, path: REF.fetch(:path))
    rescue Molecule::HTTP::Error => e
      e.response.fetch(:status)
    end
  end
end
