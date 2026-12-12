# frozen_string_literal: true

require 'json'
require_relative '../../lib/molecule/providers/sql/store'
require_relative '../../lib/molecule/utilities/leaderboard'

module LeaderboardTrace
  API = Molecule::Leaderboard

  def self.dates(item)
    case item
    when Array then item.map { |value| dates(value) }
    when Hash then item.transform_values { |value| dates(value) }
    when String then item.match?(/\A\d{4}-\d\d-\d\dT/) ? Time.iso8601(item) : item
    else item
    end
  end

  def self.record(input)
    input.fetch(:events).each do |row|
      API.record_metric(row[:user_id], input[:metric], row[:value], row[:when], row[:scopeKey])
    end
    API.record_metric('z', 'other', 77, input[:now])
  end

  def self.invoke(method, args)
    API.public_send(method.gsub(/[A-Z]/) { |c| "_#{c.downcase}" }, *args)
  rescue ArgumentError => e
    { error: e.message }
  end

  def self.board(events, opts, aggregation)
    period = API.resolve_window(opts[:window], opts[:now])
    { rows: API.compute_leaderboard(events:, options: opts, aggregation:),
      period: period.transform_values { |time| time&.iso8601(3) } }
  end

  def self.compute(input)
    input.fetch(:boards).map { |item| board(input[:events], item[:options], item[:aggregation]) }
  end

  def self.run(pool, input)
    input.fetch(:ddl).each { |ddl| pool.query(ddl) }
    record(input)
    boards = compute(input)
    ops = input.fetch(:ops).map { |method, args| invoke(method, args) }
    { boards:, ops:, saved: pool.query(input.fetch(:query))[:rows] }
  end
end

input = LeaderboardTrace.dates(JSON.parse($stdin.read, symbolize_names: true))
pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
Molecule::Database.pool = pool
Molecule::Database.store = Molecule::Providers::Sql::Store.new(pool)
puts JSON.generate(LeaderboardTrace.run(pool, input))
pool.close
