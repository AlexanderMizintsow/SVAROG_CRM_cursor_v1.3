// tasksController.js
const { DateTime } = require('luxon')
const axios = require('axios')
const fs = require('fs')
const path = require('path')
const { BPE_API_URL } = require('../config')
const userAbsence = require('../userAbsenceService')
const { assertNotDirectorAssignee } = require('../directorAssigneeGuard')
const {
  notifyStaffDevicesSafe,
  notifyStaffProjectEvent,
} = require('../staffMobilePush')
const {
  GLOBAL_TASK_COMPLETION_PCT_SELECT_SQL,
} = require('../globalTaskCompletionSql')

let _warnedMissingBpeUrl = false

function notifyBpeTaskUpdated(taskId) {
  if (!taskId) return
  if (!_warnedMissingBpeUrl && !(process.env.BPE_API_URL || process.env.BPE_WEBHOOK_URL)) {
    _warnedMissingBpeUrl = true
    console.warn('BPE webhook: не задан BPE_API_URL/BPE_WEBHOOK_URL в .env, использую fallback из config (localhost:5010). На другом ПК задайте BPE_API_URL.')
  }
  const url = `${BPE_API_URL.replace(/\/$/, '')}/api/bp/webhooks/task-updated`
  axios.post(url, { task_id: taskId }, { timeout: 5000 }).catch((err) => {
    console.warn('BPE webhook task-updated:', err.message)
  })
}

function notifyBpeProjectUpdated(globalTaskId) {
  if (!globalTaskId) return
  if (!_warnedMissingBpeUrl && !(process.env.BPE_API_URL || process.env.BPE_WEBHOOK_URL)) {
    _warnedMissingBpeUrl = true
    console.warn('BPE webhook: не задан BPE_API_URL/BPE_WEBHOOK_URL в .env, использую fallback из config (localhost:5010). На другом ПК задайте BPE_API_URL.')
  }
  const url = `${BPE_API_URL.replace(/\/$/, '')}/api/bp/webhooks/project-updated`
  axios.post(url, { global_task_id: globalTaskId }, { timeout: 5000 }).catch((err) => {
    console.warn('BPE webhook project-updated:', err.message)
  })
}

async function getGlobalTaskParticipantUserIds(db, globalTaskId) {
  if (!globalTaskId) return []
  const ids = new Set()
  try {
    const gtRes = await db.query('SELECT created_by FROM global_tasks WHERE id = $1', [globalTaskId])
    if (gtRes.rows?.length && gtRes.rows[0]?.created_by != null) {
      ids.add(String(gtRes.rows[0].created_by))
    }
    const respRes = await db.query(
      'SELECT user_id FROM global_task_responsibles WHERE global_task_id = $1',
      [globalTaskId]
    )
    respRes.rows?.forEach((r) => {
      if (r.user_id != null) ids.add(String(r.user_id))
    })
  } catch (e) {
    console.error('getGlobalTaskParticipantUserIds:', e)
  }
  return Array.from(ids)
}

const tableMissing = (error) => error && error.code === '42P01'

function formatGoalCheckerName(row) {
  const last = String(row.last_name || '').trim()
  const first = String(row.first_name || '').trim()
  const middle = String(row.middle_name || '').trim()
  const initials =
    (first ? `${first[0].toUpperCase()}.` : '') +
    (middle ? `${middle[0].toUpperCase()}.` : '')
  const name = `${last}${initials ? ` ${initials}` : ''}`.trim()
  return name || 'Участник'
}

function mapGoalCheckRow(row) {
  return {
    goalIndex: Number(row.goal_index),
    checked: row.is_checked === true || row.is_checked === 1,
    updatedBy: row.updated_by != null ? Number(row.updated_by) : null,
    updatedByName: formatGoalCheckerName(row),
    updatedAt: row.updated_at || null,
  }
}

/** Подтянуть общие галочки целей (не влияет на %). Если таблицы нет — пусто. */
async function attachGoalChecksToTasks(dbPool, tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return tasks
  const ids = tasks
    .map((t) => Number(t.id))
    .filter((id) => Number.isFinite(id) && id > 0)
  if (!ids.length) {
    tasks.forEach((t) => {
      if (!t.goal_checks) t.goal_checks = {}
    })
    return tasks
  }
  try {
    const { rows } = await dbPool.query(
      `SELECT c.global_task_id, c.goal_index, c.is_checked, c.updated_by, c.updated_at,
              u.last_name, u.first_name, u.middle_name
       FROM global_task_goal_checks c
       LEFT JOIN users u ON u.id = c.updated_by
       WHERE c.global_task_id = ANY($1::int[])`,
      [ids]
    )
    const byTask = {}
    rows.forEach((row) => {
      const tid = Number(row.global_task_id)
      if (!byTask[tid]) byTask[tid] = {}
      const mapped = mapGoalCheckRow(row)
      byTask[tid][String(mapped.goalIndex)] = mapped
    })
    tasks.forEach((t) => {
      t.goal_checks = byTask[Number(t.id)] || {}
    })
  } catch (error) {
    if (!tableMissing(error)) throw error
    tasks.forEach((t) => {
      t.goal_checks = {}
    })
  }
  return tasks
}

function formatUserShortName(row, prefix = '') {
  const last = String(row[`${prefix}last_name`] || row.last_name || '').trim()
  const first = String(row[`${prefix}first_name`] || row.first_name || '').trim()
  const middle = String(row[`${prefix}middle_name`] || row.middle_name || '').trim()
  const initials =
    (first ? `${first[0].toUpperCase()}.` : '') +
    (middle ? `${middle[0].toUpperCase()}.` : '')
  const name = `${last}${initials ? ` ${initials}` : ''}`.trim()
  return name || 'Участник'
}

function mapReworkRow(row) {
  return {
    id: Number(row.id),
    globalTaskId: Number(row.global_task_id),
    comment: String(row.comment || '').trim(),
    assigneeUserId: Number(row.assignee_user_id),
    assigneeName: formatUserShortName(row, 'a_'),
    createdBy: Number(row.created_by),
    createdByName: formatUserShortName(row, 'c_'),
    isCompleted: row.is_completed === true || row.is_completed === 1,
    completedAt: row.completed_at || null,
    completedBy: row.completed_by != null ? Number(row.completed_by) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

async function attachReworksToTasks(dbPool, tasks) {
  if (!Array.isArray(tasks) || !tasks.length) return tasks
  const ids = tasks
    .map((t) => Number(t.id))
    .filter((id) => Number.isFinite(id) && id > 0)
  if (!ids.length) {
    tasks.forEach((t) => {
      if (!t.reworks) t.reworks = []
    })
    return tasks
  }
  try {
    const { rows } = await dbPool.query(
      `SELECT r.*,
              au.last_name AS a_last_name, au.first_name AS a_first_name, au.middle_name AS a_middle_name,
              cu.last_name AS c_last_name, cu.first_name AS c_first_name, cu.middle_name AS c_middle_name
       FROM global_task_reworks r
       LEFT JOIN users au ON au.id = r.assignee_user_id
       LEFT JOIN users cu ON cu.id = r.created_by
       WHERE r.global_task_id = ANY($1::int[])
       ORDER BY r.created_at ASC, r.id ASC`,
      [ids]
    )
    const byTask = {}
    rows.forEach((row) => {
      const tid = Number(row.global_task_id)
      if (!byTask[tid]) byTask[tid] = []
      byTask[tid].push(mapReworkRow(row))
    })
    tasks.forEach((t) => {
      t.reworks = byTask[Number(t.id)] || []
    })
  } catch (error) {
    if (!tableMissing(error)) throw error
    tasks.forEach((t) => {
      t.reworks = []
    })
  }
  return tasks
}

async function getProjectCompletionPct(dbPool, globalTaskId) {
  const { rows } = await dbPool.query(
    `SELECT ${GLOBAL_TASK_COMPLETION_PCT_SELECT_SQL} AS pct
     FROM global_tasks gt WHERE gt.id = $1`,
    [globalTaskId]
  )
  return rows[0] != null ? Number(rows[0].pct) || 0 : 0
}

async function rematchGoalChecksAfterGoalsUpdate(dbPool, globalTaskId, oldGoals, newGoals) {
  const oldList = Array.isArray(oldGoals) ? oldGoals : []
  const newList = Array.isArray(newGoals) ? newGoals : []
  let existing = []
  try {
    const { rows } = await dbPool.query(
      `SELECT goal_index, is_checked, updated_by, updated_at
       FROM global_task_goal_checks
       WHERE global_task_id = $1`,
      [globalTaskId]
    )
    existing = rows
  } catch (error) {
    if (tableMissing(error)) return
    throw error
  }

  const byOldIndex = {}
  existing.forEach((r) => {
    byOldIndex[Number(r.goal_index)] = r
  })

  const usedOld = new Set()
  const nextRows = []
  newList.forEach((goal, newIndex) => {
    const text = String(goal || '').trim()
    if (!text) return
    let oldIndex = -1
    for (let i = 0; i < oldList.length; i++) {
      if (usedOld.has(i)) continue
      if (String(oldList[i] || '').trim() === text) {
        oldIndex = i
        break
      }
    }
    if (oldIndex < 0) return
    usedOld.add(oldIndex)
    const prev = byOldIndex[oldIndex]
    if (!prev) return
    nextRows.push({
      goal_index: newIndex,
      is_checked: prev.is_checked,
      updated_by: prev.updated_by,
      updated_at: prev.updated_at,
    })
  })

  await dbPool.query(`DELETE FROM global_task_goal_checks WHERE global_task_id = $1`, [
    globalTaskId,
  ])
  for (const row of nextRows) {
    await dbPool.query(
      `INSERT INTO global_task_goal_checks
         (global_task_id, goal_index, is_checked, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, COALESCE($5, CURRENT_TIMESTAMP))`,
      [
        globalTaskId,
        row.goal_index,
        row.is_checked,
        row.updated_by,
        row.updated_at,
      ]
    )
  }
}

function emitGlobalTaskChanged(dbPool, io, userIds, globalTaskId, reason, payload = {}) {
  if (!userIds || userIds.length === 0 || !globalTaskId) return
  const message = {
    globalTaskId: Number(globalTaskId),
    reason: reason || 'changed',
    title: payload.title || null,
    authorId: payload.authorId != null ? Number(payload.authorId) : null,
    ...(payload.deadline != null && { deadline: payload.deadline }),
    ...(payload.isEmailReply === true && { isEmailReply: true, senderUserIds: payload.senderUserIds || [] }),
    ...(payload.isUnpublishedEmailChange === true && { isUnpublishedEmailChange: true }),
    ...(payload.performedByUserId != null && { performedByUserId: Number(payload.performedByUserId) }),
    ...(payload.assigneeUserId != null && { assigneeUserId: Number(payload.assigneeUserId) }),
  }
  if (io) {
    for (const uid of userIds) {
      io.to(String(uid)).emit('globalTaskChanged', message)
    }
  }
  // Expo push для POZ-Staff (веб + мобилка)
  if (dbPool) {
    notifyStaffProjectEvent(dbPool, userIds, globalTaskId, reason, payload)
  }
}

/** Проверяет, достиг ли прогресс проекта 100%, и при необходимости эмитит progress_100 */
async function checkAndEmitProgress100(dbPool, io, globalTaskId) {
  if (!globalTaskId || !io) return
  try {
    const r = await dbPool.query(
      `SELECT
        gt.title,
        gt.created_by as author_id,
        ${GLOBAL_TASK_COMPLETION_PCT_SELECT_SQL} as pct
      FROM global_tasks gt WHERE gt.id = $1`,
      [globalTaskId]
    )
    if (r.rows.length === 0) return
    const pct = Number(r.rows[0].pct)
    if (pct < 100) return
    const title = r.rows[0].title || null
    const authorId = r.rows[0].author_id != null ? Number(r.rows[0].author_id) : null
    const participantIds = await getGlobalTaskParticipantUserIds(dbPool, globalTaskId)
    if (participantIds && participantIds.length > 0) {
      emitGlobalTaskChanged(dbPool, io, participantIds, globalTaskId, 'progress_100', { title, authorId })
    }
  } catch (err) {
    console.error('checkAndEmitProgress100:', err)
  }
}

// Функция для форматирования даты
function formatDeadline(dateString) {
  try {
    // Просто форматируем исходную дату без изменения времени
    const date = new Date(dateString)

    if (isNaN(date.getTime())) {
      return 'дата не определена'
    }

    // Форматируем как есть (без изменения часового пояса)
    return date
      .toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
      .replace(',', '')
  } catch (e) {
    console.error('Ошибка форматирования даты:', e)
    return 'дата не определена'
  }
}

// Функция для получения задачи по taskId
function getTaskById(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params // Получаем taskId из параметров запроса

    try {
      // Формируем SQL-запрос для получения задачи по taskId
      const result = await dbPool.query('SELECT * FROM tasks WHERE id = $1', [taskId])

      if (result.rows.length === 0) {
        return res.status(404).send('Задача не найдена') // Обработка случая, когда задача не найдена
      }

      res.json(result.rows[0]) // Возвращаем найденную задачу в формате JSON
    } catch (error) {
      console.error('Ошибка при получении задачи:', error)
      res.status(500).send('Ошибка сервера') // Обрабатываем ошибки
    }
  }
}

function createTask(dbPool, io) {
  return async function (req, res) {
    const {
      title,
      description,
      created_by,
      deadline,
      priority,
      tags,
      status,
      global_task_id,
      parent_id,
      root_id,
      business_process_instance_id: bpInstanceIdFromBody,
    } = req.body

    const deadlineValue = deadline === '' ? null : deadline

    const tagsValue =
      typeof tags === 'object' ? '[{"title":"Без тэга","bg":"#cffafe","text":"#0891b2"}]' : tags

    try {
      // Определяем root_id: если он не передан, используем parent_id или null
      const finalRootId = root_id || parent_id || null

      let businessProcessInstanceId = bpInstanceIdFromBody != null ? bpInstanceIdFromBody : null
      let effectiveGlobalTaskId = global_task_id
      if (parent_id) {
        const parentRow = await dbPool.query(
          'SELECT business_process_instance_id, global_task_id FROM tasks WHERE id = $1',
          [parent_id]
        )
        if (parentRow.rows.length) {
          if (parentRow.rows[0].business_process_instance_id != null && businessProcessInstanceId == null) {
            businessProcessInstanceId = parentRow.rows[0].business_process_instance_id
          }
          if (effectiveGlobalTaskId == null && parentRow.rows[0].global_task_id != null) {
            effectiveGlobalTaskId = parentRow.rows[0].global_task_id
          }
        }
      }

      // Дедлайн задачи из проекта не может быть позже дедлайна проекта
      if (effectiveGlobalTaskId != null && deadlineValue != null) {
        const projRow = await dbPool.query(
          'SELECT deadline FROM global_tasks WHERE id = $1',
          [effectiveGlobalTaskId]
        )
        if (projRow.rows.length && projRow.rows[0].deadline != null) {
          const projectDeadline = new Date(projRow.rows[0].deadline)
          const taskDeadline = new Date(deadlineValue)
          if (taskDeadline.getTime() > projectDeadline.getTime()) {
            const minFormatted = projectDeadline.toLocaleString('ru-RU', {
              day: '2-digit',
              month: '2-digit',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
            })
            return res.status(400).json({
              error: `Срок задачи не может быть позже срока проекта. Максимум: ${minFormatted}`,
            })
          }
        }
      }

      const result = await dbPool.query(
        `INSERT INTO tasks (
          title, description, created_by, deadline, priority, 
          tags, status, global_task_id, parent_id, root_id, business_process_instance_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [
          title,
          description,
          created_by,
          deadlineValue,
          priority,
          JSON.stringify(tagsValue),
          status,
          effectiveGlobalTaskId ?? null,
          parent_id || null, // parent_id может быть null
          finalRootId, // root_id
          businessProcessInstanceId,
        ]
      )
      const task = result.rows[0]
      task.tags = JSON.parse(task.tags)

      await insertTaskHistoryForTask(dbPool, task.id, created_by, 'Создание задачи')

      res.status(201).json(task)

      // Если задача создана из бизнес-процесса — уведомляем BPE (событийные развилки).
      if (businessProcessInstanceId != null) {
        notifyBpeTaskUpdated(Number(task.id))
      }

      if (global_task_id) {
        await insertTaskHistory(
          dbPool,
          global_task_id,
          'подзадача',
          `Подзадача создана: ${title}`,
          created_by,
          null
        )
      }

      // Если создана связанная подзадача (parent_id), добавляем запись в историю проекта
      if (parent_id && !global_task_id) {
        const parentRow = await dbPool.query(
          'SELECT global_task_id, title FROM tasks WHERE id = $1',
          [parent_id]
        )
        if (parentRow.rows.length && parentRow.rows[0].global_task_id != null) {
          const parentTitle = parentRow.rows[0].title || 'Подзадача'
          await insertTaskHistory(
            dbPool,
            parentRow.rows[0].global_task_id,
            'подзадача',
            `Для подзадачи «${parentTitle}» создана связанная задача: ${title}`,
            created_by,
            { parent_task_id: parent_id, new_task_id: task.id }
          )
        }
      }
    } catch (error) {
      console.error('Ошибка при создании задачи:', error)
      res.status(500).json({ error: 'Ошибка при создании задачи.' })
    }
  }
}

// Маршрут для замены исполнителя задачи **********************************************
function replaceTaskAssignment(dbPool, io) {
  return async function (req, res) {
    const { task_id, old_user_id, new_user_id } = req.body

    if (!task_id || !old_user_id || !new_user_id) {
      return res.status(400).json({
        error: 'Необходимо указать task_id, old_user_id и new_user_id',
        received: { task_id, old_user_id, new_user_id },
      })
    }

    try {
      // 1. Получаем информацию о задаче и пользователях
      const directorGuard = await assertNotDirectorAssignee(dbPool, new_user_id)
      if (!directorGuard.ok) {
        return res.status(422).json({ error: directorGuard.error })
      }

      const taskInfo = await dbPool.query(
        `SELECT t.title, t.created_by,
          CONCAT(u1.first_name, ' ', u1.last_name) as old_user_name, 
          CONCAT(u2.first_name, ' ', u2.last_name) as new_user_name
   FROM tasks t
   LEFT JOIN users u1 ON u1.id = \$2
   LEFT JOIN users u2 ON u2.id = \$3
   WHERE t.id = \$1`,
        [task_id, old_user_id, new_user_id]
      )

      if (taskInfo.rows.length === 0) {
        return res.status(404).json({ error: 'Задача не найдена' })
      }

      const { title, old_user_name, new_user_name: initialNewUserName, created_by } = taskInfo.rows[0]

      const resolvedNew = await userAbsence.resolveForAssignment(dbPool, io, new_user_id, {
        notifyUserId: created_by,
        roleLabel: 'исполнитель',
        taskId: task_id,
        taskTitle: title,
      })

      if (!resolvedNew.ok) {
        return res.status(422).json({ error: resolvedNew.error })
      }

      const effectiveNewUserId = resolvedNew.effectiveId
      if (Number(effectiveNewUserId) !== Number(new_user_id)) {
        const effectiveGuard = await assertNotDirectorAssignee(dbPool, effectiveNewUserId)
        if (!effectiveGuard.ok) {
          return res.status(422).json({ error: effectiveGuard.error })
        }
      }
      let new_user_name = initialNewUserName
      if (resolvedNew.resolved.substituted) {
        const nameRes = await dbPool.query(
          `SELECT CONCAT(first_name, ' ', last_name) AS full_name FROM users WHERE id = $1`,
          [effectiveNewUserId]
        )
        new_user_name = nameRes.rows[0]?.full_name || new_user_name
      }

      // 2. Обновляем исполнителя в одной операции
      const updateResult = await dbPool.query(
        `UPDATE task_assignments 
         SET user_id = \$1 
         WHERE task_id = \$2   
         RETURNING *`,
        [effectiveNewUserId, task_id]
      )

      if (updateResult.rowCount === 0) {
        return res.status(404).json({ error: 'Связь задачи с исполнителем не найдена' })
      }

      // 4. Обновляем статус задачи на 'backlog'
      await dbPool.query(`UPDATE tasks SET status = 'backlog' WHERE id = \$1`, [task_id])

      // 4. Создаем уведомления в БД
      // Для старого исполнителя
      await dbPool.query(
        `INSERT INTO notifications (
          user_id, task_id, message, event_type, is_sent
        ) VALUES (\$1, \$2, \$3, \$4, \$5)`,
        [
          old_user_id,
          task_id,
          `Вы больше не являетесь исполнителем задачи "${title}". Новый исполнитель: ${new_user_name}`,
          'taskAssigneeChanged',
          false,
        ]
      )

      // Для нового исполнителя
      await dbPool.query(
        `INSERT INTO notifications (
          user_id, task_id, message, event_type, is_sent
        ) VALUES (\$1, \$2, \$3, \$4, \$5)`,
        [
          effectiveNewUserId,
          task_id,
          `Вы назначены исполнителем задачи "${title}". Предыдущий исполнитель: ${old_user_name}`,
          'taskAssigneeChanged',
          false,
        ]
      )

      notifyStaffDevicesSafe(dbPool, {
        userIds: [old_user_id, effectiveNewUserId],
        title: 'Смена исполнителя',
        body: `Исполнитель задачи «${title}» изменён`,
        data: {
          type: 'task',
          taskId: Number(task_id),
          event_type: 'taskAssigneeChanged',
        },
      })

      // 5. Отправляем события через сокет
      io.emit('notification', {
        type: 'taskAssigneeChanged',
        taskId: task_id,
        title: title,
        oldUserId: old_user_id,
        oldUserName: old_user_name,
        newUserId: effectiveNewUserId,
        newUserName: new_user_name,
        createdBy: created_by,
        message: `Исполнитель задачи "${title}" изменен`,
      })

      const responsePayload = {
        message: 'Исполнитель задачи успешно заменен',
        effective_user_id: effectiveNewUserId,
      }
      if (resolvedNew.resolved.substituted && resolvedNew.resolved.absence) {
        responsePayload.substitution = {
          originalId: resolvedNew.resolved.originalId,
          effectiveId: effectiveNewUserId,
          message: userAbsence.buildSubstitutionMessage(resolvedNew.resolved.absence, 'исполнитель'),
        }
      }

      res.status(200).json(responsePayload)
    } catch (error) {
      console.error('Ошибка при замене исполнителя:', error)
      res.status(500).json({
        error: 'Ошибка при замене исполнителя',
        details: error.message,
      })
    }
  }
}

// Запись исполнителя
function addTaskAssignment(dbPool, io) {
  return async function (req, res) {
    const { task_id, user_id, skip_absence_substitution } = req.body

    if (!task_id || !user_id) {
      return res.status(400).json({ error: 'Необходимо указать task_id и user_id' })
    }

    try {
      const userIds = Array.isArray(user_id) ? user_id : [user_id]
      const taskRow = await dbPool.query('SELECT title, created_by FROM tasks WHERE id = $1', [task_id])
      const taskInfo = taskRow.rows[0]
      const substitutions = []
      const warnings = []
      const skipAbsenceSubstitution = skip_absence_substitution === true

      for (const rawUserId of userIds) {
        const directorGuard = await assertNotDirectorAssignee(dbPool, rawUserId)
        if (!directorGuard.ok) {
          warnings.push(directorGuard.error)
          continue
        }

        const resolved = await userAbsence.resolveForAssignment(dbPool, io, rawUserId, {
          notifyUserId: taskInfo?.created_by,
          roleLabel: 'исполнитель',
          taskId: task_id,
          taskTitle: taskInfo?.title,
          skipAbsenceSubstitution,
        })

        if (!resolved.ok) {
          warnings.push(resolved.error)
          continue
        }

        if (Number(resolved.effectiveId) !== Number(rawUserId)) {
          const effectiveGuard = await assertNotDirectorAssignee(
            dbPool,
            resolved.effectiveId
          )
          if (!effectiveGuard.ok) {
            warnings.push(effectiveGuard.error)
            continue
          }
        }

        if (resolved.resolved.substituted && resolved.resolved.absence) {
          substitutions.push({
            originalId: resolved.resolved.originalId,
            effectiveId: resolved.effectiveId,
            message: userAbsence.buildSubstitutionMessage(resolved.resolved.absence, 'исполнитель'),
          })
        }

        await dbPool.query(`INSERT INTO task_assignments (task_id, user_id) VALUES ( $1,  $2)`, [
          task_id,
          resolved.effectiveId,
        ])
      }

      if (warnings.length > 0 && substitutions.length === 0 && warnings.length === userIds.length) {
        return res.status(422).json({ error: warnings.join(' ') })
      }

      res.status(201).json({
        message: 'Исполнитель добавлен к задаче',
        substitutions,
        warnings: warnings.length > 0 ? warnings : undefined,
      })
    } catch (error) {
      console.error('Ошибка при добавлении исполнителя(ей):', error)
      res.status(500).json({ error: 'Ошибка при добавлении исполнителя(ей)' })
    }
  }
}

function addTaskApproval(dbPool, io) {
  return async function (req, res) {
    const { task_id, approver_id, skip_absence_substitution } = req.body

    if (!task_id || !approver_id) {
      return res.status(400).json({ error: 'Необходимо указать task_id и approver_id' })
    }

    try {
      const approverIds = Array.isArray(approver_id) ? approver_id : [approver_id]
      const taskRow = await dbPool.query('SELECT title, created_by FROM tasks WHERE id = $1', [task_id])
      const taskInfo = taskRow.rows[0]
      const substitutions = []
      const warnings = []
      const skipAbsenceSubstitution = skip_absence_substitution === true

      for (const rawApproverId of approverIds) {
        const resolved = await userAbsence.resolveForAssignment(dbPool, io, rawApproverId, {
          notifyUserId: taskInfo?.created_by,
          roleLabel: 'утверждающий',
          taskId: task_id,
          taskTitle: taskInfo?.title,
          skipAbsenceSubstitution,
        })

        if (!resolved.ok) {
          warnings.push(resolved.error)
          continue
        }

        if (resolved.resolved.substituted && resolved.resolved.absence) {
          substitutions.push({
            originalId: resolved.resolved.originalId,
            effectiveId: resolved.effectiveId,
            message: userAbsence.buildSubstitutionMessage(resolved.resolved.absence, 'утверждающий'),
          })
        }

        await dbPool.query(`INSERT INTO task_approvals (task_id, approver_id) VALUES ($1, $2)`, [
          task_id,
          resolved.effectiveId,
        ])
      }

      if (warnings.length > 0 && substitutions.length === 0 && warnings.length === approverIds.length) {
        return res.status(422).json({ error: warnings.join(' ') })
      }

      res.status(201).json({
        message: 'Утверждающий добавлен к задаче',
        substitutions,
        warnings: warnings.length > 0 ? warnings : undefined,
      })
    } catch (error) {
      console.error('Ошибка при добавлении утверждающего(их):', error)
      res.status(500).json({ error: 'Ошибка при добавлении утверждающего(их)' })
    }
  }
}

function addTaskVisibility(dbPool, io) {
  return async function (req, res) {
    const { task_id, user_id, skip_absence_substitution } = req.body

    if (!task_id || !user_id) {
      return res.status(400).json({ error: 'Необходимо указать task_id и user_id' })
    }

    try {
      const userIds = Array.isArray(user_id) ? user_id : [user_id]
      const taskRow = await dbPool.query('SELECT title, created_by FROM tasks WHERE id = $1', [task_id])
      const taskInfo = taskRow.rows[0]
      const substitutions = []
      const warnings = []
      const skipAbsenceSubstitution = skip_absence_substitution === true

      for (const rawUserId of userIds) {
        const resolved = await userAbsence.resolveForAssignment(dbPool, io, rawUserId, {
          notifyUserId: taskInfo?.created_by,
          roleLabel: 'наблюдатель',
          taskId: task_id,
          taskTitle: taskInfo?.title,
          skipAbsenceSubstitution,
        })

        if (!resolved.ok) {
          warnings.push(resolved.error)
          continue
        }

        if (resolved.resolved.substituted && resolved.resolved.absence) {
          substitutions.push({
            originalId: resolved.resolved.originalId,
            effectiveId: resolved.effectiveId,
            message: userAbsence.buildSubstitutionMessage(resolved.resolved.absence, 'наблюдатель'),
          })
        }

        await dbPool.query(`INSERT INTO task_visibility (task_id, user_id) VALUES ($1, $2)`, [
          task_id,
          resolved.effectiveId,
        ])
      }

      if (warnings.length > 0 && substitutions.length === 0 && warnings.length === userIds.length) {
        return res.status(422).json({ error: warnings.join(' ') })
      }

      res.status(201).json({
        message: 'Наблюдатель добавлен',
        substitutions,
        warnings: warnings.length > 0 ? warnings : undefined,
      })
    } catch (error) {
      console.error('Ошибка при добавлении зрителя(ей):', error)
      res.status(500).json({ error: 'Ошибка при добавлении зрителя(ей)' })
    }
  }
}

function addTaskAttachment(dbPool, io) {
  return async function (req, res) {
    const {
      task_id,
      file_url,
      file_type,
      uploaded_by,
      comment_file,
      name_file,
      tableType, // параметр для выбора таблицы: 'local' или 'global'
    } = req.body

    // Проверка обязательных полей (file_type может быть пустым — браузер не знает MIME для редких расширений)
    if (!task_id || !file_url || !uploaded_by || !name_file) {
      return res.status(400).json({
        error: 'Некорректные или отсутствующие обязательные параметры',
      })
    }

    // Проверка допустимых значений tableType
    const allowedTableTypes = ['local', 'global']
    const tableTypeNormalized =
      tableType && allowedTableTypes.includes(tableType) ? tableType : 'local'

    // Определяем имя таблицы безопасным способом
    const tableName =
      tableTypeNormalized === 'global' ? 'task_attachments_global_tasks' : 'task_attachments'

    // Можно дополнительно проверить существование task_id в соответствующей таблице
    try {
      const checkTableQuery = `
        SELECT id FROM ${tableName === 'task_attachments_global_tasks' ? 'global_tasks' : 'tasks'}
        WHERE id = $1
      `
      const checkRes = await dbPool.query(checkTableQuery, [task_id])
      if (checkRes.rows.length === 0) {
        return res.status(400).json({ error: 'Задача с таким ID не найдена в выбранной таблице' })
      }
    } catch (err) {
      console.error('Ошибка проверки существования задачи:', err)
      return res.status(500).json({ error: 'Ошибка проверки задачи' })
    }

    // Нормализация file_type: некоторые MIME (xlsx/docx) очень длинные и могут не помещаться в колонку
    // Для UI нам важно только «картинка/не картинка», поэтому для office форматов приводим к короткому виду.
    const ext = (() => {
      try {
        const parts = String(name_file || '').split('.')
        return parts.length > 1 ? String(parts[parts.length - 1]).toLowerCase() : ''
      } catch {
        return ''
      }
    })()

    const normalizeFileType = (ftRaw) => {
      const ft = String(ftRaw || '').trim()
      if (!ft) return ext ? `application/${ext}` : 'application/octet-stream'
      const low = ft.toLowerCase()
      if (low.includes('spreadsheetml')) return 'application/xlsx'
      if (low.includes('ms-excel')) return 'application/xls'
      if (low.includes('wordprocessingml')) return 'application/docx'
      if (low.includes('msword')) return 'application/doc'
      // если MIME слишком длинный — ужимаем
      if (ft.length > 60) return ext ? `application/${ext}` : 'application/octet-stream'
      return ft
    }

    const fileTypeToStore = normalizeFileType(file_type)

    // Выполняем вставку в выбранную таблицу
    const insertQuery =
      tableName === 'task_attachments_global_tasks'
        ? `INSERT INTO task_attachments_global_tasks (task_id, file_url, file_type, uploaded_by, comment_file, name_file, source, source_task_id)
           VALUES ($1, $2, $3, $4, $5, $6, 'project', NULL)`
        : `INSERT INTO task_attachments (task_id, file_url, file_type, uploaded_by, comment_file, name_file)
           VALUES ($1, $2, $3, $4, $5, $6)`

    try {
      await dbPool.query(insertQuery, [
        task_id,
        file_url,
        fileTypeToStore,
        uploaded_by,
        comment_file,
        name_file,
      ])
      // Если файл добавлен к задаче (local) и задача связана с проектом — дублируем в документы проекта
      if (tableTypeNormalized === 'local') {
        const projectRow = await dbPool.query(
          'SELECT global_task_id FROM tasks WHERE id = $1 AND global_task_id IS NOT NULL',
          [task_id]
        )
        if (projectRow.rows.length > 0) {
          const globalTaskId = projectRow.rows[0].global_task_id
          await dbPool.query(
            `INSERT INTO task_attachments_global_tasks (task_id, file_url, file_type, uploaded_by, comment_file, name_file, source, source_task_id)
             VALUES ($1, $2, $3, $4, $5, $6, 'task', $7)`,
            [
              globalTaskId,
              file_url,
              fileTypeToStore,
              uploaded_by,
              comment_file,
              name_file,
              task_id,
            ]
          )
          await insertTaskHistory(
            dbPool,
            globalTaskId,
            'документ',
            `Добавлен документ из задачи: ${name_file || 'файл'}`,
            uploaded_by,
            { name_file: name_file || null, source_task_id: task_id }
          )
          const participantIds = await getGlobalTaskParticipantUserIds(dbPool, globalTaskId)
          if (participantIds?.length > 0) {
            const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [
              globalTaskId,
            ])
            emitGlobalTaskChanged(dbPool, io, participantIds, globalTaskId, 'attachment', {
              title: titleRes.rows[0]?.title || null,
            })
          }
        }
      }
      if (tableTypeNormalized === 'global' && task_id) {
        await insertTaskHistory(
          dbPool,
          task_id,
          'документ',
          `Добавлен документ: ${name_file || 'файл'}`,
          uploaded_by,
          { name_file: name_file || null }
        )
        const participantIds = await getGlobalTaskParticipantUserIds(dbPool, task_id)
        if (participantIds && participantIds.length > 0) {
          const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [task_id])
          const projectTitle = titleRes.rows[0]?.title || null
          emitGlobalTaskChanged(dbPool, io, participantIds, task_id, 'attachment', { title: projectTitle })
        }
      }
      io.emit('taskAttachment')
      res.status(201).json({ message: 'Вложение добавлено к задаче' })
    } catch (error) {
      console.error('Ошибка при добавлении вложения:', {
        message: error?.message,
        code: error?.code,
        detail: error?.detail,
      })
      res.status(500).json({ error: 'Ошибка при добавлении вложения' })
    }
  }
}

// Получить все задачи для КанБан доски
function getUserTasks(dbPool) {
  return async function (req, res) {
    const { userId } = req.params // Получаем userId из параметров запроса
    const { filter, is_completed, created_from, created_to } = req.query

    // Разрешенные значения для filter
    const allowedFilters = ['my_tasks', 'tasks_manager', 'completed_tasks', 'rejected_tasks']
    if (!allowedFilters.includes(filter)) {
      return res.status(400).json({ error: 'Недопустимое значение filter' })
    }

    // Проверка значения is_completed
    const isCompleted = is_completed === 'true' // Преобразуем строку в boolean

    if (!userId) {
      return res.status(400).json({ error: 'Не указан userId' })
    }

    try {
      let whereClause = ''

      if (filter === 'my_tasks') {
        // Условие для отображения на канбане доске исполнителя
        whereClause = 'ta.user_id = $1'
      } else if (filter === 'tasks_manager') {
        // Условие для отображения по ролям
        whereClause = '(tv.user_id = $1 OR t.created_by = $1 OR ua.approver_id = $1)'
      } else if (filter === 'completed_tasks') {
        // Условие для завершенных задач ta.user_id - исполнитеь
        // cancelled — отмена из-за провала/удаления проекта, не считаем обычным «завершением»
        whereClause = `
          (tv.user_id = $1 OR t.created_by = $1 OR ua.approver_id = $1 OR ta.user_id =  $1) 
          AND t.is_completed = true
          AND COALESCE(t.status, '') <> 'cancelled'
          AND COALESCE(t.status, '') <> 'rejected'`
      } else if (filter === 'rejected_tasks') {
        whereClause = `
          (tv.user_id = $1 OR t.created_by = $1 OR ua.approver_id = $1 OR ta.user_id = $1)
          AND COALESCE(t.status, '') = 'rejected'`
      }

      // Добавляем условие по is_completed, если оно необходимо
      if (filter !== 'completed_tasks' && filter !== 'rejected_tasks') {
        whereClause += ` AND t.is_completed = ${isCompleted}`
      }

      const queryParams = [userId]
      const dateRe = /^\d{4}-\d{2}-\d{2}$/
      if (
        filter === 'completed_tasks' &&
        created_from &&
        created_to &&
        dateRe.test(created_from) &&
        dateRe.test(created_to)
      ) {
        whereClause += ` AND t.created_at::date >= $2::date AND t.created_at::date <= $3::date`
        queryParams.push(created_from, created_to)
      }

      const orderByClause =
        filter === 'completed_tasks' || filter === 'rejected_tasks'
          ? ' ORDER BY t.completed_at DESC NULLS LAST, t.created_at DESC'
          : ''

      const result = await dbPool.query(
        `WITH unique_approvals AS (
          SELECT DISTINCT 
              tap.task_id,
              tap.approver_id,
              tap.is_approved,
              tap.decision,
              tap.rejection_comment,
              tap.responded_at
          FROM task_approvals tap
        ), unique_attachments AS (
          SELECT DISTINCT 
              tat.task_id,
              tat.file_url,
              tat.file_type,
              tat.uploaded_by, 
              tat.name_file,
              tat.comment_file
          FROM task_attachments tat
        ),
unique_comments AS (
    SELECT 
        tc.task_id,
        tc.comment,
        tc.created_at
    FROM task_comments_redo tc
)
        SELECT
          t.id AS task_id,
          t.created_at,
          t.completed_at,
          t.done_moved_at,
          t.title,
          t.description,
          t.created_by,
          t.deadline,
          t.priority,
          t.tags,
          t.status,
          t.global_task_id,
          t.parent_id,   
          t.root_id,   
          ARRAY_AGG(DISTINCT ta.user_id) AS assigned_user_ids,
          -- Используем подзапросы для агрегации approvals
          (SELECT JSON_AGG(JSON_BUILD_OBJECT(
              'approver_id', a.approver_id,
              'is_approved', a.is_approved,
              'decision', a.decision,
              'rejection_comment', a.rejection_comment,
              'responded_at', a.responded_at
            ))
           FROM unique_approvals a WHERE a.task_id = t.id
          ) AS approver_user_ids,
          ARRAY_AGG(DISTINCT tv.user_id) AS visibility_user_ids,
          -- Аггрегация вложений без дублей
          (SELECT JSON_AGG(JSON_BUILD_OBJECT(
              'file_url', a.file_url,
              'file_type', a.file_type,
              'uploaded_by', a.uploaded_by, 
              'name_file', a.name_file, 
              'comment_file', a.comment_file
            )) FROM unique_attachments a WHERE a.task_id = t.id
          ) AS attachments,
            (SELECT JSON_AGG(JSON_BUILD_OBJECT(
            'comment_redo', c.comment,
            'created_at_redo', c.created_at
            )) FROM unique_comments c WHERE c.task_id = t.id
            ) AS comments_redo 
        FROM tasks t
        LEFT JOIN task_assignments ta ON t.id = ta.task_id
        LEFT JOIN task_visibility tv ON t.id = tv.task_id
        LEFT JOIN unique_approvals ua ON t.id = ua.task_id
        WHERE ${whereClause}  
        GROUP BY t.id, t.title, t.description, t.created_by, t.created_at, t.completed_at, t.done_moved_at, t.deadline, t.priority, t.tags, t.status, t.global_task_id, t.parent_id, t.root_id${orderByClause}`,
        queryParams
      )

      const tasks = result.rows

      res.status(200).json(tasks)
    } catch (error) {
      console.error('Ошибка при получении задач пользователя:', error)
      res.status(500).json({ error: 'Ошибка при получении задач пользователя' })
    }
  }
}

// Для оповещения клиента о создании задачи
function notifyTaskCreated(dbPool, io) {
  return async function (req, res) {
    const { id, createdBy, assignedUsers = [], approvers = [], viewers = [] } = req.body
    try {
      const usersToNotify = [
        createdBy,
        ...(Array.isArray(assignedUsers) ? assignedUsers : []),
        ...(Array.isArray(approvers) ? approvers : []),
        ...(Array.isArray(viewers) ? viewers : []),
      ]
      const uniqueUsers = [...new Set(usersToNotify.filter(Boolean))]

      uniqueUsers.forEach((uid) => {
        io.to(String(uid)).emit('taskCreated', {
          taskId: id,
          createdBy: createdBy,
          assignedUsers: Array.isArray(assignedUsers) ? assignedUsers : [],
          approvers: Array.isArray(approvers) ? approvers : [],
          viewers: Array.isArray(viewers) ? viewers : [],
        })
      })

      // Записи в notifications для AlertBanner: исполнитель, наблюдатель, утверждающий (не автор)
      const taskIdNum = typeof id === 'number' ? id : parseInt(id, 10)
      if (Number.isFinite(taskIdNum)) {
        const assigneeIds = (Array.isArray(assignedUsers) ? assignedUsers : []).map((u) =>
          typeof u === 'object' && u != null && u.id != null ? u.id : u
        )
        const approverIds = (Array.isArray(approvers) ? approvers : []).map((u) =>
          typeof u === 'object' && u != null && u.id != null ? u.id : u
        )
        const viewerIds = (Array.isArray(viewers) ? viewers : []).map((u) =>
          typeof u === 'object' && u != null && u.id != null ? u.id : u
        )
        const createdById = createdBy != null ? Number(createdBy) : null
        const recipientIds = [...new Set([...assigneeIds, ...approverIds, ...viewerIds].filter(Boolean).map(Number))]
          .filter((uid) => uid !== createdById && Number.isFinite(uid))
        if (recipientIds.length > 0) {
          const taskRow = await dbPool.query('SELECT title FROM tasks WHERE id = $1', [taskIdNum])
          const taskTitle = taskRow.rows[0]?.title || 'Без названия'
          const message = `Новая задача: ${taskTitle}`
          for (const uid of recipientIds) {
            await dbPool.query(
              `INSERT INTO notifications (user_id, task_id, message, event_type, is_sent) VALUES ($1, $2, $3, 'task_created', false)`,
              [uid, taskIdNum, message]
            )
          }
          notifyStaffDevicesSafe(dbPool, {
            userIds: recipientIds,
            title: 'Новая задача',
            body: message,
            data: { type: 'task', taskId: taskIdNum, event_type: 'task_created' },
          })
        }
      }

      // Уведомление «Подзадача добавлена» только исполнителям (для проектов)
      const taskIdsToNotify = Array.isArray(id) ? id : (id != null ? [id] : [])
      const assigneeIds = Array.isArray(assignedUsers)
        ? assignedUsers.map((u) => (typeof u === 'object' && u != null && u.id != null ? u.id : u))
        : []
      for (const singleId of taskIdsToNotify) {
        const taskIdNum = typeof singleId === 'number' ? singleId : parseInt(singleId, 10)
        if (!Number.isFinite(taskIdNum) || !assigneeIds.length) continue
        const taskRow = await dbPool.query('SELECT global_task_id FROM tasks WHERE id = $1', [taskIdNum])
        const globalTaskId = taskRow.rows[0]?.global_task_id
        if (globalTaskId) {
          const gtRow = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [globalTaskId])
          const projectTitle = gtRow.rows[0]?.title || null
          const assigneeIdStrings = assigneeIds.map((u) => String(u))
          emitGlobalTaskChanged(dbPool, io, assigneeIdStrings, globalTaskId, 'subtask_added', { title: projectTitle })
        }
      }

      res.status(200).json({ message: 'Уведомление отправлено' })
    } catch (error) {
      console.error('Ошибка при отправке уведомления:', error)
      res.status(500).json({ error: 'Ошибка при отправке уведомления' })
    }
  }
}

// Функция для обновления статуса задачи
function updateTaskStatus(dbPool, io) {
  return async function (req, res) {
    const { id } = req.params // ID задачи
    const { status } = req.body // Новый статус

    try {
      const current = await dbPool.query('SELECT status FROM tasks WHERE id = $1', [id])
      if (!current.rows[0]) {
        return res.status(404).json({ message: 'Задача не найдена' })
      }
      if (current.rows[0].status === 'rejected') {
        return res.status(400).json({ message: 'Отклонённую задачу нельзя перенести' })
      }

      const query = `
        UPDATE tasks
        SET status = $1,
            done_moved_at = CASE
              WHEN $3 THEN CURRENT_TIMESTAMP
              ELSE done_moved_at
            END
        WHERE id = $2
        RETURNING *
      `
      const values = [status, id, status === 'done']
      const result = await dbPool.query(query, values)

      if (result.rows.length === 0) {
        return res.status(404).json({ message: 'Задача не найдена' })
      }

      if (status === 'done') {
        const updatedTask = result.rows[0]
        if (updatedTask.is_completed === false) {
          io.emit('taskUpdateTaskStatus', {
            taskId: updatedTask.id,
            status: updatedTask.status,
            createdBy: updatedTask.created_by,
            title: updatedTask.title,
          })
        }
        if (updatedTask.global_task_id) {
          const participantIds = await getGlobalTaskParticipantUserIds(dbPool, updatedTask.global_task_id)
          if (participantIds?.length > 0) {
            const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [
              updatedTask.global_task_id,
            ])
            emitGlobalTaskChanged(dbPool, io, participantIds, updatedTask.global_task_id, 'subtask_status_done', {
              title: titleRes.rows[0]?.title || null,
            })
          }
        }
      }

      notifyBpeTaskUpdated(Number(id))
      res.json(result.rows[0])
    } catch (error) {
      console.error('Ошибка при обновлении статуса задачи:', error)
      res.status(500).json({ message: 'Ошибка сервера' })
    }
  }
}

function updateTaskApproval(dbPool, io) {
  return async function (req, res) {
    const { taskId, userId, approv } = req.params
    const isApproved = approv === 'true' || approv === true

    if (!isApproved) {
      return res.status(400).json({
        error: 'Снять утверждение нельзя. Чтобы закрыть задачу, отклоните её с указанием причины.',
      })
    }

    try {
      const taskRes = await dbPool.query('SELECT status, is_completed FROM tasks WHERE id = $1', [taskId])
      if (!taskRes.rows[0]) {
        return res.status(404).json({ error: 'Задача не найдена' })
      }
      const task = taskRes.rows[0]
      if (task.status === 'rejected' || task.status === 'cancelled' || task.is_completed) {
        return res.status(400).json({ error: 'Эту задачу уже нельзя утвердить' })
      }

      const updated = await dbPool.query(
        `
        UPDATE task_approvals
        SET is_approved = true,
            decision = 'approved',
            rejection_comment = NULL,
            responded_at = CURRENT_TIMESTAMP
        WHERE task_id = $1 AND approver_id = $2
          AND COALESCE(decision, '') <> 'rejected'
        RETURNING approver_id
      `,
        [taskId, userId]
      )
      if (!updated.rows[0]) {
        return res.status(403).json({ error: 'Вы не утверждающий этой задачи' })
      }

      await insertTaskHistoryForTask(dbPool, taskId, parseInt(userId, 10), 'Одобрено автором')

      io.emit('taskApproval')
      res.json({ success: true, approved: true })
    } catch (error) {
      console.error('Ошибка при обновлении утверждения задачи:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

function rejectTaskByApprover(dbPool, io) {
  return async function (req, res) {
    const { taskId, userId } = req.params
    const comment = String(req.body?.comment || '').trim()
    if (!comment) {
      return res.status(400).json({ error: 'Укажите причину отклонения' })
    }
    if (comment.length > 2000) {
      return res.status(400).json({ error: 'Причина слишком длинная' })
    }

    const client = await dbPool.connect()
    try {
      await client.query('BEGIN')
      const taskRes = await client.query(
        `SELECT id, title, status, is_completed, created_by, global_task_id
         FROM tasks WHERE id = $1 FOR UPDATE`,
        [taskId]
      )
      if (!taskRes.rows[0]) {
        await client.query('ROLLBACK')
        return res.status(404).json({ error: 'Задача не найдена' })
      }
      const task = taskRes.rows[0]
      if (task.is_completed || task.status === 'cancelled' || task.status === 'rejected') {
        await client.query('ROLLBACK')
        return res.status(400).json({ error: 'Эту задачу уже нельзя отклонить' })
      }

      const approverRes = await client.query(
        `SELECT is_approved, decision FROM task_approvals
         WHERE task_id = $1 AND approver_id = $2`,
        [taskId, userId]
      )
      if (!approverRes.rows[0]) {
        await client.query('ROLLBACK')
        return res.status(403).json({ error: 'Вы не утверждающий этой задачи' })
      }
      if (approverRes.rows[0].is_approved || approverRes.rows[0].decision === 'approved') {
        await client.query('ROLLBACK')
        return res.status(400).json({ error: 'Вы уже утвердили задачу' })
      }

      await client.query(
        `UPDATE task_approvals
         SET decision = 'rejected',
             rejection_comment = $1,
             is_approved = false,
             responded_at = CURRENT_TIMESTAMP
         WHERE task_id = $2 AND approver_id = $3`,
        [comment, taskId, userId]
      )
      await client.query(
        `UPDATE tasks
         SET status = 'rejected',
             is_completed = true,
             completed_at = CASE WHEN completed_at IS NULL THEN CURRENT_TIMESTAMP ELSE completed_at END
         WHERE id = $1`,
        [taskId]
      )
      const historyText = `Отклонено утверждающим: ${comment.slice(0, 500)}`
      await client.query(
        `INSERT INTO task_history (task_id, changed_by, change_description) VALUES ($1, $2, $3)`,
        [taskId, parseInt(userId, 10), historyText]
      )

      const people = await client.query(
        `SELECT created_by AS user_id FROM tasks WHERE id = $1
         UNION
         SELECT user_id FROM task_assignments WHERE task_id = $1 AND user_id IS NOT NULL`,
        [taskId]
      )
      const recipientIds = [
        ...new Set(people.rows.map((row) => Number(row.user_id)).filter((id) => Number.isFinite(id))),
      ]
      const shortComment = comment.length > 300 ? `${comment.slice(0, 300)}…` : comment
      const message = `Задача «${task.title || 'Без названия'}» отклонена. Причина: ${shortComment}`

      for (const recipientId of recipientIds) {
        await client.query(
          `INSERT INTO notifications (user_id, task_id, message, event_type, is_sent)
           VALUES ($1, $2, $3, 'task_rejected_by_approver', false)`,
          [recipientId, taskId, message]
        )
      }

      await client.query('COMMIT')

      notifyBpeTaskUpdated(Number(taskId))
      if (task.global_task_id) {
        notifyBpeProjectUpdated(Number(task.global_task_id))
        await checkAndEmitProgress100(dbPool, io, task.global_task_id)
      }

      io.emit('taskApproval', { taskId: Number(taskId), rejected: true })
      recipientIds.forEach((recipientId) => {
        io.emit('notification', {
          type: 'task_rejected_by_approver',
          userId: recipientId,
          taskId: Number(taskId),
          title: task.title,
          message,
        })
        notifyStaffDevicesSafe(dbPool, {
          userIds: [recipientId],
          title: 'Задача отклонена',
          body: message,
          data: {
            type: 'task',
            taskId: Number(taskId),
            event_type: 'task_rejected_by_approver',
          },
        })
      })

      res.json({ success: true, status: 'rejected' })
    } catch (error) {
      try {
        await client.query('ROLLBACK')
      } catch (_) {
        /* транзакция уже закрыта */
      }
      console.error('Ошибка при отклонении задачи:', error)
      if (!res.headersSent) {
        res.status(500).json({ error: 'Не удалось отклонить задачу' })
      }
    } finally {
      client.release()
    }
  }
}

// Подтверждение выполнение задачи заказчиком
function updateTaskAccept(dbPool, io) {
  return async function (req, res) {
    const { taskId, userId, isDone } = req.params
    const { comment } = req.body

    try {
      const currentTask = await dbPool.query('SELECT status FROM tasks WHERE id = $1', [taskId])
      if (currentTask.rows[0]?.status === 'rejected') {
        return res.status(400).json({ error: 'Отклонённую задачу нельзя принять или вернуть на доработку' })
      }

      let globalTaskIdForEmit = null
      if (isDone === 'false') {
        const tagsRedo = '[{"title":"ДОРАБОТКА ЗАДАЧИ","bg":"#ffb3b3","text":"#000000"}]'

        // Если isDone равно false, выполняем запрос
        await dbPool.query(
          `
            UPDATE tasks
            SET status = 'todo',
                tags = $1
            WHERE id = $2 AND created_by = $3; 
          `,
          [JSON.stringify(tagsRedo), taskId, userId]
        )

        // Если комментарий передан, добавляем его в таблицу комментариев
        if (comment) {
          await dbPool.query(
            `
              INSERT INTO task_comments_redo (task_id, comment)
              VALUES ($1, $2);
            `,
            [taskId, comment]
          )
        }
      } else {
        // Если isDone не равно false: отмечаем выполненной и фиксируем completed_at (один раз) для аналитики
        await dbPool.query(
          `
            UPDATE tasks
            SET is_completed = $1, completed_at = CASE WHEN completed_at IS NULL THEN CURRENT_TIMESTAMP ELSE completed_at END
            WHERE id = $2 AND created_by = $3;
          `,
          [isDone, taskId, userId]
        )

        const taskResult = await dbPool.query(
          `
          SELECT t.global_task_id, t.title, ta.user_id
          FROM tasks t
          JOIN task_assignments ta ON t.id = ta.task_id
          WHERE t.id = $1;
        `,
          [taskId]
        )

        if (taskResult.rows.length === 0) {
          return res.status(404).json({ error: 'Задача не найдена' })
        }

        const { global_task_id, title, user_id } = taskResult.rows[0]
        globalTaskIdForEmit = global_task_id

        await insertTaskHistoryForTask(dbPool, taskId, user_id, 'Выполнено исполнителем')

        await insertTaskHistory(
          dbPool,
          global_task_id,
          'завершение подзадачи',
          `Подзадача выполнена: ${title}`,
          user_id,
          null
        )
      }

      io.emit('taskAccept', {
        taskId: Number(taskId),
        userId: Number(userId),
        isDone: isDone !== 'false',
      })

      if (globalTaskIdForEmit) {
        const participantIds = await getGlobalTaskParticipantUserIds(dbPool, globalTaskIdForEmit)
        emitGlobalTaskChanged(dbPool, io, participantIds, globalTaskIdForEmit, 'subtaskAccept')
        await checkAndEmitProgress100(dbPool, io, globalTaskIdForEmit)
        notifyBpeProjectUpdated(Number(globalTaskIdForEmit))
      }

      notifyBpeTaskUpdated(Number(taskId))

      // Добавления истории для подзадач

      res.status(200).json({ message: 'Задача обновлена успешно' })
    } catch (error) {
      console.error('Ошибка при обновлении утверждения задачи:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Получение своего комментария к задаче
function getTaskComments(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params

    try {
      const result = await dbPool.query(
        `
        SELECT * FROM task_comments
        WHERE task_id =  $1
        ORDER BY created_at DESC;
      `,
        [taskId]
      )

      res.json(result.rows)
    } catch (error) {
      console.error('Ошибка при получении комментариев:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Записать свой комментарий к задаче
function addTaskComment(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params
    const { userId, comment } = req.body

    if (!userId || !comment) {
      return res.status(400).json({ error: 'Необходимо указать userId и comment' })
    }

    try {
      const result = await dbPool.query(
        `
        INSERT INTO task_comments (task_id, user_id, comment, created_at)
        VALUES ($1, $2, $3, NOW())
        RETURNING *;
      `,
        [taskId, userId, comment]
      )

      res.status(201).json(result.rows[0])
    } catch (error) {
      console.error('Ошибка при добавлении комментария:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

//****************************************Уведомления********************************************* */

// Получение отправленных дилеру сообщений
function getMessagesNotificationDealer(dbPool) {
  return async function (req, res) {
    const { reminders_id } = req.query

    try {
      const result = await dbPool.query(
        `
        SELECT * FROM sent_messages_notifications
        WHERE reminders_id =  $1
        ORDER BY sent_at DESC;
      `,
        [reminders_id]
      )

      res.json(result.rows)
    } catch (error) {
      console.error('Ошибка при получении данных об отправленных сообщениях:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Сохранение отправленных дилеру сообщений
function postMessagesNotificationDealer(dbPool) {
  return async function (req, res) {
    const { reminders_id, sent_text, sent_files } = req.body

    try {
      // Проверяем, нет ли уже такого же сообщения для этого напоминания
      const checkDuplicate = await dbPool.query(
        `
        SELECT id FROM sent_messages_notifications 
        WHERE reminders_id = $1 
        AND sent_text = $2 
        AND sent_files = $3
        AND sent_at > NOW() - INTERVAL '1 minute'
        LIMIT 1
        `,
        [reminders_id, sent_text, sent_files]
      )

      if (checkDuplicate.rows.length > 0) {
        console.log('Обнаружено дублирующееся сообщение, пропускаем сохранение:', {
          reminders_id,
          sent_text,
          sent_files,
        })
        return res.status(200).json({
          message: 'Сообщение уже существует',
          existing_id: checkDuplicate.rows[0].id,
        })
      }

      const result = await dbPool.query(
        `
        INSERT INTO sent_messages_notifications (reminders_id, sent_text, sent_files)
        VALUES ( $1, $2, $3)
        RETURNING *;
      `,
        [reminders_id, sent_text, sent_files]
      )

      res.json(result.rows[0])
    } catch (error) {
      console.error('Ошибка при добавлении записи об отправленных сообщениях:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// ЧАТ***********
const DELETED_MESSAGE_PLACEHOLDER = 'Сообщение удалено'

function formatTaskChatMessage(row) {
  if (!row) return null
  const isDeleted = row.is_deleted === true
  const repliedDeleted = row.replied_message_is_deleted === true
  return {
    id: row.id,
    text: isDeleted ? DELETED_MESSAGE_PLACEHOLDER : row.text,
    timestamp: row.timestamp,
    task_author_id: row.task_author_id,
    sender_id: row.sender_id,
    read_status: row.read_status,
    replied_to_message_id: row.replied_to_message_id,
    sender_name: row.sender_name,
    author_name: row.author_name,
    edited_at: row.edited_at || null,
    is_deleted: isDeleted,
    deleted_at: row.deleted_at || null,
    replied_message: row.replied_to_message_id
      ? {
          id: row.replied_to_message_id,
          text: repliedDeleted ? DELETED_MESSAGE_PLACEHOLDER : row.replied_message_text,
          sender_id: row.replied_message_sender_id,
          sender_name: row.replied_message_sender_name,
          is_deleted: repliedDeleted,
        }
      : null,
  }
}

// Получение сообщений для задачи
function getTaskMessages(dbPool) {
  return async function (req, res) {
    const taskId = req.params.taskId

    if (!taskId) {
      return res.status(400).json({ error: 'Необходимо указать taskId' })
    }

    try {
      const result = await dbPool.query(
        `
        SELECT 
          m.id, 
          m.text, 
          m.timestamp, 
          m.task_author_id, 
          m.sender_id, 
          m.read_status,
          m.replied_to_message_id,
          m.edited_at,
          COALESCE(m.is_deleted, FALSE) AS is_deleted,
          m.deleted_at,
          CONCAT(LEFT(u.first_name, 1), '. ', u.last_name) AS sender_name,
          CONCAT(LEFT(a.first_name, 1), '. ', a.last_name) AS author_name,
          rm.text AS replied_message_text,
          rm.sender_id AS replied_message_sender_id,
          COALESCE(rm.is_deleted, FALSE) AS replied_message_is_deleted,
          CONCAT(LEFT(ru.first_name, 1), '. ', ru.last_name) AS replied_message_sender_name
        FROM messages_task m
        JOIN users u ON m.sender_id = u.id
        JOIN users a ON m.task_author_id = a.id 
        LEFT JOIN messages_task rm ON m.replied_to_message_id = rm.id
        LEFT JOIN users ru ON rm.sender_id = ru.id
        WHERE m.task_id = $1
        ORDER BY m.timestamp ASC;
        `,
        [taskId]
      )

      res.status(200).json(result.rows.map(formatTaskChatMessage))
    } catch (error) {
      console.error('Ошибка при загрузке сообщений:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Отправка нового сообщения
function sendTaskMessage(dbPool, io) {
  return async function (req, res) {
    const { taskId } = req.params
    const { senderId, text, taskAuthorId, title, repliedToMessageId } = req.body
    if (!senderId || !text || !taskAuthorId || !title) {
      return res.status(400).json({
        error: 'Необходимо указать senderId, text, title и taskAuthorId',
      })
    }

    try {
      // Вставка нового сообщения
      const result = await dbPool.query(
        `
        INSERT INTO messages_task 
          (task_id, sender_id, text, task_author_id, read_status, timestamp, replied_to_message_id)
        VALUES ($1, $2, $3, $4, FALSE, NOW(), $5)
        RETURNING *;
        `,
        [taskId, senderId, text, taskAuthorId, repliedToMessageId || null]
      )

      const message = result.rows[0]

      // Если есть replied_to_message_id, получаем информацию о сообщении
      let repliedMessage = null
      if (message.replied_to_message_id) {
        const repliedResult = await dbPool.query(
          `SELECT id, text, sender_id, COALESCE(is_deleted, FALSE) AS is_deleted FROM messages_task WHERE id = $1`,
          [message.replied_to_message_id]
        )
        const replied = repliedResult.rows[0]
        if (replied) {
          repliedMessage = {
            id: replied.id,
            text: replied.is_deleted ? DELETED_MESSAGE_PLACEHOLDER : replied.text,
            sender_id: replied.sender_id,
            is_deleted: replied.is_deleted === true,
          }
        }
      }

      // Получение user_id из таблицы task_assignments
      const assignmentResult = await dbPool.query(
        `SELECT user_id FROM task_assignments WHERE task_id = $1;`,
        [taskId]
      )

      const assignedUser = assignmentResult.rows[0]?.user_id || null

      let senderName = null
      try {
        const nameRes = await dbPool.query(
          `SELECT CONCAT(LEFT(first_name, 1), '. ', last_name) AS sender_name
             FROM users WHERE id = $1`,
          [senderId]
        )
        senderName = nameRes.rows[0]?.sender_name || null
      } catch (_) {}

      const responseMessage = {
        ...message,
        is_deleted: false,
        edited_at: null,
        deleted_at: null,
        replied_message: repliedMessage,
        assigned_user: assignedUser,
        task_id: message.task_id ?? Number(taskId),
        task_ids: taskId,
        title,
        sender_name: senderName,
      }

      io.emit('newMessage', responseMessage)

      // Push участникам (веб-чат раньше не слал — мобилка узнавала только после обновления)
      try {
        const parts = await dbPool.query(
          `
          SELECT created_by AS uid FROM tasks WHERE id = $1
          UNION
          SELECT user_id FROM task_assignments WHERE task_id = $1
          UNION
          SELECT approver_id FROM task_approvals WHERE task_id = $1
          UNION
          SELECT user_id FROM task_visibility WHERE task_id = $1
          `,
          [taskId]
        )
        notifyStaffDevicesSafe(dbPool, {
          userIds: parts.rows.map((r) => r.uid),
          excludeUserId: Number(senderId),
          title: 'Сообщение в задаче',
          body: `${title}: ${String(text).trim().slice(0, 120)}`,
          data: { type: 'task_message', taskId: Number(taskId) },
        })
      } catch (pushErr) {
        console.warn('[sendTaskMessage][push]', pushErr.message || pushErr)
      }

      res.status(201).json(responseMessage)
    } catch (error) {
      console.error('Ошибка при отправке сообщения:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Редактирование своего сообщения в чате задачи
function updateTaskMessage(dbPool, io) {
  return async function (req, res) {
    const { taskId, messageId } = req.params
    const { text, senderId } = req.body || {}
    const userId = senderId || req.user?.userId

    if (!taskId || !messageId) {
      return res.status(400).json({ error: 'Необходимо указать taskId и messageId' })
    }
    if (!userId) {
      return res.status(400).json({ error: 'Необходимо указать senderId' })
    }
    const nextText = typeof text === 'string' ? text.trim() : ''
    if (!nextText) {
      return res.status(400).json({ error: 'Текст сообщения обязателен' })
    }

    try {
      const existing = await dbPool.query(
        `SELECT id, sender_id, task_id, COALESCE(is_deleted, FALSE) AS is_deleted
         FROM messages_task WHERE id = $1 AND task_id = $2`,
        [messageId, taskId]
      )
      if (!existing.rows.length) {
        return res.status(404).json({ error: 'Сообщение не найдено' })
      }
      const row = existing.rows[0]
      if (Number(row.sender_id) !== Number(userId)) {
        return res.status(403).json({ error: 'Можно редактировать только свои сообщения' })
      }
      if (row.is_deleted) {
        return res.status(400).json({ error: 'Удалённое сообщение нельзя редактировать' })
      }

      const updated = await dbPool.query(
        `UPDATE messages_task
         SET text = $1, edited_at = NOW()
         WHERE id = $2 AND task_id = $3
         RETURNING id, task_id, sender_id, task_author_id, text, timestamp,
                   read_status, replied_to_message_id, edited_at,
                   COALESCE(is_deleted, FALSE) AS is_deleted, deleted_at`,
        [nextText, messageId, taskId]
      )

      const message = updated.rows[0]
      const nameRes = await dbPool.query(
        `SELECT CONCAT(LEFT(first_name, 1), '. ', last_name) AS sender_name FROM users WHERE id = $1`,
        [message.sender_id]
      )

      const responseMessage = {
        ...message,
        sender_name: nameRes.rows[0]?.sender_name || null,
        text: message.text,
        is_deleted: false,
      }

      io.emit('taskChatMessageUpdated', responseMessage)
      return res.status(200).json(responseMessage)
    } catch (error) {
      console.error('Ошибка при редактировании сообщения:', error)
      return res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Мягкое удаление своего сообщения в чате задачи
function deleteTaskMessage(dbPool, io) {
  return async function (req, res) {
    const { taskId, messageId } = req.params
    const { senderId } = req.body || {}
    const userId = senderId || req.query?.senderId || req.user?.userId

    if (!taskId || !messageId) {
      return res.status(400).json({ error: 'Необходимо указать taskId и messageId' })
    }
    if (!userId) {
      return res.status(400).json({ error: 'Необходимо указать senderId' })
    }

    try {
      const existing = await dbPool.query(
        `SELECT id, sender_id, task_id, COALESCE(is_deleted, FALSE) AS is_deleted
         FROM messages_task WHERE id = $1 AND task_id = $2`,
        [messageId, taskId]
      )
      if (!existing.rows.length) {
        return res.status(404).json({ error: 'Сообщение не найдено' })
      }
      const row = existing.rows[0]
      if (Number(row.sender_id) !== Number(userId)) {
        return res.status(403).json({ error: 'Можно удалять только свои сообщения' })
      }
      if (row.is_deleted) {
        return res.status(200).json({
          id: Number(messageId),
          task_id: Number(taskId),
          sender_id: Number(row.sender_id),
          text: DELETED_MESSAGE_PLACEHOLDER,
          is_deleted: true,
        })
      }

      const updated = await dbPool.query(
        `UPDATE messages_task
         SET is_deleted = TRUE, deleted_at = NOW()
         WHERE id = $1 AND task_id = $2
         RETURNING id, task_id, sender_id, task_author_id, text, timestamp,
                   read_status, replied_to_message_id, edited_at,
                   COALESCE(is_deleted, FALSE) AS is_deleted, deleted_at`,
        [messageId, taskId]
      )

      const message = updated.rows[0]
      const nameRes = await dbPool.query(
        `SELECT CONCAT(LEFT(first_name, 1), '. ', last_name) AS sender_name FROM users WHERE id = $1`,
        [message.sender_id]
      )

      const responseMessage = {
        ...message,
        sender_name: nameRes.rows[0]?.sender_name || null,
        text: DELETED_MESSAGE_PLACEHOLDER,
        is_deleted: true,
      }

      io.emit('taskChatMessageUpdated', responseMessage)
      return res.status(200).json(responseMessage)
    } catch (error) {
      console.error('Ошибка при удалении сообщения:', error)
      return res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Обновление статуса прочтения сообщения
function markMessagesAsRead(dbPool) {
  return async function (req, res) {
    const { messageIds, userId } = req.body

    if (!messageIds || !Array.isArray(messageIds)) {
      return res.status(400).json({ error: 'Необходимо указать messageIds' })
    }

    try {
      await dbPool.query(
        `
        UPDATE messages_task
        SET read_status = TRUE
        WHERE id = ANY( $1::int[])
        AND sender_id !=  $2;  -- Обновляем статус для всех, кроме отправителя
        `,
        [messageIds, userId]
      )

      res.status(200).json({ message: 'Статус прочтения обновлен' })
    } catch (error) {
      console.error('Ошибка при обновлении статуса прочтения:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

//  ******************************************************************************************************
//  ******************************************************************************************************
//  ******************************************************************************************************
// Создание глобальной задачи - Проекта
function createGlobalTask(dbPool, io) {
  return async function (req, res) {
    const {
      title,
      description,
      goals, // Массив строк
      deadline, // Дата или строка даты
      priority = 'medium', // Устанавливаем значение по умолчанию на бэкенде, если не передано
      responsibles, // Массив объектов { id: ..., role: ... }
      created_by, // ID пользователя, создающего задачу
    } = req.body
    // Доп. информация: поддерживаем оба варианта ключа (camelCase от BPE и snake_case); массив [{key, value}] приводим к объекту
    let rawAdditional = req.body.additionalInfo ?? req.body.additional_info ?? {}
    const additionalInfo =
      Array.isArray(rawAdditional) && rawAdditional.length > 0
        ? rawAdditional.reduce((acc, it) => {
            const k = String(it?.key ?? '').trim()
            if (k) acc[k] = it?.value != null ? String(it.value) : ''
            return acc
          }, {})
        : typeof rawAdditional === 'object' && rawAdditional !== null
          ? rawAdditional
          : {}

    // 2. Валидация данных (базовая)
    if (!title || !created_by) {
      return res.status(400).json({
        error: 'Необходимо указать заголовок задачи (title) и ID создателя (created_by).',
      })
    }

    // Валидация приоритета
    const validPriorities = ['high', 'medium', 'low']
    if (!validPriorities.includes(priority)) {
      return res.status(400).json({
        error: `Недопустимое значение приоритета. Допустимые значения: ${validPriorities.join(
          ', '
        )}.`,
      })
    }

    // Валидация ответственных (проверяем, что это массив объектов с id)
    if (responsibles && !Array.isArray(responsibles)) {
      return res.status(400).json({ error: 'Ответственные должны быть массивом.' })
    }
    if (responsibles && responsibles.some((r) => !r.id)) {
      return res.status(400).json({ error: 'Каждый ответственный должен иметь ID.' })
    }

    // 3. Подготовка данных для запроса
    // Преобразуем goals и additionalInfo в JSONB строки
    const goalsJson = goals ? JSON.stringify(goals) : null
    const additionalInfoJson = additionalInfo ? JSON.stringify(additionalInfo) : null

    // Преобразуем дату дедлайна, если она есть
    const deadlineTimestamp = deadline ? new Date(deadline) : null

    // Устанавливаем начальный статус
    const initialStatus = 'Новая' // Или другой статус по умолчанию

    // 4. Выполнение SQL-запроса
    // const client = await dbPool.connect() // Получаем клиента из пула

    try {
      await dbPool.query('BEGIN') // Начинаем транзакцию

      // Вставляем основную запись в таблицу global_tasks
      const result = await dbPool.query(
        `
        INSERT INTO global_tasks (title, description, goals, deadline, priority, status, created_by, additional_info)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING id; -- Возвращаем ID созданной задачи
        `,
        [
          title,
          description,
          goalsJson,
          deadlineTimestamp,
          priority,
          initialStatus,
          created_by,
          additionalInfoJson,
        ]
      )

      const newTaskId = result.rows[0].id // Получаем ID новой задачи

      // Вставляем запись в историю создания задачи
      await insertTaskHistory(dbPool, newTaskId, 'создание', 'Проект создан', created_by, null)

      // Если есть ответственные, вставляем их в связующую таблицу global_task_responsibles
      if (responsibles && responsibles.length > 0) {
        const requiresApproval = (r) => r.requires_approval === true || r.requires_approval === 'true'
        const substitutions = []
        const warnings = []

        for (const resp of responsibles) {
          const resolved = await userAbsence.resolveForAssignment(dbPool, io, resp.id, {
            notifyUserId: created_by,
            roleLabel: resp.role || 'участник',
            globalTaskId: newTaskId,
            projectTitle: title,
            skipAbsenceSubstitution:
              resp.skip_absence_substitution === true || resp.skipAbsenceSubstitution === true,
          })

          if (!resolved.ok) {
            warnings.push(resolved.error)
            continue
          }

          if (resolved.resolved.substituted && resolved.resolved.absence) {
            substitutions.push({
              originalId: resolved.resolved.originalId,
              effectiveId: resolved.effectiveId,
              message: userAbsence.buildSubstitutionMessage(
                resolved.resolved.absence,
                resp.role || 'участник'
              ),
            })
          }

          await dbPool.query(
            `INSERT INTO global_task_responsibles (global_task_id, user_id, role, requires_approval)
             VALUES ($1, $2, $3, $4)`,
            [
              newTaskId,
              resolved.effectiveId,
              resp.role || 'Исполнитель',
              requiresApproval(resp) || false,
            ]
          )
        }

        if (warnings.length > 0 && substitutions.length === 0 && warnings.length === responsibles.length) {
          await dbPool.query('ROLLBACK')
          return res.status(422).json({ error: warnings.join(' ') })
        }
      }

      await dbPool.query('COMMIT') // Подтверждаем транзакцию

      // realtime: оповещаем всех участников проекта (уведомление о создании для всех)
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, newTaskId)
      emitGlobalTaskChanged(dbPool, io, participantIds, newTaskId, 'created', { title, authorId: created_by })

      // BPE: уведомляем движок о появлении/изменении проекта (событийные развилки по проекту)
      notifyBpeProjectUpdated(Number(newTaskId))

      // 5. Отправка успешного ответа
      res.status(201).json({
        message: 'Глобальная задача успешно создана',
        taskId: newTaskId,
      })
    } catch (error) {
      await dbPool.query('ROLLBACK') // Откатываем транзакцию в случае ошибки
      console.error('Ошибка при создании глобальной задачи:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера при создании задачи' })
    }
  }
}

// Загрузить все глобальные задачи
function getGlobalTasks(dbPool) {
  return async function (req, res) {
    const userIdParam = req.query.userId
    const userId = userIdParam ? parseInt(userIdParam, 10) : null

    if (!userId) {
      return res.status(400).json({ error: 'Недостаточно параметров' })
    }

    try {
      const result = await dbPool.query(
        `
       SELECT
    gt.id,
    gt.title,
    gt.description,
    COALESCE(gt.goals, '[]'::jsonb) as goals,
    gt.deadline,
    gt.priority,
    gt.status,
    gt.progress,
    gt.created_at,
    json_build_object('id', cu.id, 'name', TRIM(CONCAT(cu.first_name, ' ', cu.last_name))) as created_by,
    COALESCE(gt.additional_info, '{}'::jsonb) as additional_info,
    COALESCE(json_agg(json_build_object(
        'id', u.id,
        'name', TRIM(CONCAT(u.first_name, ' ', u.last_name)),
        'role', gtr.role,
        'initials', LEFT(u.first_name, 1) || LEFT(u.last_name, 1),
        'color', CASE
            WHEN u.id % 4 = 0 THEN 'blue'
            WHEN u.id % 4 = 1 THEN 'purple'
            WHEN u.id % 4 = 2 THEN 'green'
            WHEN u.id % 4 = 3 THEN 'orange'
            ELSE 'default'
        END,
        'requires_approval', COALESCE(gtr.requires_approval, false),
        'approval_status', gtr.approval_status,
        'approval_comment', gtr.approval_comment,
        'approval_at', gtr.approval_at
    )) FILTER (WHERE u.id IS NOT NULL)::jsonb, '[]'::jsonb) as responsibles,
    ${GLOBAL_TASK_COMPLETION_PCT_SELECT_SQL} as completion_percentage,
    (SELECT COUNT(DISTINCT t.id) FROM tasks t
     JOIN task_assignments ta ON t.id = ta.task_id
     WHERE t.global_task_id = gt.id AND ta.user_id = $1) AS user_tasks_count,
    (SELECT COALESCE(json_agg(t.title), '[]'::json)
     FROM (SELECT DISTINCT t.title FROM tasks t
           JOIN task_assignments ta ON t.id = ta.task_id
           WHERE t.global_task_id = gt.id AND ta.user_id = $1
           LIMIT 15) t) AS user_task_titles,
    (SELECT COALESCE(json_agg(json_build_object('id', fs.id, 'content', fs.content, 'user_id', fs.user_id, 'author_name', COALESCE(fs.author_display_name, TRIM(CONCAT(fsu.first_name, ' ', fsu.last_name))), 'author_display_name', fs.author_display_name, 'is_from_supplier_reply', COALESCE(fs.is_from_supplier_reply, false), 'is_published', COALESCE(fs.is_published, false), 'thread_messages', COALESCE(fs.thread_messages, '[]'::jsonb), 'created_at', fs.created_at, 'updated_at', fs.updated_at, 'sender_user_ids', COALESCE((SELECT to_jsonb(array_agg(DISTINCT pse.user_id)) FROM project_sent_emails pse WHERE pse.final_solution_id = fs.id), '[]'::jsonb)) ORDER BY fs.created_at), '[]'::json)
     FROM global_task_final_solutions fs
     LEFT JOIN users fsu ON fsu.id = fs.user_id
     WHERE fs.global_task_id = gt.id) as final_solutions
FROM
    global_tasks gt
LEFT JOIN global_task_responsibles gtr ON gt.id = gtr.global_task_id
LEFT JOIN users u ON gtr.user_id = u.id
LEFT JOIN users cu ON gt.created_by = cu.id
WHERE
  gt.status <> 'Завершено' AND
  gt.status <> 'Провал' AND
  gt.status <> 'Удален' AND
  (
    gt.created_by = $1 -- создатель
    OR
    EXISTS (
      SELECT 1 FROM global_task_responsibles gtr2
      WHERE gtr2.global_task_id = gt.id AND gtr2.user_id = $1
    ) 
  )
        GROUP BY
          gt.id, cu.id, cu.first_name, cu.last_name
        ORDER BY
          gt.created_at DESC;
        `,
        [userId]
      )

      /*WHERE gt.status <> 'Завершено' and gt.status <> 'Провал'    
GROUP BY
    gt.id, cu.id, cu.first_name, cu.last_name
ORDER BY
    gt.created_at DESC;
*/

      /*WHERE
  gt.status <> 'Завершено' AND
  gt.status <> 'Провал' AND
  (
    gt.created_by = $1 -- создатель
    OR
    EXISTS (
      SELECT 1 FROM global_task_responsibles gtr2
      WHERE gtr2.global_task_id = gt.id AND gtr2.user_id = $1
    ) 
  )
        GROUP BY
          gt.id, cu.id, cu.first_name, cu.last_name
        ORDER BY
          gt.created_at DESC;
        `,
        [userId]
      )*/

      const globalTasks = result.rows
      await attachGoalChecksToTasks(dbPool, globalTasks)
      await attachReworksToTasks(dbPool, globalTasks)

      res.status(200).json(globalTasks)
    } catch (error) {
      console.error('Ошибка при получении глобальных задач:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера при загрузке задач' })
    }
  }
}

function updateGlobalTask(dbPool, io) {
  return async function (req, res) {
    const taskId = req.params.taskId // Получаем ID задачи из параметров URL
    const updatedData = req.body // Получаем обновленные данные из тела запроса

    // Проверка на наличие ID задачи и данных для обновления
    if (!taskId) {
      return res.status(400).json({ error: 'Не указан ID задачи.' })
    }
    if (!updatedData || Object.keys(updatedData).length === 0) {
      return res.status(400).json({ error: 'Не переданы данные для обновления.' })
    }

    // Начинаем транзакцию для атомарности операций (особенно важно для ответственных)
    const client = await dbPool.connect()
    try {
      const oldParticipantIds = await getGlobalTaskParticipantUserIds(client, taskId)
      await client.query('BEGIN') // Начать транзакцию

      // --- Обновление основных полей задачи ---
      // Динамически строим SET часть SQL-запроса
      const updateFields = []
      const queryParams = [taskId] // Первым параметром всегда будет ID задачи
      let paramIndex = 2 // Индекс для параметров SQL-запроса (начинается с 2, т.к. $1 уже занят taskId)

      // Поля, которые можно обновлять напрямую в таблице global_tasks
      const allowedFields = [
        'title',
        'description',
        'goals',
        'deadline',
        'priority',
        'status',
        'progress',
        'additional_info',
      ]

      allowedFields.forEach((field) => {
        // Проверяем, есть ли это поле в полученных данных для обновления
        if (updatedData.hasOwnProperty(field)) {
          // Добавляем поле в список для обновления и соответствующий параметр
          updateFields.push(`${field} = $${paramIndex}`)
          // Преобразуем дату, если это поле deadline
          if (field === 'deadline' && updatedData[field] !== null) {
            queryParams.push(new Date(updatedData[field]).toISOString())
          } else {
            queryParams.push(updatedData[field])
          }
          paramIndex++
        }
      })

      // Если есть поля для обновления, выполняем запрос
      if (updateFields.length > 0) {
        const updateQuery = `
          UPDATE global_tasks
          SET ${updateFields.join(', ')}
          WHERE id = $1;
        `
        await client.query(updateQuery, queryParams)
      }

      // --- Обновление ответственных (это более сложная логика) ---
      // Если в updatedData есть поле 'responsibles', обрабатываем его
      if (updatedData.hasOwnProperty('responsibles')) {
        // Простая логика: Удалить всех текущих ответственных для этой задачи
        // и вставить новых из полученного массива.
        // Это может быть неоптимально для больших списков, но просто в реализации.
        // Более сложная логика: сравнить текущих и новых ответственных
        // и выполнить только необходимые INSERT и DELETE.

        await client.query('DELETE FROM global_task_responsibles WHERE global_task_id = $1', [
          taskId,
        ])

        // Вставляем новых ответственных
        if (updatedData.responsibles && Array.isArray(updatedData.responsibles)) {
          for (const responsible of updatedData.responsibles) {
            if (responsible.id) {
              const requiresApproval = responsible.requires_approval === true || responsible.requires_approval === 'true'
              await client.query(
                'INSERT INTO global_task_responsibles (global_task_id, user_id, role, requires_approval) VALUES ($1, $2, $3, $4)',
                [taskId, responsible.id, responsible.role || 'Исполнитель', requiresApproval]
              )
            }
          }
        }
      }

      // --- Завершение транзакции ---
      await client.query('COMMIT') // Зафиксировать изменения

      // После успешного обновления, можно вернуть обновленную задачу или просто статус успеха
      // Для простоты, давайте вернем статус успеха и, возможно, ID обновленной задачи
      // Или, как более удобно для фронтенда, повторно получить и вернуть полную задачу
      // чтобы фронтенд сразу имел актуальные данные (включая ответственных и т.д.)

      const result = await client.query(
        `
        SELECT
            gt.id,
            gt.title,
            gt.description,
            COALESCE(gt.goals, '[]'::jsonb) as goals,
            gt.deadline,
            gt.priority,
            gt.status,
            gt.progress,
            gt.created_at,
            json_build_object('id', cu.id, 'name', TRIM(CONCAT(cu.first_name, ' ', cu.last_name))) as created_by,
            COALESCE(gt.additional_info, '{}'::jsonb) as additional_info,
            COALESCE(json_agg(json_build_object(
                'id', u.id,
                'name', TRIM(CONCAT(u.first_name, ' ', u.last_name)),
                'role', gtr.role,
                'initials', LEFT(u.first_name, 1) || LEFT(u.last_name, 1),
                'color', CASE
                    WHEN u.id % 4 = 0 THEN 'blue'
                    WHEN u.id % 4 = 1 THEN 'purple'
                    WHEN u.id % 4 = 2 THEN 'green'
                    WHEN u.id % 4 = 3 THEN 'orange'
                    ELSE 'default'
                END,
                'requires_approval', COALESCE(gtr.requires_approval, false),
                'approval_status', gtr.approval_status,
                'approval_comment', gtr.approval_comment,
                'approval_at', gtr.approval_at
            )) FILTER (WHERE u.id IS NOT NULL)::jsonb, '[]'::jsonb) as responsibles
        FROM
            global_tasks gt
        LEFT JOIN
            global_task_responsibles gtr ON gt.id = gtr.global_task_id
        LEFT JOIN
            users u ON gtr.user_id = u.id
        LEFT JOIN
            users cu ON gt.created_by = cu.id
        WHERE gt.id = $1 -- Выбираем только обновленную задачу
        GROUP BY
            gt.id, cu.id, cu.first_name, cu.last_name;
        `,
        [taskId]
      )

      if (result.rows.length > 0) {
        const newParticipantIds = await getGlobalTaskParticipantUserIds(client, taskId)
        const allIds = Array.from(new Set([...(oldParticipantIds || []), ...(newParticipantIds || [])]))
        emitGlobalTaskChanged(dbPool, io, allIds, taskId, 'updated')
        notifyBpeProjectUpdated(Number(taskId))
        res.status(200).json(result.rows[0]) // Возвращаем обновленную задачу
      } else {
        // Задача не найдена после обновления (что маловероятно, если обновление прошло успешно)
        res.status(404).json({ error: 'Задача не найдена после обновления.' })
      }
    } catch (error) {
      await client.query('ROLLBACK') // Откатить изменения в случае ошибки
      console.error('Ошибка при обновлении глобальной задачи:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера при обновлении задачи.' })
    }
  }
}

// Возвращает все подзадачи проекта
function getSubtasksForGlobalTask(dbPool) {
  return async function (req, res) {
    const { globalTaskId } = req.params

    try {
      // Запрос к базе данных для получения подзадач
      const result = await dbPool.query(
        `
        SELECT
            t.id,
            t.title,
            t.description,
            t.created_at,
            t.deadline,
            t.priority,
            t.status,
            t.is_completed,
            t.created_by AS author_id,
            u.id AS responsible_id,
            u.first_name AS responsible_first_name,
            u.middle_name AS responsible_middle_name,
            u.last_name AS responsible_last_name,
            cu.first_name AS author_first_name,
            cu.last_name AS author_last_name,
            cu.middle_name AS author_middle_name
        FROM tasks t
        LEFT JOIN task_assignments ta ON t.id = ta.task_id
        LEFT JOIN users u ON ta.user_id = u.id
        LEFT JOIN users cu ON t.created_by = cu.id
        WHERE t.global_task_id = $1
        ORDER BY t.created_at DESC;
        `,
        [globalTaskId]
      )

      const subtasks = result.rows
        .filter((row, idx, arr) => arr.findIndex((r) => r.id === row.id) === idx)
        .map((row) => ({
          id: row.id,
          title: row.title,
          description: row.description,
          created_at: row.created_at,
          deadline: row.deadline,
          priority: row.priority,
          status: row.status,
          is_completed: row.is_completed,
          responsible: row.responsible_id
            ? {
                id: row.responsible_id,
                name: `${row.responsible_last_name || ''} ${row.responsible_first_name || ''} ${
                  row.responsible_middle_name || ''
                }`.trim(),
                initials: `${(row.responsible_first_name || '')[0]}${
                  (row.responsible_last_name || '')[0]
                }`.toUpperCase(),
                color: (() => {
                  if (!row.responsible_id) return 'default'
                  switch (row.responsible_id % 4) {
                    case 0: return 'blue'
                    case 1: return 'purple'
                    case 2: return 'green'
                    case 3: return 'orange'
                    default: return 'default'
                  }
                })(),
              }
            : null,
          author: row.author_id
            ? {
                id: row.author_id,
                name: `${row.author_last_name || ''} ${row.author_first_name || ''} ${
                  row.author_middle_name || ''
                }`.trim(),
                initials: `${(row.author_first_name || '')[0]}${(row.author_last_name || '')[0]}`.toUpperCase(),
                color: (() => {
                  if (!row.author_id) return 'default'
                  switch (row.author_id % 4) {
                    case 0: return 'blue'
                    case 1: return 'purple'
                    case 2: return 'green'
                    case 3: return 'orange'
                    default: return 'default'
                  }
                })(),
              }
            : null,
        }))

      res.status(200).json(subtasks)
    } catch (err) {
      console.error(`Ошибка при получении подзадач для globalTaskId ${globalTaskId}:`, err)
      res.status(500).json({ error: 'Внутренняя ошибка сервера при получении подзадач' })
    }
  }
}

// Обновить статус глобальной задачи
function updateGlobalTaskProcess(dbPool, io) {
  return async function (req, res) {
    try {
      const taskId = req.params.taskId // Получаем ID задачи из параметров URL

      const { status, userId } = req.body
      if (!status) {
        return res.status(400).json({ error: 'Статус не передан' })
      }

      const queryText = `
        UPDATE global_tasks
        SET status = $1
        WHERE id = $2
        RETURNING *
      `
      const values = [status, taskId]

      const result = await dbPool.query(queryText, values)

      if (result.rowCount === 0) {
        return res.status(404).json({ error: 'Задача не найдена' })
      }

      notifyBpeProjectUpdated(Number(taskId))

      // История изменений ч1
      let statusHistory = 'Проект завершен'
      if (status === 'Провал') {
        statusHistory = 'Проект завершен с провалом'

        const commentResult = await dbPool.query(
          `
          SELECT comment FROM action_global_task_comment WHERE global_task_id = $1 ORDER BY created_at DESC LIMIT 1
          `,
          [taskId]
        )

        if (commentResult.rows.length > 0) {
          const comment = commentResult.rows[0].comment
          statusHistory += `. Комментарий: ${comment}`
        }

        try {
          await cancelOpenSubtasksForProject(dbPool, io, {
            globalTaskId: taskId,
            projectTitle: result.rows[0]?.title || null,
            reason: 'Провал',
            actorUserId: userId,
          })
        } catch (cancelErr) {
          console.error('Ошибка при отмене подзадач при провале проекта:', cancelErr)
        }
      }

      //Если Пауза
      if (status === 'Пауза') {
        statusHistory = 'Проект в статусе "Пауза"'

        const commentResult = await dbPool.query(
          `
          SELECT comment FROM action_global_task_comment WHERE global_task_id = $1 ORDER BY created_at DESC LIMIT 1
          `,
          [taskId]
        )

        if (commentResult.rows.length > 0) {
          const comment = commentResult.rows[0].comment
          statusHistory += `. Комментарий: ${comment}`
        }

        const subTtaskIds = await fetchTaskIdsByGlobalId(dbPool, taskId)
        const taskIds = subTtaskIds.flatMap((item) => item.task_ids)

        await dbPool.query('UPDATE tasks SET status = $1 WHERE id = ANY($2::int[])', [
          'pause',
          taskIds,
        ])

        io.emit('updateStatusSubTasks', subTtaskIds, 'pause')
      }

      //Если Продолжить
      if (status === 'Продолжить') {
        statusHistory = 'Работа над проектом возобновлена'

        const commentResult = await dbPool.query(
          `
          SELECT comment FROM action_global_task_comment WHERE global_task_id = $1 ORDER BY created_at DESC LIMIT 1
          `,
          [taskId]
        )

        if (commentResult.rows.length > 0) {
          const comment = commentResult.rows[0].comment
          statusHistory += `. Комментарий: ${comment}`
        }

        const subTtaskIds = await fetchTaskIdsByGlobalId(dbPool, taskId)
        const taskIds = subTtaskIds.flatMap((item) => item.task_ids)

        await dbPool.query('UPDATE tasks SET status = $1 WHERE id = ANY($2::int[])', [
          'backlog',
          taskIds,
        ])

        io.emit('updateStatusSubTasks', subTtaskIds, 'backlog')
      }

      // История изменений ч2
      await insertTaskHistory(dbPool, taskId, status, statusHistory, userId, null)

      try {
        await updateGlobalTaskDeadline(dbPool, taskId)
      } catch (error) {
        console.error('Ошибка при обновлении deadline:', error)
        return res.status(500).json({ error: 'Ошибка обновления deadline' })
      }

      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      const taskRow = result.rows[0]
      const projectTitle = taskRow?.title || null
      const authorId = taskRow?.created_by || null
      if (io && participantIds && participantIds.length > 0) {
        emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'status', { title: projectTitle, authorId })
        if (status === 'Завершено') {
          emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'progress_100', { title: projectTitle, authorId })
        }
      }

      res.json({ message: 'Статус обновлен', task: taskRow })
    } catch (error) {
      console.error('Ошибка при обновлении задачи:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Установка срока проекта (только автор, только если срок ещё не задан)
function setProjectDeadline(dbPool, io) {
  return async function (req, res) {
    const { taskId } = req.params
    const { deadline, userId } = req.body || {}

    if (!taskId || !userId) {
      return res.status(400).json({ error: 'Не указан ID проекта или пользователя.' })
    }
    if (!deadline) {
      return res.status(400).json({ error: 'Не указана дата срока.' })
    }

    const deadlineDate = new Date(deadline)
    if (Number.isNaN(deadlineDate.getTime())) {
      return res.status(400).json({ error: 'Некорректная дата срока.' })
    }

    try {
      const r = await dbPool.query(
        `SELECT gt.id, gt.title, gt.deadline, gt.created_by as author_id
         FROM global_tasks gt WHERE gt.id = $1`,
        [taskId]
      )
      if (r.rows.length === 0) {
        return res.status(404).json({ error: 'Проект не найден.' })
      }
      const row = r.rows[0]
      const authorId = row.author_id != null ? Number(row.author_id) : null
      if (authorId === null || Number(userId) !== authorId) {
        return res.status(403).json({ error: 'Установить срок может только автор проекта.' })
      }
      if (row.deadline != null) {
        return res.status(400).json({ error: 'Срок проекта уже установлен.' })
      }

      const maxTask = await dbPool.query(
        `SELECT MAX(deadline) as max_deadline
         FROM tasks WHERE global_task_id = $1 AND deadline IS NOT NULL`,
        [taskId]
      )
      const maxDeadline = maxTask.rows[0]?.max_deadline
      if (maxDeadline != null) {
        const maxDate = new Date(maxDeadline)
        if (deadlineDate.getTime() < maxDate.getTime()) {
          const maxFormatted = maxDate.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
          return res.status(400).json({
            error: `Срок проекта не может быть раньше самой поздней задачи. Минимум для проекта: ${maxFormatted}`,
            maxDeadline: maxDeadline,
          })
        }
      }

      await dbPool.query(
        'UPDATE global_tasks SET deadline = $1 WHERE id = $2',
        [deadlineDate.toISOString(), taskId]
      )
      await insertTaskHistory(dbPool, taskId, 'deadline_set', 'Установлен срок проекта', userId, null)

      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      const exceptAuthor = participantIds.filter((id) => String(id) !== String(authorId))
      const title = row.title || 'Проект'
      const deadlineIso = deadlineDate.toISOString()
      if (io && exceptAuthor.length > 0) {
        emitGlobalTaskChanged(dbPool, io, exceptAuthor, taskId, 'deadline_set', {
          title,
          authorId,
          deadline: deadlineIso,
        })
      }

      const updated = await dbPool.query(
        'SELECT id, title, deadline, status, progress, created_at, created_by FROM global_tasks WHERE id = $1',
        [taskId]
      )
      res.status(200).json(updated.rows[0])
    } catch (err) {
      console.error('setProjectDeadline:', err)
      res.status(500).json({ error: 'Ошибка при установке срока проекта.' })
    }
  }
}

// Мягкое удаление проекта (status = 'Удален'), незавершённые подзадачи отменяются
function deleteGlobalTask(dbPool, io) {
  return async function (req, res) {
    const { taskId } = req.params
    const userId = req.body?.userId != null ? parseInt(req.body.userId, 10) : null

    try {
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)

      const updateResult = await dbPool.query(
        `UPDATE global_tasks SET status = 'Удален' WHERE id = $1 RETURNING *`,
        [taskId]
      )

      if (updateResult.rowCount === 0) {
        return res.status(404).json({ error: 'Глобальная задача не найдена' })
      }

      const projectTitle = updateResult.rows[0]?.title || null

      try {
        await cancelOpenSubtasksForProject(dbPool, io, {
          globalTaskId: taskId,
          projectTitle,
          reason: 'Удален',
          actorUserId: userId,
        })
      } catch (cancelErr) {
        console.error('Ошибка при отмене подзадач при удалении проекта:', cancelErr)
      }

      await insertTaskHistory(dbPool, taskId, 'удаление', 'Проект удалён', userId, null)

      if (io && participantIds && participantIds.length > 0) {
        emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'deleted', { title: projectTitle })
      }
      notifyBpeProjectUpdated(Number(taskId))

      res.json({ message: 'Проект помечен как удалённый' })
    } catch (error) {
      console.error('Ошибка при удалении глобальной задачи:', error)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Получение информации о конкретной глобальной задаче по id (любой статус, в т.ч. Завершено/Провал/Удален)
function getGlobalTaskById(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params
    try {
      const resid = await dbPool.query(
        `
        SELECT
          gt.id 
        FROM global_tasks gt
        WHERE gt.id = $1
        `,
        [taskId]
      )

      if (resid.rowCount === 0) {
        return res.status(404).json({ error: 'Задача не найдена' })
      }

      const result = await dbPool.query(
        `
      SELECT
        gt.id,
        gt.title,
        gt.description,
        COALESCE(gt.goals, '[]'::jsonb) as goals,
        gt.deadline,
        gt.priority,
        gt.status,
        gt.progress,
        gt.created_at,
        json_build_object('id', cu.id, 'name', TRIM(CONCAT(cu.first_name, ' ', cu.last_name))) as created_by,
        COALESCE(gt.additional_info, '{}'::jsonb) as additional_info,
        COALESCE(json_agg(json_build_object(
            'id', u.id,
            'name', TRIM(CONCAT(u.first_name, ' ', u.last_name)),
            'role', gtr.role,
            'initials', LEFT(u.first_name, 1) || LEFT(u.last_name, 1),
            'color', CASE
                WHEN u.id % 4 = 0 THEN 'blue'
                WHEN u.id % 4 = 1 THEN 'purple'
                WHEN u.id % 4 = 2 THEN 'green'
                WHEN u.id % 4 = 3 THEN 'orange'
                ELSE 'default'
            END,
            'requires_approval', COALESCE(gtr.requires_approval, false),
            'approval_status', gtr.approval_status,
            'approval_comment', gtr.approval_comment,
            'approval_at', gtr.approval_at
        )) FILTER (WHERE u.id IS NOT NULL)::jsonb, '[]'::jsonb) as responsibles,
        ${GLOBAL_TASK_COMPLETION_PCT_SELECT_SQL} as completion_percentage,
        (SELECT COALESCE(json_agg(json_build_object(
            'id', fs.id,
            'content', fs.content,
            'user_id', fs.user_id,
            'author_name', COALESCE(fs.author_display_name, TRIM(CONCAT(fsu.first_name, ' ', fsu.last_name))),
            'author_display_name', fs.author_display_name,
            'is_from_supplier_reply', COALESCE(fs.is_from_supplier_reply, false),
            'is_published', COALESCE(fs.is_published, false),
            'thread_messages', COALESCE(fs.thread_messages, '[]'::jsonb),
            'created_at', fs.created_at,
            'updated_at', fs.updated_at,
            'sender_user_ids', COALESCE((SELECT to_jsonb(array_agg(DISTINCT pse.user_id)) FROM project_sent_emails pse WHERE pse.final_solution_id = fs.id), '[]'::jsonb)
        ) ORDER BY fs.created_at), '[]'::json)
        FROM global_task_final_solutions fs
        LEFT JOIN users fsu ON fsu.id = fs.user_id
        WHERE fs.global_task_id = gt.id) as final_solutions
    FROM
        global_tasks gt
    LEFT JOIN global_task_responsibles gtr ON gt.id = gtr.global_task_id
    LEFT JOIN users u ON gtr.user_id = u.id
    LEFT JOIN users cu ON gt.created_by = cu.id
    WHERE gt.id = $1
    GROUP BY
        gt.id, cu.id, cu.first_name, cu.last_name
        `,
        [taskId]
      )

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Задача не найдена' })
      }

      const task = result.rows[0]
      await attachGoalChecksToTasks(dbPool, [task])
      await attachReworksToTasks(dbPool, [task])

      // Можно дополнительно запросить подзадачи или другие связанные данные
      // например, getSubtasksForGlobalTask(dbPool)(req, res) — если нужно

      res.status(200).json(task)
    } catch (err) {
      console.error(`Ошибка при получении задачи ${taskId}:`, err)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Итоговые решения по проекту: создать
function createFinalSolution(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params
    const { content, userId } = req.body
    if (!content || typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ error: 'Текст итогового решения обязателен' })
    }
    const uid = userId ? parseInt(userId, 10) : null
    if (!uid) {
      return res.status(400).json({ error: 'Не указан пользователь' })
    }
    try {
      const insert = await dbPool.query(
        `INSERT INTO global_task_final_solutions (global_task_id, user_id, content)
         SELECT $1, $2, $3
         FROM global_tasks gt
         WHERE gt.id = $1
         AND (gt.created_by = $2 OR EXISTS (SELECT 1 FROM global_task_responsibles gtr WHERE gtr.global_task_id = gt.id AND gtr.user_id = $2))
         RETURNING id, global_task_id, user_id, content, created_at, updated_at`,
        [taskId, uid, content.trim()]
      )
      if (insert.rowCount === 0) {
        return res.status(403).json({ error: 'Нет доступа к проекту или проект не найден' })
      }
      const row = insert.rows[0]
      const authorRes = await dbPool.query(
        `SELECT TRIM(CONCAT(first_name, ' ', last_name)) as author_name FROM users WHERE id = $1`,
        [uid]
      )
      const authorName = authorRes.rows[0]?.author_name || ''
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [taskId])
        const projectTitle = gt.rows[0]?.title || null
        const authorId = gt.rows[0]?.created_by || null
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_added', { title: projectTitle, authorId, performedByUserId: uid })
      }
      res.status(201).json({
        id: row.id,
        content: row.content,
        user_id: row.user_id,
        author_name: authorName,
        created_at: row.created_at,
        updated_at: row.updated_at,
      })
    } catch (err) {
      console.error('createFinalSolution:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Итоговые решения: обновить (только автор)
function updateFinalSolution(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId } = req.params
    const { content, userId } = req.body
    if (!content || typeof content !== 'string' || !content.trim()) {
      return res.status(400).json({ error: 'Текст обязателен' })
    }
    const uid = userId ? parseInt(userId, 10) : null
    if (!uid) {
      return res.status(400).json({ error: 'Не указан пользователь' })
    }
    try {
      const update = await dbPool.query(
        `UPDATE global_task_final_solutions
         SET content = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2 AND global_task_id = $3 AND user_id = $4
         RETURNING id, content, user_id, created_at, updated_at`,
        [content.trim(), solutionId, taskId, uid]
      )
      if (update.rowCount === 0) {
        return res.status(404).json({ error: 'Решение не найдено или нет прав на редактирование' })
      }
      const row = update.rows[0]
      const authorRes = await dbPool.query(
        `SELECT TRIM(CONCAT(first_name, ' ', last_name)) as author_name FROM users WHERE id = $1`,
        [uid]
      )
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [taskId])
        const projectTitle = gt.rows[0]?.title || null
        const authorId = gt.rows[0]?.created_by || null
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_updated', { title: projectTitle, authorId, performedByUserId: uid })
      }
      res.status(200).json({
        id: row.id,
        content: row.content,
        user_id: row.user_id,
        author_name: authorRes.rows[0]?.author_name || '',
        created_at: row.created_at,
        updated_at: row.updated_at,
      })
    } catch (err) {
      console.error('updateFinalSolution:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Итоговые решения: удалить (только автор)
function deleteFinalSolution(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId } = req.params
    const userId = req.body?.userId ? parseInt(req.body.userId, 10) : (req.query?.userId ? parseInt(req.query.userId, 10) : null)
    if (!userId) {
      return res.status(400).json({ error: 'Не указан пользователь' })
    }
    try {
      const del = await dbPool.query(
        `DELETE FROM global_task_final_solutions
         WHERE id = $1 AND global_task_id = $2 AND user_id = $3
         RETURNING id`,
        [solutionId, taskId, userId]
      )
      if (del.rowCount === 0) {
        return res.status(404).json({ error: 'Решение не найдено или нет прав на удаление' })
      }
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [taskId])
        const projectTitle = gt.rows[0]?.title || null
        const authorId = gt.rows[0]?.created_by || null
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_deleted', { title: projectTitle, authorId, performedByUserId: userId })
      }
      res.status(200).json({ success: true })
    } catch (err) {
      console.error('deleteFinalSolution:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

function normalizeMessageId(id) {
  if (!id || typeof id !== 'string') return ''
  return id.trim().replace(/^<|>$/g, '')
}

// Создать итоговое решение с первым отправленным письмом (из SendProjectMailModal) и связать с project_sent_emails
function createFirstSentEmailSolution(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params
    const { userId, body, message_id } = req.body
    if (!taskId || !userId || body === undefined || !message_id) {
      return res.status(400).json({ error: 'Нужны taskId, userId, body и message_id' })
    }
    const normalizedId = normalizeMessageId(String(message_id))
    if (!normalizedId) return res.status(400).json({ error: 'Некорректный message_id' })
    try {
      const gid = parseInt(taskId, 10)
      const uid = parseInt(userId, 10)
      const bodyTrim = String(body).trim().slice(0, 50000)
      const newMsg = {
        role: 'we_sent',
        date: new Date().toISOString(),
        body: bodyTrim,
        message_id: normalizedId,
        is_published: false,
        is_deleted: false,
        attachments: [],
      }
      const insert = await dbPool.query(
        `INSERT INTO global_task_final_solutions (global_task_id, user_id, content, author_display_name, is_from_supplier_reply, is_published, thread_messages)
         VALUES ($1, $2, $3, 'Мы', true, false, $4)
         RETURNING id`,
        [gid, uid, bodyTrim.slice(0, 2000), JSON.stringify([newMsg])]
      )
      const solutionId = insert.rows[0].id
      await dbPool.query(
        `INSERT INTO project_sent_emails (message_id, global_task_id, user_id, final_solution_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (message_id) DO UPDATE SET final_solution_id = EXCLUDED.final_solution_id`,
        [normalizedId, gid, uid, solutionId]
      )
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, gid)
        const gt = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [gid])
        emitGlobalTaskChanged(dbPool, io, userIds, gid, 'final_solution_added', {
          title: gt.rows[0]?.title,
          authorId: gt.rows[0]?.created_by,
          isUnpublishedEmailChange: true,
        })
      }
      notifyBpeProjectUpdated(gid)
      res.status(201).json({ solutionId, id: solutionId })
    } catch (err) {
      console.error('createFirstSentEmailSolution:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Сохранить связь отправленного письма из проекта с Message-Id (и опционально с итогом переписки)
function saveProjectSentEmail(dbPool) {
  return async function (req, res) {
    const { message_id, global_task_id, user_id, final_solution_id } = req.body
    if (!message_id || !global_task_id || !user_id) {
      return res.status(400).json({ error: 'Нужны message_id, global_task_id, user_id' })
    }
    const normalizedId = normalizeMessageId(message_id)
    if (!normalizedId) return res.status(400).json({ error: 'Некорректный message_id' })
    try {
      const gid = parseInt(global_task_id, 10)
      const uid = parseInt(user_id, 10)
      await dbPool.query(
        `INSERT INTO project_sent_emails (message_id, global_task_id, user_id, final_solution_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (message_id) DO UPDATE SET final_solution_id = COALESCE(EXCLUDED.final_solution_id, project_sent_emails.final_solution_id)`,
        [normalizedId, gid, uid, final_solution_id ? parseInt(final_solution_id, 10) : null]
      )
      await insertTaskHistory(dbPool, gid, 'email_sent', 'Отправлено письмо', uid, null)
      res.status(200).json({ success: true })
    } catch (err) {
      console.error('saveProjectSentEmail:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

const emailAttachmentsDir = path.join(__dirname, '..', '..', 'uploads', 'email-attachments')

async function saveEmailAttachments(dbPool, finalSolutionId, messageIndex, attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return []
  const dir = path.join(emailAttachmentsDir, String(finalSolutionId))
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const saved = []
  for (const a of attachments.slice(0, 20)) {
    const filename = (a.filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200)
    const contentBase64 = a.content_base64 || a.content_base64_str
    if (!contentBase64) continue
    const buf = Buffer.from(contentBase64, 'base64')
    const safeName = `${Date.now()}-${Math.random().toString(36).slice(2)}-${filename}`
    const filePath = path.join(dir, safeName)
    fs.writeFileSync(filePath, buf)
    const relPath = path.join('email-attachments', String(finalSolutionId), safeName)
    const ins = await dbPool.query(
      `INSERT INTO project_email_attachments (final_solution_id, message_index, filename, content_type, file_path)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, filename, content_type`,
      [finalSolutionId, messageIndex, filename, (a.content_type || 'application/octet-stream').slice(0, 255), relPath]
    )
    saved.push({ id: ins.rows[0].id, filename: ins.rows[0].filename, content_type: ins.rows[0].content_type })
  }
  return saved
}

// Создать или дополнить итоговое решение из ответа на письмо (одна ветка переписки = один итог)
function createFinalSolutionFromEmailReply(dbPool) {
  return async function (req, res) {
    const { in_reply_to_message_id, reply_message_id, content, author_display_name, from_email, attachments: attachmentsPayload } = req.body
    if (!in_reply_to_message_id || !content) {
      return res.status(400).json({ error: 'Нужны in_reply_to_message_id и content' })
    }
    const inReplyTo = normalizeMessageId(in_reply_to_message_id)
    if (!inReplyTo) return res.status(400).json({ error: 'Некорректный in_reply_to_message_id' })
    try {
      const lookup = await dbPool.query(
        `SELECT pse.global_task_id, pse.final_solution_id, gt.created_by
         FROM project_sent_emails pse
         JOIN global_tasks gt ON gt.id = pse.global_task_id
         WHERE pse.message_id = $1`,
        [inReplyTo]
      )
      if (lookup.rowCount === 0) {
        return res.status(200).json({ created: false, reason: 'no_project' })
      }
      const { global_task_id, final_solution_id: existingSolutionId, created_by } = lookup.rows[0]
      const replyId = reply_message_id ? String(reply_message_id).trim().replace(/^<|>$/g, '') : null
      if (replyId) {
        const exists = await dbPool.query(
          'SELECT 1 FROM email_reply_final_solutions WHERE reply_message_id = $1',
          [replyId]
        )
        if (exists.rowCount > 0) {
          return res.status(200).json({ created: false, reason: 'duplicate' })
        }
      }

      const bodyTrim = (content || '').trim().slice(0, 50000)
      const authorTrim = (author_display_name || '').trim().slice(0, 500) || null
      const fromEmail = (req.body.from_email || '').trim().slice(0, 255) || null
      const newMsg = {
        role: 'they_replied',
        from: authorTrim,
        from_email: fromEmail || null,
        date: new Date().toISOString(),
        body: bodyTrim,
        message_id: replyId,
        attachments: [],
        is_published: false,
        is_deleted: false,
      }

      let solutionId
      if (existingSolutionId) {
        solutionId = existingSolutionId
        const row = await dbPool.query(
          'SELECT thread_messages FROM global_task_final_solutions WHERE id = $1',
          [solutionId]
        )
        let thread = row.rows[0]?.thread_messages
        if (Array.isArray(thread)) {
          thread = [...thread]
        } else if (typeof thread === 'string') {
          try {
            thread = JSON.parse(thread)
            if (!Array.isArray(thread)) thread = []
          } catch (_) {
            thread = []
          }
        } else {
          thread = []
        }
        const msgIndex = thread.length
        const savedAttachments = await saveEmailAttachments(dbPool, solutionId, msgIndex, attachmentsPayload || [])
        newMsg.attachments = savedAttachments
        thread.push(newMsg)
        await dbPool.query(
          `UPDATE global_task_final_solutions SET thread_messages = $1, content = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
          [JSON.stringify(thread), bodyTrim.slice(0, 2000), solutionId]
        )
        if (replyId) {
          await dbPool.query(
            'INSERT INTO email_reply_final_solutions (reply_message_id, final_solution_id) VALUES ($1, $2) ON CONFLICT (reply_message_id) DO NOTHING',
            [replyId, solutionId]
          )
        }
        await dbPool.query(
          'INSERT INTO project_email_response_times (sent_message_id, reply_received_at) VALUES ($1, CURRENT_TIMESTAMP) ON CONFLICT (sent_message_id) DO NOTHING',
          [inReplyTo]
        )
        await insertTaskHistory(dbPool, global_task_id, 'email_reply_received', 'Получен ответ на письмо', null, null)
      } else {
        const insert = await dbPool.query(
          `INSERT INTO global_task_final_solutions (global_task_id, user_id, content, author_display_name, is_from_supplier_reply, is_published, thread_messages)
           VALUES ($1, $2, $3, $4, true, false, $5)
           RETURNING id`,
          [global_task_id, created_by, bodyTrim.slice(0, 2000), authorTrim, JSON.stringify([newMsg])]
        )
        solutionId = insert.rows[0].id
        const savedAttachments = await saveEmailAttachments(dbPool, solutionId, 0, attachmentsPayload || [])
        if (savedAttachments.length > 0) {
          newMsg.attachments = savedAttachments
          await dbPool.query(
            `UPDATE global_task_final_solutions SET thread_messages = $1 WHERE id = $2`,
            [JSON.stringify([newMsg]), solutionId]
          )
        }
        await dbPool.query(
          'UPDATE project_sent_emails SET final_solution_id = $1 WHERE message_id = $2',
          [solutionId, inReplyTo]
        )
        if (replyId) {
          await dbPool.query(
            'INSERT INTO email_reply_final_solutions (reply_message_id, final_solution_id) VALUES ($1, $2) ON CONFLICT (reply_message_id) DO NOTHING',
            [replyId, solutionId]
          )
        }
        await dbPool.query(
          'INSERT INTO project_email_response_times (sent_message_id, reply_received_at) VALUES ($1, CURRENT_TIMESTAMP) ON CONFLICT (sent_message_id) DO NOTHING',
          [inReplyTo]
        )
        await insertTaskHistory(dbPool, global_task_id, 'email_reply_received', 'Получен ответ на письмо', null, null)
      }

      notifyBpeProjectUpdated(global_task_id)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, global_task_id)
        const gt = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [global_task_id])
        const projectTitle = gt.rows[0]?.title || null
        const senderRows = await dbPool.query(
          'SELECT user_id FROM project_sent_emails WHERE final_solution_id = $1',
          [solutionId]
        )
        const senderUserIds = (senderRows.rows || []).map((r) => Number(r.user_id)).filter(Boolean)
        emitGlobalTaskChanged(dbPool, io, userIds, global_task_id, existingSolutionId ? 'final_solution_updated' : 'final_solution_added', {
          title: projectTitle,
          authorId: created_by,
          isEmailReply: true,
          senderUserIds,
        })
      }
      res.status(201).json({ created: true, global_task_id, solution_id: solutionId })
    } catch (err) {
      console.error('createFinalSolutionFromEmailReply:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Добавить наше сообщение в ветку переписки (после отправки письма из карточки)
function appendThreadMessage(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId } = req.params
    const { userId, body, message_id } = req.body
    if (!userId || body === undefined || !message_id) {
      return res.status(400).json({ error: 'Нужны userId, body и message_id' })
    }
    try {
      const check = await dbPool.query(
        `SELECT id, thread_messages, COALESCE(is_from_supplier_reply, false) as is_from_supplier_reply, COALESCE(is_published, false) as is_published FROM global_task_final_solutions WHERE id = $1 AND global_task_id = $2`,
        [solutionId, taskId]
      )
      if (check.rowCount === 0) {
        return res.status(404).json({ error: 'Итоговое решение не найдено' })
      }
      let thread = check.rows[0].thread_messages
      if (Array.isArray(thread)) {
        thread = [...thread]
      } else if (typeof thread === 'string') {
        try {
          thread = JSON.parse(thread)
          if (!Array.isArray(thread)) thread = []
        } catch (_) {
          thread = []
        }
      } else {
        thread = []
      }
      const newMsg = {
        role: 'we_sent',
        date: new Date().toISOString(),
        body: String(body).trim().slice(0, 50000),
        message_id: String(message_id).trim(),
        is_published: false,
        is_deleted: false,
      }
      thread.push(newMsg)
      await dbPool.query(
        `UPDATE global_task_final_solutions SET thread_messages = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [JSON.stringify(thread), solutionId]
      )
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_updated', {
          title: gt.rows[0]?.title,
          isUnpublishedEmailChange: true,
        })
      }
      res.status(200).json({ success: true })
    } catch (err) {
      console.error('appendThreadMessage:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Обновить одно сообщение в ветке переписки (редактирование, публикация, снятие с публикации, удаление)
function updateThreadMessage(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId, messageIndex } = req.params
    const { userId, body, is_published, is_deleted } = req.body
    if (!userId) return res.status(400).json({ error: 'Нужен userId' })
    const idx = parseInt(messageIndex, 10)
    if (isNaN(idx) || idx < 0) return res.status(400).json({ error: 'Некорректный индекс сообщения' })
    try {
      const check = await dbPool.query(
        `SELECT id, thread_messages FROM global_task_final_solutions WHERE id = $1 AND global_task_id = $2`,
        [solutionId, taskId]
      )
      if (check.rowCount === 0) {
        return res.status(404).json({ error: 'Итоговое решение не найдено' })
      }
      let thread = check.rows[0].thread_messages
      if (Array.isArray(thread)) {
        thread = [...thread]
      } else if (typeof thread === 'string') {
        try {
          thread = JSON.parse(thread)
          if (!Array.isArray(thread)) thread = []
        } catch (_) {
          thread = []
        }
      } else {
        thread = []
      }
      if (idx >= thread.length) {
        return res.status(404).json({ error: 'Сообщение не найдено' })
      }
      const msg = thread[idx]
      if (body !== undefined && body !== null) {
        msg.body = String(body).trim().slice(0, 50000)
      }
      if (typeof is_published === 'boolean') {
        msg.is_published = is_published
      }
      if (typeof is_deleted === 'boolean') {
        msg.is_deleted = is_deleted
      }
      const solutionIsPublished = thread.some(
        (m) => !m.is_deleted && (m.is_published === true || m.is_published === undefined)
      )
      await dbPool.query(
        `UPDATE global_task_final_solutions SET thread_messages = $1, is_published = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
        [JSON.stringify(thread), solutionIsPublished, solutionId]
      )
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
        const uid = userId ? parseInt(userId, 10) : null
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_updated', { title: gt.rows[0]?.title, performedByUserId: uid })
      }
      res.status(200).json({ success: true })
    } catch (err) {
      console.error('updateThreadMessage:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Скачать вложение из письма (итоговое решение)
function downloadEmailAttachment(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId, attachmentId } = req.params
    try {
      const row = await dbPool.query(
        `SELECT pea.id, pea.file_path, pea.filename, pea.content_type
         FROM project_email_attachments pea
         JOIN global_task_final_solutions fs ON fs.id = pea.final_solution_id
         WHERE pea.id = $1 AND pea.final_solution_id = $2 AND fs.global_task_id = $3`,
        [attachmentId, solutionId, taskId]
      )
      if (row.rowCount === 0) {
        return res.status(404).json({ error: 'Вложение не найдено' })
      }
      const { file_path, filename, content_type } = row.rows[0]
      const uploadsDir = path.join(__dirname, '..', '..', 'uploads')
      const fullPath = path.join(uploadsDir, file_path)
      if (!fs.existsSync(fullPath)) {
        return res.status(404).json({ error: 'Файл не найден на диске' })
      }
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`)
      res.type(content_type || 'application/octet-stream')
      res.sendFile(fullPath)
    } catch (err) {
      console.error('downloadEmailAttachment:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Добавить вложение из письма в документы проекта
function addEmailAttachmentToProject(dbPool) {
  return async function (req, res) {
    const io = req.app.get('io')
    const { taskId, solutionId, attachmentId } = req.params
    const { userId } = req.body
    if (!userId) return res.status(400).json({ error: 'Нужен userId' })
    try {
      const row = await dbPool.query(
        `SELECT pea.id, pea.file_path, pea.filename, pea.content_type
         FROM project_email_attachments pea
         JOIN global_task_final_solutions fs ON fs.id = pea.final_solution_id
         WHERE pea.id = $1 AND pea.final_solution_id = $2 AND fs.global_task_id = $3`,
        [attachmentId, solutionId, taskId]
      )
      if (row.rowCount === 0) {
        return res.status(404).json({ error: 'Вложение не найдено' })
      }
      const { file_path, filename, content_type } = row.rows[0]
      const uploadsDir = path.join(__dirname, '..', '..', 'uploads')
      const srcPath = path.join(uploadsDir, file_path)
      if (!fs.existsSync(srcPath)) {
        return res.status(404).json({ error: 'Файл не найден на диске' })
      }
      const safeName = (filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200)
      const destFilename = `email-${Date.now()}-${safeName}`
      const destPath = path.join(uploadsDir, destFilename)
      fs.copyFileSync(srcPath, destPath)
      const fileUrl = `/uploads/${destFilename}`
      await dbPool.query(
        `INSERT INTO task_attachments_global_tasks (task_id, file_url, file_type, uploaded_by, name_file)
         VALUES ($1, $2, $3, $4, $5)`,
        [taskId, fileUrl, (content_type || 'application/octet-stream').slice(0, 255), userId, filename || destFilename]
      )
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      if (io && participantIds?.length) {
        const gt = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
        emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'attachment', { title: gt.rows[0]?.title })
      }
      res.status(200).json({ success: true, file_url: fileUrl })
    } catch (err) {
      console.error('addEmailAttachmentToProject:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Редактировать ветку переписки перед публикацией (Диспетчер/Администратор или автор проекта)
function updateEmailThreadContent(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId } = req.params
    const { userId, thread_messages, content } = req.body
    if (!userId) return res.status(400).json({ error: 'Нужен userId' })
    try {
      const update = await dbPool.query(
        `UPDATE global_task_final_solutions
         SET thread_messages = COALESCE($1, thread_messages), content = COALESCE($2, content), updated_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND global_task_id = $4 AND is_from_supplier_reply = true AND is_published = false
         RETURNING id`,
        [thread_messages ? JSON.stringify(thread_messages) : null, content != null ? String(content).slice(0, 50000) : null, solutionId, taskId]
      )
      if (update.rowCount === 0) {
        return res.status(404).json({ error: 'Решение не найдено или уже опубликовано' })
      }
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_updated', { title: gt.rows[0]?.title, isUnpublishedEmailChange: true })
      }
      res.status(200).json({ success: true })
    } catch (err) {
      console.error('updateEmailThreadContent:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Опубликовать итоговое решение (ответ поставщика) — видно всем
function publishFinalSolution(dbPool) {
  return async function (req, res) {
    const { taskId, solutionId } = req.params
    const { userId } = req.body
    if (!userId) {
      return res.status(400).json({ error: 'Не указан пользователь' })
    }
    try {
      const update = await dbPool.query(
        `UPDATE global_task_final_solutions
         SET is_published = true, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND global_task_id = $2 AND is_from_supplier_reply = true
         RETURNING id`,
        [solutionId, taskId]
      )
      if (update.rowCount === 0) {
        return res.status(404).json({ error: 'Решение не найдено или не является ответом по почте' })
      }
      notifyBpeProjectUpdated(taskId)
      const io = req.app.get('io')
      if (io) {
        const userIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
        const gt = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [taskId])
        const projectTitle = gt.rows[0]?.title || null
        const uid = userId ? parseInt(userId, 10) : null
        emitGlobalTaskChanged(dbPool, io, userIds, taskId, 'final_solution_updated', { title: projectTitle, performedByUserId: uid })
      }
      res.status(200).json({ success: true })
    } catch (err) {
      console.error('publishFinalSolution:', err)
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
}

// Получить завершённые/проваленные/удалённые проекты для пользователя (автор или участник)
function getGlobalTasksCompleted(dbPool) {
  return async function (req, res) {
    const userIdParam = req.query.userId
    const type = (req.query.type || '').toLowerCase() // completed | failed | deleted | all
    const userId = userIdParam ? parseInt(userIdParam, 10) : null

    if (!userId) {
      return res.status(400).json({ error: 'Недостаточно параметров' })
    }

    const statusFilter =
      type === 'completed'
        ? "gt.status = 'Завершено'"
        : type === 'failed'
        ? "gt.status = 'Провал'"
        : type === 'deleted'
        ? "gt.status = 'Удален'"
        : "gt.status IN ('Завершено', 'Провал', 'Удален')"

    try {
      const result = await dbPool.query(
        `
       SELECT
    gt.id,
    gt.title,
    gt.description,
    COALESCE(gt.goals, '[]'::jsonb) as goals,
    gt.deadline,
    gt.priority,
    gt.status,
    gt.progress,
    gt.created_at,
    json_build_object('id', cu.id, 'name', TRIM(CONCAT(cu.first_name, ' ', cu.last_name))) as created_by,
    COALESCE(gt.additional_info, '{}'::jsonb) as additional_info,
    COALESCE(json_agg(json_build_object(
        'id', u.id,
        'name', TRIM(CONCAT(u.first_name, ' ', u.last_name)),
        'role', gtr.role,
        'initials', LEFT(u.first_name, 1) || LEFT(u.last_name, 1),
        'color', CASE
            WHEN u.id % 4 = 0 THEN 'blue'
            WHEN u.id % 4 = 1 THEN 'purple'
            WHEN u.id % 4 = 2 THEN 'green'
            WHEN u.id % 4 = 3 THEN 'orange'
            ELSE 'default'
        END,
        'requires_approval', COALESCE(gtr.requires_approval, false),
        'approval_status', gtr.approval_status,
        'approval_comment', gtr.approval_comment,
        'approval_at', gtr.approval_at
    )) FILTER (WHERE u.id IS NOT NULL)::jsonb, '[]'::jsonb) as responsibles,
    ${GLOBAL_TASK_COMPLETION_PCT_SELECT_SQL} as completion_percentage,
    (SELECT COALESCE(json_agg(json_build_object('id', fs.id, 'content', fs.content, 'user_id', fs.user_id, 'author_name', COALESCE(fs.author_display_name, TRIM(CONCAT(fsu.first_name, ' ', fsu.last_name))), 'author_display_name', fs.author_display_name, 'is_from_supplier_reply', COALESCE(fs.is_from_supplier_reply, false), 'is_published', COALESCE(fs.is_published, false), 'thread_messages', COALESCE(fs.thread_messages, '[]'::jsonb), 'created_at', fs.created_at, 'updated_at', fs.updated_at, 'sender_user_ids', COALESCE((SELECT to_jsonb(array_agg(DISTINCT pse.user_id)) FROM project_sent_emails pse WHERE pse.final_solution_id = fs.id), '[]'::jsonb)) ORDER BY fs.created_at), '[]'::json)
     FROM global_task_final_solutions fs
     LEFT JOIN users fsu ON fsu.id = fs.user_id
     WHERE fs.global_task_id = gt.id) as final_solutions
FROM
    global_tasks gt
LEFT JOIN global_task_responsibles gtr ON gt.id = gtr.global_task_id
LEFT JOIN users u ON gtr.user_id = u.id
LEFT JOIN users cu ON gt.created_by = cu.id
WHERE ${statusFilter}
  AND (
    gt.created_by = $1
    OR
    EXISTS (
      SELECT 1 FROM global_task_responsibles gtr2
      WHERE gtr2.global_task_id = gt.id AND gtr2.user_id = $1
    )
  )
        GROUP BY
          gt.id, cu.id, cu.first_name, cu.last_name
        ORDER BY
          gt.created_at DESC;
        `,
        [userId]
      )

      const completed = result.rows
      await attachGoalChecksToTasks(dbPool, completed)
      await attachReworksToTasks(dbPool, completed)
      res.status(200).json(completed)
    } catch (error) {
      console.error('Ошибка при получении завершённых проектов:', error)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Получить название проекта по id глобальной задачи облегченная версия для компонента задачи
function getGlobalTaskTitle(dbPool) {
  return async function (req, res) {
    const { globalTaskId } = req.params

    try {
      const result = await dbPool.query(
        `
        SELECT title, status FROM global_tasks WHERE id = $1
        `,
        [globalTaskId]
      )

      if (result.rows.length === 0) {
        return res.status(404).json({ error: 'Глобальная задача не найдена' })
      }

      res.json({ title: result.rows[0].title, status: result.rows[0].status })
    } catch (err) {
      console.error('Ошибка при получении названия глобальной задачи:', err)
      res.status(500).json({ error: 'Ошибка получения названия глобальной задачи' })
    }
  }
}

// Получение всех файлов, прикрепленных к глобальной задаче по id
function getAttachmentsByTaskId(dbPool) {
  return async function (req, res) {
    const { id } = req.params
    try {
      const result = await dbPool.query(
        `
        SELECT
          a.id,
          a.task_id,
          a.file_url,
          a.file_type,
          a.uploaded_by,
          a.comment_file,
          a.name_file,
          a.created_at,
          COALESCE(a.source, 'project') AS source,
          a.source_task_id,
          u.first_name AS uploader_first_name,
          u.last_name AS uploader_last_name
        FROM task_attachments_global_tasks a
        LEFT JOIN users u ON a.uploaded_by = u.id
        WHERE a.task_id = $1
        ORDER BY a.created_at DESC
        `,
        [id]
      )

      if (result.rows.length === 0) {
        return res.status(200).json({ attachments: [] })
      }

      res.status(200).json({ attachments: result.rows })
    } catch (err) {
      console.error(`Ошибка при получении файлов для задачи ${id}:`, err)
      res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Добавление комментария к глобальной задаче по ID
function addCommentToGlobalTask(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params
    const { user_id, comment } = req.body

    try {
      const result = await dbPool.query(
        `
        INSERT INTO action_global_task_comment (global_task_id, user_id, comment) 
        VALUES ($1, $2, $3) RETURNING *
        `,
        [taskId, user_id, comment]
      )

      res.status(201).json(result.rows[0]) // Возвращаем добавленный комментарий
    } catch (error) {
      console.error('Ошибка при добавлении комментария:', error)
      res.status(500).json({ error: 'Ошибка при добавлении комментария' })
    }
  }
}

// Добавление ответственных к глобальной задаче по ID
function addResponsiblesToGlobalTask(dbPool, io) {
  return async function (req, res) {
    const { taskId } = req.params
    const { responsibles, userId } = req.body

    if (!responsibles || !Array.isArray(responsibles) || responsibles.length === 0) {
      return res.status(400).json({ error: 'Нет ответственных для добавления.' })
    }

    try {
      await dbPool.query('BEGIN')

      const requiresApproval = (r) => r.requires_approval === true || r.requires_approval === 'true'
      const resolvedResponsibles = []
      const substitutions = []
      const warnings = []

      const projectTitleRes = await dbPool.query('SELECT title, created_by FROM global_tasks WHERE id = $1', [taskId])
      const projectInfo = projectTitleRes.rows[0]

      for (const resp of responsibles) {
        const resolved = await userAbsence.resolveForAssignment(dbPool, io, resp.id, {
          notifyUserId: userId || projectInfo?.created_by,
          roleLabel: resp.role || 'участник',
          globalTaskId: taskId,
          projectTitle: projectInfo?.title,
          skipAbsenceSubstitution:
            resp.skip_absence_substitution === true || resp.skipAbsenceSubstitution === true,
        })

        if (!resolved.ok) {
          warnings.push(resolved.error)
          continue
        }

        if (resolved.resolved.substituted && resolved.resolved.absence) {
          substitutions.push({
            originalId: resolved.resolved.originalId,
            effectiveId: resolved.effectiveId,
            message: userAbsence.buildSubstitutionMessage(
              resolved.resolved.absence,
              resp.role || 'участник'
            ),
          })
        }

        resolvedResponsibles.push({
          ...resp,
          id: resolved.effectiveId,
        })
      }

      if (warnings.length > 0 && resolvedResponsibles.length === 0) {
        await dbPool.query('ROLLBACK')
        return res.status(422).json({ error: warnings.join(' ') })
      }

      const userIds = resolvedResponsibles.map((resp) => resp.id)
      const usersResult = await dbPool.query(
        `SELECT id, first_name, last_name FROM users WHERE id = ANY($1)`,
        [userIds]
      )

      const userNamesMap = {}
      usersResult.rows.forEach((user) => {
        userNamesMap[user.id] = `${user.first_name} ${user.last_name}`
      })

      const responsibleNamesStr = resolvedResponsibles
        .map((resp) => userNamesMap[resp.id] || 'Имя не найдено')
        .join(', ')

      const insertValues = resolvedResponsibles.map((resp) => [
        taskId,
        resp.id,
        resp.role || 'Исполнитель',
        requiresApproval(resp) || false,
      ])

      const insertQuery = `
        INSERT INTO global_task_responsibles (global_task_id, user_id, role, requires_approval)
        VALUES ${insertValues
          .map((_, idx) => `($${idx * 4 + 1}, $${idx * 4 + 2}, $${idx * 4 + 3}, $${idx * 4 + 4})`)
          .join(', ')}
        RETURNING *;
      `

      const flatValues = insertValues.flat()

      const result = await dbPool.query(insertQuery, flatValues)

      await dbPool.query('COMMIT')

      // История изменений ответственных
      await insertTaskHistory(
        dbPool,
        taskId,
        'обновление',
        `Добавление ответственного(ых): ${responsibleNamesStr}`,
        userId,
        null
      )

      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
      const projectTitle = titleRes.rows[0]?.title || null
      if (io && participantIds && participantIds.length > 0) {
        emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'responsiblesAdded', { title: projectTitle })
        emitGlobalTaskChanged(dbPool, io, userIds.map(String), taskId, 'participant_added', { title: projectTitle })
      }
      notifyBpeProjectUpdated(Number(taskId))

      res.status(201).json({
        rows: result.rows,
        substitutions: substitutions.length > 0 ? substitutions : undefined,
        warnings: warnings.length > 0 ? warnings : undefined,
      })
    } catch (error) {
      await dbPool.query('ROLLBACK')
      console.error('Ошибка при добавлении ответственных:', error)
      res.status(500).json({ error: 'Ошибка при добавлении ответственных' })
    }
  }
}

// Согласование/отклонение участника проекта (обязателен комментарий)
function setProjectApproval(dbPool, io) {
  return async function (req, res) {
    const { taskId } = req.params
    const { status, comment, userId } = req.body

    if (!status || !['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'Укажите status: approved или rejected' })
    }
    if (!comment || typeof comment !== 'string' || !comment.trim()) {
      return res.status(400).json({ error: 'Укажите причину (комментарий) при согласовании или отклонении' })
    }
    if (!userId) {
      return res.status(400).json({ error: 'Не указан userId' })
    }

    try {
      const check = await dbPool.query(
        `SELECT 1 FROM global_task_responsibles
         WHERE global_task_id = $1 AND user_id = $2 AND requires_approval = true`,
        [taskId, userId]
      )
      if (check.rows.length === 0) {
        return res.status(403).json({ error: 'Вы не являетесь участником, для которого требуется согласование' })
      }

      await dbPool.query(
        `UPDATE global_task_responsibles
         SET approval_status = $1, approval_comment = $2, approval_at = CURRENT_TIMESTAMP
         WHERE global_task_id = $3 AND user_id = $4`,
        [status, comment.trim(), taskId, userId]
      )

      const label = status === 'approved' ? 'Согласовано' : 'Отклонено'
      await insertTaskHistory(
        dbPool,
        taskId,
        'согласование',
        `${label}: ${comment.trim().substring(0, 200)}${comment.trim().length > 200 ? '…' : ''}`,
        userId,
        { status, comment: comment.trim() }
      )

      // realtime: обновить мини-карточки у всех участников проекта
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
      const projectTitle = titleRes.rows[0]?.title || null
      emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'approval', { title: projectTitle })
      if (status === 'approved') {
        await checkAndEmitProgress100(dbPool, io, taskId)
      }
      notifyBpeProjectUpdated(Number(taskId))

      res.status(200).json({ success: true, status })
    } catch (err) {
      console.error('setProjectApproval:', err)
      res.status(500).json({ error: 'Ошибка при сохранении согласования' })
    }
  }
}

// Удаление участника из проекта (только автор). Нельзя удалить, если у участника есть задачи по проекту или ожидание согласования.
function removeResponsibleFromGlobalTask(dbPool, io) {
  return async function (req, res) {
    const { taskId, userId: targetUserId } = req.params
    const requesterId = req.body?.requesterId || req.query?.requesterId

    if (!requesterId || !targetUserId) {
      return res.status(400).json({ error: 'Укажите requesterId и userId удаляемого участника.' })
    }

    try {
      const gt = await dbPool.query(
        'SELECT created_by FROM global_tasks WHERE id = $1',
        [taskId]
      )
      if (gt.rows.length === 0) {
        return res.status(404).json({ error: 'Проект не найден' })
      }
      if (Number(gt.rows[0].created_by) !== Number(requesterId)) {
        return res.status(403).json({ error: 'Только автор проекта может удалять участников' })
      }

      const hasTasks = await dbPool.query(
        `SELECT 1 FROM tasks t
         JOIN task_assignments ta ON t.id = ta.task_id
         WHERE t.global_task_id = $1 AND ta.user_id = $2
         LIMIT 1`,
        [taskId, targetUserId]
      )
      if (hasTasks.rows.length > 0) {
        return res.status(400).json({
          error: 'Нельзя удалить участника: у него есть задачи в этом проекте.',
        })
      }

      const pendingApproval = await dbPool.query(
        `SELECT 1 FROM global_task_responsibles
         WHERE global_task_id = $1 AND user_id = $2 AND requires_approval = true
         AND (approval_status IS NULL OR approval_status NOT IN ('approved', 'rejected'))`,
        [taskId, targetUserId]
      )
      if (pendingApproval.rows.length > 0) {
        return res.status(400).json({
          error: 'Нельзя удалить участника: от него ожидается согласование по проекту.',
        })
      }

      // Собираем id всех, кому слать обновление (включая удаляемого), до удаления
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [taskId])
      const projectTitle = titleRes.rows[0]?.title || null

      const del = await dbPool.query(
        'DELETE FROM global_task_responsibles WHERE global_task_id = $1 AND user_id = $2 RETURNING *',
        [taskId, targetUserId]
      )
      if (del.rowCount === 0) {
        return res.status(404).json({ error: 'Участник не найден в проекте' })
      }

      if (io) {
        const remainingIds = participantIds.filter((uid) => String(uid) !== String(targetUserId))
        if (remainingIds.length > 0) {
          emitGlobalTaskChanged(dbPool, io, remainingIds, taskId, 'responsibleRemoved', { title: projectTitle })
        }
        emitGlobalTaskChanged(dbPool, io, [String(targetUserId)], taskId, 'participant_removed', { title: projectTitle })
      }
      notifyBpeProjectUpdated(Number(taskId))

      res.status(200).json({ message: 'Участник удалён из проекта' })
    } catch (err) {
      console.error('removeResponsibleFromGlobalTask:', err)
      res.status(500).json({ error: 'Ошибка при удалении участника' })
    }
  }
}

// Обновление целей задачи по ID
function updateGoals(dbPool, io) {
  return async function (req, res) {
    const { id } = req.params
    const { goals, userId } = req.body

    try {
      const oldRes = await dbPool.query(
        `SELECT COALESCE(goals, '[]'::jsonb) AS goals FROM global_tasks WHERE id = $1`,
        [id]
      )
      if (!oldRes.rows.length) {
        return res.status(404).json({ error: 'Проект не найден' })
      }
      const oldGoals = oldRes.rows[0].goals

      await dbPool.query(
        `UPDATE global_tasks SET goals = $1 WHERE id = $2`,
        [JSON.stringify(goals), id]
      )

      try {
        await rematchGoalChecksAfterGoalsUpdate(dbPool, id, oldGoals, goals)
      } catch (remapErr) {
        console.warn('goal checks rematch:', remapErr.message)
      }

      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, id)
      const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [id])
      const projectTitle = titleRes.rows[0]?.title || null
      if (io && participantIds && participantIds.length > 0) {
        emitGlobalTaskChanged(dbPool, io, participantIds, id, 'goals', { title: projectTitle })
      }
      res.json({ message: 'Цели обновлены' })
    } catch (err) {
      console.error('Ошибка при обновлении целей:', err)
      res.status(500).json({ error: 'Ошибка обновления целей' })
    }
  }
}

/** Общая галочка цели проекта (визуально, без влияния на процент) */
function toggleGoalCheck(dbPool, io) {
  return async function (req, res) {
    const { id } = req.params
    const userId = req.body?.userId != null ? Number(req.body.userId) : null
    const goalIndex = Number(req.body?.goalIndex)
    const checked = Boolean(req.body?.checked)

    if (!userId || !Number.isFinite(userId) || userId <= 0) {
      return res.status(400).json({ error: 'Укажите userId' })
    }
    if (!Number.isFinite(goalIndex) || goalIndex < 0) {
      return res.status(400).json({ error: 'Некорректный goalIndex' })
    }

    try {
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, id)
      if (!participantIds.includes(String(userId))) {
        return res.status(403).json({ error: 'Нет доступа к проекту' })
      }

      const goalsRes = await dbPool.query(
        `SELECT COALESCE(goals, '[]'::jsonb) AS goals, title FROM global_tasks WHERE id = $1`,
        [id]
      )
      if (!goalsRes.rows.length) {
        return res.status(404).json({ error: 'Проект не найден' })
      }
      const goals = Array.isArray(goalsRes.rows[0].goals) ? goalsRes.rows[0].goals : []
      const goalText = String(goals[goalIndex] || '').trim()
      if (!goalText) {
        return res.status(400).json({ error: 'Цель не найдена' })
      }

      if (checked) {
        await dbPool.query(
          `INSERT INTO global_task_goal_checks
             (global_task_id, goal_index, is_checked, updated_by, updated_at)
           VALUES ($1, $2, TRUE, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (global_task_id, goal_index)
           DO UPDATE SET
             is_checked = TRUE,
             updated_by = EXCLUDED.updated_by,
             updated_at = CURRENT_TIMESTAMP`,
          [id, goalIndex, userId]
        )
      } else {
        await dbPool.query(
          `INSERT INTO global_task_goal_checks
             (global_task_id, goal_index, is_checked, updated_by, updated_at)
           VALUES ($1, $2, FALSE, $3, CURRENT_TIMESTAMP)
           ON CONFLICT (global_task_id, goal_index)
           DO UPDATE SET
             is_checked = FALSE,
             updated_by = EXCLUDED.updated_by,
             updated_at = CURRENT_TIMESTAMP`,
          [id, goalIndex, userId]
        )
      }

      const checkRes = await dbPool.query(
        `SELECT c.goal_index, c.is_checked, c.updated_by, c.updated_at,
                u.last_name, u.first_name, u.middle_name
         FROM global_task_goal_checks c
         LEFT JOIN users u ON u.id = c.updated_by
         WHERE c.global_task_id = $1 AND c.goal_index = $2`,
        [id, goalIndex]
      )
      const check = checkRes.rows[0] ? mapGoalCheckRow(checkRes.rows[0]) : null

      if (io && participantIds.length) {
        emitGlobalTaskChanged(dbPool, io, participantIds, id, 'goal_checks', {
          title: goalsRes.rows[0].title || null,
          performedByUserId: userId,
        })
      }

      return res.json({ check })
    } catch (err) {
      if (tableMissing(err)) {
        return res.status(503).json({
          error: 'Выполните миграцию add_global_task_goal_checks.sql',
        })
      }
      console.error('toggleGoalCheck:', err)
      return res.status(500).json({ error: 'Ошибка обновления отметки цели' })
    }
  }
}

/** Создать доработку (автор, проект на 100%, комментарий + исполнитель обязательны) */
function createProjectRework(dbPool, io) {
  return async function (req, res) {
    const { taskId } = req.params
    const userId = req.body?.userId != null ? Number(req.body.userId) : null
    const assigneeUserId =
      req.body?.assigneeUserId != null ? Number(req.body.assigneeUserId) : null
    const comment = String(req.body?.comment || '').trim()

    if (!userId || !Number.isFinite(userId)) {
      return res.status(400).json({ error: 'Укажите userId' })
    }
    if (!comment) {
      return res.status(400).json({ error: 'Комментарий обязателен' })
    }
    if (comment.length > 4000) {
      return res.status(400).json({ error: 'Комментарий слишком длинный' })
    }
    if (!assigneeUserId || !Number.isFinite(assigneeUserId)) {
      return res.status(400).json({ error: 'Укажите участника для доработки' })
    }

    try {
      const gtRes = await dbPool.query(
        `SELECT id, title, created_by FROM global_tasks WHERE id = $1`,
        [taskId]
      )
      if (!gtRes.rows.length) {
        return res.status(404).json({ error: 'Проект не найден' })
      }
      const project = gtRes.rows[0]
      if (Number(project.created_by) !== userId) {
        return res.status(403).json({ error: 'Доработку может создать только автор проекта' })
      }

      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      if (!participantIds.includes(String(assigneeUserId))) {
        return res.status(400).json({
          error: 'Исполнитель должен быть участником проекта',
        })
      }

      const pct = await getProjectCompletionPct(dbPool, taskId)
      let openReworksCount = 0
      try {
        const openRes = await dbPool.query(
          `SELECT COUNT(*)::int AS cnt FROM global_task_reworks
           WHERE global_task_id = $1 AND is_completed = FALSE`,
          [taskId]
        )
        openReworksCount = Number(openRes.rows[0]?.cnt) || 0
      } catch (countErr) {
        if (!tableMissing(countErr)) throw countErr
      }
      if (pct < 100 && openReworksCount === 0) {
        return res.status(400).json({
          error:
            'Доработку можно создать при 100% или пока есть незакрытые доработки',
        })
      }

      const ins = await dbPool.query(
        `INSERT INTO global_task_reworks
           (global_task_id, comment, assignee_user_id, created_by)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [taskId, comment, assigneeUserId, userId]
      )

      const checkRes = await dbPool.query(
        `SELECT r.*,
                au.last_name AS a_last_name, au.first_name AS a_first_name, au.middle_name AS a_middle_name,
                cu.last_name AS c_last_name, cu.first_name AS c_first_name, cu.middle_name AS c_middle_name
         FROM global_task_reworks r
         LEFT JOIN users au ON au.id = r.assignee_user_id
         LEFT JOIN users cu ON cu.id = r.created_by
         WHERE r.id = $1`,
        [ins.rows[0].id]
      )
      const rework = mapReworkRow(checkRes.rows[0])

      if (io && participantIds.length) {
        emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'rework', {
          title: project.title || null,
          authorId: Number(project.created_by),
          performedByUserId: userId,
          assigneeUserId,
        })
      }

      const newPct = await getProjectCompletionPct(dbPool, taskId)
      return res.status(201).json({ rework, completion_percentage: newPct })
    } catch (err) {
      if (tableMissing(err)) {
        return res.status(503).json({
          error: 'Выполните миграцию add_global_task_reworks.sql',
        })
      }
      console.error('createProjectRework:', err)
      return res.status(500).json({ error: 'Ошибка создания доработки' })
    }
  }
}

/** Автор отмечает доработку выполненной (без снятия) */
function completeProjectRework(dbPool, io) {
  return async function (req, res) {
    const { taskId, reworkId } = req.params
    const userId = req.body?.userId != null ? Number(req.body.userId) : null
    if (!userId || !Number.isFinite(userId)) {
      return res.status(400).json({ error: 'Укажите userId' })
    }

    try {
      const gtRes = await dbPool.query(
        `SELECT id, title, created_by FROM global_tasks WHERE id = $1`,
        [taskId]
      )
      if (!gtRes.rows.length) {
        return res.status(404).json({ error: 'Проект не найден' })
      }
      if (Number(gtRes.rows[0].created_by) !== userId) {
        return res.status(403).json({
          error: 'Отметить доработку может только автор проекта',
        })
      }

      const upd = await dbPool.query(
        `UPDATE global_task_reworks
         SET is_completed = TRUE,
             completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP),
             completed_by = COALESCE(completed_by, $3),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND global_task_id = $2 AND is_completed = FALSE
         RETURNING id`,
        [reworkId, taskId, userId]
      )
      if (!upd.rows.length) {
        const exists = await dbPool.query(
          `SELECT id, is_completed FROM global_task_reworks
           WHERE id = $1 AND global_task_id = $2`,
          [reworkId, taskId]
        )
        if (!exists.rows.length) {
          return res.status(404).json({ error: 'Доработка не найдена' })
        }
        // уже выполнена — идемпотентно вернём
      }

      const checkRes = await dbPool.query(
        `SELECT r.*,
                au.last_name AS a_last_name, au.first_name AS a_first_name, au.middle_name AS a_middle_name,
                cu.last_name AS c_last_name, cu.first_name AS c_first_name, cu.middle_name AS c_middle_name
         FROM global_task_reworks r
         LEFT JOIN users au ON au.id = r.assignee_user_id
         LEFT JOIN users cu ON cu.id = r.created_by
         WHERE r.id = $1`,
        [reworkId]
      )
      const rework = mapReworkRow(checkRes.rows[0])
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, taskId)
      if (io && participantIds.length) {
        emitGlobalTaskChanged(dbPool, io, participantIds, taskId, 'rework_completed', {
          title: gtRes.rows[0].title || null,
          authorId: Number(gtRes.rows[0].created_by),
          performedByUserId: userId,
        })
      }
      await checkAndEmitProgress100(dbPool, io, taskId)
      const newPct = await getProjectCompletionPct(dbPool, taskId)
      return res.json({ rework, completion_percentage: newPct })
    } catch (err) {
      if (tableMissing(err)) {
        return res.status(503).json({
          error: 'Выполните миграцию add_global_task_reworks.sql',
        })
      }
      console.error('completeProjectRework:', err)
      return res.status(500).json({ error: 'Ошибка обновления доработки' })
    }
  }
}

// Обновление дополнительной информации по ID
function updateAdditionalInfo(dbPool, io) {
  return async function (req, res) {
    const { id } = req.params
    const { additional_info } = req.body

    try {
      await dbPool.query(
        `UPDATE global_tasks SET additional_info = $1 WHERE id = $2`,
        [additional_info, id]
      )
      const participantIds = await getGlobalTaskParticipantUserIds(dbPool, id)
      const titleRes = await dbPool.query('SELECT title FROM global_tasks WHERE id = $1', [id])
      const projectTitle = titleRes.rows[0]?.title || null
      if (io && participantIds && participantIds.length > 0) {
        emitGlobalTaskChanged(dbPool, io, participantIds, id, 'additionalInfo', { title: projectTitle })
      }
      res.json({ message: 'Дополнительная информация обновлена' })
    } catch (err) {
      console.error('Ошибка при обновлении доп. инфо:', err)
      res.status(500).json({ error: 'Ошибка обновления доп. инфо' })
    }
  }
}

// Чат глобальных задач ***

function formatProjectChatMessage(row) {
  if (!row) return null
  const isDeleted = row.is_deleted === true
  const repliedDeleted = row.replied_is_deleted === true
  return {
    ...row,
    text: isDeleted ? DELETED_MESSAGE_PLACEHOLDER : row.text,
    edited_at: row.edited_at || null,
    is_deleted: isDeleted,
    deleted_at: row.deleted_at || null,
    replied_text: row.replied_id
      ? repliedDeleted
        ? DELETED_MESSAGE_PLACEHOLDER
        : row.replied_text
      : row.replied_text,
    replied_is_deleted: row.replied_id ? repliedDeleted : undefined,
    files: Array.isArray(row.files) ? row.files : [],
  }
}

function mapProjectChatFile(row) {
  return {
    id: row.id,
    message_id: row.message_id,
    global_task_id: row.global_task_id,
    original_name: row.original_name,
    name: row.original_name,
    server_filename: row.server_filename,
    file_path: row.file_path,
    file_size: row.file_size,
    size: row.file_size,
    file_type: row.file_type,
    type: row.file_type,
    is_image: row.is_image === true,
    sender_id: row.sender_id,
    sender_name: row.sender_name,
  }
}

async function attachProjectChatFiles(dbPool, messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages
  try {
    const ids = messages.map((m) => m.id).filter((id) => id != null)
    if (!ids.length) return messages.map((m) => ({ ...m, files: m.files || [] }))
    const result = await dbPool.query(
      `SELECT * FROM global_task_chat_files
       WHERE message_id = ANY($1::int[])
       ORDER BY id ASC`,
      [ids]
    )
    const byMessage = {}
    result.rows.forEach((row) => {
      const key = Number(row.message_id)
      if (!byMessage[key]) byMessage[key] = []
      byMessage[key].push(mapProjectChatFile(row))
    })
    return messages.map((m) => ({
      ...m,
      files: byMessage[Number(m.id)] || [],
    }))
  } catch (err) {
    if (err.code === '42P01') {
      return messages.map((m) => ({ ...m, files: [] }))
    }
    throw err
  }
}

// Получить сообщения для глобальной задачи
function getChatMessages(dbPool) {
  return async function (req, res) {
    const { globalTaskId } = req.params

    try {
      const result = await dbPool.query(
        `
        SELECT 
          m.id,
          m.global_task_id,
          m.user_id,
          m.text,
          m.timestamp,
          m.replied_to_message_id,
          m.edited_at,
          COALESCE(m.is_deleted, FALSE) AS is_deleted,
          m.deleted_at,
          u.first_name,
          u.last_name,
          u.avatar_url,
          replied_msg.id as replied_id,
          replied_msg.text as replied_text,
          replied_msg.timestamp as replied_timestamp,
          COALESCE(replied_msg.is_deleted, FALSE) AS replied_is_deleted,
          replied_user.first_name as replied_first_name,
          replied_user.last_name as replied_last_name,
          replied_user.avatar_url as replied_avatar_url
        FROM global_task_chat_messages m
        JOIN users u ON m.user_id = u.id
        LEFT JOIN global_task_chat_messages replied_msg 
          ON m.replied_to_message_id = replied_msg.id
        LEFT JOIN users replied_user 
          ON replied_msg.user_id = replied_user.id
        WHERE m.global_task_id =  $1
        ORDER BY m.timestamp ASC
      `,
        [globalTaskId]
      )

      const formatted = result.rows.map(formatProjectChatMessage)
      res.json(await attachProjectChatFiles(dbPool, formatted))
    } catch (err) {
      console.error('Ошибка при получении сообщений:', err)
      res.status(500).json({ error: 'Ошибка получения сообщений' })
    }
  }
}

// Отправить сообщение
function sendChatMessage(dbPool, io) {
  return async function (req, res) {
    const { globalTaskId, userId, text, title, repliedToMessageId } = req.body

    try {
      const result = await dbPool.query(
        `
        INSERT INTO global_task_chat_messages 
          (global_task_id, user_id, text, replied_to_message_id) 
        VALUES ($1, $2, $3, $4) 
        RETURNING *
        `,
        [globalTaskId, userId, text, repliedToMessageId || null]
      )

      // Получаем ID всех ответственных пользователей по глобальной задаче
      const respResult = await dbPool.query(
        `
        SELECT user_id
        FROM global_task_responsibles
        WHERE global_task_id = $1
        `,
        [globalTaskId]
      )

      // Получаем ID создателя задачи
      const creatorResult = await dbPool.query(
        `
        SELECT created_by
        FROM global_tasks
        WHERE id = $1
        `,
        [globalTaskId]
      )

      const userIds = respResult.rows.map((row) => row.user_id)
      // Добавляем текущего пользователя в массив userIds
      //  userIds.push(userId)
      const creatorId = creatorResult.rows[0]?.created_by

      // Добавляем создателя в список, если его там еще нет
      if (creatorId && !userIds.includes(creatorId)) {
        userIds.push(creatorId)
      }

      const message = {
        ...result.rows[0],
        edited_at: null,
        is_deleted: false,
        deleted_at: null,
      }

      res.json(message)

      io.emit('newMessageGlobalTaskChat', globalTaskId, userIds, title, userId) // еще айди пользователей к этой задаче
    } catch (err) {
      console.error('Ошибка при отправке сообщения:', err)
      res.status(500).json({ error: 'Ошибка отправки сообщения' })
    }
  }
}

// Редактирование своего сообщения в чате проекта
function updateChatMessage(dbPool, io) {
  return async function (req, res) {
    const { globalTaskId, messageId } = req.params
    const { text, userId: bodyUserId } = req.body || {}
    const userId = bodyUserId || req.user?.userId

    if (!globalTaskId || !messageId) {
      return res.status(400).json({ error: 'Необходимо указать globalTaskId и messageId' })
    }
    if (!userId) {
      return res.status(400).json({ error: 'Необходимо указать userId' })
    }
    const nextText = typeof text === 'string' ? text.trim() : ''
    if (!nextText) {
      return res.status(400).json({ error: 'Текст сообщения обязателен' })
    }

    try {
      const existing = await dbPool.query(
        `SELECT id, user_id, global_task_id, COALESCE(is_deleted, FALSE) AS is_deleted
         FROM global_task_chat_messages WHERE id = $1 AND global_task_id = $2`,
        [messageId, globalTaskId]
      )
      if (!existing.rows.length) {
        return res.status(404).json({ error: 'Сообщение не найдено' })
      }
      const row = existing.rows[0]
      if (Number(row.user_id) !== Number(userId)) {
        return res.status(403).json({ error: 'Можно редактировать только свои сообщения' })
      }
      if (row.is_deleted) {
        return res.status(400).json({ error: 'Удалённое сообщение нельзя редактировать' })
      }

      const updated = await dbPool.query(
        `UPDATE global_task_chat_messages
         SET text = $1, edited_at = NOW()
         WHERE id = $2 AND global_task_id = $3
         RETURNING id, global_task_id, user_id, text, timestamp,
                   replied_to_message_id, edited_at,
                   COALESCE(is_deleted, FALSE) AS is_deleted, deleted_at`,
        [nextText, messageId, globalTaskId]
      )

      const message = updated.rows[0]
      const nameRes = await dbPool.query(
        `SELECT first_name, last_name, avatar_url FROM users WHERE id = $1`,
        [message.user_id]
      )
      const userRow = nameRes.rows[0] || {}

      const responseMessage = {
        ...message,
        first_name: userRow.first_name || null,
        last_name: userRow.last_name || null,
        avatar_url: userRow.avatar_url || null,
        is_deleted: false,
      }

      io.emit('projectChatMessageUpdated', responseMessage)
      return res.status(200).json(responseMessage)
    } catch (error) {
      console.error('Ошибка при редактировании сообщения проекта:', error)
      return res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

// Мягкое удаление своего сообщения в чате проекта
function deleteChatMessage(dbPool, io) {
  return async function (req, res) {
    const { globalTaskId, messageId } = req.params
    const { userId: bodyUserId } = req.body || {}
    const userId = bodyUserId || req.query?.userId || req.user?.userId

    if (!globalTaskId || !messageId) {
      return res.status(400).json({ error: 'Необходимо указать globalTaskId и messageId' })
    }
    if (!userId) {
      return res.status(400).json({ error: 'Необходимо указать userId' })
    }

    try {
      const existing = await dbPool.query(
        `SELECT id, user_id, global_task_id, COALESCE(is_deleted, FALSE) AS is_deleted
         FROM global_task_chat_messages WHERE id = $1 AND global_task_id = $2`,
        [messageId, globalTaskId]
      )
      if (!existing.rows.length) {
        return res.status(404).json({ error: 'Сообщение не найдено' })
      }
      const row = existing.rows[0]
      if (Number(row.user_id) !== Number(userId)) {
        return res.status(403).json({ error: 'Можно удалять только свои сообщения' })
      }
      if (row.is_deleted) {
        return res.status(200).json({
          id: Number(messageId),
          global_task_id: Number(globalTaskId),
          user_id: Number(row.user_id),
          text: DELETED_MESSAGE_PLACEHOLDER,
          is_deleted: true,
        })
      }

      const updated = await dbPool.query(
        `UPDATE global_task_chat_messages
         SET is_deleted = TRUE, deleted_at = NOW()
         WHERE id = $1 AND global_task_id = $2
         RETURNING id, global_task_id, user_id, text, timestamp,
                   replied_to_message_id, edited_at,
                   COALESCE(is_deleted, FALSE) AS is_deleted, deleted_at`,
        [messageId, globalTaskId]
      )

      const message = updated.rows[0]
      const nameRes = await dbPool.query(
        `SELECT first_name, last_name, avatar_url FROM users WHERE id = $1`,
        [message.user_id]
      )
      const userRow = nameRes.rows[0] || {}

      const responseMessage = {
        ...message,
        first_name: userRow.first_name || null,
        last_name: userRow.last_name || null,
        avatar_url: userRow.avatar_url || null,
        text: DELETED_MESSAGE_PLACEHOLDER,
        is_deleted: true,
      }

      io.emit('projectChatMessageUpdated', responseMessage)
      return res.status(200).json(responseMessage)
    } catch (error) {
      console.error('Ошибка при удалении сообщения проекта:', error)
      return res.status(500).json({ error: 'Внутренняя ошибка сервера' })
    }
  }
}

function updateGlobalTaskHistory(dbPool) {
  return async function (req, res) {
    const { globalTaskId } = req.params
    const {
      eventType,
      description,
      createdBy,
      data, // опционально
    } = req.body

    try {
      await insertTaskHistory(dbPool, globalTaskId, eventType, description, createdBy, data)
      res.json({ message: 'Запись истории успешно добавлена' })
    } catch (err) {
      console.error('Ошибка при добавлении записи в историю:', err)
      res.status(500).json({ error: 'Ошибка при добавлении записи в историю' })
    }
  }
}

// Получить историю изменений для глобальной задачи
function getGlobalTaskHistory(dbPool) {
  return async function (req, res) {
    const { globalTaskId } = req.params

    try {
      const result = await dbPool.query(
        `
        SELECT 
          h.*,
          u.first_name,
          u.last_name
        FROM global_task_history h
        LEFT JOIN users u ON h.created_by = u.id
        WHERE h.global_task_id = $1
        ORDER BY h.created_at DESC
        `,
        [globalTaskId]
      )
      res.json(result.rows)
    } catch (err) {
      console.error('Ошибка при получении истории задач:', err)
      res.status(500).json({ error: 'Ошибка получения истории задач' })
    }
  }
}

/**
 * Вставляет запись в таблицу истории создания задачи.
 * @param {Object} dbPool - Объект подключения к базе данных.
 * @param {String|Number} globalTaskId - ID задачи.
 * @param {String} eventType - Тип события (например, 'создание').
 * @param {String} description - Описание события.
 * @param {String} createdBy - Кто создал запись.
 * @param {Object|null} data - Дополнительные данные, которые нужно сериализовать.
 * @returns {Promise<void>}
 */
async function insertTaskHistory(
  dbPool,
  globalTaskId,
  eventType,
  description,
  createdBy,
  data = null
) {
  await dbPool.query(
    `
    INSERT INTO global_task_history (
      global_task_id,
      event_type,
      description,
      created_by,
      data
    ) VALUES ($1, $2, $3, $4, $5)
    `,
    [globalTaskId, eventType, description, createdBy, JSON.stringify(data)]
  )
}

/**
 * Вставляет запись в историю задачи (канбан/подзадача) для аналитики и отчётов.
 * @param {Object} dbPool
 * @param {Number} taskId - id задачи (tasks.id)
 * @param {Number|null} changedBy - id пользователя
 * @param {String} changeDescription - описание события (например: 'Создание задачи', 'Выполнено исполнителем', 'Одобрено автором', 'Отправка на доработку', 'Дедлайн истёк')
 */
async function insertTaskHistoryForTask(dbPool, taskId, changedBy, changeDescription) {
  await dbPool.query(
    `INSERT INTO task_history (task_id, changed_by, change_description) VALUES ($1, $2, $3)`,
    [taskId, changedBy, changeDescription]
  )
}

/**
 * Закрывает незавершённые подзадачи проекта как cancelled + is_completed
 * и уведомляет исполнителей (требуется подтверждение «Ок» в баннере).
 * @param {'Провал'|'Удален'} reason
 */
async function cancelOpenSubtasksForProject(dbPool, io, { globalTaskId, projectTitle, reason, actorUserId }) {
  const reasonLabel =
    reason === 'Удален' ? 'проект удалён' : 'проект помечен как неудача'

  const openTasksResult = await dbPool.query(
    `
    SELECT t.id, t.title
    FROM tasks t
    WHERE t.global_task_id = $1
      AND COALESCE(t.is_completed, false) = false
      AND COALESCE(t.status, '') <> 'cancelled'
    `,
    [globalTaskId]
  )

  const openTasks = openTasksResult.rows
  if (!openTasks.length) {
    return { cancelledCount: 0, assigneeIds: [] }
  }

  const taskIds = openTasks.map((row) => row.id)
  const titleById = Object.fromEntries(openTasks.map((row) => [String(row.id), row.title]))

  await dbPool.query(
    `
    UPDATE tasks
    SET status = 'cancelled',
        is_completed = true,
        completed_at = CASE WHEN completed_at IS NULL THEN CURRENT_TIMESTAMP ELSE completed_at END
    WHERE id = ANY($1::int[])
    `,
    [taskIds]
  )

  const historyText = `Задача отменена: ${reasonLabel}`
  for (const taskId of taskIds) {
    await insertTaskHistoryForTask(dbPool, taskId, actorUserId || null, historyText)
    notifyBpeTaskUpdated(Number(taskId))
  }

  const assigneesResult = await dbPool.query(
    `
    SELECT DISTINCT ta.user_id, ta.task_id
    FROM task_assignments ta
    WHERE ta.task_id = ANY($1::int[])
      AND ta.user_id IS NOT NULL
    `,
    [taskIds]
  )

  const assigneeIds = []
  const seenAssignees = new Set()

  for (const row of assigneesResult.rows) {
    const userId = row.user_id
    const taskId = row.task_id
    const taskTitle = titleById[String(taskId)] || 'Без названия'
    const projectName = projectTitle || 'Без названия'
    const message = `Задача «${taskTitle}» отменена: ${reasonLabel}${
      projectTitle ? ` («${projectName}»)` : ''
    }. Она больше не отображается среди активных задач.`

    await dbPool.query(
      `INSERT INTO notifications (user_id, task_id, message, event_type, is_sent)
       VALUES ($1, $2, $3, 'task_cancelled_by_project', false)`,
      [userId, taskId, message]
    )

    notifyStaffDevicesSafe(dbPool, {
      userIds: [userId],
      title: 'Задача отменена',
      body: message,
      data: {
        type: 'task',
        taskId: Number(taskId),
        event_type: 'task_cancelled_by_project',
      },
    })

    if (io) {
      io.emit('notification', {
        type: 'task_cancelled_by_project',
        userId,
        taskId,
        title: taskTitle,
        projectTitle: projectName,
        reason,
        message,
      })
    }

    if (!seenAssignees.has(String(userId))) {
      seenAssignees.add(String(userId))
      assigneeIds.push(userId)
    }
  }

  if (io && taskIds.length > 0) {
    const byUser = await fetchTaskIdsByGlobalId(dbPool, globalTaskId)
    const cancelledOnly = byUser
      .map((entry) => ({
        user_id: entry.user_id,
        task_ids: (entry.task_ids || []).filter((id) => taskIds.includes(id)),
      }))
      .filter((entry) => entry.task_ids.length > 0)

    if (cancelledOnly.length > 0) {
      io.emit('updateStatusSubTasks', cancelledOnly, 'cancelled')
    }
  }

  return { cancelledCount: taskIds.length, assigneeIds }
}

// Получение всех задач, связанных с конкретной глобальной задачей по global_task_id. Функция внутри сервера без вызова из клиента
// Функция для получения задач по глобальному ID, без req/res
async function fetchTaskIdsByGlobalId(dbPool, globalTaskId) {
  try {
    const result = await dbPool.query(
      `
      SELECT 
        ta.user_id,
        json_agg(t.id) AS task_ids
      FROM tasks t
      LEFT JOIN task_assignments ta ON t.id = ta.task_id
      WHERE t.global_task_id = $1
      GROUP BY ta.user_id
      `,
      [globalTaskId]
    )

    // Возвращаем массив объектов с user_id и массивом task_ids
    return result.rows.map((row) => ({
      user_id: row.user_id,
      task_ids: row.task_ids || [], // На случай, если задач нет
    }))
  } catch (error) {
    console.error('Ошибка при получении задач и исполнителей по глобальной задаче:', error)
    throw error
  }
}

async function updateGlobalTaskDeadline(dbPool, globalTaskId) {
  let timeDifference

  // 1. Получаем разницу во времени между последней паузой и последним продолжением
  const timeDiffQuery = `
    WITH last_pause AS (
        SELECT created_at
        FROM global_task_history
        WHERE global_task_id = $1 AND event_type = 'Пауза'
        ORDER BY created_at DESC
        LIMIT 1
    ),
    last_resume AS (
        SELECT created_at
        FROM global_task_history
        WHERE global_task_id = $1 AND event_type = 'Продолжить'
        ORDER BY created_at DESC
        LIMIT 1
    )
    SELECT EXTRACT(EPOCH FROM (lr.created_at - lp.created_at)) AS seconds_between
    FROM last_pause lp
    JOIN last_resume lr ON lp.created_at IS NOT NULL AND lr.created_at IS NOT NULL;
  `

  try {
    const timeDiffResult = await dbPool.query(timeDiffQuery, [globalTaskId])
    timeDifference = timeDiffResult.rows[0]?.seconds_between || 0 // Если нет разницы, устанавливаем 0
  } catch (err) {
    console.error('Ошибка при получении разницы во времени:', err)
    throw new Error('Ошибка получения разницы во времени')
  }

  // 2. Обновляем deadline в таблице global_tasks
  const updateGlobalTaskQuery = `
    UPDATE global_tasks
    SET deadline = 
        CASE
            WHEN deadline IS NOT NULL THEN
                deadline + INTERVAL '1 second' * $1
            ELSE
                deadline
        END
    WHERE id = $2;
  `

  try {
    await dbPool.query(updateGlobalTaskQuery, [timeDifference, globalTaskId])
    console.log(`Deadline обновлен для глобальной задачи с ID: ${globalTaskId}`)
  } catch (err) {
    console.error('Ошибка при обновлении deadline глобальной задачи:', err)
    throw new Error('Ошибка обновления deadline глобальной задачи')
  }

  // 3. Обновляем deadline в таблице tasks
  const updateSubTasksQuery = `
    UPDATE tasks
    SET deadline = 
        CASE
            WHEN deadline IS NOT NULL THEN
                deadline + INTERVAL '1 second' * $1
            ELSE
                deadline
        END
    WHERE global_task_id = $2;
  `

  try {
    await dbPool.query(updateSubTasksQuery, [timeDifference, globalTaskId])
    console.log(`Deadline обновлен для подзадач глобальной задачи с ID: ${globalTaskId}`)
  } catch (err) {
    console.error('Ошибка при обновлении deadline подзадач:', err)
    throw new Error('Ошибка обновления deadline подзадач')
  }
}

// Редактирование описания задачи
function updateTaskDescription(dbPool, io) {
  return async function (req, res) {
    const taskId = req.params.id
    const { newDescription, assignedUserIds } = req.body

    try {
      // Логика обновления описания задачи
      const currentTaskResult = await dbPool.query(
        'SELECT title, description FROM tasks WHERE id = $1',
        [taskId]
      )

      const currentDescription = currentTaskResult.rows[0]?.description
      const taskTitle = currentTaskResult.rows[0]?.title

      if (currentDescription) {
        await dbPool.query(
          'INSERT INTO task_description_history (task_id, previous_description) VALUES ($1, $2)',
          [taskId, currentDescription]
        )
      }

      await dbPool.query('UPDATE tasks SET description = $1 WHERE id = $2', [
        newDescription,
        taskId,
      ])

      io.emit('updateDescriptionTasks', taskId, assignedUserIds, taskTitle)
      res.status(200).json({ message: 'Описание задачи обновлено успешно.' })
    } catch (error) {
      console.error('Ошибка при обновлении описания задачи:', error)
      res.status(500).json({ error: 'Ошибка при обновлении описания задачи.' })
    }
  }
}

// Получение истории изменений описания задачи
function getTaskDescriptionHistory(dbPool) {
  return async function (req, res) {
    const taskId = req.params.id

    try {
      const result = await dbPool.query(
        'SELECT previous_description, updated_at FROM task_description_history WHERE task_id = $1 ORDER BY updated_at DESC',
        [taskId]
      )

      res.status(200).json(result.rows)
    } catch (error) {
      console.error('Ошибка при получении истории изменений описания задачи:', error)
      res.status(500).json({
        error: 'Ошибка при получении истории изменений описания задачи.',
      })
    }
  }
}

//*************************** Продление дедлайна на задачи **************************************************************************/

// Функция для создания запроса на продление срока
function createExtensionRequest(dbPool, io) {
  return async function (req, res) {
    const { task_id, requester_id, created_by, reason, new_proposed_deadline } = req.body

    try {
      // Проверяем существование задачи
      const taskResult = await dbPool.query(
        `SELECT 
          t.title, 
          t.deadline, 
          t.status, 
          t.priority,
          u.first_name,
          u.middle_name,
          u.last_name
        FROM tasks t
        LEFT JOIN task_assignments ta ON t.id = ta.task_id
        LEFT JOIN users u ON ta.user_id = u.id
        WHERE t.id = $1`,
        [task_id]
      )

      if (taskResult.rows.length === 0) {
        return res.status(404).send('Задача не найдена')
      }

      const taskData = taskResult.rows[0]
      const executorFullName = `${taskData.last_name} ${taskData.first_name} ${taskData.middle_name}`

      // Создаем запрос на продление
      const insertResult = await dbPool.query(
        `INSERT INTO task_deadline_extension_requests 
         (task_id, requester_id, reason, new_proposed_deadline) 
         VALUES ($1, $2, $3, $4) 
         RETURNING *`,
        [task_id, requester_id, reason, new_proposed_deadline]
      )

      // Здесь должна быть логика отправки уведомления автору задачи
      io.emit('extendDeadline', {
        task_id,
        requester_id,
        created_by,
        reason,
        new_proposed_deadline,
        task_title: taskData.title,
        task_deadline: taskData.deadline,
        task_status: taskData.status,
        task_priority: taskData.priority,
        executor_full_name: executorFullName.trim(), // Убираем возможные лишние пробелы
      })

      res.status(201).json(insertResult.rows[0])
    } catch (error) {
      console.error('Ошибка при создании запроса на продление:', error)
      res.status(500).send('Ошибка сервера')
    }
  }
}

// Функция для получения запросов на продление по создателю задачи
function getPendingExtensionRequestsForCreator(dbPool) {
  return async function (req, res) {
    const { userId } = req.params

    try {
      const result = await dbPool.query(
        `SELECT r.*, t.title as task_title, t.deadline,
                u.first_name as requester_first_name,
                u.last_name as requester_last_name
         FROM task_deadline_extension_requests r
         JOIN tasks t ON r.task_id = t.id
         JOIN users u ON r.requester_id = u.id
         WHERE t.created_by = $1 AND r.status = 'pending'
         ORDER BY r.request_date DESC`,
        [userId]
      )

      res.json(result.rows)
    } catch (error) {
      console.error('Ошибка при получении запросов на продление:', error)
      res.status(500).send('Ошибка сервера')
    }
  }
}

// Функция для обработки запроса (отклонение)
const rejectExtensionRequest = (dbPool, io) => async (req, res) => {
  try {
    const { requestId } = req.params
    const { responder_id, response_comment } = req.body

    // 1. Проверяем существование запроса
    const requestQuery = await dbPool.query(
      `SELECT r.*, t.title AS task_title, u.id AS requester_id
       FROM task_deadline_extension_requests r
       JOIN tasks t ON r.task_id = t.id
       JOIN users u ON r.requester_id = u.id
       WHERE r.id = $1 AND r.status = 'pending'`,
      [requestId]
    )

    if (!requestQuery.rows.length) {
      return res.status(404).json({ error: 'Запрос не найден или уже обработан' })
    }

    const request = requestQuery.rows[0]

    // 2. Обновляем статус запроса (без сохранения комментария в этой таблице)
    await dbPool.query(
      `UPDATE task_deadline_extension_requests 
       SET status = 'rejected', 
           response_date = CURRENT_TIMESTAMP,
           responder_id = $1
       WHERE id = $2`,
      [responder_id, requestId]
    )

    // 3. Создаем уведомление с учетом пустого комментария
    const notificationMessage = response_comment
      ? `Ваш запрос на продление срока для задачи "${request.task_title}" отклонен. Причина: ${response_comment}`
      : `Ваш запрос на продление срока для задачи "${request.task_title}" отклонен. Необходимо выполнить задачу в запланированный срок!`

    const notification = await dbPool.query(
      `INSERT INTO notifications 
       (user_id, task_id, message, event_type)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [request.requester_id, request.task_id, notificationMessage, 'extension_request_rejected']
    )

    notifyStaffDevicesSafe(dbPool, {
      userIds: [request.requester_id],
      title: 'Продление отклонено',
      body: notificationMessage,
      data: {
        type: 'task',
        taskId: Number(request.task_id),
        event_type: 'extension_request_rejected',
      },
    })

    // 4. Отправка WebSocket уведомления
    io.emit('notification', {
      id: notification.rows[0].id,
      message: notificationMessage,
      type: 'extension_request_rejected',
      taskId: request.task_id,
      userId: request.requester_id,
    })

    res.json({ success: true, message: 'Запрос отклонен' })
  } catch (error) {
    console.error('Ошибка при отклонении запроса:', error)
    res.status(500).json({ error: 'Внутренняя ошибка сервера' })
  }
}

// Функция для обработки запроса (утверждено)
const approveExtensionRequest = (dbPool, io) => async (req, res) => {
  try {
    const { requestId } = req.params
    const { responder_id, response_comment, new_deadline } = req.body

    // Преобразуем дату к локальному времени (без учета часового пояса)
    const localDeadline = new Date(new_deadline)
    const formattedDeadline = new Date(
      localDeadline.getFullYear(),
      localDeadline.getMonth(),
      localDeadline.getDate(),
      localDeadline.getHours(),
      localDeadline.getMinutes(),
      localDeadline.getSeconds()
    ).toISOString()

    // 1. Проверяем существование запроса
    const requestQuery = await dbPool.query(
      `SELECT r.*, t.title AS task_title, t.deadline AS current_deadline, 
              t.global_task_id,
              u.id AS requester_id 
       FROM task_deadline_extension_requests r
       JOIN tasks t ON r.task_id = t.id
       JOIN users u ON r.requester_id = u.id
       WHERE r.id = $1 AND r.status = 'pending'`,
      [requestId]
    )

    if (!requestQuery.rows.length) {
      return res.status(404).json({ error: 'Запрос не найден или уже обработан' })
    }

    const request = requestQuery.rows[0]

    // Дедлайн задачи из проекта не может быть позже дедлайна проекта
    const globalTaskId = request.global_task_id
    if (globalTaskId != null) {
      const projRow = await dbPool.query(
        'SELECT deadline FROM global_tasks WHERE id = $1',
        [globalTaskId]
      )
      if (projRow.rows.length && projRow.rows[0].deadline != null) {
        const projectDeadline = new Date(projRow.rows[0].deadline)
        const taskDeadline = new Date(formattedDeadline)
        if (taskDeadline.getTime() > projectDeadline.getTime()) {
          const minFormatted = projectDeadline.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
          return res.status(400).json({
            error: `Срок задачи не может быть позже срока проекта. Максимум: ${minFormatted}`,
          })
        }
      }
    }

    // 3. Обновляем срок задачи  status = 'doing'
    await dbPool.query(
      `UPDATE tasks 
       SET deadline = $1   
       WHERE id = $2`,
      [formattedDeadline, request.task_id]
    )

    // 4. Обновляем статус запроса
    await dbPool.query(
      `UPDATE task_deadline_extension_requests 
       SET status = 'approved', 
           response_date = CURRENT_TIMESTAMP,
           responder_id = $1,
           response_comment = $2
       WHERE id = $3`,
      [responder_id, response_comment, requestId]
    )

    // 5. Создаем уведомление
    const notificationMessage = response_comment
      ? `Ваш запрос на продление срока для задачи "${
          request.task_title
        }" одобрен. Новый срок: ${new Date(
          new_deadline
        ).toLocaleString()}. Комментарий: ${response_comment}`
      : `Ваш запрос на продление срока для задачи "${
          request.task_title
        }" одобрен. Новый срок: ${new Date(new_deadline).toLocaleString()}`

    const notification = await dbPool.query(
      `INSERT INTO notifications 
       (user_id, task_id, message, event_type)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [request.requester_id, request.task_id, notificationMessage, 'extension_request_approved']
    )

    notifyStaffDevicesSafe(dbPool, {
      userIds: [request.requester_id],
      title: 'Срок продлён',
      body: notificationMessage,
      data: {
        type: 'task',
        taskId: Number(request.task_id),
        event_type: 'extension_request_approved',
      },
    })

    // 7. Отправка WebSocket уведомления
    io.emit('notification', {
      id: notification.rows[0].id,
      message: notificationMessage,
      type: 'extension_request_approved',
      taskId: request.task_id,
      userId: request.requester_id,
      newDeadline: new_deadline,
    })

    res.json({
      success: true,
      message: 'Запрос одобрен',
      newDeadline: new_deadline,
    })
  } catch (error) {
    console.error('Ошибка при одобрении запроса:', error)
    res.status(500).json({ error: 'Внутренняя ошибка сервера' })
  }
}

// Изменения срока исполнения задачи ***************************************************************************************
const updateTaskDeadline = (dbPool, io) => async (req, res) => {
  try {
    const { taskId } = req.params
    const { responder_id, response_comment, new_deadline, assigned_user_ids } = req.body

    // Преобразуем дату к локальному времени
    const localDeadline = new Date(new_deadline)
    const formattedDeadline = new Date(
      localDeadline.getFullYear(),
      localDeadline.getMonth(),
      localDeadline.getDate(),
      localDeadline.getHours(),
      localDeadline.getMinutes(),
      localDeadline.getSeconds()
    ).toISOString()

    // 1. Получаем данные задачи и автора
    const taskQuery = await dbPool.query(
      `SELECT t.*, u.id AS author_id, 
              CONCAT(u.first_name, ' ', COALESCE(u.middle_name, ''), ' ', u.last_name) AS author_name
       FROM tasks t
       JOIN users u ON t.created_by = u.id
       WHERE t.id = \$1`,
      [taskId]
    )

    if (!taskQuery.rows.length) {
      return res.status(404).json({ error: 'Задача не найдена' })
    }

    const task = taskQuery.rows[0]

    // 2. Получаем список исполнителей задачи
    const assigneesQuery = await dbPool.query(
      `SELECT user_id FROM task_assignments WHERE task_id = \$1`,
      [taskId]
    )

    const assignees = assigneesQuery.rows.map((row) => row.user_id)

    // Если переданы assigned_user_ids, используем их, иначе берем из БД
    const recipients =
      assigned_user_ids && assigned_user_ids.length > 0 ? assigned_user_ids : assignees

    // Дедлайн задачи из проекта не может быть позже дедлайна проекта
    const globalTaskId = task.global_task_id
    if (globalTaskId != null) {
      const projRow = await dbPool.query(
        'SELECT deadline FROM global_tasks WHERE id = $1',
        [globalTaskId]
      )
      if (projRow.rows.length && projRow.rows[0].deadline != null) {
        const projectDeadline = new Date(projRow.rows[0].deadline)
        const taskDeadline = new Date(formattedDeadline)
        if (taskDeadline.getTime() > projectDeadline.getTime()) {
          const minFormatted = projectDeadline.toLocaleString('ru-RU', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })
          return res.status(400).json({
            error: `Срок задачи не может быть позже срока проекта. Максимум: ${minFormatted}`,
          })
        }
      }
    }

    // 3. Обновляем срок задачи
    await dbPool.query(
      `UPDATE tasks 
       SET deadline = \$1
       WHERE id = \$2`,
      [formattedDeadline, taskId]
    )

    // 4. Создаем уведомления для всех исполнителей
    const notificationMessage = response_comment
      ? `Срок выполнения задачи "${task.title}" изменен. Новый срок: ${new Date(
          new_deadline
        ).toLocaleString()}. Комментарий: ${response_comment}`
      : `Срок выполнения задачи "${task.title}" изменен. Новый срок: ${new Date(
          new_deadline
        ).toLocaleString()}`

    // Добавляем уведомления для каждого исполнителя
    const notifications = []
    for (const userId of recipients) {
      const notification = await dbPool.query(
        `INSERT INTO notifications 
         (user_id, task_id, message, event_type)
         VALUES (\$1, \$2, \$3, \$4)
         RETURNING *`,
        [userId, taskId, notificationMessage, 'task_deadline_updated']
      )

      notifications.push(notification.rows[0])

      // Отправка WebSocket уведомления каждому исполнителю
      io.emit('notification', {
        id: notification.rows[0].id,
        message: notificationMessage,
        type: 'task_deadline_updated',
        taskId: taskId,
        userId: userId,
        newDeadline: formattedDeadline,
      })
    }

    notifyStaffDevicesSafe(dbPool, {
      userIds: recipients,
      title: 'Изменён срок задачи',
      body: notificationMessage,
      data: {
        type: 'task',
        taskId: Number(taskId),
        event_type: 'task_deadline_updated',
      },
    })

    // Также отправляем уведомление автору (если он не исполнитель)
    /* if (!recipients.includes(task.author_id)) {
      const authorNotification = await dbPool.query(
        `INSERT INTO notifications 
         (user_id, task_id, message, event_type)
         VALUES (\$1, \$2, \$3, \$4)
         RETURNING *`,
        [task.author_id, taskId, notificationMessage, 'task_deadline_updated']
      )*/

    /*   io.to(`user_${task.author_id}`).emit('notification', {
        id: authorNotification.rows[0].id,
        message: notificationMessage,
        type: 'task_deadline_updated',
        taskId: taskId,
        userId: task.author_id,
        newDeadline: formattedDeadline,
      })
    }*/

    res.json({
      success: true,
      message: 'Срок задачи обновлен',
      newDeadline: formattedDeadline,
      notifications: notifications.length,
    })
  } catch (error) {
    console.error('Ошибка при обновлении срока задачи:', error)
    res.status(500).json({
      error: 'Внутренняя ошибка сервера',
      details: error.message,
    })
  }
}

// проверка перед отправкой уведомления о сроках
const checkNotification = (dbPool) => async (req, res) => {
  try {
    const { userId, taskId, eventType } = req.query

    const result = await dbPool.query(
      `SELECT EXISTS (
        SELECT 1 FROM notifications 
        WHERE user_id = \$1 
          AND task_id = \$2 
          AND event_type = \$3
          AND is_read = false
      ) AS has_unread`,
      [userId, taskId, eventType]
    )

    // Отправляем уведомление только если нет непрочитанных дубликатов
    res.json({ shouldSend: !result.rows[0].has_unread })
  } catch (error) {
    console.error('Error checking notification:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}

// Запрашивает все уведомление у которых id = получателю и is_read = false не прочитанные
const getUnreadNotifications = (dbPool) => async (req, res) => {
  try {
    const userId = req.params.userId

    const result = await dbPool.query(
      `SELECT 
         n.id, 
         n.user_id, 
         n.task_id, 
         n.message, 
         n.event_type, 
         n.created_at,
         t.title AS task_title
       FROM notifications n
       LEFT JOIN tasks t ON n.task_id = t.id
       WHERE n.user_id = $1 AND n.is_read = false
       ORDER BY n.created_at DESC`,
      [userId]
    )

    res.json(result.rows)
  } catch (error) {
    console.error('Error fetching unread notifications:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
}

// Функция для очистки уведомления
const markNotificationAsRead = (dbPool) => async (req, res) => {
  try {
    const { notificationId } = req.params

    // Проверяем существование уведомления
    const checkResult = await dbPool.query('SELECT id FROM notifications WHERE id = $1', [
      notificationId,
    ])

    if (checkResult.rows.length === 0) {
      return res.status(404).json({ message: 'Уведомление не найдено' })
    }

    // Обновляем статус уведомления
    const updateResult = await dbPool.query(
      'UPDATE notifications SET is_read = TRUE WHERE id = $1 RETURNING *',
      [notificationId]
    )

    res.status(200).json(updateResult.rows[0])
  } catch (error) {
    console.error('Ошибка при пометке уведомления как прочитанного:', error)
    res.status(500).json({
      message: 'Внутренняя ошибка сервера',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    })
  }
}

// Получить иерархию подзадачи по id задачи (нужно упростить, убрать визуал)
function getTaskHierarchy(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params // Получаем taskId из параметров запроса

    try {
      const query = `
        WITH RECURSIVE task_hierarchy AS (
          SELECT 
            t.id, 
            t.title, 
            t.description,
            t.parent_id, 
            t.root_id,
            t.status,
            t.is_completed,
            t.created_at,
            t.deadline,
            t.priority,
            t.created_by,
            u.username AS author_name,
            0 AS level,
            ARRAY[t.id] AS path,
            t.title::TEXT AS hierarchy_path_display,
             (SELECT array_agg(ta.user_id ORDER BY ta.user_id) 
             FROM task_assignments ta 
             JOIN users u ON ta.user_id = u.id 
             WHERE ta.task_id = t.id) AS assignees
          FROM tasks t
          LEFT JOIN users u ON t.created_by = u.id
          WHERE t.id = $1
          
          UNION ALL
          
          SELECT 
            t.id, 
            t.title, 
            t.description,
            t.parent_id, 
            t.root_id,
            t.status,
            t.is_completed,
            t.created_at,
            t.deadline,
            t.priority,
            t.created_by,
            u.username AS author_name,
            th.level + 1,
            th.path || t.id,
            (th.hierarchy_path_display || ' → ' || t.title)::TEXT,
             (SELECT array_agg(ta.user_id ORDER BY ta.user_id)
             FROM task_assignments ta 
             JOIN users u ON ta.user_id = u.id 
             WHERE ta.task_id = t.id) AS assignees
          FROM tasks t
          JOIN task_hierarchy th ON t.parent_id = th.id
          LEFT JOIN users u ON t.created_by = u.id
        )
        SELECT * FROM task_hierarchy
        ORDER BY path;
      `

      const result = await dbPool.query(query, [taskId])

      if (result.rows.length === 0) {
        return res.status(404).send('Иерархия задач не найдена')
      }

      res.json(result.rows)
    } catch (error) {
      console.error('Ошибка при получении иерархии задач:', error)
      res.status(500).send('Ошибка сервера')
    }
  }
}

// Для отображения иконки иерархии
function hasSubtasks(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params

    try {
      const query = `
    SELECT 
  EXISTS(
    SELECT 1 FROM tasks WHERE parent_id = $1
  ) as has_subtasks,
  CASE 
    WHEN EXISTS(SELECT 1 FROM tasks WHERE parent_id = $1) THEN
      NOT EXISTS(
        SELECT 1 FROM tasks 
        WHERE parent_id = $1 
        AND is_completed = false
        AND id != $1  -- Исключаем саму родительскую задачу
      )
    ELSE false
  END as all_completed;
      `

      const result = await dbPool.query(query, [taskId])
      res.json(result.rows[0])
    } catch (error) {
      console.error('Error checking subtasks:', error)
      res.status(500).send('Server error')
    }
  }
}

// Функция проверки просроченных задач по сроку исполнения *******************************
async function checkOverdueTasks(dbPool, io) {
  try {
    console.log('[Cron] Проверка просроченных задач...')

    // Получаем задачи + всех исполнителей сразу
    const overdueTasks = await dbPool.query(`
      SELECT 
        t.id,
        t.title,
        t.deadline,
        t.created_by,
        json_agg(ta.user_id) as assignees  -- Собираем ID исполнителей в массив
      FROM tasks t
      JOIN task_assignments ta ON t.id = ta.task_id
      WHERE t.deadline IS NOT NULL
        AND t.deadline <= NOW()
        AND t.is_completed = FALSE
        AND t.status != 'done'
      GROUP BY t.id  -- Группируем по задачам
    `)

    if (overdueTasks.rows.length === 0) {
      console.log('[Cron] Нет просроченных задач.')
      return
    }

    for (const task of overdueTasks.rows) {
      await sendOverdueNotification(
        {
          ...task,
          assignees: task.assignees || [], // Передаём массив исполнителей
        },
        dbPool,
        io
      )
    }

    console.log(`[Cron] Обработано ${overdueTasks.rows.length} просроченных задач.`)
  } catch (error) {
    console.error('[Cron] Ошибка при проверке задач:', error)
  }
}

//  Функция уведомления просроченных задач по сроку исполнения
/*async function sendOverdueNotification(task, dbPool, io) {
  const { id, title, deadline, created_by, assignees } = task

  if (assignees.length === 0) {
    console.log(`[Notification] У задачи ${id} нет исполнителей.`)
    return
  }

  // Получаем данные автора задачи
  const authorQuery = await dbPool.query(`SELECT first_name, last_name FROM users WHERE id = $1`, [
    created_by,
  ])
  const author = authorQuery.rows[0]
  const authorName = author ? `${author.last_name} ${author.first_name}` : 'Неизвестный автор'

  for (const user_id of assignees) {
    // Получаем данные исполнителя
    const assigneeQuery = await dbPool.query(
      `SELECT first_name, last_name FROM users WHERE id = $1`,
      [user_id]
    )
    const assignee = assigneeQuery.rows[0]
    const assigneeName = assignee
      ? `${assignee.last_name} ${assignee.first_name}`
      : 'Неизвестный исполнитель'

    const existingNotification = await dbPool.query(
      `SELECT id, is_read FROM notifications 
       WHERE task_id = $1 AND user_id = $2 AND event_type = 'taskDeadlineOverdue'
       ORDER BY created_at DESC
       LIMIT 1`,
      [id, user_id]
    )

    if (existingNotification.rows.length > 0 && !existingNotification.rows[0].is_read) {
      console.log(
        `[Notification] Непрочитанное уведомление для задачи ${id} (исполнитель ${user_id}) уже существует.`
      )
      continue
    }
    
    // Уведомление для исполнителя
    await dbPool.query(
      `INSERT INTO notifications (
        user_id, task_id, message, event_type, is_sent
      ) VALUES ($1, $2, $3, $4, $5)`,
      [
        user_id,
        id,
        `Задача "${title}". Сроки исполнения были нарушены! Автор задачи: ${authorName}. Срок исполнения истек ${formatDeadline(
          deadline
        )}`,
        'taskDeadlineOverdue',
        false,
      ]
    )

    // Уведомление для автора
    await dbPool.query(
      `INSERT INTO notifications (
        user_id, task_id, message, event_type, is_sent
      ) VALUES ($1, $2, $3, $4, $5)`,
      [
        created_by,
        id,
        `Задача "${title}". Сроки исполнения были нарушены! Исполнитель: ${assigneeName}. Срок исполнения истек ${formatDeadline(
          deadline
        )}`,
        'taskDeadlineOverdue',
        false,
      ]
    )

    // Отправка события через сокет
    io.emit('notification', {
      type: 'taskDeadlineOverdue',
      message: `"${title}"`,
      taskId: id,
      userId: user_id,
      createdBy: created_by,
      deadline: deadline,
      authorName: authorName,
      assigneeName: assigneeName,
    })
  }
}*/
async function sendOverdueNotification(task, dbPool, io) {
  const { id, title, deadline, created_by, assignees } = task

  // Фиксируем факт просрочки в истории задачи для аналитики (один раз на задачу)
  try {
    const existing = await dbPool.query(
      `SELECT 1 FROM task_history WHERE task_id = $1 AND change_description = 'Дедлайн истёк' LIMIT 1`,
      [id]
    )
    if (existing.rows.length === 0) {
      await insertTaskHistoryForTask(dbPool, id, null, 'Дедлайн истёк')
    }
  } catch (e) {
    console.error('[sendOverdueNotification] Ошибка записи в task_history:', e)
  }

  if (assignees.length === 0) {
    console.log(`[Notification] У задачи ${id} нет исполнителей. Уведомления не отправлены.`)
    return
  }

  // Получаем данные автора задачи
  const authorQuery = await dbPool.query(`SELECT first_name, last_name FROM users WHERE id = \$1`, [
    created_by,
  ])
  const author = authorQuery.rows[0]
  const authorName = author ? `${author.last_name} ${author.first_name}` : 'Неизвестный автор'

  // Убираем дубликаты ID исполнителей (на случай ошибок в данных)
  const uniqueAssigneeIds = [...new Set(assignees)]
  const assigneeNames = []

  // Отправляем уведомления исполнителям
  for (const user_id of uniqueAssigneeIds) {
    // Пропускаем автора, если он есть среди исполнителей (ему будет отдельное уведомление)
    if (user_id === created_by) continue

    // Получаем имя исполнителя
    const assigneeQuery = await dbPool.query(
      `SELECT first_name, last_name FROM users WHERE id = \$1`,
      [user_id]
    )
    const assignee = assigneeQuery.rows[0]
    const assigneeName = assignee
      ? `${assignee.last_name} ${assignee.first_name}`
      : 'Неизвестный исполнитель'
    assigneeNames.push(assigneeName)

    // Проверяем, есть ли уже непрочитанное уведомление
    const existingNotification = await dbPool.query(
      `SELECT id FROM notifications 
       WHERE task_id = \$1 AND user_id = \$2 AND event_type = 'taskDeadlineOverdue' AND NOT is_read
       LIMIT 1`,
      [id, user_id]
    )

    // Если уведомление уже есть - пропускаем
    if (existingNotification.rows.length > 0) {
      console.log(
        `[Notification] У исполнителя ${user_id} уже есть непрочитанное уведомление по задаче ${id}`
      )
      continue
    }

    // Создаем новое уведомление для исполнителя
    await dbPool.query(
      `INSERT INTO notifications (user_id, task_id, message, event_type, is_sent) 
       VALUES (\$1, \$2, \$3, \$4, \$5)`,
      [
        user_id,
        id,
        `Задача "${title}" просрочена. Автор: ${authorName}. Срок истек ${formatDeadline(
          deadline
        )}`,
        'taskDeadlineOverdue',
        false,
      ]
    )

    notifyStaffDevicesSafe(dbPool, {
      userIds: [user_id],
      title: 'Просрочена задача',
      body: `Задача «${title}» просрочена`,
      data: { type: 'task', taskId: Number(id), event_type: 'taskDeadlineOverdue' },
    })

    // Отправляем событие через сокет
    io.emit('notification', {
      type: 'taskDeadlineOverdue',
      message: `Задача "${title}" просрочена`,
      taskId: id,
      userId: user_id,
    })
  }

  // Отправляем ОДНО уведомление автору (если есть исполнители)
  if (assigneeNames.length > 0) {
    // Проверяем, есть ли уже непрочитанное уведомление у автора
    const existingAuthorNotification = await dbPool.query(
      `SELECT id FROM notifications 
       WHERE task_id = \$1 AND user_id = \$2 AND event_type = 'taskDeadlineOverdue' AND NOT is_read
       LIMIT 1`,
      [id, created_by]
    )

    // Если у автора нет непрочитанного уведомления - создаем
    if (existingAuthorNotification.rows.length === 0) {
      await dbPool.query(
        `INSERT INTO notifications (user_id, task_id, message, event_type, is_sent) 
         VALUES (\$1, \$2, \$3, \$4, \$5)`,
        [
          created_by,
          id,
          `Ваша задача "${title}" просрочена. Исполнители: ${assigneeNames.join(
            ', '
          )}. Срок истек ${formatDeadline(deadline)}`,
          'taskDeadlineOverdue',
          false,
        ]
      )

      notifyStaffDevicesSafe(dbPool, {
        userIds: [created_by],
        title: 'Просрочена задача',
        body: `Ваша задача «${title}» просрочена`,
        data: { type: 'task', taskId: Number(id), event_type: 'taskDeadlineOverdue' },
      })

      // Отправляем событие через сокет
      io.emit('notification', {
        type: 'taskDeadlineOverdue',
        message: `Задача "${title}" просрочена`,
        taskId: id,
        userId: created_by,
      })
    } else {
      console.log(
        `[Notification] У автора ${created_by} уже есть непрочитанное уведомление по задаче ${id}`
      )
    }
  }
}

// Функция для добавления файла в таблицу chat_files
function addGlobalTaskChatFiles(dbPool, io) {
  return async function (req, res) {
    const {
      message_id,
      global_task_id,
      files,
      sender_id,
      sender_name,
    } = req.body || {}

    if (!message_id || !global_task_id) {
      return res.status(400).json({ error: 'Необходимы message_id и global_task_id' })
    }
    if (!Array.isArray(files) || files.length === 0) {
      return res.status(400).json({ error: 'Необходим список files' })
    }

    try {
      const existing = await dbPool.query(
        `SELECT id FROM global_task_chat_messages WHERE id = $1 AND global_task_id = $2`,
        [message_id, global_task_id]
      )
      if (!existing.rows.length) {
        return res.status(404).json({ error: 'Сообщение не найдено' })
      }

      const inserted = []
      for (const file of files) {
        const result = await dbPool.query(
          `INSERT INTO global_task_chat_files (
            message_id, global_task_id, original_name, server_filename,
            file_path, file_size, file_type, is_image, sender_id, sender_name
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
          [
            message_id,
            global_task_id,
            file.original_name,
            file.server_filename,
            file.file_path,
            file.file_size,
            file.file_type,
            file.is_image === true,
            sender_id,
            sender_name || 'Пользователь',
          ]
        )
        inserted.push(mapProjectChatFile(result.rows[0]))
      }

      if (io) {
        io.emit('projectChatMessageUpdated', {
          id: Number(message_id),
          global_task_id: Number(global_task_id),
        })
      }

      res.status(201).json({ files: inserted })
    } catch (error) {
      console.error('Ошибка при добавлении файлов в чат проекта:', error)
      res.status(500).json({ error: 'Ошибка сервера при добавлении файлов' })
    }
  }
}

function addChatFile(dbPool) {
  return async function (req, res) {
    const {
      message_id,
      task_id,
      original_name,
      server_filename,
      file_path,
      file_size,
      file_type,
      is_image,
      sender_id,
      sender_name,
    } = req.body

    try {
      const result = await dbPool.query(
        `INSERT INTO chat_files (
          message_id, task_id, original_name, server_filename, 
          file_path, file_size, file_type, is_image, sender_id, sender_name
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
        [
          message_id,
          task_id,
          original_name,
          server_filename,
          file_path,
          file_size,
          file_type,
          is_image,
          sender_id,
          sender_name,
        ]
      )

      res.status(201).json(result.rows[0])
    } catch (error) {
      console.error('Ошибка при добавлении файла в chat_files:', error)
      res.status(500).json({ error: 'Ошибка сервера при добавлении файла' })
    }
  }
}

// Функция для получения файлов по ID задачи
function getChatFilesByTaskId(dbPool) {
  return async function (req, res) {
    const { taskId } = req.params

    try {
      const result = await dbPool.query(
        `SELECT * FROM chat_files WHERE task_id = $1 ORDER BY created_at DESC`,
        [taskId]
      )

      res.json({ files: result.rows })
    } catch (error) {
      console.error('Ошибка при получении файлов:', error)
      res.status(500).json({ error: 'Ошибка сервера при получении файлов' })
    }
  }
}

module.exports = {
  createTask,
  addTaskAssignment,
  addTaskApproval,
  addTaskVisibility,
  addTaskAttachment,
  replaceTaskAssignment,
  getUserTasks,
  notifyTaskCreated,
  updateTaskStatus,
  updateTaskApproval,
  rejectTaskByApprover,
  updateTaskAccept,
  getTaskComments,
  addTaskComment,
  getMessagesNotificationDealer,
  postMessagesNotificationDealer,
  getTaskMessages,
  sendTaskMessage,
  updateTaskMessage,
  deleteTaskMessage,
  markMessagesAsRead,
  createGlobalTask,
  getGlobalTasks,
  updateGlobalTask,
  getSubtasksForGlobalTask,
  updateGlobalTaskProcess,
  setProjectDeadline,
  deleteGlobalTask,
  getGlobalTaskById,
  getAttachmentsByTaskId,
  addCommentToGlobalTask,
  addResponsiblesToGlobalTask,
  setProjectApproval,
  updateGoals,
  toggleGoalCheck,
  createProjectRework,
  completeProjectRework,
  updateAdditionalInfo,
  getChatMessages,
  sendChatMessage,
  updateChatMessage,
  deleteChatMessage,
  getGlobalTaskHistory,
  updateGlobalTaskHistory,
  getGlobalTaskTitle,
  getGlobalTasksCompleted,
  removeResponsibleFromGlobalTask,
  createFinalSolution,
  updateFinalSolution,
  deleteFinalSolution,
  createFirstSentEmailSolution,
  saveProjectSentEmail,
  createFinalSolutionFromEmailReply,
  appendThreadMessage,
  updateThreadMessage,
  publishFinalSolution,
  downloadEmailAttachment,
  addEmailAttachmentToProject,
  updateEmailThreadContent,
  updateTaskDescription,
  getTaskDescriptionHistory,
  getTaskById,
  createExtensionRequest,
  getPendingExtensionRequestsForCreator,
  rejectExtensionRequest,
  getUnreadNotifications,
  markNotificationAsRead,
  approveExtensionRequest,
  getTaskHierarchy,
  hasSubtasks,
  checkOverdueTasks,
  updateTaskDeadline,
  checkNotification,
  addChatFile,
  getChatFilesByTaskId,
  addGlobalTaskChatFiles,
}
