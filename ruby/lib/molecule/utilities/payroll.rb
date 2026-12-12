# frozen_string_literal: true

require 'json'

module Molecule
  # Simplified US withholding calculations in cents, for the years in the API tables.
  module Payroll
    TABLES = JSON.parse(File.read(File.expand_path('../../../data/payroll.json', __dir__)), freeze: true)
    YEARS = TABLES.fetch('SUPPORTED_TAX_YEARS')
    PERIODS = TABLES.fetch('PERIODS_PER_YEAR')

    module_function

    def supported_tax_year?(year) = YEARS.include?(year)

    def resolve_tax_year(year = nil)
      year ||= Time.now.year
      return year if supported_tax_year?(year)

      raise ArgumentError, "@molecule/api-payroll-tax-us: no tax tables for #{year}; supported: #{YEARS.join(', ')}"
    end

    def annualise(wages, period) = wages * PERIODS.fetch(period)

    def apply_brackets(wages, brackets)
      amount = 0.0
      brackets.each_with_index do |row, i|
        start = row.fetch('thresholdCents')
        break if wages <= start

        finish = brackets[i + 1]&.fetch('thresholdCents') || wages
        amount += ([wages, finish].min - start) * row.fetch('rate') if finish > start
      end
      amount
    end

    def calculate_federal(wages, status, period, year = nil)
      brackets = TABLES['FEDERAL_BRACKETS'].fetch(resolve_tax_year(year).to_s).fetch(status)
      withhold(annualise(wages, period), brackets, period)
    end

    def withhold(annual, brackets, period)
      cents = apply_brackets(annual, brackets) / PERIODS.fetch(period)
      cents.round
    end

    def calculate_social_security(wages, ytd, year = nil)
      cap = TABLES['SS_WAGE_BASE_CENTS'].fetch(resolve_tax_year(year).to_s)
      ([wages, cap - ytd].min.clamp(0, nil) * TABLES['SS_RATE']).round
    end

    def calculate_medicare(wages) = ([wages, 0].max * TABLES['MEDICARE_RATE']).round

    def calculate_additional_medicare(wages, ytd)
      excess = ytd + wages - TABLES['ADDITIONAL_MEDICARE_EMPLOYER_THRESHOLD_CENTS']
      ([excess, wages].min.clamp(0, nil) * TABLES['ADDITIONAL_MEDICARE_RATE']).round
    end

    def state_taxable_wage_cents(input)
      pre = input[:preTax] || {}
      [input.fetch(:grossCents) - (pre[:retirement401k] || 0) - (pre[:healthPremium] || 0), 0].max
    end

    def graduated(input, state)
      period = input.fetch(:payPeriod)
      status = input.fetch(:filingStatus)
      annual = annualise(state_taxable_wage_cents(input), period)
      annual -= TABLES['CA_STANDARD_DEDUCTION'].fetch(status) if state == 'CA'
      kind = status == 'married-jointly' ? 'MFJ' : 'SINGLE'
      withhold(annual, TABLES.fetch("#{state}_BRACKETS_#{kind}"), period)
    end

    def illinois(input)
      period = input.fetch(:payPeriod)
      annual = annualise(state_taxable_wage_cents(input), period)
      exemption = [0, input[:stateAllowances] || 0].max * TABLES['IL_PERSONAL_EXEMPTION_CENTS']
      ([annual - exemption, 0].max * TABLES['IL_RATE'] / PERIODS.fetch(period)).round
    end

    def calculate_payroll_tax(input)
      wages = Wage.new(input)
      taxes = wages.taxes
      total = taxes.values.sum
      taxes.merge(preTaxCents: wages.deductions, taxCents: total,
                  netCents: input.fetch(:grossCents) - total - wages.deductions)
    end

    # Retirement deferrals reduce income tax wages but remain subject to FICA.
    class Wage
      def initialize(input)
        @input = input
        @year = Payroll.resolve_tax_year(input[:year])
        @ytd = input.fetch(:ytdCents)
        pre = input[:preTax] || {}
        @retirement = [0, pre[:retirement401k] || 0].max
        @premium = [0, pre[:healthPremium] || 0].max
        @gross = input.fetch(:grossCents)
      end

      def deductions = @retirement + @premium

      def taxes
        income = [@gross - deductions, 0].max
        fica = [@gross - @premium, 0].max
        { federalCents: Payroll.calculate_federal(income, @input[:filingStatus], @input[:payPeriod], @year),
          ficaCents: Payroll.calculate_social_security(fica, @ytd, @year),
          medicareCents: Payroll.calculate_medicare(fica),
          additionalMedicareCents: Payroll.calculate_additional_medicare(fica, @ytd),
          stateCents: Payroll.calculate_state(@input) }
      end
    end

    def massachusetts(input) = (state_taxable_wage_cents(input) * TABLES['MA_RATE']).round

    @states = { 'CA' => ->(input) { graduated(input, 'CA') }, 'NY' => ->(input) { graduated(input, 'NY') },
                'IL' => method(:illinois), 'MA' => method(:massachusetts),
                'TX' => ->(_) { 0 }, 'FL' => ->(_) { 0 } }
    LOCK = Mutex.new

    def get_state_calculator(state) = LOCK.synchronize { @states[state.upcase] }

    def register_state_calculator(state, calculator = nil, &block)
      LOCK.synchronize { @states[state.upcase] = calculator || block }
    end

    def unregister_state_calculator(state)
      LOCK.synchronize { @states.delete(state.upcase) }
    end

    def calculate_state(input)
      fn = get_state_calculator(input[:state].to_s)
      fn ? [0, fn.call(input).round].max : 0
    end
  end
end
