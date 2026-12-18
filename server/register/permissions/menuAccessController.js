const MENU_GROUPS = [
  { key: 'main', openToAll: true },
  { key: 'admin', openToAll: false },
  { key: 'crm', openToAll: false },
  { key: 'personnel', openToAll: false },
  { key: 'references', openToAll: true },
  { key: 'statistics', openToAll: true },
]

const GROUP_KEYS = MENU_GROUPS.map((item) => item.key)

const roleNameOf = async (dbPool, userId) => {
  const result = await dbPool.query(
    `SELECT r.name AS role_name
     FROM users u
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [userId]
  )
  return result.rows[0]?.role_name || null
}

const isAdministrator = (roleName) => roleName === 'Администратор'

const alwaysSeesGroup = (roleName, groupKey) => {
  if (isAdministrator(roleName)) return true
  if (groupKey === 'admin') return false
  if (roleName === 'Директор') return true
  if (groupKey === 'personnel' && roleName === 'Руководитель отдела') return true
  return false
}

let schemaReady = false

const ensureMenuAccessSchema = async (dbPool) => {
  if (schemaReady) return
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS menu_group_settings (
      group_key VARCHAR(40) PRIMARY KEY,
      open_to_all BOOLEAN NOT NULL DEFAULT FALSE
    )
  `)
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS menu_group_departments (
      group_key VARCHAR(40) NOT NULL REFERENCES menu_group_settings(group_key) ON DELETE CASCADE,
      department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
      PRIMARY KEY (group_key, department_id)
    )
  `)
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS menu_group_users (
      group_key VARCHAR(40) NOT NULL REFERENCES menu_group_settings(group_key) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (group_key, user_id)
    )
  `)

  for (const group of MENU_GROUPS) {
    const inserted = await dbPool.query(
      `INSERT INTO menu_group_settings (group_key, open_to_all)
       VALUES ($1, $2)
       ON CONFLICT (group_key) DO NOTHING
       RETURNING group_key`,
      [group.key, group.openToAll]
    )
    if (inserted.rowCount && group.key === 'crm') {
      await dbPool.query(
        `INSERT INTO menu_group_departments (group_key, department_id)
         SELECT 'crm', d.id
         FROM departments d
         WHERE lower(d.name) LIKE '%коммерч%'
         ON CONFLICT DO NOTHING`
      )
    }
  }
  schemaReady = true
}

const loadSettings = async (dbPool) => {
  await ensureMenuAccessSchema(dbPool)
  const settings = await dbPool.query(
    `SELECT group_key, open_to_all FROM menu_group_settings`
  )
  const departments = await dbPool.query(
    `SELECT group_key, department_id FROM menu_group_departments`
  )
  const users = await dbPool.query(
    `SELECT group_key, user_id FROM menu_group_users`
  )

  const byKey = {}
  for (const group of MENU_GROUPS) {
    const row = settings.rows.find((item) => item.group_key === group.key)
    byKey[group.key] = {
      key: group.key,
      openToAll: row ? Boolean(row.open_to_all) : group.openToAll,
      departmentIds: [],
      userIds: [],
    }
  }
  for (const row of departments.rows) {
    if (byKey[row.group_key]) byKey[row.group_key].departmentIds.push(Number(row.department_id))
  }
  for (const row of users.rows) {
    if (byKey[row.group_key]) byKey[row.group_key].userIds.push(Number(row.user_id))
  }
  return GROUP_KEYS.map((key) => byKey[key])
}

const resolveGroups = async (dbPool, userId) => {
  const roleName = await roleNameOf(dbPool, userId)
  const userRow = await dbPool.query(
    `SELECT department_id FROM users WHERE id = $1`,
    [userId]
  )
  if (!userRow.rows.length) {
    return { groups: Object.fromEntries(GROUP_KEYS.map((key) => [key, false])) }
  }
  const departmentId = userRow.rows[0].department_id
    ? Number(userRow.rows[0].department_id)
    : null
  const settings = await loadSettings(dbPool)
  const groups = {}
  for (const item of settings) {
    if (alwaysSeesGroup(roleName, item.key)) {
      groups[item.key] = true
      continue
    }
    if (item.openToAll) {
      groups[item.key] = true
      continue
    }
    const byDept = departmentId && item.departmentIds.includes(departmentId)
    const byUser = item.userIds.includes(Number(userId))
    groups[item.key] = Boolean(byDept || byUser)
  }
  return { roleName, groups }
}

const requireAdministrator = async (dbPool, userId) => {
  const id = parseInt(userId, 10)
  if (!id) return { error: 'Нужен администратор', status: 400 }
  const roleName = await roleNameOf(dbPool, id)
  if (!isAdministrator(roleName)) {
    return { error: 'Только администратор меняет доступ к меню', status: 403 }
  }
  return { userId: id }
}

const getMyMenuAccess = (dbPool) => async (req, res) => {
  const userId = parseInt(req.params.userId, 10)
  if (!userId) return res.status(400).json({ error: 'Не указан сотрудник' })
  try {
    const { groups } = await resolveGroups(dbPool, userId)
    res.json({ groups })
  } catch (error) {
    console.error('Ошибка чтения доступа к меню:', error)
    res.status(500).json({ error: 'Не удалось прочитать доступ к меню' })
  }
}

const getMenuAccessSettings = (dbPool) => async (req, res) => {
  const gate = await requireAdministrator(dbPool, req.params.userId)
  if (gate.error) return res.status(gate.status).json({ error: gate.error })
  try {
    const groups = await loadSettings(dbPool)
    res.json({ groups })
  } catch (error) {
    console.error('Ошибка настроек доступа к меню:', error)
    res.status(500).json({ error: 'Не удалось загрузить настройки' })
  }
}

const putMenuAccessSettings = (dbPool) => async (req, res) => {
  const gate = await requireAdministrator(dbPool, req.body && req.body.userId)
  if (gate.error) return res.status(gate.status).json({ error: gate.error })
  const incoming = Array.isArray(req.body && req.body.groups) ? req.body.groups : []
  try {
    await ensureMenuAccessSchema(dbPool)
    const client = await dbPool.connect()
    try {
      await client.query('BEGIN')
      for (const item of incoming) {
        if (!GROUP_KEYS.includes(item.key)) continue
        await client.query(
          `INSERT INTO menu_group_settings (group_key, open_to_all)
           VALUES ($1, $2)
           ON CONFLICT (group_key) DO UPDATE SET open_to_all = EXCLUDED.open_to_all`,
          [item.key, Boolean(item.openToAll)]
        )
        await client.query(`DELETE FROM menu_group_departments WHERE group_key = $1`, [item.key])
        await client.query(`DELETE FROM menu_group_users WHERE group_key = $1`, [item.key])
        const departmentIds = Array.isArray(item.departmentIds)
          ? [...new Set(item.departmentIds.map((id) => parseInt(id, 10)).filter(Boolean))]
          : []
        const userIds = Array.isArray(item.userIds)
          ? [...new Set(item.userIds.map((id) => parseInt(id, 10)).filter(Boolean))]
          : []
        for (const departmentId of departmentIds) {
          await client.query(
            `INSERT INTO menu_group_departments (group_key, department_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
            [item.key, departmentId]
          )
        }
        for (const targetId of userIds) {
          await client.query(
            `INSERT INTO menu_group_users (group_key, user_id) VALUES ($1, $2)
             ON CONFLICT DO NOTHING`,
            [item.key, targetId]
          )
        }
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
    const groups = await loadSettings(dbPool)
    res.json({ groups })
  } catch (error) {
    console.error('Ошибка сохранения доступа к меню:', error)
    res.status(500).json({ error: 'Не удалось сохранить доступ к меню' })
  }
}

module.exports = {
  getMyMenuAccess,
  getMenuAccessSettings,
  putMenuAccessSettings,
  ensureMenuAccessSchema,
}
