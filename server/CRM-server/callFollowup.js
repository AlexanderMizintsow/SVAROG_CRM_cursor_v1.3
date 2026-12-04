// Итог «перезвонить»: напоминание на менеджера, который сохранил звонок, и на компанию номера.

const { getCallParty } = require('../asterisk_server/callParty')
const { scheduleCallTime } = require('./workHours')

const companyOwnerId = async (pool, companyId) => {
  if (!companyId) return null;
  const result = await pool.query(
    `SELECT COALESCE(regional_manager_id, mpp_id, mpr_id) AS owner_id
     FROM companies WHERE id = $1`,
    [companyId]
  );
  return result.rows[0] ? result.rows[0].owner_id : null;
};

const createCallbackReminder = async (pool, { callId, userId, callbackAt, description, assigneeId }) => {
  const call = await pool.query(
    `SELECT id, caller_number, receiver_number, direction, reminder_id
     FROM calls
     WHERE id = $1`,
    [callId]
  )
  if (!call.rows.length) {
    return { status: 404, error: 'Звонок не найден' }
  }

  const row = call.rows[0]
  const phone = row.direction === 'outgoing' ? row.receiver_number : row.caller_number
  const party = await getCallParty(pool, phone)
  if (!party.companyId) {
    return {
      status: 400,
      error: 'Номер не привязан к компании. Сначала привяжите его к дилеру.',
    }
  }

  const requested = new Date(callbackAt)
  if (Number.isNaN(requested.getTime())) {
    return { status: 400, error: 'Некорректное время перезвона' }
  }
  const comment = description || party.companyName || 'Перезвонить'
  const ownerId = await companyOwnerId(pool, party.companyId)
  const assignee = assigneeId || ownerId || userId
  let when = requested
  let adjusted = false
  let workStart = null
  let workEnd = null
  try {
    const scheduled = await scheduleCallTime(pool, assignee, requested)
    when = scheduled.date
    adjusted = scheduled.adjusted
    workStart = scheduled.start
    workEnd = scheduled.end
  } catch (error) {
    console.error('Рабочие часы перезвона:', error.message)
  }
  const handedFrom = Number(assignee) === Number(userId) ? null : userId
  if (row.reminder_id) {
    await pool.query(
      `UPDATE reminders
       SET user_id = $1,
           company_id = $2,
           date_time = $3,
           comment = $4,
           type_reminders = 'call',
           title = 'Перезвонить',
           is_completed = false,
           handed_from_user_id = COALESCE($6, handed_from_user_id)
       WHERE id = $5`,
      [assignee, party.companyId, when, comment, row.reminder_id, handedFrom]
    )
    return {
      reminderId: row.reminder_id,
      companyId: party.companyId,
      companyName: party.companyName,
      scheduledAt: when,
      adjusted,
      workStart,
      workEnd,
    }
  }

  const inserted = await pool.query(
    `INSERT INTO reminders (
       related_id, user_id, company_id, date_time, comment,
       type_reminders, title, priority_notifications, tags, links,
       handed_from_user_id
     )
     VALUES ($1, $2, $3, $4, $5, 'call', 'Перезвонить', 'normal', $6::jsonb, $7::jsonb, $8)
     RETURNING id`,
    [callId, assignee, party.companyId, when, comment, '[]', '[]', handedFrom]
  )

  return {
    reminderId: inserted.rows[0].id,
    companyId: party.companyId,
    companyName: party.companyName,
    scheduledAt: when,
    adjusted,
    workStart,
    workEnd,
  }
}

const createCallNote = async (pool, { companyId, userId, comment, dateTime, assigneeId }) => {
  const text = String(comment || '').trim()
  if (!companyId || !userId || !text) {
    return { status: 400, error: 'Нужны компания, сотрудник и текст' }
  }
  const ownerId = await companyOwnerId(pool, companyId)
  const assignee = assigneeId || ownerId || userId
  let when = dateTime ? new Date(dateTime) : new Date()
  if (Number.isNaN(when.getTime())) {
    return { status: 400, error: 'Некорректное время' }
  }
  let adjusted = false
  let workStart = null
  let workEnd = null
  if (dateTime) {
    try {
      const scheduled = await scheduleCallTime(pool, assignee, when)
      when = scheduled.date
      adjusted = scheduled.adjusted
      workStart = scheduled.start
      workEnd = scheduled.end
    } catch (error) {
      console.error('Рабочие часы заметки:', error.message)
    }
  }
  const handedFrom = Number(assignee) === Number(userId) ? null : userId
  const inserted = await pool.query(
    `INSERT INTO reminders (
       related_id, user_id, company_id, date_time, comment,
       type_reminders, title, priority_notifications, tags, links,
       handed_from_user_id
     )
     VALUES (0, $1, $2, $3, $4, 'call', 'Перезвонить', 'normal', '[]'::jsonb, '[]'::jsonb, $5)
     RETURNING id`,
    [assignee, companyId, when, text, handedFrom]
  )
  return {
    reminderId: inserted.rows[0].id,
    scheduledAt: when,
    adjusted,
    workStart,
    workEnd,
  }
}

const updateCallReminder = async (pool, reminderId, editorId, patch) => {
  const current = await pool.query(
    `SELECT id, user_id, company_id, comment, date_time, handed_from_user_id, is_completed
     FROM reminders
     WHERE id = $1 AND type_reminders = 'call'`,
    [reminderId]
  )
  if (!current.rows.length) return { status: 404, error: 'Напоминание не найдено' }
  const row = current.rows[0]
  const { canEditMissedMinutes } = require('./callDay')
  const viewer = await pool.query(
    `SELECT p.name AS position_name, r.name AS role_name,
            EXISTS (SELECT 1 FROM departments d WHERE d.head_user_id = u.id) AS heads_department
     FROM users u
     LEFT JOIN positions p ON p.id = u.position_id
     LEFT JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [editorId]
  )
  const ownerId = await companyOwnerId(pool, row.company_id)
  const allowed =
    Number(editorId) === Number(row.user_id) ||
    Number(editorId) === Number(ownerId) ||
    canEditMissedMinutes(viewer.rows[0])
  if (!allowed) return { status: 403, error: 'Это дело ведёт другой менеджер' }

  const nextUser = patch.assigneeId || row.user_id
  const handedFrom =
    Number(nextUser) !== Number(row.user_id) ? row.user_id : row.handed_from_user_id
  let when = row.date_time
  if (patch.dateTime) {
    when = new Date(patch.dateTime)
    if (Number.isNaN(when.getTime())) {
      return { status: 400, error: 'Некорректное время' }
    }
  }
  const completed = patch.completed === true
  await pool.query(
    `UPDATE reminders
     SET comment = $1,
         date_time = $2,
         user_id = $3,
         handed_from_user_id = $4,
         is_completed = $5,
         completed_at = CASE WHEN $5 THEN NOW() ELSE completed_at END
     WHERE id = $6`,
    [
      patch.comment != null ? patch.comment : row.comment,
      when,
      nextUser,
      handedFrom,
      completed || row.is_completed,
      reminderId,
    ]
  )
  return { ok: true }
}

const transferCompanyCallWork = async (pool, companyId, nextUserId) => {
  if (!companyId || !nextUserId) return { moved: 0 }
  const result = await pool.query(
    `UPDATE reminders
     SET handed_from_user_id = user_id,
         user_id = $2
     WHERE company_id = $1
       AND type_reminders = 'call'
       AND COALESCE(is_completed, false) = false
       AND user_id <> $2`,
    [companyId, nextUserId]
  )
  return { moved: result.rowCount }
}

module.exports = {
  createCallbackReminder,
  createCallNote,
  updateCallReminder,
  transferCompanyCallWork,
  companyOwnerId,
}
