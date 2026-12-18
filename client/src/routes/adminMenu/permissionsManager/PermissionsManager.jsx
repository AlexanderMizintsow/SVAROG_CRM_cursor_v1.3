import { useEffect, useMemo, useState } from 'react'
import axios from 'axios'
import Toastify from 'toastify-js'
import { API_BASE_URL } from '../../../../config'
import useUserStore from '../../../store/userStore'
import useMenuAccessStore from '../../../store/menuAccessStore'
import { MENU_GROUPS } from '../../../constants/menuGroups'
import './PermissionsManager.scss'

const personName = (user) =>
  [user.last_name, user.first_name, user.middle_name].filter(Boolean).join(' ') ||
  user.username ||
  String(user.id)

const PermissionsManager = () => {
  const { user } = useUserStore()
  const reloadMine = useMenuAccessStore((state) => state.load)
  const [groups, setGroups] = useState([])
  const [departments, setDepartments] = useState([])
  const [users, setUsers] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [query, setQuery] = useState({})
  const [error, setError] = useState('')

  const load = async () => {
    if (!user?.id) return
    setLoading(true)
    setError('')
    try {
      const [settingsRes, deptRes, usersRes] = await Promise.all([
        axios.get(`${API_BASE_URL}5000/api/menu-access/settings/${user.id}`),
        axios.get(`${API_BASE_URL}5000/api/departments`),
        axios.get(`${API_BASE_URL}5000/api/users`),
      ])
      const incoming = Array.isArray(settingsRes.data.groups) ? settingsRes.data.groups : []
      const byKey = Object.fromEntries(incoming.map((item) => [item.key, item]))
      setGroups(
        MENU_GROUPS.map((meta) => ({
          key: meta.key,
          openToAll: Boolean(byKey[meta.key]?.openToAll),
          departmentIds: byKey[meta.key]?.departmentIds || [],
          userIds: byKey[meta.key]?.userIds || [],
        }))
      )
      setDepartments(Array.isArray(deptRes.data) ? deptRes.data : [])
      setUsers(Array.isArray(usersRes.data) ? usersRes.data : [])
    } catch (loadError) {
      console.error(loadError)
      setError(loadError.response?.data?.error || 'Не удалось загрузить настройки доступа')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
  }, [user?.id])

  const usersById = useMemo(() => {
    const map = {}
    users.forEach((item) => {
      map[item.id] = item
    })
    return map
  }, [users])

  const patchGroup = (key, next) => {
    setGroups((current) => current.map((item) => (item.key === key ? { ...item, ...next } : item)))
  }

  const toggleDepartment = (key, departmentId) => {
    const group = groups.find((item) => item.key === key)
    if (!group) return
    const has = group.departmentIds.includes(departmentId)
    patchGroup(key, {
      departmentIds: has
        ? group.departmentIds.filter((id) => id !== departmentId)
        : [...group.departmentIds, departmentId],
    })
  }

  const addUser = (key, userId) => {
    if (!userId) return
    const group = groups.find((item) => item.key === key)
    if (!group || group.userIds.includes(userId)) return
    patchGroup(key, { userIds: [...group.userIds, userId] })
    setQuery((current) => ({ ...current, [key]: '' }))
  }

  const removeUser = (key, userId) => {
    const group = groups.find((item) => item.key === key)
    if (!group) return
    patchGroup(key, { userIds: group.userIds.filter((id) => id !== userId) })
  }

  const save = async () => {
    if (!user?.id) return
    setSaving(true)
    try {
      await axios.put(`${API_BASE_URL}5000/api/menu-access/settings`, {
        userId: user.id,
        groups,
      })
      await reloadMine(user.id, user.role_name)
      Toastify({
        text: 'Доступ к меню сохранён',
        close: true,
        backgroundColor: '#0f766e',
      }).showToast()
    } catch (saveError) {
      Toastify({
        text: saveError.response?.data?.error || 'Не удалось сохранить',
        close: true,
        backgroundColor: '#b91c1c',
      }).showToast()
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return <p className="menu-access-page__status">Загружаем настройки доступа…</p>
  }

  if (error) {
    return <p className="menu-access-page__status menu-access-page__status--error">{error}</p>
  }

  return (
    <div className="menu-access-page">
      <header className="menu-access-page__head">
        <div>
          <h1>Доступ к меню</h1>
          <p>
            Администратор и директор видят все группы, кроме «Администратор» — она всегда у роли
            администратора. Остальным доступ задаётся здесь: всему отделу или отдельным сотрудникам.
          </p>
        </div>
        <button type="button" className="menu-access-page__save" onClick={save} disabled={saving}>
          {saving ? 'Сохраняем…' : 'Сохранить'}
        </button>
      </header>

      <div className="menu-access-page__grid">
        {groups.map((group) => {
          const meta = MENU_GROUPS.find((item) => item.key === group.key)
          const search = (query[group.key] || '').trim().toLowerCase()
          const suggestions = search
            ? users
                .filter((item) => !group.userIds.includes(item.id))
                .filter((item) => personName(item).toLowerCase().includes(search))
                .slice(0, 6)
            : []
          return (
            <article key={group.key} className="menu-access-card">
              <div className="menu-access-card__top">
                <div>
                  <h2>{meta?.title || group.key}</h2>
                  <p>{meta?.hint}</p>
                </div>
                <label className="menu-access-switch">
                  <input
                    type="checkbox"
                    checked={group.openToAll}
                    onChange={(event) => patchGroup(group.key, { openToAll: event.target.checked })}
                  />
                  <span>Всем</span>
                </label>
              </div>

              {group.openToAll ? (
                <p className="menu-access-card__open">Группа открыта всем сотрудникам</p>
              ) : (
                <>
                  <h3>Отделы</h3>
                  <div className="menu-access-card__chips">
                    {departments.length ? (
                      departments.map((department) => {
                        const on = group.departmentIds.includes(department.id)
                        return (
                          <button
                            key={department.id}
                            type="button"
                            className={on ? 'is-on' : ''}
                            onClick={() => toggleDepartment(group.key, department.id)}
                          >
                            {department.name}
                          </button>
                        )
                      })
                    ) : (
                      <span className="menu-access-card__empty">Отделы ещё не заведены</span>
                    )}
                  </div>

                  <h3>Сотрудники</h3>
                  <div className="menu-access-card__people">
                    {group.userIds.map((id) => (
                      <span key={id} className="menu-access-pill">
                        {personName(usersById[id] || { id })}
                        <button type="button" onClick={() => removeUser(group.key, id)} aria-label="Убрать">
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="menu-access-card__search">
                    <input
                      type="search"
                      value={query[group.key] || ''}
                      placeholder="Найти и добавить сотрудника"
                      onChange={(event) =>
                        setQuery((current) => ({ ...current, [group.key]: event.target.value }))
                      }
                    />
                    {suggestions.length ? (
                      <ul>
                        {suggestions.map((item) => (
                          <li key={item.id}>
                            <button type="button" onClick={() => addUser(group.key, item.id)}>
                              {personName(item)}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                </>
              )}
            </article>
          )
        })}
      </div>
    </div>
  )
}

export default PermissionsManager
