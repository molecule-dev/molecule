# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/utilities/payroll'

class PayrollTest < Minitest::Test
  P = Molecule::Payroll
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/payroll.mjs'))
  raise 'Published payroll reference unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)

  def test_payroll
    REF.fetch(:cases).each do |input, expected|
      assert_equal expected, P.calculate_payroll_tax(input), input.inspect
    end
  end

  def test_years
    REF.fetch(:errors).each do |year, expected|
      error = assert_raises(ArgumentError) { P.resolve_tax_year(year) }
      assert_equal expected, error.message
      refute P.supported_tax_year?(year)
    end
  end

  def test_custom
    P.register_state_calculator('test') { |input| input.fetch(:grossCents) * 0.125 }
    assert_equal REF.fetch(:custom), P.calculate_state(state: 'TEST', grossCents: 1004)
    P.unregister_state_calculator('TEST')
    assert_equal REF.fetch(:removed), P.calculate_state(state: 'TEST', grossCents: 1004)
  ensure
    P.unregister_state_calculator('test')
  end
end
