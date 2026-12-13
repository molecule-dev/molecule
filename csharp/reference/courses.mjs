import * as api from '@molecule/api-resource-course'
import { setStore } from '@molecule/api-database'
let id = 0
const tables = new Map()
function rows(t) {
  if (!tables.has(t)) tables.set(t, [])
  return tables.get(t)
}
function select(t, conditions) {
  return rows(t).filter((row) => conditions.every((c) => row[c.field] === c.value))
}
setStore({
  create: (t, input) => {
    const row = { ...input, id: String(++id) }
    rows(t).push(row)
    return { data: row, affected: 1 }
  },
  findById: (t, key) => rows(t).find((r) => r.id === key) ?? null,
  findOne: (t, where) => select(t, where)[0] ?? null,
  findMany: (t, { where, orderBy, limit, offset = 0 }) => {
    const list = select(t, where)
    const { field, direction } = orderBy[0]
    return list
      .sort((a, b) => (a[field] - b[field]) * (direction === 'asc' ? 1 : -1))
      .slice(offset, limit ? offset + limit : undefined)
  },
  count: (t, where) => select(t, where).length,
  updateById: (t, key, data) => {
    const row = rows(t).find((r) => r.id === key)
    return row ? { data: Object.assign(row, data), affected: 1 } : { affected: 0 }
  },
  deleteById: (t, key) => {
    const list = rows(t)
    const index = list.findIndex((r) => r.id === key)
    if (index === -1) return { affected: 0 }
    list.splice(index, 1)
    return { affected: 1 }
  },
})
const out = []
const course = await api.createCourse({ org_id: 'org', title: 'Biographies', created_by: 'owner' })
out.push(course.status, course.description, course.slug, (await api.getCourse(course.id)).title)
out.push((await api.updateCourse(course.id, { status: 'published' })).status)
const page = await api.listCourses('org', { status: 'published' })
out.push(
  [page.data.length, page.total, page.limit, page.offset],
  (await api.listCourses('other')).total,
)
const modules = []
for (const n of [2, 1])
  modules.push(await api.createModule({ course_id: course.id, title: 'M' + n, sort_order: n }))
out.push((await api.listModules(course.id)).map((m) => m.title))
const module = modules[0]
out.push(
  (await api.updateModule(module.id, { title: 'updated' })).title,
  (await api.getModule(module.id)).title,
)
const item = await api.createModuleItem({
  module_id: module.id,
  kind: 'text',
  payload: 'first',
  sort_order: 2,
})
out.push(item.payload, (await api.getModuleItem(item.id)).kind)
for (const payload of ['text', true, 1, null])
  out.push((await api.updateModuleItem(item.id, { payload })).payload)
out.push((await api.listModuleItems(module.id)).length)
const enrollments = []
for (const [user_id, role, status] of [
  ['one', 'student'],
  ['two', 'ta'],
  ['three', 'instructor'],
  ['four', 'ta', 'inactive'],
]) {
  const enrollment = await api.createEnrollment({ course_id: course.id, user_id, role, status })
  enrollments.push(enrollment)
  out.push([
    enrollment.role,
    enrollment.status,
    (await api.createEnrollment({ course_id: course.id, user_id, role: 'other' })).id ===
      enrollment.id,
  ])
}
for (const user of ['owner', 'one', 'two', 'three', 'four', 'other']) {
  out.push(await api.isCourseStaff(user, course.id), await api.isEnrolled(user, course.id))
  for (const method of ['assertCourseStaff', 'assertEnrolled'])
    try {
      await api[method](user, course.id)
      out.push('ok')
    } catch (e) {
      out.push([e.name, e.errorKey, e.message.replace(course.id, 'COURSE')])
    }
}
out.push((await api.listEnrollments(course.id, { role: 'ta', status: 'active' })).length)
out.push(
  (await api.updateEnrollment(enrollments[0].id, { role: 'ta' })).role,
  await api.isCourseStaff('one', course.id),
)
out.push(
  await api.deleteEnrollment(enrollments[0].id),
  await api.deleteModuleItem(item.id),
  await api.deleteModule(module.id),
  await api.deleteCourse(course.id),
  await api.deleteCourse(course.id),
)
try {
  await api.requireCourse('missing')
} catch (e) {
  out.push([e.name, e.errorKey, e.message])
}
console.log(JSON.stringify(out))
