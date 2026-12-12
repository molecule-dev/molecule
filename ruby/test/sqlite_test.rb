# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/sql/drivers'

class SqliteTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/sqlite.mjs'))
  raise 'Published SQLite reference unavailable' unless status.success?

  REF = JSON.parse(output)
  D = Molecule::Providers::Sql::Dialect

  def test_placeholders
    REF.fetch('inputs').zip(REF.fetch('placeholders')).each do |args, expected|
      assert_equal expected, substitute(args)
    end
  end

  def test_ddl
    assert_equal(REF['translated'], REF.fetch('ddl').map { |sql| D.sqlite_ddl(sql) })
  end

  def test_rows
    client = Molecule::Providers::Sql::Sqlite.new(':memory:')
    client.script('CREATE TABLE sample (active BOOLEAN, data JSONB)')
    [[true, { x: true }], [false, 'broken'], [nil, nil]].each do |values|
      client.query('INSERT INTO sample VALUES ($1, $2)', values)
    end
    assert_equal REF.fetch('rows'), client.query('SELECT * FROM sample', [])[:rows]
    result = client.query('SELECT $1 AS a,$2 AS b,$3 AS c,$4 AS d,$5 AS e', [true, false, nil, { x: true }, [1, 2]])
    assert_equal REF.fetch('params'), result[:rows].first.values
  ensure
    client&.close
  end

  private

  def substitute(args)
    text, values = D.convert(*args)
    { 'text' => text, 'values' => values }
  rescue ArgumentError => e
    e.message
  end
end
