require('dotenv').config()
const express = require('express')
const Firebird = require('node-firebird')
const cors = require('cors')
const StatisticsController = require('./controllers/statisticsController_new')
const { registerApprovalOrderCheck } = require('./approvalOrderCheck')
const app = express()
const port = process.env.PORT || 5005

app.use(cors())
app.use(express.json())

const dbOptions = {
  host: process.env.DB_HOST, // или 'localhost'
  port: process.env.DB_PORT,
  database: process.env.DB_DATABASE,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  lowercase_keys: false,
  role: null,
  pageSize: 4096,
  encoding: 'UTF8',
}

// Функция для получения настроек БД по году
function getDbOptions(year) {
  if (!year) return dbOptions // если год не указан - используем БД по умолчанию

  const yearDbVar = `DB_DATABASE_${year}`
  if (process.env[yearDbVar]) {
    return {
      ...dbOptions,
      database: process.env[yearDbVar],
    }
  }
  return dbOptions // если для указанного года нет отдельной переменной - используем БД по умолчанию
}

// Создаем экземпляр контроллера статистики
const statisticsController = new StatisticsController(dbOptions, getDbOptions)

// Новый маршрут для получения наименований элементов в заказе
app.get('/app/order/items/:orderNo/:inn/:year?', (req, res) => {
  const orderNo = req.params.orderNo
  const inn = req.params.inn
  const year = req.params.year // может быть undefined

  // Получаем настройки БД в зависимости от года
  const currentDbOptions = getDbOptions(year)

  Firebird.attach(currentDbOptions, (err, db) => {
    if (err) {
      console.error(err)
      return res.status(500).json({ message: 'Ошибка подключения к базе данных' })
    }

    console.log(
      `Executing query with ORDERNO: ${orderNo}, INN: ${inn}, YEAR: ${year || 'default (2026)'}`
    )

    const query = `
      SELECT oi.name 
      FROM orders o 
      JOIN customers c ON c.customerid = o.customerid 
      JOIN contragents ca ON ca.contragid = c.contragid 
      JOIN orderitems oi ON o.orderid = oi.orderid 
      WHERE o.AGREEMENTNO = ? AND ca.INN = ? AND oi.name <> 'goods'
      ORDER BY oi.name
    `

    db.query(query, [orderNo, inn], (err, result) => {
      if (err) {
        console.error('Database query error:', err)
        return res.status(500).json({ message: 'Ошибка выполнения запроса' })
      }

      if (result.length === 0) {
        return res.status(200).json({ message: 'Данный заказ не был найден.' })
      }
      console.log(result)

      res.json({ result })

      db.detach()
    })
  })
})

// Новый маршрут для получения TOTALPRICE из заказа
app.get('/app/totalprice/:orderNo/:inn/:isButton?', (req, res) => {
  const orderNo = req.params.orderNo.replace(/^0+/, '')
  const inn = req.params.inn
  const isButton = req.params.isButton === 'true' // Преобразование строки в булевый тип

  Firebird.attach(dbOptions, (err, db) => {
    if (err) {
      console.error(err)
      return res.status(500).json({ message: 'Ошибка подключения к базе данных' })
    }

    let query
    const queryParams = [`%${orderNo}%`, inn] // По умолчанию для частичного совпадения

    if (isButton) {
      // Если isButton true, то используем полное совпадение
      query = `
        SELECT o.TOTALPRICE, o.ORDERNO  
        FROM orders o 
        JOIN customers c ON c.customerid = o.customerid 
        JOIN contragents ca ON ca.contragid = c.contragid 
        WHERE UPPER(o.ORDERNO) = UPPER(?) 
        AND ca.INN = ?
        AND o.deleted = 0`
      queryParams[0] = orderNo // Изменяем на полное совпадение
    } else {
      // Частичное совпадение
      query = `
        SELECT o.TOTALPRICE, o.ORDERNO  
        FROM orders o 
        JOIN customers c ON c.customerid = o.customerid 
        JOIN contragents ca ON ca.contragid = c.contragid 
        WHERE UPPER(o.ORDERNO) LIKE UPPER(?) 
        AND ca.INN = ?
        AND o.deleted = 0`
    }

    db.query(query, queryParams, (err, result) => {
      if (err) {
        console.error(err)
        return res.status(500).json({ message: 'Ошибка выполнения запроса' })
      }

      if (result.length === 0) {
        return res.status(404).json({ message: 'Заказ или контрагент не найден' })
      }

      console.log(`Найдено заказов: ${result.length}`)
      if (result.length > 1) {
        // Если найдено несколько заказов
        return res.json(result)
      }

      // Если найден только один заказ
      const totalPrice = result[0].TOTALPRICE
      res.json({ totalPrice })
    })
  })
})

// Маршрут для поиска материалов в заказах (оптимизированный)
app.post('/app/statistics/orders-with-materials', async (req, res) => {
  try {
    const result = await statisticsController.getOrdersWithMaterials(req.body)
    res.json({ result })
  } catch (error) {
    console.error('Orders with materials error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Старая логика - полные заказы со всеми данными
app.post('/app/statistics/full-orders-with-materials', async (req, res) => {
  try {
    const result = await statisticsController.getFullOrdersWithMaterials(req.body)
    res.json({ result })
  } catch (error) {
    console.error('Full orders with materials error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Новая оптимизированная логика - только заказы без материалов
app.post('/app/statistics/full-orders-data', async (req, res) => {
  try {
    const result = await statisticsController.getFullOrdersData(req.body)
    res.json({ result })
  } catch (error) {
    console.error('Full orders data error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для получения общей статистики поиска (быстрый)
app.post('/app/statistics/search-summary', async (req, res) => {
  try {
    const result = await statisticsController.getSearchSummary(req.body)
    res.json({ result })
  } catch (error) {
    console.error('Search summary error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для получения статистики по материалам
app.post('/app/statistics/materials-summary', async (req, res) => {
  try {
    const result = await statisticsController.getMaterialsSummary(req.body)
    res.json({ result })
  } catch (error) {
    console.error('Materials summary error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для получения списка заказов (оптимизированный)
app.post('/app/statistics/orders-list', async (req, res) => {
  try {
    const result = await statisticsController.getOrdersList(req.body)
    res.json({ result })
  } catch (error) {
    console.error('Orders list error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для получения детальной информации по заказу
app.post('/app/statistics/order-details/:orderId', async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId)
    const result = await statisticsController.getOrderDetails(orderId, req.body)
    res.json({ result })
  } catch (error) {
    console.error('Order details error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для получения материалов конкретного заказа (для раскрытия)
app.post('/app/statistics/order-materials/:orderId', async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId)
    const filters = req.body || {}
    const result = await statisticsController.getOrderMaterials(orderId, filters)
    res.json({ success: true, data: result })
  } catch (error) {
    console.error('Order materials error:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

// Маршрут для получения статистики по материалам конкретного заказа (отдельный эндпоинт)
app.post('/app/statistics/order-materials-summary/:orderId', async (req, res) => {
  try {
    const orderId = parseInt(req.params.orderId)
    const result = await statisticsController.getOrderMaterialsSummary(orderId, req.body)
    res.json({ result })
  } catch (error) {
    console.error('Order materials summary error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для поиска заказов по номеру (мини-окошко)
app.post('/app/statistics/search-orders', async (req, res) => {
  try {
    const { orderNumber, ...filters } = req.body
    const result = await statisticsController.searchOrdersByNumber(orderNumber, filters)
    res.json({ result })
  } catch (error) {
    console.error('Orders search error:', error)
    res.status(500).json({ message: error.message })
  }
})

// Маршрут для получения списка типов товаров
app.get('/app/statistics/stuff-types/:year?', async (req, res) => {
  try {
    const year = req.params.year
    const result = await statisticsController.getStuffTypes(year)
    res.json({ result })
  } catch (error) {
    console.error('Stuff types error:', error)
    res.status(500).json({ message: error.message })
  }
})

const { loadCatalogs, searchOrders, searchMaterials, withDb, attach, assertPeriod, normalizeBody } = require('./controllers/orderSampleController')

const SEARCH_COOLDOWN_MS = 10000
const searchFinishedAt = new Map()
const searchInFlight = new Set()

const searchUserKey = (req) => {
  const userId = Number(req.body?.userId)
  if (Number.isInteger(userId) && userId > 0) return `user:${userId}`
  return `ip:${req.ip || 'unknown'}`
}

// Выборка заказов по параметрам изделия
app.get('/app/order-sample/catalogs/:year?', async (req, res) => {
  try {
    const options = getDbOptions(req.params.year)
    const result = await withDb(options, (db) => loadCatalogs(db))
    res.json({ result })
  } catch (error) {
    console.error('Order sample catalogs error:', error)
    res.status(500).json({ message: 'Не удалось прочитать справочники Альтавин' })
  }
})

const runOrderSampleSearch = async (req, res, searchFn) => {
  const key = searchUserKey(req)
  try {
    assertPeriod(normalizeBody(req.body || {}))
  } catch (error) {
    return res.status(error.status || 400).json({ message: error.message })
  }

  if (searchInFlight.has(key)) {
    return res.status(429).json({ message: 'Поиск уже выполняется' })
  }
  const waitMs = SEARCH_COOLDOWN_MS - (Date.now() - (searchFinishedAt.get(key) || 0))
  if (waitMs > 0) {
    return res.status(429).json({
      message: `Следующий поиск можно запустить через ${Math.ceil(waitMs / 1000)} с`,
    })
  }

  let db = null
  let closed = false
  const stop = () => {
    if (closed) return
    closed = true
    if (!db) return
    try {
      db.detach()
    } catch (error) {
      console.error('Order sample detach error:', error)
    }
  }
  res.on('close', () => {
    if (!res.writableEnded) stop()
  })

  searchInFlight.add(key)
  try {
    db = await attach(getDbOptions(req.body?.year))
    if (closed) {
      try {
        db.detach()
      } catch (error) {
        console.error('Order sample detach error:', error)
      }
      return
    }
    const result = await searchFn(db, req.body || {}, () => closed)
    if (closed || res.writableEnded) return
    res.json({ result })
  } catch (error) {
    if (closed || error.cancelled) return
    console.error('Order sample search error:', error)
    if (!res.headersSent) {
      res.status(error.status || 500).json({ message: error.message || 'Ошибка выборки' })
    }
  } finally {
    stop()
    searchInFlight.delete(key)
    searchFinishedAt.set(key, Date.now())
  }
}

app.post('/app/order-sample/search', (req, res) => {
  runOrderSampleSearch(req, res, searchOrders)
})

app.post('/app/order-sample/materials', (req, res) => {
  runOrderSampleSearch(req, res, searchMaterials)
})

registerApprovalOrderCheck(app, getDbOptions)

// Запуск сервера
app.listen(port, () => {
  console.log(`Server running at http://localhost:${port}`)
})
