# frozen_string_literal: true

require_relative 'http_test'
require_relative '../lib/molecule/providers/http_axios'

class AxiosTest < Minitest::Test
  include HttpFixture

  Axios = Molecule::Providers::HttpAxios

  def test_interceptors
    @server = TCPServer.new('127.0.0.1', 0)
    @thread = Thread.new { serve }
    compare("http://127.0.0.1:#{@server.addr[1]}")
  ensure
    @server.close
    @thread.join
  end

  def compare(url)
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/axios.mjs'), url)
    assert status.success?
    @trace = []
    @client = Axios.new(baseURL: url, headers: { 'X-Test' => 'default' })
    intercepted
    normal
    injected
    assert_equal JSON.parse(output), JSON.parse(JSON.generate(@trace))
  end

  def capture
    @trace << yield
  rescue Axios::Failure => e
    @trace << [e.message, e.code, e.aborted?, e.timeout?, e.request, e.response]
  end

  def log_error(error)
    @trace << error.message
    error
  end

  def intercepted
    stop = @client.add_request_interceptor do |opts|
      opts.merge(headers: opts.fetch(:headers, {}).merge('X-Test' => 'over'))
    end
    clear = @client.add_response_interceptor { |result| result.merge(modified: true) }
    off = @client.add_error_interceptor(&method(:log_error))
    capture { @client.get('/path', params: { foo: 'a b' }) }
    capture { @client.post('/fail', { sample: true }, headers: { Authorization: 'sample' }) }
    [stop, stop, clear, off].each(&:call)
  end

  def injected
    instance = Object.new
    def instance.request(**config)
      { status: 200, statusText: 'OK', headers: { multi: %w[one two], discard: 42 }, data: config }
    end
    capture { Axios.new(instance: instance).post('/custom', { ok: true }, credentials: 'include', redirect: 'error') }
  end

  def normal
    capture { @client.put('/data', { more: 'data' }) }
    capture { @client.patch('/data', 'hello') }
    capture { @client.delete('/empty') }
    capture { @client.request('/message', responseType: 'text') }
    capture { @client.get('/move', redirect: 'manual') }
    capture { @client.create(headers: { 'X-Test' => 'child' }).get('/child') }
    capture { @client.get('/slow', timeout: 70) }
  end
end
