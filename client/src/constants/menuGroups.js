export const MENU_GROUPS = [
  {
    key: 'main',
    title: 'Меню',
    hint: 'Менеджер задач, обращения, рабочие группы, бизнес-процессы',
  },
  {
    key: 'admin',
    title: 'Администратор',
    hint: 'Аккаунты, данные, права. Роль администратора видит всегда',
  },
  {
    key: 'crm',
    title: 'CRM',
    hint: 'Дилеры, поставщики, телефония, маркетинг, конкуренты',
  },
  {
    key: 'personnel',
    title: 'Администрирование персонала',
    hint: 'Календарь статусов. Руководитель отдела видит всегда',
  },
  {
    key: 'references',
    title: 'Справочники',
    hint: 'База знаний, выборка заказов, иерархия, редактор ручек',
  },
  {
    key: 'statistics',
    title: 'Статистика',
    hint: 'Мониторинг процессов и сервисные рейтинги',
  },
]

export const emptyMenuGroups = () =>
  MENU_GROUPS.reduce((acc, item) => {
    acc[item.key] = false
    return acc
  }, {})

export const fallbackMenuGroups = (roleName) => {
  const groups = emptyMenuGroups()
  const isAdmin = roleName === 'Администратор'
  const isDirector = roleName === 'Директор'
  const isHead = roleName === 'Руководитель отдела'
  MENU_GROUPS.forEach((item) => {
    if (isAdmin) groups[item.key] = true
    else if (item.key === 'admin') groups[item.key] = false
    else if (isDirector) groups[item.key] = true
    else if (item.key === 'personnel' && isHead) groups[item.key] = true
    else if (item.key === 'main' || item.key === 'references' || item.key === 'statistics') {
      groups[item.key] = true
    }
  })
  return groups
}
