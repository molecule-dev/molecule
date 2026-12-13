# frozen_string_literal: true

require 'minitest/autorun'
require 'net/http'
require 'net/smtp'
require 'json'
require 'securerandom'
require 'pg'
require 'mysql2'
require 'bunny'
require 'aws-sdk-s3'

# Use direct connections only to the loopback Docker services.
module LocalServiceClient
  def request(method, url, data = nil)
    uri = URI(url)
    req = Net::HTTP.const_get(method.capitalize).new(uri, @headers || {})
    req.content_type = 'application/json'
    req.body = JSON.generate(data) if data
    parse_response(method, uri, req)
  end

  def parse_response(method, uri, req)
    response = Net::HTTP.start(uri.host, uri.port, nil) { |client| client.request(req) }
    return {} if response.code == '404' && method == :get

    response.value
    JSON.parse(response.body || 'null')
  end
end

class ServicesTest < Minitest::Test
  include LocalServiceClient

  def setup
    @name = "ruby#{SecureRandom.hex(8)}"
  end

  def test_postgresql
    PG.connect(ENV.fetch('MOLECULE_TEST_POSTGRESQL_URL')) do |db|
      db.exec('CREATE EXTENSION IF NOT EXISTS vector')
      result = db.exec_params('SELECT $1::vector <-> $2::vector AS distance', ['[0,0]', '[3,4]'])
      assert_equal '5', result.first.fetch('distance')
    end
  end

  def test_mysql
    uri = URI(ENV.fetch('MOLECULE_TEST_MYSQL_URL'))
    client = Mysql2::Client.new(host: uri.host, port: uri.port, username: uri.user,
                                password: uri.password, database: uri.path.delete_prefix('/'))
    statement = client.prepare('SELECT JSON_UNQUOTE(JSON_EXTRACT(?, "$.name")) AS result')
    assert_equal @name, statement.execute(JSON.generate(name: @name)).first.fetch('result')
  ensure
    client&.close
  end

  def test_rabbitmq
    url = URI(ENV.fetch('RABBITMQ_URL'))
    url.path = '/%2F' if ['', '/'].include?(url.path)
    connection = Bunny.new(url.to_s, automatically_recover: false).start
    queue = connection.create_channel.queue('', exclusive: true, auto_delete: true)
    queue.publish(@name)
    assert_equal @name, queue.pop.last
  ensure
    connection&.close
  end

  def test_mailpit
    smtp = Net::SMTP.new('127.0.0.1', ENV.fetch('SMTP_PORT', '1025').to_i)
    smtp.start('example.test') do |session|
      session.send_message("Subject: #{@name}\r\n\r\nHello", 'from@example.test', 'to@example.test')
    end
    url = "http://127.0.0.1:#{ENV.fetch('MAILPIT_PORT', '8025')}/api/v1/search?query=#{@name}"
    retry_until { request(:get, url).fetch('messages').any? { |msg| msg['Subject'] == @name } }
  end

  def test_minio
    storage = s3
    storage.create_bucket(bucket: @name)
    object = { bucket: @name, key: 'contract' }
    storage.put_object(**object, body: @name)
    assert_equal @name, storage.get_object(**object).body.read
  ensure
    if object
      storage.delete_object(**object)
      storage.delete_bucket(bucket: @name)
    end
  end

  def test_typesense
    endpoint = "http://#{ENV.fetch('TYPESENSE_HOST')}:#{ENV.fetch('TYPESENSE_PORT')}/collections"
    @headers = { 'X-TYPESENSE-API-KEY' => ENV.fetch('TYPESENSE_API_KEY') }
    request(:post, endpoint, name: @name, fields: [{ name: 'title', type: 'string' }])
    docs = "#{endpoint}/#{@name}/documents"
    request(:post, docs, title: 'molecule')
    assert_equal 1, request(:get, "#{docs}/search?q=molecule&query_by=title").fetch('found')
  ensure
    request(:delete, "#{endpoint}/#{@name}") if docs
  end

  def test_meilisearch
    index = "#{ENV.fetch('MEILISEARCH_URL')}/indexes/#{@name}"
    @headers = { 'Authorization' => "Bearer #{ENV.fetch('MEILISEARCH_API_KEY')}" }
    task = request(:post, "#{index}/documents", [{ id: @name, title: 'molecule' }])
    retry_until { request(:get, "#{index}/search?q=molecule").fetch('hits', []).first&.fetch('id') == @name }
  ensure
    request(:delete, index) if task
  end

  def test_chroma
    endpoint = "#{ENV.fetch('CHROMA_URL')}/api/v2/tenants/default_tenant/databases/default_database/collections"
    collection = request(:post, endpoint, name: @name)
    url = "#{endpoint}/#{collection.fetch('id')}"
    request(:post, "#{url}/add", ids: [@name], embeddings: [[0.1, 0.2]])
    result = request(:post, "#{url}/query", query_embeddings: [[0.1, 0.2]], n_results: 1)
    assert_equal [[@name]], result.fetch('ids')
  ensure
    request(:delete, "#{endpoint}/#{@name}") if collection
  end

  private

  def s3
    Aws::S3::Client.new(endpoint: ENV.fetch('DEPLOY_TARGET_S3_ENDPOINT'), region: 'us-east-1',
                        access_key_id: ENV.fetch('DEPLOY_TARGET_S3_ACCESS_KEY_ID'),
                        secret_access_key: ENV.fetch('DEPLOY_TARGET_S3_SECRET_ACCESS_KEY'),
                        force_path_style: true)
  end

  def retry_until
    40.times do
      matched = yield
      return assert(matched) if matched

      sleep 0.25
    end
    flunk 'Live data did not appear within ten seconds'
  end
end
