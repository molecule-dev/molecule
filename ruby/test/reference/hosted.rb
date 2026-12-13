# frozen_string_literal: true

# Compare broker calls with published JavaScript clients using a synthetic HTTP bond.
module HostedReference
  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def post(url, body, headers:, timeout:, **options)
    assert_equal 'text', options[:responseType]
    assert_equal 'error', options[:redirect]
    assert_equal @timeout, timeout
    @calls << [url, 'POST', headers.transform_keys(&:to_sym), body]
    response = { status: @row[:status], data: @row[:text] }
    return response if response[:status] == 200

    raise Molecule::HTTP::Error.new('failure', request: {}, response:)
  end

  def verify(kind, klass, timeout)
    @timeout = timeout
    verify_factory(kind, klass)
    compare(kind, klass)
  end

  def verify_factory(kind, klass)
    slot, factory = self.class::FACTORIES.fetch("#{self.class::PREFIX}#{kind}-molecule")
    assert_equal :"#{self.class::PREFIX}#{kind}", slot
    assert_instance_of klass, factory.call
  end

  def compare(kind, klass)
    self.class::REF.fetch(kind.to_sym).each do |row|
      @calls = []
      @row = row
      provider = klass.new(**row[:settings])
      assert_equal row[:outcome], outcome(provider, row[:method], row.fetch(self.class::INPUT))
      assert_equal row[:calls], @calls
    end
  end
end
