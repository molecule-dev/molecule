import fs from 'node:fs'
import path from 'node:path'
import * as bond from '@molecule/api-bond'
import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as course from '@molecule/api-resource-course'
import * as grade from '@molecule/api-resource-grade'
import * as journalEntry from '@molecule/api-resource-journal-entry'
import * as medication from '@molecule/api-resource-medication'
import * as readings from '@molecule/api-resource-readings'
import { mountJournalEntryRoutes } from '@molecule/api-resource-journal-entry/mount.js'
import { mountMedicationRoutes } from '@molecule/api-resource-medication/mount.js'
import { mountReadingsRoutes } from '@molecule/api-resource-readings/mount.js'
import { mountFirmwareRoutes } from '@molecule/api-resource-firmware/mount.js'

const PKG_ROOT = path.resolve(import.meta.dirname, '../../../packages/api/resources')
const U1 = '11111111-1111-4111-8111-111111111111'
const U2 = '22222222-2222-4222-8222-222222222222'
const U3 = '33333333-3333-4333-8333-333333333333'
const ORG1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const C1 = 'c1111111-1111-4111-8111-111111111111'
const C2 = 'c2222222-2222-4222-8222-222222222222'
const E1 = 'e1111111-1111-4111-8111-111111111111'
const E2 = 'e2222222-2222-4222-8222-222222222222'
const E3 = 'e3333333-3333-4333-8333-333333333333'
const A1 = 'a1111111-1111-4111-8111-111111111111'
const A2 = 'a2222222-2222-4222-8222-222222222222'
const D1 = 'd1111111-1111-4111-8111-111111111111'
const D2 = 'd2222222-2222-4222-8222-222222222222'
const D3 = 'd3333333-3333-4333-8333-333333333333'
const F1 = 'f1111111-1111-4111-8111-111111111111'
const ADMIN = { userId: U3, isAdmin: true }
const USER1 = { userId: U1 }
const USER2 = { userId: U2 }

function freshDb() {
  const pool = sqlite.createPool({ path: ':memory:' })
  db.setPool(pool)
  db.setStore(sqlite.createStore(pool))
  return pool
}

async function applyRawSql(raw) {
  const sql = sqlite.translateDdlToSqlite(raw.replace(/^\s*--.*$/gm, ''))
  for (const stmt of sql
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)) {
    await db.query(stmt)
  }
}

async function applySql(relPath) {
  await applyRawSql(fs.readFileSync(path.join(PKG_ROOT, relPath), 'utf8'))
}

async function callHandler(fn, { session = null, params = {}, query = {}, body = {} } = {}) {
  const headers = {}
  const res = {
    locals: session ? { session } : {},
    code: 200,
    data: null,
    status(c) {
      this.code = c
      return this
    },
    setHeader(k, v) {
      headers[k] = v
      return this
    },
    set(m) {
      Object.assign(headers, m)
      return this
    },
    json(d) {
      this.data = d
      return this
    },
    end(d) {
      if (d !== undefined) this.data = d
      return this
    },
  }
  await fn({ params, query, body, headers: {} }, res)
  return { status: res.code, headers, data: res.data }
}

function makeMiniRouter() {
  const routes = []
  const add = (method, pattern, ...stack) => {
    const names = []
    const re = new RegExp(
      '^' +
        pattern
          .split('/')
          .map((seg) =>
            seg.startsWith(':')
              ? (names.push(seg.slice(1)), '([^/]+)')
              : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          )
          .join('/') +
        '$',
    )
    routes.push({ method, re, names, stack })
  }
  return {
    get: (p, ...s) => add('GET', p, ...s),
    post: (p, ...s) => add('POST', p, ...s),
    put: (p, ...s) => add('PUT', p, ...s),
    patch: (p, ...s) => add('PATCH', p, ...s),
    delete: (p, ...s) => add('DELETE', p, ...s),
    async dispatch(
      method,
      urlPath,
      { session = null, query = {}, body = {}, headers: reqHeaders = {} } = {},
    ) {
      const route = routes.find((r) => r.method === method && r.re.test(urlPath))
      if (!route) return { status: 404, headers: {}, data: { error: 'Not found' } }
      const m = route.re.exec(urlPath)
      const params = Object.fromEntries(
        route.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]),
      )
      const headers = {}
      const req = {
        method,
        path: urlPath,
        params,
        query,
        body,
        headers: reqHeaders,
        ip: '127.0.0.1',
      }
      const res = {
        locals: session ? { session } : {},
        code: 200,
        data: null,
        sent: false,
        status(c) {
          this.code = c
          return this
        },
        setHeader(k, v) {
          headers[k] = v
          return this
        },
        set(m2) {
          Object.assign(headers, m2)
          return this
        },
        json(d) {
          this.data = d
          this.sent = true
          return this
        },
        end(d) {
          if (d !== undefined) this.data = d
          this.sent = true
          return this
        },
      }
      const run = async (idx) => {
        if (res.sent || idx >= route.stack.length) return
        const fn = route.stack[idx]
        if (fn.length >= 3) {
          let pending
          await fn(req, res, (err) => {
            if (err) {
              res.status(err.statusCode || 500).json({ error: err.message || String(err) })
              return
            }
            pending = run(idx + 1)
            return pending
          })
          await pending
        } else {
          await fn(req, res)
        }
      }
      await run(0)
      return { status: res.code, headers, data: res.data }
    },
  }
}

async function catchErr(fn) {
  try {
    await fn()
    return { ok: true }
  } catch (e) {
    return { ok: false, name: e.name, errorKey: e.errorKey, message: e.message }
  }
}

async function runCourse() {
  const pool = freshDb()
  await applySql('course/src/__setup__/courses.sql')
  const trace = []
  const c1 = await course.createCourse({
    org_id: ORG1,
    title: 'Algebra 101',
    slug: 'alg-101',
    created_by: U1,
  })
  await db.query('UPDATE courses SET created_at = $1 WHERE id = $2', [
    '2026-01-01T00:00:01.000Z',
    c1.id,
  ])
  const c2 = await course.createCourse({
    org_id: ORG1,
    title: 'Physics',
    status: 'published',
    created_by: U1,
  })
  await db.query('UPDATE courses SET created_at = $1 WHERE id = $2', [
    '2026-01-01T00:00:02.000Z',
    c2.id,
  ])
  trace.push(['create', { c1, c2 }])
  trace.push(['list_all', await course.listCourses(ORG1)])
  trace.push(['list_pub', await course.listCourses(ORG1, { status: 'published' })])
  trace.push([
    'update_c1',
    await course.updateCourse(c1.id, { status: 'published', description: 'Basics' }),
  ])
  const m1 = await course.createModule({ course_id: c1.id, title: 'Week 2', sort_order: 2 })
  const m2 = await course.createModule({ course_id: c1.id, title: 'Week 1', sort_order: 1 })
  trace.push(['modules', await course.listModules(c1.id)])
  const i1 = await course.createModuleItem({
    module_id: m2.id,
    kind: 'video',
    payload: { url: 'https://v.test/1' },
    sort_order: 2,
  })
  const i2 = await course.createModuleItem({
    module_id: m2.id,
    kind: 'reading',
    payload: 'intro text',
    sort_order: 1,
  })
  trace.push(['items', await course.listModuleItems(m2.id)])
  trace.push([
    'update_item',
    await course.updateModuleItem(i1.id, { payload: { url: 'https://v.test/2' } }),
  ])
  const enr1 = await course.createEnrollment({ user_id: U2, course_id: c1.id, role: 'student' })
  const enr1Dup = await course.createEnrollment({ user_id: U2, course_id: c1.id, role: 'ta' })
  const enrTa = await course.createEnrollment({ user_id: U3, course_id: c1.id, role: 'ta' })
  trace.push([
    'enrollments',
    {
      enr1,
      sameId: enr1.id === enr1Dup.id,
      dupRoleKept: enr1Dup.role,
      list: await course.listEnrollments(c1.id),
      taOnly: await course.listEnrollments(c1.id, { role: 'ta' }),
    },
  ])
  trace.push([
    'acl_initial',
    {
      creatorStaff: await course.isCourseStaff(U1, c1.id),
      taStaff: await course.isCourseStaff(U3, c1.id),
      studentStaff: await course.isCourseStaff(U2, c1.id),
      studentEnrolled: await course.isEnrolled(U2, c1.id),
      assertCreatorStaff: await catchErr(() => course.assertCourseStaff(U1, c1.id)),
      assertStudentStaff: await catchErr(() => course.assertCourseStaff(U2, c1.id)),
      assertStudentEnrolled: await catchErr(() => course.assertEnrolled(U2, c1.id)),
      assertMissing: await catchErr(() =>
        course.assertEnrolled(U2, '00000000-0000-4000-8000-000000000000'),
      ),
      requireMissing: await catchErr(() =>
        course.requireCourse('00000000-0000-4000-8000-000000000000'),
      ),
    },
  ])
  await course.updateEnrollment(enr1.id, { status: 'dropped' })
  await course.updateEnrollment(enrTa.id, { status: 'dropped' })
  trace.push([
    'acl_dropped',
    {
      taStaffAfterDrop: await course.isCourseStaff(U3, c1.id),
      studentEnrolledAfterDrop: await course.isEnrolled(U2, c1.id),
      assertDropped: await catchErr(() => course.assertEnrolled(U2, c1.id)),
    },
  ])
  trace.push([
    'deletes',
    {
      delItem: await course.deleteModuleItem(i2.id),
      delMod: await course.deleteModule(m1.id),
      delEnr: await course.deleteEnrollment(enr1.id),
      delCourse: await course.deleteCourse(c2.id),
      delMissing: await course.deleteCourse(c2.id),
    },
  ])
  await pool.end()
  return trace
}

async function runGrade() {
  const pool = freshDb()
  await applySql('grade/src/__setup__/grades.sql')
  const trace = []
  trace.push([
    'scale',
    {
      p: grade.toPercent(85, 100),
      p0: grade.toPercent(10, 0),
      lA: grade.resolveLetter(93, grade.defaultGradeScale),
      lBplus: grade.resolveLetter(88, grade.defaultGradeScale),
      lF: grade.resolveLetter(40, grade.defaultGradeScale),
    },
  ])
  trace.push(['create_unauth', await callHandler(grade.create, { body: {} })])
  trace.push(['create_student_403', await callHandler(grade.create, { session: USER1, body: {} })])
  trace.push([
    'create_missing_fk',
    await callHandler(grade.create, { session: ADMIN, body: { enrollmentId: E1 } }),
  ])
  trace.push([
    'create_bad_max',
    await callHandler(grade.create, {
      session: ADMIN,
      body: {
        enrollmentId: E1,
        assignmentId: A1,
        userId: U1,
        courseId: C1,
        scorePoints: 0,
        maxPoints: 0,
      },
    }),
  ])
  trace.push([
    'create_over_max',
    await callHandler(grade.create, {
      session: ADMIN,
      body: {
        enrollmentId: E1,
        assignmentId: A1,
        userId: U1,
        courseId: C1,
        scorePoints: 105,
        maxPoints: 100,
      },
    }),
  ])
  const g1 = await callHandler(grade.create, {
    session: ADMIN,
    body: {
      enrollmentId: E1,
      assignmentId: A1,
      userId: U1,
      courseId: C1,
      scorePoints: 95,
      maxPoints: 100,
      scale: grade.defaultGradeScale,
      comment: 'Great',
    },
  })
  const g2 = await callHandler(grade.create, {
    session: ADMIN,
    body: {
      enrollmentId: E1,
      assignmentId: A2,
      userId: U1,
      courseId: C1,
      scorePoints: 40,
      maxPoints: 50,
      scale: grade.defaultGradeScale,
    },
  })
  const g3 = await callHandler(grade.create, {
    session: ADMIN,
    body: {
      enrollmentId: E2,
      assignmentId: A1,
      userId: U1,
      courseId: C2,
      scorePoints: 84,
      maxPoints: 100,
      scale: grade.defaultGradeScale,
    },
  })
  const g4 = await callHandler(grade.create, {
    session: ADMIN,
    body: {
      enrollmentId: E3,
      assignmentId: A1,
      userId: U2,
      courseId: C1,
      scorePoints: 70,
      maxPoints: 100,
    },
  })
  trace.push(['created', { g1, g2, g3, g4 }])
  trace.push([
    'dup_409',
    await callHandler(grade.create, {
      session: ADMIN,
      body: {
        enrollmentId: E1,
        assignmentId: A1,
        userId: U1,
        courseId: C1,
        scorePoints: 90,
        maxPoints: 100,
      },
    }),
  ])
  trace.push([
    'bad_enr_400',
    await callHandler(grade.create, {
      session: ADMIN,
      body: {
        enrollmentId: E1,
        assignmentId: 'a9999999-9999-4999-8999-999999999999',
        userId: U2,
        courseId: C1,
        scorePoints: 90,
        maxPoints: 100,
      },
    }),
  ])
  trace.push([
    'list_student_scoped',
    await callHandler(grade.list, { session: USER1, query: { userId: U2 } }),
  ])
  trace.push([
    'list_admin_u2',
    await callHandler(grade.list, { session: ADMIN, query: { userId: U2 } }),
  ])
  trace.push([
    'read_other_403',
    await callHandler(grade.read, { session: USER1, params: { id: g4.data.id } }),
  ])
  trace.push([
    'read_own_ok',
    await callHandler(grade.read, { session: USER1, params: { id: g1.data.id } }),
  ])
  trace.push([
    'avg_own',
    await callHandler(grade.courseAverage, { session: USER1, params: { enrollmentId: E1 } }),
  ])
  trace.push([
    'avg_raw',
    await callHandler(grade.courseAverage, {
      session: USER1,
      params: { enrollmentId: E1 },
      query: { scale: 'raw' },
    }),
  ])
  trace.push([
    'avg_other_403',
    await callHandler(grade.courseAverage, { session: USER2, params: { enrollmentId: E1 } }),
  ])
  trace.push(['gpa_own', await callHandler(grade.gpa, { session: USER1, params: { userId: U1 } })])
  trace.push([
    'gpa_other_403',
    await callHandler(grade.gpa, { session: USER2, params: { userId: U1 } }),
  ])
  trace.push([
    'transcript_own',
    await callHandler(grade.transcript, { session: USER1, params: { userId: U1 } }),
  ])
  trace.push([
    'transcript_raw',
    await callHandler(grade.transcript, {
      session: USER1,
      params: { userId: U1 },
      query: { scale: 'raw' },
    }),
  ])
  trace.push([
    'update_ok',
    await callHandler(grade.update, {
      session: ADMIN,
      params: { id: g2.data.id },
      body: { scorePoints: 48, scale: grade.defaultGradeScale },
    }),
  ])
  trace.push([
    'del_ok',
    await callHandler(grade.del, { session: ADMIN, params: { id: g4.data.id } }),
  ])
  trace.push([
    'del_404',
    await callHandler(grade.del, { session: ADMIN, params: { id: g4.data.id } }),
  ])
  await pool.end()
  return trace
}

async function runJournalEntry() {
  const pool = freshDb()
  await applySql('journal-entry/src/__setup__/journal_entries.sql')
  const router = makeMiniRouter()
  mountJournalEntryRoutes(router)
  const trace = []
  trace.push([
    'helpers',
    {
      l5: journalEntry.levelByScore(5),
      l3: journalEntry.levelByScore(null),
      l0: journalEntry.levelByScore(0),
      n5: journalEntry.normalizeScore(5),
      n1: journalEntry.normalizeScore(1),
      nNull: journalEntry.normalizeScore(null),
    },
  ])
  trace.push(['unauth', await router.dispatch('GET', '/entries')])
  trace.push([
    'create_invalid',
    await router.dispatch('POST', '/entries', { session: USER1, body: { body: '', mood: 'bad' } }),
  ])
  const todayIso = new Date().toISOString()
  const yestIso = new Date(Date.now() - 86_400_000).toISOString()
  const longBody = 'word '.repeat(55).trim()
  const e1 = await router.dispatch('POST', '/entries', {
    session: USER1,
    body: {
      title: 'Day One',
      body: longBody,
      mood: 'good',
      tags: ['focus', 'work'],
      written_at: todayIso,
    },
  })
  const e2 = await router.dispatch('POST', '/entries', {
    session: USER1,
    body: {
      title: 'Yesterday, "notes"',
      body: 'Short reflection here',
      mood: 'radiant',
      tags: ['calm'],
      written_at: yestIso,
    },
  })
  trace.push(['create_e1', e1])
  trace.push(['create_e2', e2])
  trace.push([
    'list_u1',
    await router.dispatch('GET', '/entries', { session: USER1, query: { limit: '10' } }),
  ])
  trace.push([
    'read_other_404',
    await router.dispatch('GET', `/entries/${e1.data.id}`, { session: USER2 }),
  ])
  trace.push(['streak', await router.dispatch('GET', '/streak', { session: USER1 })])
  trace.push([
    'update_ok',
    await router.dispatch('PUT', `/entries/${e1.data.id}`, {
      session: USER1,
      body: { title: 'Updated Day One', body: 'Two words', mood: 'low', tags: ['updated'] },
    }),
  ])
  trace.push(['export_bad', await router.dispatch('GET', '/export/xml', { session: USER1 })])
  trace.push(['export_csv', await router.dispatch('GET', '/export/csv', { session: USER1 })])
  trace.push(['export_txt', await router.dispatch('GET', '/export/txt', { session: USER1 })])
  trace.push(['export_json', await router.dispatch('GET', '/export/json', { session: USER1 })])
  trace.push([
    'delete_ok',
    await router.dispatch('DELETE', `/entries/${e2.data.id}`, { session: USER1 }),
  ])
  trace.push([
    'read_after_del',
    await router.dispatch('GET', `/entries/${e2.data.id}`, { session: USER1 }),
  ])
  await pool.end()
  return trace
}

async function runMedication() {
  const pool = freshDb()
  await applySql('medication/src/__setup__/medications.sql')
  const router = makeMiniRouter()
  mountMedicationRoutes(router)
  const trace = []
  trace.push(['unauth', await router.dispatch('GET', '/')])
  trace.push([
    'create_invalid',
    await router.dispatch('POST', '/', {
      session: USER1,
      body: { name: '', dosage: '10mg', times_of_day: ['9:00'], start_date: '2026-02-29' },
    }),
  ])
  const m1 = await router.dispatch('POST', '/', {
    session: USER1,
    body: {
      name: 'Metformin',
      dosage: '500mg',
      unit: 'tablet',
      frequency: 'twice_daily',
      times_of_day: ['08:00', '20:00'],
      start_date: '2024-02-29',
    },
  })
  const m2 = await router.dispatch('POST', '/', {
    session: USER1,
    body: { name: 'Aspirin', dosage: '81mg', frequency: 'daily' },
  })
  trace.push(['create_m1', m1])
  trace.push(['create_m2', m2])
  trace.push(['list', await router.dispatch('GET', '/', { session: USER1 })])
  trace.push(['read_other_404', await router.dispatch('GET', `/${m1.data.id}`, { session: USER2 })])
  trace.push([
    'update_inactive',
    await router.dispatch('PUT', `/${m2.data.id}`, { session: USER1, body: { is_active: false } }),
  ])
  trace.push([
    'active_only_service',
    await medication.listMedicationsForOwner(U1, { include_inactive: false }),
  ])
  trace.push([
    'log1',
    await router.dispatch('POST', `/${m1.data.id}/logs`, {
      session: USER1,
      body: { status: 'taken', taken_at: '2026-06-01T08:00:00.000Z' },
    }),
  ])
  trace.push([
    'log2',
    await router.dispatch('POST', `/${m1.data.id}/logs`, {
      session: USER1,
      body: { status: 'taken', taken_at: '2026-06-01T20:00:00.000Z' },
    }),
  ])
  trace.push([
    'log3',
    await router.dispatch('POST', `/${m1.data.id}/logs`, {
      session: USER1,
      body: { status: 'missed', taken_at: '2026-06-02T08:00:00.000Z', notes: 'forgot' },
    }),
  ])
  trace.push([
    'log4',
    await router.dispatch('POST', `/${m1.data.id}/logs`, {
      session: USER1,
      body: { status: 'skipped', taken_at: '2026-06-02T20:00:00.000Z' },
    }),
  ])
  trace.push([
    'list_logs',
    await router.dispatch('GET', `/${m1.data.id}/logs`, {
      session: USER1,
      query: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-03T00:00:00.000Z' },
    }),
  ])
  trace.push([
    'logs_bad_date',
    await router.dispatch('GET', `/${m1.data.id}/logs`, {
      session: USER1,
      query: { from: 'not-a-date' },
    }),
  ])
  trace.push([
    'adherence',
    await router.dispatch('GET', '/adherence', {
      session: USER1,
      query: { from: '2026-06-01T00:00:00.000Z', to: '2026-06-03T00:00:00.000Z' },
    }),
  ])
  trace.push([
    'adherence_empty',
    await router.dispatch('GET', '/adherence', {
      session: USER1,
      query: { from: '2025-01-01T00:00:00.000Z', to: '2025-01-02T00:00:00.000Z' },
    }),
  ])
  trace.push([
    'adherence_bad',
    await router.dispatch('GET', '/adherence', { session: USER1, query: { to: '2026-02-30' } }),
  ])
  trace.push(['del_m2', await router.dispatch('DELETE', `/${m2.data.id}`, { session: USER1 })])
  await pool.end()
  return trace
}

async function runReadings() {
  const pool = freshDb()
  await applySql('readings/src/__setup__/readings.sql')
  const router = makeMiniRouter()
  mountReadingsRoutes(router)
  const trace = []
  trace.push(['unauth', await router.dispatch('GET', '/')])
  trace.push([
    'create_invalid',
    await router.dispatch('POST', '/', {
      session: USER1,
      body: { sensor_id: '', metric: 'kwh', value: 'bad' },
    }),
  ])
  trace.push([
    'bulk_invalid',
    await router.dispatch('POST', '/bulk', { session: USER1, body: { readings: [] } }),
  ])
  trace.push([
    'create_ok',
    await router.dispatch('POST', '/', {
      session: USER1,
      body: {
        sensor_id: 'meter-1',
        metric: 'kwh',
        value: 1.5,
        unit: 'kWh',
        recorded_at: '2026-05-01T10:02:00.000Z',
        metadata: { loc: 'garage' },
      },
    }),
  ])
  trace.push([
    'bulk_ok',
    await router.dispatch('POST', '/bulk', {
      session: USER1,
      body: {
        readings: [
          {
            sensor_id: 'meter-1',
            metric: 'kwh',
            value: 2.5,
            unit: 'kWh',
            recorded_at: '2026-05-01T10:04:00.000Z',
          },
          {
            sensor_id: 'meter-1',
            metric: 'kwh',
            value: 4.0,
            unit: 'kWh',
            recorded_at: '2026-05-01T11:10:00.000Z',
          },
          {
            sensor_id: 'meter-2',
            metric: 'temp',
            value: 22.0,
            unit: 'C',
            recorded_at: '2026-05-01T10:03:00.000Z',
          },
        ],
      },
    }),
  ])
  trace.push([
    'raw_all',
    await router.dispatch('GET', '/', {
      session: USER1,
      query: {
        sensor_id: 'meter-1',
        metric: 'kwh',
        from: '2026-05-01T10:00:00.000Z',
        to: '2026-05-01T11:00:00.000Z',
      },
    }),
  ])
  trace.push(['raw_other_user', await router.dispatch('GET', '/', { session: USER2 })])
  trace.push(['count_u1', await readings.countReadings(U1)])
  trace.push([
    'query_invalid',
    await router.dispatch('GET', '/', { session: USER1, query: { granularity: 'week' } }),
  ])

  // Verify PostgreSQL aggregation SQL + params + row mapping via stub pool
  const captured = []
  db.setPool({
    async query(sql, params) {
      captured.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
      return {
        rows: [
          {
            bucket_at: '2026-05-01T10:00:00.000Z',
            metric: 'kwh',
            sensor_id: 'meter-1',
            min: '1.5',
            max: '2.5',
            avg: '2',
            sum: '4',
            count: '2',
          },
        ],
        rowCount: 1,
      }
    },
    async end() {},
  })
  const agg = await readings.listAggregatedReadings(U1, {
    granularity: 'hour',
    sensor_id: 'meter-1',
    metric: 'kwh',
    from: '2026-05-01T10:00:00.000Z',
    to: '2026-05-01T12:00:00.000Z',
    limit: 100,
  })
  trace.push(['agg_pg', { captured, agg }])
  await pool.end()
  return trace
}

async function runFirmware() {
  const pool = freshDb()
  await applySql('firmware/src/__setup__/firmware.sql')
  await applyRawSql(`
    CREATE TABLE IF NOT EXISTS iot_devices (id UUID PRIMARY KEY, owner_id UUID NOT NULL, firmware_version TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS fleets (id UUID PRIMARY KEY, owner_id UUID NOT NULL, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS fleet_memberships (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), fleet_id UUID NOT NULL, device_id UUID NOT NULL);
    CREATE TABLE IF NOT EXISTS device_commands (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), device_id UUID NOT NULL, command_type TEXT NOT NULL, payload JSONB NOT NULL, priority TEXT NOT NULL, status TEXT NOT NULL, result JSONB, error_message TEXT, acknowledged_at TIMESTAMPTZ, completed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  `)
  await db.create('iot_devices', { id: D1, owner_id: U1, firmware_version: '1.0.0' })
  await db.create('iot_devices', { id: D2, owner_id: U1, firmware_version: '1.0.0' })
  await db.create('iot_devices', { id: D3, owner_id: U2, firmware_version: '1.0.0' })
  await db.create('fleets', { id: F1, owner_id: U1, name: 'Main Fleet' })
  await db.create('fleet_memberships', { fleet_id: F1, device_id: D2 })

  const router = makeMiniRouter()
  mountFirmwareRoutes(router, {
    requireDeviceToken: (req, res, next) => {
      const tok = req.headers.authorization
      if (tok === 'Bearer tok-d1') res.locals.deviceAuth = { deviceId: D1, ownerId: U1 }
      else if (tok === 'Bearer tok-d2') res.locals.deviceAuth = { deviceId: D2, ownerId: U1 }
      else if (tok === 'Bearer no-locals') {
        /* intentionally unset */
      } else {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
      next()
    },
  })

  const trace = []
  trace.push(['unauth', await router.dispatch('GET', '/')])
  trace.push([
    'create_invalid',
    await router.dispatch('POST', '/', {
      session: USER1,
      body: { version: '', device_type: 'esp32', download_url: 'not-a-url' },
    }),
  ])
  const fw = await router.dispatch('POST', '/', {
    session: USER1,
    body: {
      version: '2.0.0',
      device_type: 'esp32',
      release_notes: 'Security patch',
      download_url: 'https://fw.example.test/2.0.0.bin',
      checksum: 'sha256:abc',
      file_size: 4096,
    },
  })
  trace.push(['create_fw', fw])
  const fwId = fw.data.id
  trace.push([
    'list_fw',
    await router.dispatch('GET', '/', {
      session: USER1,
      query: { device_type: 'esp32', status: 'draft' },
    }),
  ])
  trace.push(['read_other_404', await router.dispatch('GET', `/${fwId}`, { session: USER2 })])
  trace.push([
    'update_fw',
    await router.dispatch('PUT', `/${fwId}`, {
      session: USER1,
      body: { release_notes: 'Security patch v2' },
    }),
  ])
  trace.push([
    'rollout_draft_400',
    await router.dispatch('POST', '/rollouts', {
      session: USER1,
      body: { firmware_id: fwId, device_ids: [D1] },
    }),
  ])
  trace.push(['publish_fw', await router.dispatch('POST', `/${fwId}/publish`, { session: USER1 })])
  trace.push([
    'rollout_no_targets',
    await router.dispatch('POST', '/rollouts', {
      session: USER1,
      body: { firmware_id: fwId, device_ids: [D3] },
    }),
  ])
  const ro = await router.dispatch('POST', '/rollouts', {
    session: USER1,
    body: { firmware_id: fwId, device_ids: [D1, D3], fleet_id: F1, strategy: 'gradual' },
  })
  trace.push(['create_rollout', ro])
  const roId = ro.data.id
  trace.push([
    'list_rollouts',
    await router.dispatch('GET', '/rollouts/list', {
      session: USER1,
      query: { firmware_id: fwId },
    }),
  ])
  trace.push([
    'status_no_locals_401',
    await router.dispatch('POST', `/rollouts/${roId}/devices/${D1}/status`, {
      headers: { authorization: 'Bearer no-locals' },
      body: { status: 'in_progress' },
    }),
  ])
  trace.push([
    'status_mismatch_403',
    await router.dispatch('POST', `/rollouts/${roId}/devices/${D2}/status`, {
      headers: { authorization: 'Bearer tok-d1' },
      body: { status: 'in_progress' },
    }),
  ])
  trace.push([
    'status_d1_prog',
    await router.dispatch('POST', `/rollouts/${roId}/devices/${D1}/status`, {
      headers: { authorization: 'Bearer tok-d1' },
      body: { status: 'in_progress' },
    }),
  ])
  trace.push([
    'status_d1_done',
    await router.dispatch('POST', `/rollouts/${roId}/devices/${D1}/status`, {
      headers: { authorization: 'Bearer tok-d1' },
      body: { status: 'completed' },
    }),
  ])
  trace.push([
    'rollout_mid',
    await router.dispatch('GET', '/rollouts/list', {
      session: USER1,
      query: { firmware_id: fwId },
    }),
  ])
  trace.push([
    'status_d2_done',
    await router.dispatch('POST', `/rollouts/${roId}/devices/${D2}/status`, {
      headers: { authorization: 'Bearer tok-d2' },
      body: { status: 'completed' },
    }),
  ])
  trace.push([
    'rollout_done',
    await router.dispatch('GET', '/rollouts/list', {
      session: USER1,
      query: { firmware_id: fwId },
    }),
  ])
  trace.push([
    'devices_after',
    await db.findMany('iot_devices', {
      where: [{ field: 'owner_id', operator: '=', value: U1 }],
      orderBy: [{ field: 'id', direction: 'asc' }],
    }),
  ])

  // Failure path rollout
  const roFail = await router.dispatch('POST', '/rollouts', {
    session: USER1,
    body: { firmware_id: fwId, device_ids: [D1], strategy: 'canary' },
  })
  trace.push([
    'status_fail',
    await router.dispatch('POST', `/rollouts/${roFail.data.id}/devices/${D1}/status`, {
      headers: { authorization: 'Bearer tok-d1' },
      body: { status: 'failed', error_message: 'checksum mismatch' },
    }),
  ])
  trace.push([
    'rollouts_failed',
    await router.dispatch('GET', '/rollouts/list', { session: USER1, query: { status: 'failed' } }),
  ])
  await pool.end()
  return trace
}

const results = {
  course: await runCourse(),
  grade: await runGrade(),
  journal_entry: await runJournalEntry(),
  medication: await runMedication(),
  readings: await runReadings(),
  firmware: await runFirmware(),
}
console.log(JSON.stringify(results))
