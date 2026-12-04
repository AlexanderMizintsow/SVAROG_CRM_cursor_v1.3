const express = require('express')
const { Pool, Client } = require('pg')
const http = require('http')
const { Server } = require('socket.io') // Используем класс Server из socket.io
require('dotenv').config()
const cors = require('cors')

const app = express()
const server = http.createServer(app)

// Настройка CORS для Socket.io
const io = new Server(server, {
  // Создаем новый экземпляр Server
  cors: {
    origin: [
      'http://localhost:5173', // Локальный адрес
      'http://192.168.57.112:5173', // Локальный IP-адрес
      'http://172.26.32.1:5173', // Альтернативный локальный IP-адрес
    ],
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type'],
    credentials: true,
  },
})

const port = process.env.PORT || 5004
app.use(cors())
app.use(express.json()) // Для обработки JSON в запросах

const dbPool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
})

// Создание клиента для уведомлений *************************
const notifyClient = new Client({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
})

notifyClient.connect()

// Подписка на канал
notifyClient.query('LISTEN new_call_channel')
notifyClient.query('LISTEN reminder_notifications')

const {
  filterDueReminders,
  runDailyCompanyCheck,
  scheduleCallTime,
  normalizeClock,
} = require('./workHours')
const { applyLine, snapshot } = require('./lineBoard')
const {
  decorateCompanyCalls,
  openRecording,
  saveTalkMarks,
} = require('./callRecording')
// Обработка уведомлений
notifyClient.on('notification', (msg) => {
  io.emit('new_call', msg.payload) // Эмитируем событие для всех подключенных клиентов
})

// Хранение активных соединений пользователей
const userConnections = new Map()
let pbxSocket = null
const originateWaiters = new Map()

// Обработка подключений пользователей
io.on('connection', (socket) => {
  console.log('Пользователь подключился:', socket.id)

  // Обработка аутентификации пользователя
  socket.on('authenticate', (userId) => {
    userConnections.set(userId, socket.id)
    socket.userId = userId
    console.log(`Пользователь ${userId} аутентифицирован`)
    console.log('Текущие подключения:', Array.from(userConnections.entries()))
    snapshot(dbPool)
      .then((rows) => {
        if (rows.length) socket.emit('line_status', rows)
      })
      .catch((error) => {
        console.error('Ошибка снимка линий:', error.message)
      })
  })

  socket.on('register_pbx', () => {
    pbxSocket = socket
    socket.isPbx = true
    console.log('АТС подключена к CRM для набора')
  })

  socket.on('extension_status', async (line) => {
    if (!socket.isPbx || !line) return
    try {
      const updates = await applyLine(dbPool, line)
      if (updates.length) io.emit('line_status', updates)
    } catch (error) {
      console.error('Ошибка занятости линии:', error.message)
    }
  })

  socket.on('originate_result', (result) => {
    if (!result || !result.requestId) return
    const waiter = originateWaiters.get(result.requestId)
    if (!waiter) return
    originateWaiters.delete(result.requestId)
    waiter(result)
  })

  // Обработка отключения
  socket.on('disconnect', () => {
    if (socket.isPbx && pbxSocket === socket) {
      pbxSocket = null
      console.log('АТС отключена от набора')
    }
    if (socket.userId) {
      userConnections.delete(socket.userId)
      console.log(`Пользователь ${socket.userId} отключился`)
    }
  })

  // Обработка событий от Asterisk сервера
  socket.on('incoming_call', (callData) => {
    console.log('Получено уведомление о входящем звонке:', callData)
    // Отправляем уведомление конкретному пользователю
    const userSocketId = userConnections.get(callData.receiverUserId)
    console.log(`Ищем пользователя ${callData.receiverUserId} в подключениях:`, userConnections)
    console.log(`Найден socket ID: ${userSocketId}`)
    if (userSocketId) {
      io.to(userSocketId).emit('incoming_call', callData)
      console.log(`Уведомление отправлено пользователю ${callData.receiverUserId}`)
    } else {
      console.log(`Пользователь ${callData.receiverUserId} не найден в подключениях`)
    }
  })

  socket.on('call_started', (callData) => {
    console.log('Получено уведомление о начале разговора:', callData)
    const userSocketId = userConnections.get(callData.receiverUserId)
    console.log(
      `Ищем пользователя ${callData.receiverUserId} в подключениях для call_started:`,
      userConnections
    )
    console.log(`Найден socket ID: ${userSocketId}`)
    if (userSocketId) {
      io.to(userSocketId).emit('call_started', callData)
      console.log(
        `Уведомление о начале разговора отправлено пользователю ${callData.receiverUserId}`
      )
    } else {
      console.log(
        `Пользователь ${callData.receiverUserId} не найден в подключениях для call_started`
      )
    }
  })

  socket.on('call_ended', (callData) => {
    console.log('Получено уведомление о завершении звонка:', callData)
    const userSocketId = userConnections.get(callData.receiverUserId)
    if (userSocketId) {
      console.log(
        `Отправляем call_ended пользователю ${callData.receiverUserId} на socket ${userSocketId}`
      )
      io.to(userSocketId).emit('call_ended', callData)
      console.log('call_ended отправлен успешно')
    } else {
      console.log(`Пользователь ${callData.receiverUserId} не найден в подключениях для call_ended`)
    }
  })
})

// END **********************************************************
// Функция для передачи напоминаний через WebSocket
const fetchAndNotifyReminders = async () => {
  try {
    const now = new Date()
    const query = `
    SELECT * FROM reminders
    WHERE date_time <= $1 AND is_completed = FALSE
  `
    const results = await dbPool.query(query, [now])
    const visible = await filterDueReminders(dbPool, results.rows, now)

    if (visible.length > 0) {
      // Звонки вне рабочих часов не рассылаются. Остальные напоминания — как раньше.
      io.emit('reminders', visible)
    }
  } catch (error) {
    console.error('Ошибка получения напоминаний:', error)
  } finally {
    setTimeout(fetchAndNotifyReminders, 10000)
  }
}
fetchAndNotifyReminders()

const checkCompanies = async () => {
  try {
    const result = await runDailyCompanyCheck(dbPool)
    if (!result.skipped) {
      console.log(`Проверка компаний: напоминаний ${result.created}`)
    }
  } catch (error) {
    console.error('Проверка компаний не выполнена:', error.message)
  } finally {
    setTimeout(checkCompanies, 5 * 60 * 1000)
  }
}
setTimeout(checkCompanies, 30000)
// Установка интервала проверки каждую минуту
//setInterval(fetchAndNotifyReminders, 10000) // Каждые 60 секунд
app.get('/api/reminders', async (req, res) => {
  const userId = req.query.userId // Получаем ID пользователя из параметров запроса

  if (!userId) {
    return res.status(400).json({ error: 'User ID is required' }) // Возвращаем ошибку, если userId не указан
  }

  try {
    const query = `
      SELECT * FROM reminders 
      WHERE user_id = $1 
      AND is_completed = FALSE 
      AND date_time <= NOW() -- Добавлено условие, чтобы получать только те напоминания, которые надо показывать
    `
    const results = await dbPool.query(query, [userId])
    const visible = await filterDueReminders(dbPool, results.rows)

    res.json(visible) // Отправляем найденные напоминания в ответе
  } catch (error) {
    console.error('Ошибка получения напоминаний:', error)
    res.status(500).json({ error: 'Ошибка получения напоминаний' })
  }
})

// Список информации звонков
/*app.get('/api/calls', async (req, res) => {
  const { status, page = 1, limit = 50, userId } = req.query

  try {
    const offset = (page - 1) * limit

    // Подготовка основного условия WHERE
    let userCondition = ''
    const params = [status]

    if (userId) {
      userCondition = 'AND (users.id = $2 OR users2.id = $2)'
      params.push(userId)
    }

    // Запрос для данных
    const result = await dbPool.query(
      `SELECT 
        dealers.id AS dealer_id,
        calls.id AS call_id,
        calls.caller_number,
        calls.receiver_number,
        calls.accepted_at,
        calls.status,
        CASE 
            WHEN dealers.id IS NOT NULL THEN CONCAT(dealers.last_name, ' ', dealers.first_name, ' ', COALESCE(dealers.middle_name, ''))
            ELSE CONCAT(users.last_name, ' ', users.first_name, ' ', COALESCE(users.middle_name, ''))
        END AS caller_name,
        CASE 
            WHEN dealers2.id IS NOT NULL THEN CONCAT(dealers2.last_name, ' ', dealers2.first_name, ' ', COALESCE(dealers2.middle_name, ''))
            ELSE CONCAT(users2.last_name, ' ', users2.first_name, ' ', COALESCE(users2.middle_name, ''))
        END AS receiver_name
      FROM calls
      LEFT JOIN dealer_phone_numbers ON calls.caller_number = dealer_phone_numbers.phone_number
      LEFT JOIN dealers ON dealer_phone_numbers.dealer_id = dealers.id
      LEFT JOIN user_phones ON calls.caller_number = user_phones.phone_number
      LEFT JOIN users ON user_phones.user_id = users.id 
      LEFT JOIN dealer_phone_numbers AS dealer_phone_numbers2 ON calls.receiver_number = dealer_phone_numbers2.phone_number
      LEFT JOIN dealers AS dealers2 ON dealer_phone_numbers2.dealer_id = dealers2.id
      LEFT JOIN user_phones AS user_phones2 ON calls.receiver_number = user_phones2.phone_number
      LEFT JOIN users AS users2 ON user_phones2.user_id = users2.id
      WHERE calls.status = \$1  ${userCondition}
      ORDER BY calls.accepted_at DESC
      LIMIT $${userId ? 3 : 2} OFFSET $${userId ? 4 : 3};`,
      [...params, limit, offset]
    )

    // Запрос для общего количества
    const countResult = await dbPool.query(
      `SELECT COUNT(*) 
       FROM calls
       LEFT JOIN user_phones ON calls.caller_number = user_phones.phone_number
       LEFT JOIN users ON user_phones.user_id = users.id
       LEFT JOIN user_phones AS user_phones2 ON calls.receiver_number = user_phones2.phone_number
       LEFT JOIN users AS users2 ON user_phones2.user_id = users2.id
       WHERE calls.status = \$1 ${userCondition}`,
      params
    )

    res.json({
      data: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: 'Internal server error' })
  }
})*/

// Список информации звонков
app.get('/api/calls', async (req, res) => {
  const {
    status,
    page = 1,
    limit = 50,
    userId,
    unassigned,
    receiverId,
    departmentId,
    employeeId,
  } = req.query

  try {
    const offset = (page - 1) * limit
    let whereConditions = ['calls.status = $1']
    const params = [status]

    // Всегда включаем базовые JOIN для users, даже если userId не передан
    let joins = [
      'LEFT JOIN dealer_phone_numbers ON phone_key(calls.caller_number) = phone_key(dealer_phone_numbers.phone_number)',
      'LEFT JOIN dealers ON dealer_phone_numbers.dealer_id = dealers.id',
      'LEFT JOIN user_phones ON phone_key(calls.caller_number) = phone_key(user_phones.phone_number)',
      'LEFT JOIN users ON user_phones.user_id = users.id',
      'LEFT JOIN dealer_phone_numbers AS dealer_phone_numbers2 ON phone_key(calls.receiver_number) = phone_key(dealer_phone_numbers2.phone_number)',
      'LEFT JOIN dealers AS dealers2 ON dealer_phone_numbers2.dealer_id = dealers2.id',
      'LEFT JOIN user_phones AS user_phones2 ON phone_key(calls.receiver_number) = phone_key(user_phones2.phone_number)',
      'LEFT JOIN users AS users2 ON user_phones2.user_id = users2.id',
    ]

    // Фильтр по userId (если передан и пользователь не имеет прав на просмотр всех звонков)
    if (userId && !req.query.canViewAllCalls) {
      whereConditions.push(
        `(users.id = $${params.length + 1} OR users2.id = $${params.length + 1})`
      )
      params.push(userId)
    }

    // Фильтр по отделу (для руководителей отделов)
    if (departmentId && req.query.canViewAllCalls) {
      whereConditions.push(
        `(users.department_id = $${params.length + 1} OR users2.department_id = $${
          params.length + 1
        })`
      )
      params.push(departmentId)
    }

    // Фильтр по конкретному сотруднику
    if (employeeId && employeeId !== 'undefined') {
      whereConditions.push(
        `(users.id = $${params.length + 1} OR users2.id = $${params.length + 1})`
      )
      params.push(employeeId)
    }

    // Фильтр по незакрепленным звонкам (где получатель не определен)
    if (unassigned) {
      whereConditions.push('(users2.id IS NULL AND dealers2.id IS NULL)')
    }

    // Фильтр по получателю
    if (receiverId === null) {
      whereConditions.push('(users2.id IS NULL AND dealers2.id IS NULL)')
    } else if (receiverId) {
      whereConditions.push(`(calls.receiver_number = $${params.length + 1})`)
      params.push(receiverId)
    }

    const whereClause = whereConditions.length > 0 ? `WHERE ${whereConditions.join(' AND ')}` : ''

    // Формируем полный запрос
    const query = `
      SELECT 
        dealers.id AS dealer_id,
        calls.id AS call_id,
        calls.caller_number,
        calls.receiver_number,
        calls.accepted_at,
        calls.status,
        calls.direction,
        calls.extension,
        calls.uniqueid,
        calls.talk_seconds,
        calls.dialed_seconds,
        calls.recording_path,
        calls.reminder_id,
        calls.task_id,
        CASE 
          WHEN dealers.id IS NOT NULL THEN CONCAT(dealers.last_name, ' ', dealers.first_name, ' ', COALESCE(dealers.middle_name, ''))
          ELSE CONCAT(users.last_name, ' ', users.first_name, ' ', COALESCE(users.middle_name, ''))
        END AS caller_name,
        CASE 
          WHEN dealers2.id IS NOT NULL THEN CONCAT(dealers2.last_name, ' ', dealers2.first_name, ' ', COALESCE(dealers2.middle_name, ''))
          ELSE CONCAT(users2.last_name, ' ', users2.first_name, ' ', COALESCE(users2.middle_name, ''))
        END AS receiver_name,
        reminders.title AS reminder_title,
        reminders.comment AS reminder_comment,
        CONCAT(reminder_users.last_name, ' ', reminder_users.first_name, ' ', COALESCE(reminder_users.middle_name, '')) AS reminder_creator_name,
        tasks.title AS task_title,
        tasks.description AS task_description,
        tasks.status AS task_status,
        CONCAT(task_creator.last_name, ' ', task_creator.first_name, ' ', COALESCE(task_creator.middle_name, '')) AS task_creator_name,
        -- Исполнители задачи (объединенные в строку)
        COALESCE(
          (SELECT STRING_AGG(
            CONCAT(task_executors.last_name, ' ', task_executors.first_name, ' ', COALESCE(task_executors.middle_name, '')), 
            ', '
          ) 
          FROM task_assignments ta
          JOIN users task_executors ON ta.user_id = task_executors.id
          WHERE ta.task_id = tasks.id), 
          'Не назначен'
        ) as task_executors_names
      FROM calls
      ${joins.join('\n')}
      LEFT JOIN reminders ON calls.reminder_id = reminders.id
      LEFT JOIN users AS reminder_users ON reminders.user_id = reminder_users.id
      LEFT JOIN tasks ON calls.task_id = tasks.id
      LEFT JOIN users AS task_creator ON tasks.created_by = task_creator.id
      ${whereClause}
      ORDER BY calls.accepted_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `

    const result = await dbPool.query(query, [...params, limit, offset])

    const totalQuery = `SELECT COUNT(*) FROM calls ${joins.join('\n')} ${whereClause}`
    const total = await dbPool.query(totalQuery, params)

    res.json({
      data: result.rows,
      total: parseInt(total.rows[0].count, 10),
    })
  } catch (error) {
    console.error('Ошибка при получении звонков:', error)
    res.status(500).json({ error: 'Ошибка при получении звонков' })
  }
})

// Маршрут для добавления номера телефона
app.post('/api/add-phone', async (req, res) => {
  const { dealerId, phoneNumber, phoneType, isPrimary } = req.body

  if (!dealerId || !phoneNumber) {
    return res.status(400).json({ error: 'Необходимо указать ID дилера и номер телефона' })
  }

  try {
    const result = await dbPool.query(
      'INSERT INTO dealer_phone_numbers (dealer_id, phone_number, phone_type, is_primary) VALUES ($1, $2, $3, $4) RETURNING *',
      [dealerId, phoneNumber, phoneType, isPrimary]
    )

    res.status(201).json({
      message: 'Номер телефона успешно добавлен',
      phone: result.rows[0],
    })
  } catch (error) {
    console.error('Ошибка при добавлении номера:', error)
    res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Маршрут получить комментарии по call_id
app.get('/api/call-comments/:callId', async (req, res) => {
  const { callId } = req.params

  try {
    const result = await dbPool.query('SELECT * FROM call_comments WHERE call_id = $1', [callId])

    res.status(200).json(result.rows) // Возврат всех комментариев
  } catch (error) {
    console.error('Ошибка при извлечении комментариев:', error)
    res.status(500).send('Ошибка сервера')
  }
})

// Маршрут для добавления комментария
app.post('/api/call-comments', async (req, res) => {
  const { dealer_id, user_id, comment, call_id } = req.body // Добавили call_id

  try {
    const result = await dbPool.query(
      'INSERT INTO call_comments (dealer_id, user_id, comment, call_id) VALUES ($1, $2, $3, $4) RETURNING *',
      [dealer_id, user_id, comment, call_id] // Добавили call_id
    )
    res.status(201).send(result.rows[0]) // Отправляем созданный комментарий
  } catch (error) {
    console.error('Ошибка при добавлении комментария:', error)
    res.status(500).send('Ошибка сервера')
  }
})

// Маршрут для редактирования комментария
app.patch('/api/call-comments', async (req, res) => {
  const { call_id, comment } = req.body // Получаем данные из запроса

  try {
    const result = await dbPool.query(
      'UPDATE call_comments SET comment = $1 WHERE call_id = $2 RETURNING *',
      [comment, call_id] // Обновляем комментарий по call_id
    )

    if (result.rowCount === 0) {
      return res.status(404).send('Комментарий не найден') // Если комментарий не найден
    }

    res.status(200).send(result.rows[0]) // Отправляем обновленный комментарий
  } catch (error) {
    console.error('Ошибка при обновлении комментария:', error)
    res.status(500).send('Ошибка сервера') // Обработка ошибок сервера
  }
})

// Смена статуса звонка с пропущенного на отработанный
app.patch('/api/calls/batch-process', async (req, res) => {
  // 1. Валидация заголовков
  if (!req.is('application/json')) {
    return res.status(400).json({ message: 'Content-Type должен быть application/json' })
  }

  // 2. Валидация тела запроса
  const { callIds } = req.body
  if (!Array.isArray(callIds)) {
    return res.status(400).json({ message: 'callIds должен быть массивом' })
  }

  // 3. Проверка и преобразование типов
  const numericIds = callIds.map((id) => Number(id))
  if (numericIds.some(isNaN)) {
    return res.status(400).json({ message: 'Все ID должны быть числами' })
  }

  // 4. Проверка пустого массива
  if (numericIds.length === 0) {
    return res.status(400).json({ message: 'Массив callIds не может быть пустым' })
  }

  try {
    // 5. Выполнение запроса с явным приведением типа
    const result = await dbPool.query(
      `UPDATE calls 
       SET status = \$1 
       WHERE id = ANY(\$2::int[]) 
       AND status = \$3 
       RETURNING id, status`, // Явное указание возвращаемых полей
      ['processed', numericIds, 'missed']
    )

    // 6. Обработка результата
    if (result.rowCount === 0) {
      return res.status(404).json({
        message: 'Не найдено пропущенных звонков с указанными ID',
        attempted_ids: numericIds,
      })
    }

    res.status(200).json({
      updated_count: result.rowCount,
      sample_updated_ids: result.rows.slice(0, 5).map((r) => r.id),
    })
  } catch (error) {
    console.error('Database error:', error)
    res.status(500).json({
      message: 'Ошибка при массовом обновлении',
      error_details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    })
  }
})

// Все пропущенные в статус обработанные
app.patch('/api/calls/batch-process', async (req, res) => {
  // Логирование входящего запроса
  console.log('Request headers:', req.headers)
  console.log('Request body:', req.body)

  // Проверка наличия тела запроса
  if (!req.body || typeof req.body !== 'object') {
    return res.status(400).json({ message: 'Необходимо передать JSON-объект' })
  }

  const { callIds } = req.body

  // Улучшенная валидация
  if (!Array.isArray(callIds)) {
    return res.status(400).json({ message: 'callIds должен быть массивом' })
  }

  if (callIds.some((id) => typeof id !== 'number')) {
    return res.status(400).json({ message: 'Все ID должны быть числами' })
  }

  if (callIds.length === 0) {
    return res.status(400).json({ message: 'Массив callIds не может быть пустым' })
  }

  try {
    const result = await dbPool.query(
      'UPDATE calls SET status = $1 WHERE id = ANY($2) AND status = $3 RETURNING *',
      ['processed', callIds, 'missed']
    )

    if (result.rowCount === 0) {
      return res.status(404).json({
        message: 'Звонки не найдены или статус не может быть изменен',
        details: `Попытка обновить callIds: ${callIds.join(', ')}`,
      })
    }

    res.status(200).json({
      message: `Статус успешно изменен для ${result.rowCount} звонков`,
      calls: result.rows,
    })
  } catch (error) {
    console.error('Ошибка базы данных:', error)
    res.status(500).json({
      message: 'Ошибка сервера',
      error: error.message,
    })
  }
})

// Получить сотрудника который закреплен за дилером
app.get('/api/dealer-employees', async (req, res) => {
  const { dealer_id } = req.query

  try {
    // Сначала получаем company_id для данного дилера
    const dealerQuery = `
      SELECT company_id
      FROM dealers
      WHERE id = $1
    `

    const { rows: dealerRows } = await dbPool.query(dealerQuery, [dealer_id])

    if (dealerRows.length === 0) {
      return res.status(404).json({ message: 'Дилер не найден' })
    }

    const companyId = dealerRows[0].company_id

    // Затем получаем всех сотрудников, связанных с этой компанией
    const employeesQuery = `
      SELECT 
        u.id AS employee_id,
        u.first_name,
        u.middle_name,
        u.last_name
      FROM users u
      WHERE u.id IN (
        SELECT regional_manager_id FROM companies WHERE id = $1
        UNION
        SELECT mpp_id FROM companies WHERE id = $1
        UNION
        SELECT mpr_id FROM companies WHERE id = $1
      )
    `

    const { rows: employeesRows } = await dbPool.query(employeesQuery, [companyId])

    if (employeesRows.length === 0) {
      return res.status(404).json({ message: 'Сотрудники не найдены' })
    }

    res.json(employeesRows) // Возвращаем массив сотрудников
  } catch (error) {
    console.error('Ошибка при получении сотрудников:', error)
    res.status(500).json({ message: 'Ошибка сервера' })
  }
})

// Записать лог кто отработал пропущенный звонок
app.post('/api/call-processing-logs', async (req, res) => {
  const { call_id, user_id } = req.body

  try {
    const result = await dbPool.query(
      'INSERT INTO call_processing_logs (call_id, user_id) VALUES ($1, $2) RETURNING *',
      [call_id, user_id]
    )
    res.status(201).send(result.rows[0]) // Отправляем созданную запись
  } catch (error) {
    console.error('Ошибка при добавлении записи в call_processing_logs:', error)
    res.status(500).send('Ошибка сервера')
  }
})

// Информация о пользователях, обработавших звонок.
app.get('/api/call-processor/:callId', async (req, res) => {
  const { callId } = req.params

  try {
    const result = await dbPool.query(
      `
      SELECT u.first_name, 
      u.middle_name, 
      u.last_name, 
      cpl.created_at
      FROM call_processing_logs cpl
      JOIN users u ON cpl.user_id = u.id
      WHERE cpl.call_id = $1
    `,
      [callId]
    )

    if (result.rows.length === 0) {
      // return res.status(404).send('Обработчик звонка не найден')
    }

    const processor = result.rows[0] // Берем первую запись, если есть
    res.status(200).send(processor) // Отправляем данные обработчика
  } catch (error) {
    console.error('Ошибка при извлечении данных обработчика звонка:', error)
    res.status(500).send('Ошибка сервера')
  }
})

// Эндпоинт для проверки и создания пользователя в таблице calls_settings_users при первом запуске ПО
app.post('/api/check-create-user', async (req, res) => {
  const { userId } = req.body

  try {
    // Проверка существования пользователя
    const result = await dbPool.query('SELECT id FROM calls_settings_users WHERE user_id = $1', [
      userId,
    ])
    console.error(userId)
    // Если пользователя нет, создаём новую запись с настройками по умолчанию
    if (result.rowCount === 0) {
      await dbPool.query(
        'INSERT INTO calls_settings_users (user_id, showMissedCallsEmployee, showAcceptedCallsEmployee) VALUES ($1, $2, $3)',
        [userId, true, true] // Установите значения по умолчанию
      )
      return res.status(201).json({ message: 'Пользователь создан с настройками по умолчанию' })
    }

    return res.status(200).json({ message: 'Пользователь уже существует' })
  } catch (error) {
    console.error('Ошибка при проверке или создании пользователя:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Получение настройки ПРОПУЩЕННЫЕ ЗВОНКИ
app.get('/api/calls-settings-missed/:userId', async (req, res) => {
  const { userId } = req.params

  try {
    const result = await dbPool.query(
      'SELECT showMissedCallsEmployee FROM calls_settings_users WHERE user_id = $1',
      [userId]
    )
    if (result.rows.length > 0) {
      const showMissedCallsEmployee = result.rows[0].showmissedcallsemployee // Доступ к полю с правильным именем

      return res.status(200).json({
        showMissedCallsEmployee: showMissedCallsEmployee, // Возвращаем конкретное значение
      })
    }

    return res.status(200).json({
      showMissedCallsEmployee: true,
    })
  } catch (error) {
    console.error('Ошибка получения настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Получение настройки ПРИНЯТЫЕ ЗВОНКИ
app.get('/api/calls-settings-accepted/:userId', async (req, res) => {
  const { userId } = req.params

  try {
    const result = await dbPool.query(
      'SELECT showAcceptedCallsEmployee FROM calls_settings_users WHERE user_id = $1',
      [userId]
    )

    if (result.rows.length > 0) {
      const showAcceptedCallsEmployee = result.rows[0].showacceptedcallsemployee

      return res.status(200).json({
        showAcceptedCallsEmployee: showAcceptedCallsEmployee,
      })
    }

    return res.status(200).json({
      showAcceptedCallsEmployee: true,
    })
  } catch (error) {
    console.error('Ошибка получения настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Получение настройки НАПОМИНАНИЕ о ЗВОНКАХ
app.get('/api/calls-settings-reminders/:userId', async (req, res) => {
  const { userId } = req.params

  try {
    const result = await dbPool.query(
      'SELECT showRemindersCalls FROM calls_settings_users WHERE user_id = $1',
      [userId]
    )

    if (result.rows.length > 0) {
      const showRemindersCalls = result.rows[0].showreminderscalls

      return res.status(200).json({
        showRemindersCalls: showRemindersCalls,
      })
    }

    return res.status(200).json({
      showRemindersCalls: true,
    })
  } catch (error) {
    console.error('Ошибка получения настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Получение настройки УВЕДОМЛЕНИЯ В ЧАТ
app.get('/api/calls-settings-tg/:userId', async (req, res) => {
  const { userId } = req.params

  try {
    const result = await dbPool.query(
      'SELECT showCallMissedTg FROM calls_settings_users WHERE user_id = $1',
      [userId]
    )

    if (result.rows.length > 0) {
      const showCallMissedTg = result.rows[0].showcallmissedtg // Доступ к полю с правильным именем

      return res.status(200).json({
        showCallMissedTg: showCallMissedTg, // Возвращаем конкретное значение
      })
    }

    return res.status(200).json({
      showCallMissedTg: false, // Если настройки не найдены, возвращаем значение по умолчанию
    })
  } catch (error) {
    console.error('Ошибка получения настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Сохранения настроек для ПРИНЯТЫЕ ЗВОНКИ и ПРОПУЩЕННЫЕ ЗВОНКИ
app.put('/api/calls-settings/:userId', async (req, res) => {
  const { userId } = req.params
  const {
    showMissedCallsEmployee,
    showAcceptedCallsEmployee,
    showCallMissedTg,
    showRemindersCalls,
  } = req.body // Добавлено новое поле

  try {
    await dbPool.query(
      `UPDATE calls_settings_users 
       SET showMissedCallsEmployee = $1, showAcceptedCallsEmployee = $2, showCallMissedTg = $3,
       showRemindersCalls = $4
       WHERE user_id = $5`,
      [
        showMissedCallsEmployee,
        showAcceptedCallsEmployee,
        showCallMissedTg,
        showRemindersCalls,
        userId,
      ] // Обновляем новое поле
    )

    return res.status(200).json({ message: 'Настройки успешно обновлены' })
  } catch (error) {
    console.error('Ошибка обновления настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Обработчик маршрута для создания напоминания для ЗВОНКОВ
// Эндпоинт для получения напоминания по ID
app.get('/api/reminders/:id', async (req, res) => {
  const { id } = req.params

  try {
    const query = `
      SELECT 
        r.id,
        r.related_id,
        r.user_id,
        r.date_time,
        r.comment,
        r.type_reminders,
        r.priority_notifications,
        r.title,
        r.tags,
        r.links,
        r.created_at,
        r.is_completed,
        r.completed_at,
        CONCAT(u.last_name, ' ', u.first_name, ' ', COALESCE(u.middle_name, '')) AS creator_name
      FROM reminders r
      LEFT JOIN users u ON r.user_id = u.id
      WHERE r.id = $1
    `

    const result = await dbPool.query(query, [id])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Напоминание не найдено' })
    }

    res.json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при получении напоминания:', error)
    res.status(500).json({ error: 'Ошибка при получении напоминания' })
  }
})

app.post('/api/reminders', async (req, res) => {
  const {
    related_id,
    user_id,
    date_time,
    comment,
    type_reminders,
    priority_notifications, // Если передается при запросе
    title, // Если передается при запросе
    tags, // Добавлено поле для тегов
    links, // Добавлено поле для ссылок
  } = req.body

  // Проверяем обязательные поля
  if (!related_id || !user_id || !date_time || !type_reminders) {
    return res.status(400).json({ error: 'Все поля обязательны для заполнения' })
  }

  // Убедитесь, что tags и links имеют значение по умолчанию
  const tagsValue = tags ? JSON.stringify(tags) : JSON.stringify([]) // Преобразуем в строку JSON
  const linksValue = links ? JSON.stringify(links) : JSON.stringify([]) // Преобразуем в строку JSON

  try {
    let when = date_time
    if (type_reminders === 'call') {
      try {
        const scheduled = await scheduleCallTime(dbPool, user_id, new Date(date_time))
        if (scheduled && scheduled.date) when = scheduled.date
      } catch (scheduleError) {
        console.error('Рабочие часы напоминания:', scheduleError.message)
      }
    }
    const query = `
          INSERT INTO reminders (related_id, user_id, date_time, comment, type_reminders, priority_notifications, title, tags, links)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *;
      `
    const values = [
      related_id,
      user_id,
      when,
      comment,
      type_reminders,
      priority_notifications || 'low', // Устанавливаем приоритет по умолчанию
      title || 'Напоминание', // Устанавливаем заголовок по умолчанию
      tagsValue,
      linksValue,
    ]

    const result = await dbPool.query(query, values)

    res.status(201).json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при добавлении напоминания:', error.message)
    res.status(500).json({ error: 'Ошибка при добавлении напоминания' })
  }
})

app.patch('/api/reminders/complete', async (req, res) => {
  const { id, is_completed, completed_at } = req.body

  try {
    const result = await dbPool.query(
      `
      UPDATE reminders 
      SET is_completed = $1, completed_at = $2 
      WHERE id = $3 
      RETURNING *`,
      [is_completed, completed_at, id]
    )

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Напоминание не найдено' })
    }

    res.status(200).json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при обновлении напоминания:', error)
    res.status(500).json({ error: 'Ошибка при обновлении напоминания' })
  }
})

// API для работы с историей завершенных уведомлений
app.post('/api/completed-notifications', async (req, res) => {
  const {
    original_reminder_id,
    dealer_name,
    request_description,
    priority,
    created_at,
    completed_at,
    completed_by_user_id,
    original_reminder_data,
  } = req.body

  try {
    const result = await dbPool.query(
      `
      INSERT INTO completed_notifications_history 
      (original_reminder_id, dealer_name, request_description, priority, created_at, completed_at, completed_by_user_id, original_reminder_data)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
      [
        original_reminder_id,
        dealer_name,
        request_description,
        priority,
        created_at,
        completed_at,
        completed_by_user_id,
        original_reminder_data,
      ]
    )

    res.status(201).json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при сохранении в историю:', error)
    res.status(500).json({ error: 'Ошибка при сохранении в историю' })
  }
})

app.post('/api/completed-notifications-messages', async (req, res) => {
  const { completed_notification_id, sent_text, sent_files, sent_at } = req.body

  try {
    const result = await dbPool.query(
      `
      INSERT INTO completed_notifications_messages 
      (completed_notification_id, sent_text, sent_files, sent_at)
      VALUES ($1, $2, $3, $4)
      RETURNING *`,
      [completed_notification_id, sent_text, sent_files, sent_at]
    )

    res.status(201).json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при сохранении сообщения в историю:', error)
    res.status(500).json({ error: 'Ошибка при сохранении сообщения в историю' })
  }
})

app.get('/api/completed-notifications', async (req, res) => {
  const { userId } = req.query

  try {
    let query = `
      SELECT 
        cnh.*,
        json_agg(
          json_build_object(
            'id', cnm.id,
            'sent_text', cnm.sent_text,
            'sent_files', cnm.sent_files,
            'sent_at', cnm.sent_at
          )
        ) as messages
      FROM completed_notifications_history cnh
      LEFT JOIN completed_notifications_messages cnm ON cnh.id = cnm.completed_notification_id
    `

    if (userId) {
      query += ` WHERE cnh.completed_by_user_id = $1`
    }

    query += ` GROUP BY cnh.id ORDER BY cnh.completed_at DESC`

    const result = await dbPool.query(query, userId ? [userId] : [])

    // Обрабатываем результат, чтобы убрать null для уведомлений без сообщений
    const processedResult = result.rows.map((row) => ({
      ...row,
      messages: row.messages[0] === null ? [] : row.messages,
    }))

    res.status(200).json(processedResult)
  } catch (error) {
    console.error('Ошибка при получении истории:', error)
    res.status(500).json({ error: 'Ошибка при получении истории' })
  }
})

app.get('/api/dealers', async (req, res) => {
  try {
    // Получаем список дилеров из таблицы dealers или другой подходящей таблицы
    // Здесь нужно адаптировать под вашу структуру БД
    const result = await dbPool.query(`
      SELECT DISTINCT dealer_name as name, dealer_name as id
      FROM completed_notifications_history
      ORDER BY dealer_name
    `)

    res.status(200).json(result.rows)
  } catch (error) {
    console.error('Ошибка при получении списка дилеров:', error)
    res.status(500).json({ error: 'Ошибка при получении списка дилеров' })
  }
})

// Обновление настройки УВЕДОМЛЕНИЯ о ПРОСРОЧЕННЫХ УВЕДОМЛЕНИЯХ
app.post('/api/settings-overdue-notification-update/:userId', async (req, res) => {
  const { userId } = req.params
  const { showOverdueNotification } = req.body // Получаем значение из тела запроса

  try {
    // Обновляем значение в базе данных
    await dbPool.query(
      'UPDATE calls_settings_users SET showOverdueNotification = $1 WHERE user_id = $2',
      [showOverdueNotification, userId]
    )

    return res.status(200).json({ message: 'Настройка успешно обновлена' })
  } catch (error) {
    console.error('Ошибка обновления настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Обновление настройки УВЕДОМЛЕНИЯ о ПРОСРОЧЕННЫХ УВЕДОМЛЕНИЯХ для показа руководителю отдела
app.post('/api/settings-overdue-implementer-notification-update/:userId', async (req, res) => {
  const { userId } = req.params
  const { showOverdueImplementer } = req.body // Получаем значение из тела запроса

  try {
    // Обновляем значение в базе данных
    await dbPool.query(
      'UPDATE calls_settings_users SET showOverdueImplementer = $1 WHERE user_id = $2',
      [showOverdueImplementer, userId]
    )

    return res.status(200).json({ message: 'Настройка успешно обновлена' })
  } catch (error) {
    console.error('Ошибка обновления настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Получение настройки УВЕДОМЛЕНИЯ о ПРОСРОЧЕННЫХ УВЕДОМЛЕНИЯХ
app.get('/api/settings-overdue-notification/:userId', async (req, res) => {
  const { userId } = req.params

  try {
    // Запрашиваем настройки из базы данных
    const result = await dbPool.query(
      'SELECT showOverdueNotification, showOverdueImplementer FROM calls_settings_users WHERE user_id = $1',
      [userId]
    )

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Настройки не найдены' })
    }
    console.log(result.rows[0])
    // Возвращаем необходимые данные
    return res.status(200).json(result.rows[0])
  } catch (error) {
    console.error('Ошибка получения настроек:', error)
    return res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// ************************************************************
app.get('/api/reclamation-ratings-stats', async (req, res) => {
  try {
    // Получаем параметры периода из запроса
    const { period = '30' } = req.query
    const periodDays = parseInt(period)

    // Валидация периода
    if (isNaN(periodDays) || periodDays < 1 || periodDays > 365) {
      return res.status(400).json({ error: 'Некорректный период. Допустимые значения: 1-365 дней' })
    }

    const periodInterval = `${periodDays} days`
    const periodText =
      periodDays === 1 ? '1 день' : periodDays < 5 ? `${periodDays} дня` : `${periodDays} дней`

    // Получаем общую статистику по рекламациям
    const overviewQuery = `
      SELECT 
        COUNT(*) as total_ratings,
        AVG(rating) as average_rating,
        NOW() as last_updated
      FROM reclamation_ratings
      WHERE rated_at >= NOW() - INTERVAL '${periodDays} days'
    `

    // Получаем распределение оценок
    const ratingsQuery = `
      SELECT rating 
      FROM reclamation_ratings
      WHERE rated_at >= NOW() - INTERVAL '${periodDays} days'
    `

    // Получаем статистику по дилерам с информацией о компании
    // Убираем условие HAVING COUNT(*) >= 3, чтобы показывать всех дилеров
    const dealersQuery = `
      SELECT 
        r.user_id,
        r.user_name,
        COUNT(*) as total_ratings,
        AVG(r.rating) as average_rating,
        COALESCE(c.name_companies, 'Не указана') as company_name
      FROM reclamation_ratings r
      LEFT JOIN user_company_tg_bot uctb ON r.user_id = uctb.chat_id
      LEFT JOIN companies c ON uctb.company_id = c.id
      WHERE r.rated_at >= NOW() - INTERVAL '${periodDays} days'
      GROUP BY r.user_id, r.user_name, c.name_companies
      ORDER BY AVG(r.rating) DESC, COUNT(*) DESC
      LIMIT 20
    `

    const [overviewResult, ratingsResult, dealersResult] = await Promise.all([
      dbPool.query(overviewQuery),
      dbPool.query(ratingsQuery),
      dbPool.query(dealersQuery),
    ])

    // Получаем ID топовых дилеров для запроса их комментариев
    const topDealerIds = dealersResult.rows.map((dealer) => dealer.user_id)

    // Запрос для получения комментариев топовых дилеров
    let commentsResult
    if (topDealerIds.length > 0) {
      commentsResult = await dbPool.query(
        `
        SELECT 
          user_id,
          user_name,
          rating,
          comment,
          rated_at,
          request_number
        FROM reclamation_ratings
        WHERE user_id = ANY(\$1) AND rated_at >= NOW() - INTERVAL '${periodDays} days'
        ORDER BY user_id, rated_at DESC
      `,
        [topDealerIds]
      )
    } else {
      commentsResult = { rows: [] } // Пустой результат если нет дилеров
    }

    // Группируем комментарии по user_id
    const commentsByDealer = {}
    commentsResult.rows.forEach((row) => {
      if (!commentsByDealer[row.user_id]) {
        commentsByDealer[row.user_id] = []
      }
      commentsByDealer[row.user_id].push({
        rating: row.rating,
        comment: row.comment,
        date: row.rated_at,
        requestNumber: row.request_number,
      })
    })

    const responseData = {
      overview: {
        totalRatings: overviewResult.rows[0]?.total_ratings || 0,
        averageRating: parseFloat(overviewResult.rows[0]?.average_rating) || 0,
        period: periodText,
        lastUpdated: overviewResult.rows[0]?.last_updated,
      },
      ratings: ratingsResult.rows.map((row) => row.rating),
      dealers: dealersResult.rows.map((row) => ({
        user_id: row.user_id,
        user_name: `${row.user_name} (${row.company_name})`,
        company_name: row.company_name,
        totalRatings: row.total_ratings,
        averageRating: parseFloat(row.average_rating),
        period: periodText,
        comments: commentsByDealer[row.user_id] || [],
      })),
    }

    res.json(responseData)
  } catch (error) {
    console.error('Error fetching reclamation ratings stats:', error)
    res.status(500).json({ error: 'Internal server error' })
  }
})

// API для работы с целями звонков
app.get('/api/call-purposes', async (req, res) => {
  try {
    const query = `
      SELECT id, name, description, is_active
      FROM call_purposes
      WHERE is_active = true
      ORDER BY name
    `

    const result = await dbPool.query(query)
    res.json(result.rows)
  } catch (error) {
    console.error('Ошибка при получении целей звонков:', error)
    res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// API для добавления новой цели звонка
app.post('/api/call-purposes', async (req, res) => {
  const { name, description } = req.body

  if (!name) {
    return res.status(400).json({ error: 'Название цели обязательно' })
  }

  try {
    const query = `
      INSERT INTO call_purposes (name, description)
      VALUES ($1, $2)
      RETURNING id, name, description, is_active
    `

    const result = await dbPool.query(query, [name, description])
    res.json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при добавлении цели звонка:', error)
    if (error.code === '23505') {
      // Уникальное ограничение
      res.status(400).json({ error: 'Цель с таким названием уже существует' })
    } else {
      res.status(500).json({ error: 'Ошибка сервера' })
    }
  }
})

// API для обновления звонка (цель, описание, итог, reminder_id и task_id)
app.put('/api/calls/:callId', async (req, res) => {
  const { callId } = req.params
  const { purpose_id, description, outcome, reminder_id, task_id } = req.body

  console.log('Получен запрос на обновление звонка:', {
    callId,
    purpose_id,
    description,
    outcome,
    reminder_id,
    task_id,
    body: req.body,
  })

  try {
    // Сначала проверяем, существует ли звонок
    const checkQuery = 'SELECT id FROM calls WHERE id = $1'
    const checkResult = await dbPool.query(checkQuery, [callId])

    if (checkResult.rows.length === 0) {
      console.log('Звонок не найден:', callId)
      return res.status(404).json({ error: 'Звонок не найден' })
    }

    let nextReminderId = reminder_id || null
    let callbackMeta = null
    if (outcome === 'callback' && req.body.callback_at) {
      const managerId = parseInt(req.body.user_id, 10)
      if (!managerId) {
        return res.status(400).json({ error: 'Не указан менеджер' })
      }
      const { createCallbackReminder } = require('./callFollowup')
      const created = await createCallbackReminder(dbPool, {
        callId,
        userId: managerId,
        callbackAt: req.body.callback_at,
        description,
      })
      if (created.error) {
        return res.status(created.status).json({ error: created.error })
      }
      nextReminderId = created.reminderId
      callbackMeta = created
    } else if (outcome === 'callback' && !nextReminderId) {
      return res.status(400).json({ error: 'Укажите, когда перезвонить' })
    }

    const query = `
      UPDATE calls 
      SET purpose_id = $1, description = $2, outcome = $3, reminder_id = $4, task_id = $5, updated_at = NOW()
      WHERE id = $6
      RETURNING id, caller_number, receiver_number, purpose_id, description, outcome, reminder_id, task_id, updated_at
    `

    console.log('Выполняем запрос:', query, [
      purpose_id,
      description,
      outcome,
      reminder_id,
      task_id,
      callId,
    ])

    const result = await dbPool.query(query, [
      purpose_id,
      description,
      outcome,
      nextReminderId,
      task_id,
      callId,
    ])

    console.log('Результат обновления:', result.rows[0])

    res.json({
      ...result.rows[0],
      callbackAt: callbackMeta ? callbackMeta.scheduledAt : null,
      callbackAdjusted: callbackMeta ? Boolean(callbackMeta.adjusted) : false,
      workStart: callbackMeta ? callbackMeta.workStart : null,
      workEnd: callbackMeta ? callbackMeta.workEnd : null,
    })
  } catch (error) {
    console.error('Ошибка при обновлении звонка:', error)
    res.status(500).json({ error: 'Ошибка сервера', details: error.message })
  }
})

app.get('/api/calls/:callId/recording', async (req, res) => {
  const callId = parseInt(req.params.callId, 10)
  const userId = parseInt(req.query.userId, 10)
  if (!callId || !userId) {
    return res.status(400).json({ error: 'Нужны звонок и сотрудник' })
  }
  try {
    const opened = await openRecording(dbPool, userId, callId)
    if (opened.error) return res.status(opened.status).json({ error: opened.error })
    res.sendFile(opened.file)
  } catch (error) {
    console.error('Ошибка прослушивания:', error)
    res.status(500).json({ error: 'Не удалось открыть запись' })
  }
})

app.get('/api/line-status', async (req, res) => {
  try {
    res.json(await snapshot(dbPool))
  } catch (error) {
    console.error('Ошибка занятости линии:', error)
    res.status(500).json({ error: 'Не удалось прочитать линии' })
  }
})

// API для получения информации о звонке с целью и итогом
app.get('/api/calls/:callId/details', async (req, res) => {
  const { callId } = req.params

  console.log('Получен запрос на получение деталей звонка:', callId)

  try {
    const query = `
      SELECT 
        c.id,
        c.caller_number,
        c.receiver_number,
        c.accepted_at,
        c.status,
        c.direction,
        c.extension,
        c.uniqueid,
        c.talk_seconds,
        c.dialed_seconds,
        c.recording_path,
        c.purpose_id,
        c.description,
        c.outcome,
        c.reminder_id,
        c.task_id,
        c.updated_at,
        cp.name as purpose_name,
        cp.description as purpose_description
      FROM calls c
      LEFT JOIN call_purposes cp ON c.purpose_id = cp.id
      WHERE c.id = $1
    `

    console.log('Выполняем запрос:', query, [callId])

    const result = await dbPool.query(query, [callId])

    console.log('Результат запроса:', result.rows)

    if (result.rows.length === 0) {
      console.log('Звонок не найден:', callId)
      return res.status(404).json({ error: 'Звонок не найден' })
    }

    res.json(result.rows[0])
  } catch (error) {
    console.error('Ошибка при получении деталей звонка:', error)
    res.status(500).json({ error: 'Ошибка сервера', details: error.message })
  }
})

const { ensureCallCardSchema } = require('../asterisk_server/callCardStore')

ensureCallCardSchema(dbPool).catch((error) => {
  console.error('Не удалось подготовить поля карточки звонка:', error.message)
})

// Запуск сервера
server.listen(port, '0.0.0.0', () => {
  console.log(`Server running on port ${port}`)
})

// Получение информации о пользователе с ролью и отделом
app.get('/api/user-info/:userId', async (req, res) => {
  const { userId } = req.params

  try {
    const query = `
      SELECT 
        u.id,
        u.first_name,
        u.middle_name,
        u.last_name,
        u.department_id,
        u.supervisor_id,
        p.name as position_name,
        r.name as role_name,
        d.name as department_name,
        d.head_user_id
      FROM users u
      LEFT JOIN positions p ON u.position_id = p.id
      LEFT JOIN roles r ON u.role_id = r.id
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE u.id = $1
    `

    const result = await dbPool.query(query, [userId])

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Пользователь не найден' })
    }

    const userInfo = result.rows[0]

    // Определяем, является ли пользователь руководителем отдела (по должности)
    const isDepartmentHead = userInfo.position_name === 'Руководитель отдела'

    // Определяем, является ли пользователь администратором
    const isAdmin = userInfo.role_name === 'Администратор'

    // Определяем, является ли пользователь НОК
    const isNOK = userInfo.position_name === 'НОК'

    res.json({
      ...userInfo,
      isDepartmentHead,
      isAdmin,
      isNOK,
      canViewAllCalls: isNOK || isAdmin || isDepartmentHead,
    })
  } catch (error) {
    console.error('Ошибка при получении информации о пользователе:', error)
    res.status(500).json({ error: 'Ошибка сервера' })
  }
})

// Получение сотрудников отдела для руководителя
app.get('/api/department-employees/:departmentId', async (req, res) => {
  const { departmentId } = req.params

  try {
    const query = `
      SELECT 
        u.id,
        u.first_name,
        u.middle_name,
        u.last_name,
        p.name as position_name,
        d.name as department_name
      FROM users u
      LEFT JOIN positions p ON u.position_id = p.id
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE u.department_id = $1
      ORDER BY u.last_name, u.first_name
    `

    const result = await dbPool.query(query, [departmentId])
    res.json(result.rows)
  } catch (error) {
    console.error('Ошибка при получении сотрудников отдела:', error)
    res.status(500).json({ error: 'Ошибка сервера' })
  }
})

const {
  getCallDay,
  canEditMissedMinutes,
  canEditSilenceDefault,
  headedDepartmentIds,
  canViewManagerDay,
  listDayManagers,
} = require('./callDay')

app.put('/api/telephony-day-settings', async (req, res) => {
  const userId = parseInt(req.body && req.body.userId, 10)
  const missedMinutes = parseInt(req.body && req.body.missedMinutes, 10)
  if (!userId || !missedMinutes || missedMinutes < 1 || missedMinutes > 1440) {
    return res.status(400).json({ error: 'Укажите срок в минутах от 1 до 1440' })
  }
  try {
    const viewer = await dbPool.query(
      `SELECT u.department_id, p.name AS position_name, r.name AS role_name,
              EXISTS (SELECT 1 FROM departments d WHERE d.head_user_id = u.id) AS heads_department
       FROM users u
       LEFT JOIN positions p ON p.id = u.position_id
       LEFT JOIN roles r ON r.id = u.role_id
       WHERE u.id = $1`,
      [userId]
    )
    if (!canEditMissedMinutes(viewer.rows[0])) {
      return res.status(403).json({ error: 'Срок на пропущенный задаёт руководитель' })
    }
    await dbPool.query(
      'UPDATE telephony_day_settings SET missed_minutes = $1 WHERE id = 1',
      [missedMinutes]
    )
    res.json({ missedMinutes })
  } catch (error) {
    console.error('Ошибка срока пропущенного:', error)
    res.status(500).json({ error: 'Не удалось сохранить срок' })
  }
})

app.put('/api/telephony-talk-marks', async (req, res) => {
  const userId = parseInt(req.body && req.body.userId, 10)
  const shortSeconds = parseInt(req.body && req.body.shortSeconds, 10)
  const longSeconds = parseInt(req.body && req.body.longSeconds, 10)
  if (!userId) return res.status(400).json({ error: 'Не указан сотрудник' })
  try {
    const saved = await saveTalkMarks(dbPool, userId, shortSeconds, longSeconds)
    if (saved.error) return res.status(saved.status).json({ error: saved.error })
    res.json(saved)
  } catch (error) {
    console.error('Ошибка порога разговора:', error)
    res.status(500).json({ error: 'Не удалось сохранить порог' })
  }
})

app.put('/api/telephony-silence', async (req, res) => {
  const userId = parseInt(req.body && req.body.userId, 10)
  const scope = req.body && req.body.scope
  const departmentId = parseInt(req.body && req.body.departmentId, 10)
  const raw = req.body ? req.body.silenceDays : undefined
  const clearing = raw === null || raw === ''
  const silenceDays = clearing ? null : parseInt(raw, 10)
  if (!userId || !['user', 'department', 'default'].includes(scope)) {
    return res.status(400).json({ error: 'Не указано, чей срок сохранять' })
  }
  if (scope === 'default' && clearing) {
    return res.status(400).json({ error: 'Общий срок нельзя очистить' })
  }
  if (!clearing && (!silenceDays || silenceDays < 1 || silenceDays > 365)) {
    return res.status(400).json({ error: 'Укажите срок в днях от 1 до 365' })
  }

  try {
    const viewerResult = await dbPool.query(
      `SELECT u.department_id, p.name AS position_name, r.name AS role_name,
              EXISTS (SELECT 1 FROM departments d WHERE d.head_user_id = u.id) AS heads_department
       FROM users u
       LEFT JOIN positions p ON p.id = u.position_id
       LEFT JOIN roles r ON r.id = u.role_id
       WHERE u.id = $1`,
      [userId]
    )
    const viewer = viewerResult.rows[0]
    if (!viewer) {
      return res.status(404).json({ error: 'Пользователь не найден' })
    }

    if (scope === 'default') {
      if (!canEditSilenceDefault(viewer)) {
        return res.status(403).json({ error: 'Общий срок задаёт администратор или директор' })
      }
      await dbPool.query(
        'UPDATE telephony_day_settings SET silence_days = $1 WHERE id = 1',
        [silenceDays]
      )
      return res.json({ silenceDays, scope })
    }

    if (scope === 'department') {
      const headed = await headedDepartmentIds(dbPool, userId, viewer)
      if (!departmentId || !headed.has(departmentId)) {
        return res.status(403).json({ error: 'Срок отдела задаёт его руководитель' })
      }
      await dbPool.query('UPDATE departments SET silence_days = $1 WHERE id = $2', [
        silenceDays,
        departmentId,
      ])
      return res.json({ silenceDays, scope, departmentId })
    }

    await dbPool.query(
      `INSERT INTO calls_settings_users (user_id, silence_days)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET silence_days = EXCLUDED.silence_days`,
      [userId, silenceDays]
    )
    res.json({ silenceDays, scope })
  } catch (error) {
    console.error('Ошибка срока «пора позвонить»:', error)
    res.status(500).json({ error: 'Не удалось сохранить срок' })
  }
})

app.put('/api/telephony-work-hours', async (req, res) => {
  const userId = parseInt(req.body && req.body.userId, 10)
  const scope = req.body && req.body.scope
  const departmentId = parseInt(req.body && req.body.departmentId, 10)
  const clearing =
    scope === 'department' &&
    (req.body.workStart === null || req.body.workStart === '') &&
    (req.body.workEnd === null || req.body.workEnd === '')
  const workStart = clearing ? null : normalizeClock(req.body && req.body.workStart)
  const workEnd = clearing ? null : normalizeClock(req.body && req.body.workEnd)
  if (!userId || !['department', 'default'].includes(scope)) {
    return res.status(400).json({ error: 'Не указано, чьи рабочие часы сохранять' })
  }
  if (!clearing && (!workStart || !workEnd || workEnd <= workStart)) {
    return res.status(400).json({ error: 'Укажите окно: конец позже начала, например 09:00 и 18:00' })
  }

  try {
    const viewerResult = await dbPool.query(
      `SELECT u.department_id, p.name AS position_name, r.name AS role_name,
              EXISTS (SELECT 1 FROM departments d WHERE d.head_user_id = u.id) AS heads_department
       FROM users u
       LEFT JOIN positions p ON p.id = u.position_id
       LEFT JOIN roles r ON r.id = u.role_id
       WHERE u.id = $1`,
      [userId]
    )
    const viewer = viewerResult.rows[0]
    if (!viewer) {
      return res.status(404).json({ error: 'Пользователь не найден' })
    }

    if (scope === 'default') {
      if (!canEditSilenceDefault(viewer)) {
        return res.status(403).json({ error: 'Общие рабочие часы задаёт администратор или директор' })
      }
      await dbPool.query(
        'UPDATE telephony_day_settings SET work_start = $1::time, work_end = $2::time WHERE id = 1',
        [workStart, workEnd]
      )
      return res.json({ workStart, workEnd, scope })
    }

    const headed = await headedDepartmentIds(dbPool, userId, viewer)
    if (!departmentId || !headed.has(departmentId)) {
      return res.status(403).json({ error: 'Часы отдела задаёт его руководитель' })
    }
    await dbPool.query(
      'UPDATE departments SET work_start = $1::time, work_end = $2::time WHERE id = $3',
      [workStart, workEnd, departmentId]
    )
    res.json({ workStart, workEnd, scope, departmentId })
  } catch (error) {
    console.error('Ошибка рабочих часов:', error)
    res.status(500).json({ error: 'Не удалось сохранить рабочие часы' })
  }
})
const { prepareOriginate } = require('./callOriginate')
const { getCallParty } = require('../asterisk_server/callParty')

app.get('/api/call-party', async (req, res) => {
  const phone = req.query.phone
  if (!phone) {
    return res.status(400).json({ error: 'Не указан номер' })
  }
  try {
    const party = await getCallParty(dbPool, phone)
    res.json(party)
  } catch (error) {
    console.error('Ошибка карточки номера:', error)
    res.status(500).json({ error: 'Не удалось найти номер' })
  }
})

app.post('/api/call-originate', async (req, res) => {
  const userId = parseInt(req.body && req.body.userId, 10)
  const companyId = parseInt(req.body && req.body.companyId, 10)
  const phone = req.body && req.body.phone
  if (!userId || !companyId || !phone) {
    return res.status(400).json({ error: 'Нужны менеджер, компания и номер' })
  }

  try {
    const prepared = await prepareOriginate(dbPool, { userId, companyId, phone })
    if (prepared.error) {
      return res.status(prepared.status).json({ error: prepared.error })
    }
    if (!pbxSocket) {
      return res.status(503).json({
        error: 'АТС сейчас недоступна. Набор не отправлен.',
      })
    }

    const requestId = `crm-${Date.now()}-${userId}`
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        originateWaiters.delete(requestId)
        resolve({
          ok: false,
          message: 'АТС не ответила на набор. Повтор не отправлялся.',
        })
      }, 5000)
      originateWaiters.set(requestId, (payload) => {
        clearTimeout(timer)
        resolve(payload)
      })
      try {
        pbxSocket.emit('originate_call', {
          requestId,
          extension: prepared.extension,
          stationNumber: prepared.stationNumber,
        })
      } catch (emitError) {
        clearTimeout(timer)
        originateWaiters.delete(requestId)
        resolve({
          ok: false,
          message: 'Не удалось передать набор на АТС.',
        })
      }
    })

    if (!result.ok) {
      return res.status(502).json({ error: result.message })
    }
    res.json({ ok: true, message: result.message })
  } catch (error) {
    console.error('Ошибка набора из CRM:', error)
    res.status(500).json({ error: 'Не удалось подготовить набор' })
  }
})

const {
  canViewCallStats,
  canGrantCallStats,
  getCallStats,
  listStatsPeople,
  setCallStatsAccess,
  loadViewer: loadStatsViewer,
} = require('./callStats')

app.get('/api/call-stats/access/:userId', async (req, res) => {
  const userId = parseInt(req.params.userId, 10)
  if (!userId) return res.status(400).json({ error: 'Не указан пользователь' })
  try {
    await require('../asterisk_server/callCardStore').ensureCallCardSchema(dbPool)
    const viewer = await loadStatsViewer(dbPool, userId)
    res.json({
      canView: canViewCallStats(viewer),
      canGrant: canGrantCallStats(viewer),
    })
  } catch (error) {
    console.error('Ошибка доступа к статистике:', error)
    res.status(500).json({ error: 'Не удалось проверить доступ' })
  }
})

app.get('/api/call-stats/people/:editorId', async (req, res) => {
  const editorId = parseInt(req.params.editorId, 10)
  if (!editorId) return res.status(400).json({ error: 'Не указан пользователь' })
  try {
    const result = await listStatsPeople(dbPool, editorId)
    if (result.error) return res.status(result.status).json({ error: result.error })
    res.json(result.people)
  } catch (error) {
    console.error('Ошибка списка доступа к статистике:', error)
    res.status(500).json({ error: 'Не удалось собрать список' })
  }
})

app.put('/api/call-stats/access', async (req, res) => {
  const editorId = parseInt(req.body && req.body.editorId, 10)
  const userId = parseInt(req.body && req.body.userId, 10)
  if (!editorId || !userId || typeof req.body.showCallStats !== 'boolean') {
    return res.status(400).json({ error: 'Нужны руководитель, сотрудник и галочка' })
  }
  try {
    const result = await setCallStatsAccess(dbPool, {
      editorId,
      userId,
      showCallStats: req.body.showCallStats,
    })
    if (result.error) return res.status(result.status).json({ error: result.error })
    res.json(result)
  } catch (error) {
    console.error('Ошибка галочки статистики:', error)
    res.status(500).json({ error: 'Не удалось сохранить доступ' })
  }
})

app.get('/api/call-stats/:userId', async (req, res) => {
  const userId = parseInt(req.params.userId, 10)
  if (!userId) return res.status(400).json({ error: 'Не указан пользователь' })
  try {
    const stats = await getCallStats(dbPool, userId, req.query.from, req.query.to)
    if (stats.error) return res.status(stats.status).json({ error: stats.error })
    res.json(stats)
  } catch (error) {
    console.error('Ошибка статистики звонков:', error)
    res.status(500).json({ error: 'Не удалось собрать статистику' })
  }
})

app.get('/api/call-day/:userId', async (req, res) => {
  const userId = parseInt(req.params.userId, 10)
  const managerId = parseInt(req.query.managerId, 10)
  if (!userId) {
    return res.status(400).json({ error: 'Не указан менеджер' })
  }

  try {
    const target = managerId || userId
    if (!(await canViewManagerDay(dbPool, userId, target))) {
      return res.status(403).json({ error: 'День этого менеджера смотрит руководитель его отдела' })
    }
    const day = await getCallDay(dbPool, target)
    if (target !== userId) {
      const own = await getCallDay(dbPool, userId)
      day.canEditMissedMinutes = own.canEditMissedMinutes
      day.canEditSilenceDefault = own.canEditSilenceDefault
      day.canEditWorkDefault = own.canEditWorkDefault
      day.ownSilenceDays = own.ownSilenceDays
      day.silenceDefaultDays = own.silenceDefaultDays
      day.silenceDepartments = own.silenceDepartments
      day.workDefaultStart = own.workDefaultStart
      day.workDefaultEnd = own.workDefaultEnd
      day.workDepartments = own.workDepartments
      day.workStart = own.workStart
      day.workEnd = own.workEnd
      day.workSource = own.workSource
      day.missedMinutes = own.missedMinutes
      day.shortSeconds = own.shortSeconds
      day.longSeconds = own.longSeconds
    }
    day.viewedUserId = target
    day.managers = await listDayManagers(dbPool, userId)
    res.json(day)
  } catch (error) {
    console.error('Ошибка списка дел на день:', error)
    res.status(500).json({ error: 'Ошибка сервера', details: error.message })
  }
})

app.put('/api/call-reminders/:id', async (req, res) => {
  const reminderId = parseInt(req.params.id, 10)
  const editorId = parseInt(req.body && req.body.userId, 10)
  if (!reminderId || !editorId) {
    return res.status(400).json({ error: 'Нужны дело и сотрудник' })
  }
  try {
    const { updateCallReminder } = require('./callFollowup')
    const saved = await updateCallReminder(dbPool, reminderId, editorId, {
      comment: req.body.comment,
      dateTime: req.body.dateTime,
      assigneeId: parseInt(req.body.assigneeId, 10) || null,
      completed: req.body.completed === true,
    })
    if (saved.error) return res.status(saved.status).json({ error: saved.error })
    res.json(saved)
  } catch (error) {
    console.error('Ошибка правки напоминания:', error)
    res.status(500).json({ error: 'Не удалось сохранить дело' })
  }
})

app.post('/api/call-notes', async (req, res) => {
  const userId = parseInt(req.body && req.body.userId, 10)
  const companyId = parseInt(req.body && req.body.companyId, 10)
  try {
    const { createCallNote } = require('./callFollowup')
    const created = await createCallNote(dbPool, {
      userId,
      companyId,
      comment: req.body && req.body.comment,
      dateTime: req.body && req.body.dateTime,
      assigneeId: parseInt(req.body && req.body.assigneeId, 10) || null,
    })
    if (created.error) return res.status(created.status).json({ error: created.error })
    res.json(created)
  } catch (error) {
    console.error('Ошибка заметки к звонку:', error)
    res.status(500).json({ error: 'Не удалось записать заметку' })
  }
})

// История звонков компании в обе стороны.
// Номер компании и телефоны контактов сравниваются в одном виде.
// Внутренние разговоры сотрудников в эту ленту не попадают.
const companyCallsSql = `
  WITH company_phones AS (
    SELECT DISTINCT ON (key)
      key,
      dealer_id,
      contact_name
    FROM (
      SELECT
        phone_key(dpn.phone_number) AS key,
        d.id AS dealer_id,
        NULLIF(btrim(concat_ws(' ', d.last_name, d.first_name, d.middle_name)), '') AS contact_name,
        1 AS rank
      FROM dealers d
      JOIN dealer_phone_numbers dpn ON dpn.dealer_id = d.id
      WHERE d.company_id = $1
      UNION ALL
      SELECT
        phone_key(pnc.phone_number),
        NULL,
        NULL,
        2
      FROM phone_numbers_companies pnc
      WHERE pnc.company_id = $1
    ) raw_phones
    WHERE key IS NOT NULL AND length(key) > 5
    ORDER BY key, rank, dealer_id NULLS LAST
  ),
  matched AS (
    SELECT
      c.id,
      c.caller_number,
      c.receiver_number,
      c.accepted_at,
      c.status,
      c.purpose_id,
      c.description,
      c.outcome,
      c.reminder_id,
      c.task_id,
      c.updated_at,
      c.extension,
      c.talk_seconds,
      c.recording_path,
      CASE
        WHEN c.direction IN ('incoming', 'outgoing') THEN c.direction
        WHEN caller_phone.key IS NOT NULL THEN 'incoming'
        ELSE 'outgoing'
      END AS call_direction,
      COALESCE(caller_phone.dealer_id, receiver_phone.dealer_id) AS dealer_id,
      COALESCE(caller_phone.contact_name, receiver_phone.contact_name) AS contact_name,
      phone_key(
        CASE
          WHEN (
            CASE
              WHEN c.direction IN ('incoming', 'outgoing') THEN c.direction
              WHEN caller_phone.key IS NOT NULL THEN 'incoming'
              ELSE 'outgoing'
            END
          ) = 'outgoing' THEN c.receiver_number
          ELSE c.caller_number
        END
      ) AS external_number,
      CASE
        WHEN NULLIF(btrim(c.extension), '') IS NOT NULL THEN c.extension
        WHEN (
          CASE
            WHEN c.direction IN ('incoming', 'outgoing') THEN c.direction
            WHEN caller_phone.key IS NOT NULL THEN 'incoming'
            ELSE 'outgoing'
          END
        ) = 'incoming' THEN c.receiver_number
        ELSE c.caller_number
      END AS manager_number
    FROM calls c
    LEFT JOIN company_phones caller_phone
      ON caller_phone.key = phone_key(c.caller_number)
    LEFT JOIN company_phones receiver_phone
      ON receiver_phone.key = phone_key(c.receiver_number)
    WHERE (caller_phone.key IS NOT NULL OR receiver_phone.key IS NOT NULL)
      AND COALESCE(c.direction, '') <> 'internal'
  )
`

app.get('/api/company-calls/:companyId', async (req, res) => {
  const companyId = parseInt(req.params.companyId, 10)
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1)
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50)

  if (!companyId) {
    return res.status(400).json({ error: 'Не указана компания' })
  }

  try {
    const offset = (page - 1) * limit

    const query = `
      ${companyCallsSql}
      SELECT
        m.id,
        m.caller_number,
        m.receiver_number,
        m.external_number,
        m.accepted_at,
        m.status,
        m.call_direction AS direction,
        m.talk_seconds,
        m.recording_path,
        (m.recording_path IS NOT NULL AND btrim(m.recording_path) <> '') AS has_recording,
        m.purpose_id,
        m.description,
        m.outcome,
        m.reminder_id,
        m.task_id,
        m.updated_at,
        cp.name AS purpose_name,
        cp.description AS purpose_description,
        m.dealer_id,
        COALESCE(m.contact_name, companies.name_companies) AS contact_name,
        CASE
          WHEN m.call_direction = 'outgoing' THEN manager.manager_name
          ELSE COALESCE(m.contact_name, companies.name_companies)
        END AS caller_name,
        CASE
          WHEN m.call_direction = 'outgoing' THEN COALESCE(m.contact_name, companies.name_companies)
          ELSE manager.manager_name
        END AS receiver_name,
        manager.manager_user_id AS receiver_user_id,
        manager.manager_name,
        manager.manager_user_id,
        manager.manager_department_id,
        r.title AS reminder_title,
        r.comment AS reminder_comment,
        r.date_time AS reminder_date,
        NULLIF(btrim(concat_ws(' ', reminder_executor.last_name, reminder_executor.first_name, reminder_executor.middle_name)), '') AS reminder_executor_name,
        reminder_executor.id AS reminder_executor_id,
        t.title AS task_title,
        t.description AS task_description,
        t.status AS task_status,
        NULLIF(btrim(concat_ws(' ', task_creator.last_name, task_creator.first_name, task_creator.middle_name)), '') AS task_creator_name,
        task_creator.id AS task_creator_id,
        COALESCE(
          (
            SELECT STRING_AGG(
              concat_ws(' ', task_executors.last_name, task_executors.first_name, task_executors.middle_name),
              ', '
            )
            FROM task_assignments ta
            JOIN users task_executors ON ta.user_id = task_executors.id
            WHERE ta.task_id = t.id
          ),
          'Не назначен'
        ) AS task_executors_names
      FROM matched m
      LEFT JOIN companies ON companies.id = $1
      LEFT JOIN call_purposes cp ON m.purpose_id = cp.id
      LEFT JOIN LATERAL (
        SELECT
          u.id AS manager_user_id,
          u.department_id AS manager_department_id,
          NULLIF(btrim(concat_ws(' ', u.last_name, u.first_name, u.middle_name)), '') AS manager_name
        FROM user_phones up
        JOIN users u ON u.id = up.user_id
        WHERE phone_key(up.phone_number) = phone_key(m.manager_number)
        ORDER BY u.id
        LIMIT 1
      ) manager ON true
      LEFT JOIN reminders r ON m.reminder_id = r.id
      LEFT JOIN users reminder_executor ON r.user_id = reminder_executor.id
      LEFT JOIN tasks t ON m.task_id = t.id
      LEFT JOIN users task_creator ON t.created_by = task_creator.id
      ORDER BY m.accepted_at DESC NULLS LAST, m.id DESC
      LIMIT $2 OFFSET $3
    `

    const result = await dbPool.query(query, [companyId, limit, offset])
    const viewerId = parseInt(req.query.userId, 10)
    try {
      await decorateCompanyCalls(dbPool, viewerId, result.rows)
    } catch (decorateError) {
      console.error('Ошибка отметки записи:', decorateError.message)
      result.rows.forEach((row) => {
        delete row.recording_path
        delete row.manager_department_id
      })
    }

    const countResult = await dbPool.query(
      `${companyCallsSql} SELECT COUNT(*) FROM matched`,
      [companyId]
    )
    const nextSteps = await dbPool.query(
      `SELECT r.id, r.date_time, r.comment, r.title,
              NULLIF(btrim(concat_ws(' ', u.last_name, u.first_name)), '') AS manager_name,
              NULLIF(btrim(concat_ws(' ', prev.last_name, prev.first_name)), '') AS handed_from_name
       FROM reminders r
       LEFT JOIN users u ON u.id = r.user_id
       LEFT JOIN users prev ON prev.id = r.handed_from_user_id
       WHERE r.company_id = $1
         AND r.type_reminders = 'call'
         AND COALESCE(r.is_completed, false) = false
       ORDER BY r.date_time`,
      [companyId]
    )

    res.json({
      data: result.rows,
      nextSteps: nextSteps.rows,
      total: parseInt(countResult.rows[0].count, 10),
      page,
      limit,
    })
  } catch (error) {
    console.error('Ошибка при получении истории звонков компании:', error)
    res.status(500).json({ error: 'Ошибка сервера', details: error.message })
  }
})

// Получение всех сотрудников, которые есть в звонках (для фильтров)
app.get('/api/calls-employees', async (req, res) => {
  try {
    const query = `
      SELECT DISTINCT
        u.id,
        u.first_name,
        u.middle_name,
        u.last_name,
        p.name as position_name,
        d.name as department_name
      FROM users u
      LEFT JOIN positions p ON u.position_id = p.id
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE u.id IN (
        SELECT DISTINCT user_id FROM user_phones WHERE user_id IS NOT NULL
        UNION
        SELECT DISTINCT user_id FROM call_processing_logs WHERE user_id IS NOT NULL
      )
      ORDER BY u.last_name, u.first_name
    `

    const result = await dbPool.query(query)
    res.json(result.rows)
  } catch (error) {
    console.error('Ошибка при получении сотрудников из звонков:', error)
    res.status(500).json({ error: 'Ошибка сервера' })
  }
})
