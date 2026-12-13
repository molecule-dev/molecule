# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/sql/pool'
require_relative '../lib/molecule/providers/sql/store'
require_relative '../lib/molecule/resources/domain/registry'

# SQLite request harness and published response comparison for domain resources.
module ResourcesDomainParitySupport
  D = Molecule::Resources::Domain
  U1 = '11111111-1111-4111-8111-111111111111'
  U2 = '22222222-2222-4222-8222-222222222222'
  U3 = '33333333-3333-4333-8333-333333333333'
  ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  C1 = 'c1111111-1111-4111-8111-111111111111'
  E1 = 'e1111111-1111-4111-8111-111111111111'
  A1 = 'a1111111-1111-4111-8111-111111111111'
  D1 = 'd1111111-1111-4111-8111-111111111111'
  D2 = 'd2222222-2222-4222-8222-222222222222'
  D3 = 'd3333333-3333-4333-8333-333333333333'
  F1 = 'f1111111-1111-4111-8111-111111111111'
  FIXED_IDS = [U1, U2, U3, ORG, C1, E1, A1, D1, D2, D3, F1].freeze
  SESSIONS = { owner: { userId: U1 }, other: { userId: U2 }, admin: { userId: U3, isAdmin: true } }.freeze
  TIMESTAMPS = %w[created_at updated_at enrolled_at released_at started_at completed_at createdAt updatedAt
                  postedAt].freeze
  UUID = /\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z/i

  def prepare_domain(name, resource, router: nil)
    @expected = self.class::REF.fetch(name).to_h
    @handlers = resource.request_handler_map if resource.respond_to?(:request_handler_map)
    @router = router
    resource.prepare
  end

  def action(label, handler, actor: nil, **request)
    res = response_for(actor)
    @handlers.fetch(handler).call(D::Request.new(body: {}, **request), res)
    compare_response(label, res)
  end

  def route(label, method, path, actor: nil, **request)
    req = D::Request.new(method:, path:, body: {}, ip: '127.0.0.1', **request)
    compare_response(label, @router.dispatch(req, response_for(actor)))
  end

  def response_for(actor)
    D::Response.new(locals: actor ? { session: SESSIONS.fetch(actor) } : {})
  end

  def compare_response(label, res)
    compare(label, { status: res.status_code, headers: res.headers, data: res.body })
    res.body
  end

  def compare(label, actual)
    json = JSON.parse(JSON.generate(actual))
    assert_equal normal(@expected.fetch(label), @ref_ids), normal(json, @ruby_ids), label
  end

  def normal(value, ids, key = nil)
    case value
    when Hash then value.to_h { |field, entry| [field, normal(entry, ids, field)] }
    when Array then value.map { |entry| normal(entry, ids) }
    when String then normal_string(value, ids, key)
    else value
    end
  end

  def normal_string(value, ids, key)
    if TIMESTAMPS.include?(key)
      Time.parse(value)
      return '<time>'
    end
    return value unless UUID.match?(value) && !FIXED_IDS.include?(value)

    ids[value] ||= "uuid-#{ids.size + 1}"
  end
end

# Course services and grade handler parity scenarios.
module ResourcesDomainEducationScenarios
  include ResourcesDomainParitySupport

  def course_flow
    service = D::Course::Service
    first, second = seed_courses(service)
    compare('create', { c1: first, c2: second })
    compare('list_all', service.list_courses(ORG))
    compare('list_pub', service.list_courses(ORG, { status: 'published' }))
    id = first.fetch('id')
    compare('update_c1', service.update_course(id, { status: 'published', description: 'Basics' }))
    module_flow(service, id)
    enrollment_flow(id)
  end

  def seed_courses(service)
    first = service.create_course({ org_id: ORG, title: 'Algebra 101', slug: 'alg-101', created_by: U1 })
    second = service.create_course({ org_id: ORG, title: 'Physics', status: 'published', created_by: U1 })
    [first, second].each_with_index do |row, idx|
      Molecule::Database.query('UPDATE courses SET created_at = $1 WHERE id = $2',
                               ["2026-01-01T00:00:0#{idx + 1}.000Z", row.fetch('id')])
    end
    [first, second]
  end

  def module_flow(service, course_id)
    service.create_module({ course_id:, title: 'Week 2', sort_order: 2 })
    module_id = service.create_module({ course_id:, title: 'Week 1', sort_order: 1 }).fetch('id')
    compare('modules', service.list_modules(course_id))
    item = service.create_module_item({ module_id:, kind: 'video', payload: { url: 'https://v.test/1' },
                                        sort_order: 2 })
    service.create_module_item({ module_id:, kind: 'reading', payload: 'intro text', sort_order: 1 })
    compare('items', service.list_module_items(module_id))
    compare('update_item', service.update_module_item(item.fetch('id'), { payload: { url: 'https://v.test/2' } }))
  end

  def enrollment_flow(course_id)
    service = D::Course::EnrollmentService
    student = service.create_enrollment({ user_id: U2, course_id:, role: 'student' })
    duplicate = service.create_enrollment({ user_id: U2, course_id:, role: 'ta' })
    ta = service.create_enrollment({ user_id: U3, course_id:, role: 'ta' })
    compare('enrollments', { enr1: student, sameId: student['id'] == duplicate['id'], dupRoleKept: duplicate['role'],
                             list: service.list_enrollments(course_id), taOnly: [ta] })
    service.update_enrollment(student.fetch('id'), { status: 'dropped' })
    service.update_enrollment(ta.fetch('id'), { status: 'dropped' })
    assert_dropped(service, course_id)
  end

  def assert_dropped(service, course_id)
    error = assert_raises(D::Course::NotEnrolledError) { service.assert_enrolled(U2, course_id) }
    message = error.message.sub(course_id, @expected.dig('create', 'c1', 'id'))
    compare('acl_dropped', { taStaffAfterDrop: service.course_staff?(U3, course_id),
                             studentEnrolledAfterDrop: service.enrolled?(U2, course_id),
                             assertDropped: { ok: false, name: error.class.name.split('::').last,
                                              errorKey: error.error_key,
                                              message: } })
  end

  def grade_flow
    action('create_unauth', 'create')
    action('create_student_403', 'create', actor: :owner)
    action('create_missing_fk', 'create', actor: :admin, body: { enrollmentId: E1 })
    data = { enrollmentId: E1, assignmentId: A1, userId: U1, courseId: C1, scorePoints: 105, maxPoints: 100 }
    action('create_over_max', 'create', actor: :admin, body: data)
    body = data.merge(scorePoints: 95, scale: D::Grade::DEFAULT_GRADE_SCALE, comment: 'Great')
    row = @handlers.fetch('create').call(D::Request.new(body:), response_for(:admin))
    grade_read_flow(row.body.fetch('id'), data)
  end

  def grade_read_flow(id, data)
    action('dup_409', 'create', actor: :admin, body: data.merge(scorePoints: 90))
    action('read_own_ok', 'read', actor: :owner, params: { id: })
    action('avg_other_403', 'courseAverage', actor: :other, params: { enrollmentId: E1 })
    action('gpa_other_403', 'gpa', actor: :other, params: { userId: U1 })
  end
end

# Journal and medication parity scenarios.
module ResourcesDomainHealthScenarios
  def journal_flow
    route('unauth', 'GET', '/entries')
    route('create_invalid', 'POST', '/entries', actor: :owner, body: { body: '', mood: 'bad' })
    first = create_journal_entry('create_e1', title: 'Day One', body: Array.new(55, 'word').join(' '),
                                              mood: 'good', tags: %w[focus work])
    second = create_journal_entry('create_e2', title: 'Yesterday, "notes"', body: 'Short reflection here',
                                               mood: 'radiant', tags: ['calm'])
    journal_read_flow(first.fetch('id'), second.fetch('id'))
  end

  def create_journal_entry(label, **entry)
    date = @expected.fetch(label).fetch('data').fetch('date')
    route(label, 'POST', '/entries', actor: :owner, body: entry.merge(written_at: date))
  end

  def journal_read_flow(first, second)
    route('list_u1', 'GET', '/entries', actor: :owner, query: { limit: '10' })
    route('read_other_404', 'GET', "/entries/#{first}", actor: :other)
    route('streak', 'GET', '/streak', actor: :owner)
    route('update_ok', 'PUT', "/entries/#{first}", actor: :owner,
                                                   body: { title: 'Updated Day One', body: 'Two words', mood: 'low',
                                                           tags: ['updated'] })
    route('export_bad', 'GET', '/export/xml', actor: :owner)
    route('delete_ok', 'DELETE', "/entries/#{second}", actor: :owner)
    route('read_after_del', 'GET', "/entries/#{second}", actor: :owner)
  end

  def medication_flow
    route('unauth', 'GET', '/')
    invalid = { name: '', dosage: '10mg', times_of_day: ['9:00'], start_date: '2026-02-29' }
    route('create_invalid', 'POST', '/', actor: :owner, body: invalid)
    first = route('create_m1', 'POST', '/', actor: :owner, body: medication_body)
    second = route('create_m2', 'POST', '/', actor: :owner,
                                             body: { name: 'Aspirin', dosage: '81mg', frequency: 'daily' })
    route('read_other_404', 'GET', "/#{first.fetch('id')}", actor: :other)
    route('update_inactive', 'PUT', "/#{second.fetch('id')}", actor: :owner, body: { is_active: false })
    medication_logs(first.fetch('id'))
    route('del_m2', 'DELETE', "/#{second.fetch('id')}", actor: :owner)
  end

  def medication_body
    { name: 'Metformin', dosage: '500mg', unit: 'tablet', frequency: 'twice_daily',
      times_of_day: %w[08:00 20:00], start_date: '2024-02-29' }
  end

  def medication_logs(id)
    path = "/#{id}/logs"
    route('log1', 'POST', path, actor: :owner, body: { status: 'taken', taken_at: '2026-06-01T08:00:00.000Z' })
    route('log2', 'POST', path, actor: :owner, body: { status: 'taken', taken_at: '2026-06-01T20:00:00.000Z' })
    route('log3', 'POST', path, actor: :owner,
                                body: { status: 'missed', taken_at: '2026-06-02T08:00:00.000Z', notes: 'forgot' })
    route('log4', 'POST', path, actor: :owner, body: { status: 'skipped', taken_at: '2026-06-02T20:00:00.000Z' })
    dates = { from: '2026-06-01T00:00:00.000Z', to: '2026-06-03T00:00:00.000Z' }
    route('list_logs', 'GET', path, actor: :owner, query: dates)
    route('adherence', 'GET', '/adherence', actor: :owner, query: dates)
    route('adherence_bad', 'GET', '/adherence', actor: :owner, query: { to: '2026-02-30' })
  end
end

# Readings ingestion and firmware rollout parity scenarios.
module ResourcesDomainDeviceScenarios
  include ResourcesDomainParitySupport

  def readings_flow
    route('unauth', 'GET', '/')
    route('create_invalid', 'POST', '/', actor: :owner, body: { sensor_id: '', metric: 'kwh', value: 'bad' })
    route('bulk_invalid', 'POST', '/bulk', actor: :owner, body: { readings: [] })
    first = reading('meter-1', 'kwh', 1.5, 'kWh', '10:02').merge(metadata: { loc: 'garage' })
    route('create_ok', 'POST', '/', actor: :owner, body: first)
    route('bulk_ok', 'POST', '/bulk', actor: :owner, body: { readings: bulk_readings })
    route('raw_all', 'GET', '/', actor: :owner, query: filtered_readings)
    route('raw_other_user', 'GET', '/', actor: :other)
    compare('count_u1', D::Readings::Service.count_readings(U1))
    route('query_invalid', 'GET', '/', actor: :owner, query: { granularity: 'week' })
  end

  def reading(sensor, metric, value, unit, time)
    { sensor_id: sensor, metric:, value:, unit:, recorded_at: "2026-05-01T#{time}:00.000Z" }
  end

  def bulk_readings
    [reading('meter-1', 'kwh', 2.5, 'kWh', '10:04'), reading('meter-1', 'kwh', 4.0, 'kWh', '11:10'),
     reading('meter-2', 'temp', 22.0, 'C', '10:03')]
  end

  def filtered_readings
    { sensor_id: 'meter-1', metric: 'kwh', from: '2026-05-01T10:00:00.000Z', to: '2026-05-01T11:00:00.000Z' }
  end

  def seed_firmware
    D::Firmware.prepare_companion
    [[D1, U1], [D2, U1], [D3, U2]].each do |id, owner_id|
      Molecule::Database.create('iot_devices', { id:, owner_id:, firmware_version: '1.0.0' })
    end
    Molecule::Database.create('fleets', { id: F1, owner_id: U1, name: 'Main Fleet' })
    Molecule::Database.create('fleet_memberships', { fleet_id: F1, device_id: D2 })
  end

  def firmware_device_token
    lambda do |req, res, nxt|
      case req.headers['authorization']
      when 'Bearer tok-d1' then res.locals[:deviceAuth] = { deviceId: D1, ownerId: U1 }
      when 'Bearer tok-d2' then res.locals[:deviceAuth] = { deviceId: D2, ownerId: U1 }
      when 'Bearer no-locals' then nil
      else return res.status(401).json({ 'error' => 'Unauthorized' })
      end
      nxt.call
    end
  end

  def firmware_flow
    route('unauth', 'GET', '/')
    route('create_invalid', 'POST', '/', actor: :owner,
                                         body: { version: '', device_type: 'esp32', download_url: 'not-a-url' })
    firmware = route('create_fw', 'POST', '/', actor: :owner, body: firmware_body)
    id = firmware.fetch('id')
    route('read_other_404', 'GET', "/#{id}", actor: :other)
    route('update_fw', 'PUT', "/#{id}", actor: :owner, body: { release_notes: 'Security patch v2' })
    firmware_rollout_flow(id)
  end

  def firmware_body
    { version: '2.0.0', device_type: 'esp32', release_notes: 'Security patch',
      download_url: 'https://fw.example.test/2.0.0.bin', checksum: 'sha256:abc', file_size: 4096 }
  end

  def firmware_rollout_flow(id)
    route('rollout_draft_400', 'POST', '/rollouts', actor: :owner, body: { firmware_id: id, device_ids: [D1] })
    route('publish_fw', 'POST', "/#{id}/publish", actor: :owner)
    route('rollout_no_targets', 'POST', '/rollouts', actor: :owner, body: { firmware_id: id, device_ids: [D3] })
    input = { firmware_id: id, device_ids: [D1, D3], fleet_id: F1, strategy: 'gradual' }
    rollout = route('create_rollout', 'POST', '/rollouts', actor: :owner, body: input)
    path = "/rollouts/#{rollout.fetch('id')}/devices"
    route('list_rollouts', 'GET', '/rollouts/list', actor: :owner, query: { firmware_id: id })
    report_status('status_no_locals_401', path, D1, 'no-locals', 'in_progress')
    report_status('status_mismatch_403', path, D2, 'tok-d1', 'in_progress')
    finish_rollout(path, id)
  end

  def finish_rollout(path, id)
    report_status('status_d1_prog', path, D1, 'tok-d1', 'in_progress')
    report_status('status_d1_done', path, D1, 'tok-d1', 'completed')
    route('rollout_mid', 'GET', '/rollouts/list', actor: :owner, query: { firmware_id: id })
    report_status('status_d2_done', path, D2, 'tok-d2', 'completed')
    route('rollout_done', 'GET', '/rollouts/list', actor: :owner, query: { firmware_id: id })
  end

  def report_status(label, path, device, token, status)
    route(label, 'POST', "#{path}/#{device}/status", headers: { authorization: "Bearer #{token}" }, body: { status: })
  end
end

# Ruby versus published npm parity for domain resources.
class ResourcesDomainTest < Minitest::Test
  include ResourcesDomainEducationScenarios
  include ResourcesDomainHealthScenarios
  include ResourcesDomainDeviceScenarios

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/resources_domain.mjs'))
  raise 'Published domain resource reference unavailable' unless status.success?

  REF = JSON.parse(output)

  def setup
    @pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = @pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(@pool)
    @ref_ids = {}
    @ruby_ids = {}
  end

  def teardown
    @pool.close
    Molecule::Bond.reset
  end

  def test_course
    prepare_domain('course', D::Course)
    course_flow
  end

  def test_grade
    prepare_domain('grade', D::Grade)
    grade_flow
  end

  def test_journal_entry
    prepare_domain('journal_entry', D::JournalEntry, router: D::JournalEntry.create_journal_entry_router)
    journal_flow
  end

  def test_medication
    prepare_domain('medication', D::Medication, router: D::Medication.create_medication_router)
    medication_flow
  end

  def test_readings
    prepare_domain('readings', D::Readings, router: D::Readings.create_readings_router)
    readings_flow
  end

  def test_firmware
    router = D::Firmware.create_firmware_router(require_device_token: firmware_device_token)
    prepare_domain('firmware', D::Firmware, router:)
    seed_firmware
    firmware_flow
  end
end
