# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'stringio'
require_relative '../lib/molecule/providers/uploads/mirror'

class MirrorUploadsTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/mirror_uploads.mjs'))
  raise 'Published mirror unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)
  API = Molecule::Providers::MirrorUploads
  Molecule::Bond.unexpect_bond(:uploads)

  Store = Data.define(:name, :objects) do
    def upload(_name, stream, _info)
      raise IOError if name == 'offline'

      id = "#{name}.item"
      objects[id] = stream.read
      { id:, size: objects[id].bytesize }
    end

    def get_file(id)
      StringIO.new(objects[id]) if objects.key?(id)
    end

    def head_file(id) = objects[id]
    def delete_file(id) = objects.delete(id)
  end

  def setup
    @objects = {}
    @store = API.new(targets: [target('first'), target('second', required: false)])
  end

  def test_invalid
    targets = [[], [target('a b')], [target('a'), target('a')], [{ name: 'a' }]]
    errors = targets.map { |list| assert_raises(ArgumentError) { API.new(targets: list) }.message }
    assert_equal REF[:errors], errors
    assert_equal REF[:targets], @store.targets
  end

  def test_identifiers
    REF.fetch(:parsed).each do |id, parsed|
      if parsed
        assert_equal parsed, @store.parse_id(id)
        assert_equal id, @store.encode_id(parsed)
      else
        refute @store.mirror_id?(id)
      end
    end
  end

  def test_fallback
    file = upload(@store)
    id = file[:id]
    assert_equal REF[:id], id
    assert_equal REF[:size], file[:size]
    check_second(id)
  end

  def check_second(id)
    @objects.delete('first.item')
    assert_equal REF[:locations], @store.locate(id)
    assert_equal REF[:text], @store.get_file(id).read
    @store.delete_file(id)
    assert_equal REF[:remaining], @objects.size
  end

  def test_failures
    required = API.new(targets: [target('first'), target('offline')])
    assert_raises(IOError) { upload(required) }
    assert_empty @objects
    optional = API.new(targets: [target('offline', required: false), target('first')])
    id = upload(optional)[:id]
    assert_equal [{ target: 'first', id: 'first.item' }], optional.parse_id(id)
    assert_equal 'hello', optional.get_file(id).read
  end

  private

  def target(name, required: true) = { name:, provider: Store.new(name, @objects), required: }

  def upload(store)
    store.upload('photo', StringIO.new('hello'), REF.fetch(:info))
  end
end
