import { useState, useEffect, useCallback, useMemo } from 'react'
import { API_BASE_URL } from '../../../../../config'
import useUserStore from '../../../../store/userStore'
import './callHistory.scss'

const talkMarkText = {
  short: 'Короткий',
  long: 'Длинный',
}

const CallPlayer = ({ callId, userId }) => {
  const [open, setOpen] = useState(false)
  const [rate, setRate] = useState('1')
  const src = `${API_BASE_URL}5004/api/calls/${callId}/recording?userId=${userId}`

  return (
    <span className="call-player">
      <button type="button" onClick={() => setOpen((value) => !value)}>
        {open ? 'Скрыть запись' : 'Слушать'}
      </button>
      {open ? (
        <>
          <audio
            controls
            src={src}
            onLoadedMetadata={(event) => {
              event.currentTarget.playbackRate = Number(rate)
            }}
          />
          <select
            value={rate}
            aria-label="Скорость"
            onChange={(event) => {
              const next = event.target.value
              setRate(next)
              const audio = event.target.parentElement.querySelector('audio')
              if (audio) audio.playbackRate = Number(next)
            }}
          >
            <option value="1">1×</option>
            <option value="1.5">1.5×</option>
            <option value="2">2×</option>
          </select>
        </>
      ) : null}
    </span>
  )
}

const CallNote = ({ call, userId, onSaved }) => {
  const [text, setText] = useState(call.description || '')
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState(false)

  const save = async () => {
    setSaving(true)
    try {
      await fetch(`${API_BASE_URL}5004/api/calls/${call.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          purpose_id: call.purpose_id || null,
          description: text,
          outcome: call.outcome || null,
          reminder_id: call.reminder_id || null,
          task_id: call.task_id || null,
          user_id: userId,
        }),
      })
      setEditing(false)
      onSaved()
    } finally {
      setSaving(false)
    }
  }

  if (!editing) {
    return (
      <div className="call-note">
        <p className="call-note-text">{call.description || 'Заметки нет'}</p>
        <button type="button" className="call-note-edit" onClick={() => setEditing(true)}>
          Править заметку
        </button>
      </div>
    )
  }

  return (
    <div className="call-note">
      <textarea
        className="call-note-input"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <button type="button" className="call-note-edit" disabled={saving} onClick={save}>
        Сохранить
      </button>
    </div>
  )
}

const getOutcomeText = (outcome) => {
  switch (outcome) {
    case 'success':
      return 'Завершено'
    case 'failed':
      return 'Неудачно'
    case 'postponed':
      return 'Отложено'
    case 'callback':
      return 'Перезвонить'
    case 'send_info':
      return 'Создать задачу'
    default:
      return 'Неизвестно'
  }
}

const getDirectionText = (direction) => {
  if (direction === 'incoming') return 'Входящий'
  if (direction === 'outgoing') return 'Исходящий'
  return ''
}

const getStatusText = (status) => {
  switch (status) {
    case 'accepted':
      return 'Принят'
    case 'missed':
      return 'Пропущен'
    case 'processed':
      return 'Обработан'
    default:
      return 'Неизвестно'
  }
}

const getTaskStatusText = (status) => {
  switch (status) {
    case 'pending':
      return 'В ожидании'
    case 'in_progress':
      return 'В процессе'
    case 'completed':
      return 'Завершена'
    case 'cancelled':
      return 'Отменена'
    case 'on_hold':
      return 'Приостановлена'
    case 'backlog':
      return 'В очереди'
    default:
      return status || 'Неизвестно'
  }
}

const formatTalk = (seconds) => {
  if (seconds === null || seconds === undefined || seconds === '') {
    return 'нет данных'
  }
  const value = Number(seconds)
  if (!Number.isFinite(value)) return 'нет данных'
  if (value < 60) return `${value} с`
  const minutes = Math.floor(value / 60)
  const rest = value % 60
  return rest ? `${minutes} мин ${rest} с` : `${minutes} мин`
}

const callTime = (value) => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : 0
}

const formatDate = (dateString) => {
  const date = new Date(dateString)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('ru-RU', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Samara',
  })
}

const formatTime = (dateString) => {
  const date = new Date(dateString)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/Samara',
  })
}

const dayKey = (dateString) => {
  const date = new Date(dateString)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString('ru-RU', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone: 'Europe/Samara',
  })
}

const todayKey = () => dayKey(new Date().toISOString())

const yesterdayKey = () => {
  const date = new Date()
  date.setDate(date.getDate() - 1)
  return dayKey(date.toISOString())
}

const dayTitle = (dateString) => {
  const key = dayKey(dateString)
  if (key === todayKey()) return 'Сегодня'
  if (key === yesterdayKey()) return 'Вчера'
  const date = new Date(dateString)
  if (Number.isNaN(date.getTime())) return key
  return date.toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/Samara',
  })
}

const personLabel = (call) => {
  if (call.direction === 'outgoing') {
    return call.caller_name || 'менеджер не указан'
  }
  return call.caller_name || 'неизвестно'
}

const CallHistory = ({ companyId }) => {
  const { user } = useUserStore()
  const [calls, setCalls] = useState([])
  const [nextSteps, setNextSteps] = useState([])
  const [noteText, setNoteText] = useState('')
  const [noteWhen, setNoteWhen] = useState('')
  const [loading, setLoading] = useState(true)
  const [openId, setOpenId] = useState(null)
  const [pagination, setPagination] = useState({
    page: 1,
    limit: 10,
    total: 0,
  })

  const fetchCalls = useCallback(
    async (page = 1) => {
      if (!companyId) return
      setLoading(true)
      try {
        const viewer = user?.id ? `&userId=${user.id}` : ''
        const response = await fetch(
          `${API_BASE_URL}5004/api/company-calls/${companyId}?page=${page}&limit=${pagination.limit}${viewer}`
        )
        if (response.ok) {
          const data = await response.json()
          setCalls(data.data)
          setNextSteps(data.nextSteps || [])
          setPagination((prev) => ({
            ...prev,
            page: data.page,
            total: data.total,
          }))
        } else {
          console.error('Ошибка при загрузке истории звонков')
        }
      } catch (error) {
        console.error('Ошибка при загрузке истории звонков:', error)
      } finally {
        setLoading(false)
      }
    },
    [companyId, pagination.limit, user?.id]
  )

  useEffect(() => {
    fetchCalls(pagination.page)
  }, [fetchCalls, pagination.page])

  const groups = useMemo(() => {
    const sortedCalls = [...calls].sort(
      (left, right) => callTime(right.accepted_at) - callTime(left.accepted_at) || right.id - left.id
    )
    const result = []
    const index = new Map()
    sortedCalls.forEach((call) => {
      const key = dayKey(call.accepted_at)
      if (!index.has(key)) {
        const items = []
        index.set(key, items)
        result.push({
          key,
          title: dayTitle(call.accepted_at),
          items,
          sortTime: callTime(call.accepted_at),
        })
      }
      index.get(key).push(call)
    })
    return result.sort((left, right) => right.sortTime - left.sortTime)
  }, [calls])

  const pageCount = Math.ceil(pagination.total / pagination.limit) || 1

  const addNote = async (event) => {
    event.preventDefault()
    if (!user?.id || !noteText.trim()) return
    await fetch(`${API_BASE_URL}5004/api/call-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        companyId,
        comment: noteText.trim(),
        dateTime: noteWhen ? new Date(noteWhen).toISOString() : undefined,
      }),
    })
    setNoteText('')
    setNoteWhen('')
    fetchCalls(pagination.page)
  }

  if (loading) {
    return (
      <div className="call-history-container">
        <p className="call-history-empty">Загрузка истории…</p>
      </div>
    )
  }

  return (
    <div className="call-history-container">
      {nextSteps.length ? (
        <div className="call-next-steps">
          {nextSteps.map((step) => (
            <div key={step.id} className="call-next-step">
              <strong>Перезвонить</strong>
              <span>
                {step.date_time
                  ? new Date(step.date_time).toLocaleString('ru-RU')
                  : 'время не задано'}
              </span>
              {step.manager_name ? <span>{step.manager_name}</span> : null}
              {step.handed_from_name ? <span>от {step.handed_from_name}</span> : null}
              {step.comment ? <span>{step.comment}</span> : null}
            </div>
          ))}
        </div>
      ) : null}

      <form className="call-next-form" onSubmit={addNote}>
        <input
          value={noteText}
          onChange={(event) => setNoteText(event.target.value)}
          placeholder="Заметка или перезвон без звонка"
        />
        <input
          type="datetime-local"
          value={noteWhen}
          onChange={(event) => setNoteWhen(event.target.value)}
        />
        <button type="submit">Записать</button>
      </form>

      {calls.length === 0 ? (
        <p className="call-history-empty">Звонков пока нет. Перезвон можно записать сверху.</p>
      ) : (
        <div className="call-timeline">
          {groups.map((group) => (
            <section key={group.key} className="call-day">
              <h4 className="call-day-title">{group.title}</h4>
              {group.items.map((call) => {
                const open = openId === call.id
                return (
                  <article
                    key={call.id}
                    className={`call-row${open ? ' is-open' : ''}${
                      call.status === 'missed' ? ' is-missed' : ''
                    }`}
                  >
                    <button
                      type="button"
                      className="call-row-main"
                      onClick={() => setOpenId(open ? null : call.id)}
                    >
                      <span className="call-row-time">{formatTime(call.accepted_at)}</span>
                      <span className="call-row-day">{dayKey(call.accepted_at)}</span>
                      {getDirectionText(call.direction) ? (
                        <span className={`direction-mark direction-mark--${call.direction}`}>
                          {getDirectionText(call.direction)}
                        </span>
                      ) : null}
                      <span className="call-row-number">
                        {call.external_number || call.caller_number || 'без номера'}
                      </span>
                      <span className={`call-status call-status--${call.status || 'unknown'}`}>
                        {getStatusText(call.status)}
                      </span>
                      <span className="call-row-talk">{formatTalk(call.talk_seconds)}</span>
                    </button>

                    {open ? (
                      <div className="call-row-details">
                        <div className="call-detail-line">
                          <span>{call.direction === 'outgoing' ? 'Менеджер' : 'Звонящий'}</span>
                          <strong>{personLabel(call)}</strong>
                        </div>
                        <div className="call-detail-line">
                          <span>{call.direction === 'outgoing' ? 'Контакт' : 'Менеджер'}</span>
                          <strong>
                            {call.receiver_name ||
                              (call.direction === 'outgoing'
                                ? call.contact_name || 'Неизвестно'
                                : 'не указан')}
                          </strong>
                        </div>
                        {call.purpose_name ? (
                          <div className="call-detail-line">
                            <span>Цель</span>
                            <strong>{call.purpose_name}</strong>
                          </div>
                        ) : null}
                        {call.outcome ? (
                          <div className="call-detail-line">
                            <span>Итог</span>
                            <strong>{getOutcomeText(call.outcome)}</strong>
                          </div>
                        ) : null}
                        {talkMarkText[call.talk_mark] ? (
                          <div className="call-detail-line">
                            <span>Разговор</span>
                            <strong>{talkMarkText[call.talk_mark]}</strong>
                          </div>
                        ) : null}
                        {call.reminder_id ? (
                          <div className="call-extra">
                            Напоминание: {call.reminder_title || 'без названия'}
                            {call.reminder_executor_name
                              ? ` · ${call.reminder_executor_name}`
                              : ''}
                            {call.reminder_date ? ` · ${formatDate(call.reminder_date)}` : ''}
                          </div>
                        ) : null}
                        {call.task_id ? (
                          <div className="call-extra">
                            Задача: {call.task_title || 'без названия'} ·{' '}
                            {getTaskStatusText(call.task_status)}
                            {call.task_executors_names ? ` · ${call.task_executors_names}` : ''}
                          </div>
                        ) : null}
                        {call.can_play && user?.id ? (
                          <CallPlayer callId={call.id} userId={user.id} />
                        ) : call.has_recording ? (
                          <span className="call-recording" title="Файл лежит на АТС">
                            Запись есть
                          </span>
                        ) : null}
                        <CallNote
                          call={call}
                          userId={user?.id}
                          onSaved={() => fetchCalls(pagination.page)}
                        />
                      </div>
                    ) : null}
                  </article>
                )
              })}
            </section>
          ))}
        </div>
      )}

      {pagination.total > pagination.limit ? (
        <div className="call-pager">
          <button
            type="button"
            disabled={pagination.page <= 1}
            onClick={() => setPagination((prev) => ({ ...prev, page: prev.page - 1 }))}
          >
            Назад
          </button>
          <span>
            {pagination.page} / {pageCount}
          </span>
          <button
            type="button"
            disabled={pagination.page >= pageCount}
            onClick={() => setPagination((prev) => ({ ...prev, page: prev.page + 1 }))}
          >
            Дальше
          </button>
        </div>
      ) : null}
    </div>
  )
}

export default CallHistory
