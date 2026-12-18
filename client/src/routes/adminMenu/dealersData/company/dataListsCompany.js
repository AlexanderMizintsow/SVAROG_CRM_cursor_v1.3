// Отрасль
export const industriesList = ['Дилер', 'Дистрибьютор', 'Строительство']

// Возможные статусы компании
export const companyStatusOptions = [
  'Покупатели в работе',
  'Уснувшие',
  'Отвал',
  'Холдинг',
  'Потенциальные',
]

// Договор
export const contractsList = [
  'Дилерский',
  'Договор поставки',
  'Договор подряда',
  'Договор поручительства',
]

// Сопутствующая деятельность
export const relatedActivities = [
  'Двери металлические',
  'Двери межкомнатные',
  'Жалюзи',
  'Потолки',
  'Ремонт',
]

// Статус
export const documentTransferOptions = [
  'Логистика',
  'Коммерция',
  'ЭДО',
  'Не передается',
]

// Куда менеджеру писать важное. Можно несколько каналов.
export const notificationMethodsOptions = [
  'Почта',
  'SMS',
  'Телефон',
  'Telegram',
  'WhatsApp',
  'Viber',
  'Макс',
  'VK',
]

// Аккаунт компании: ссылка или ник. Не путать с «куда писать важное».
export const socialNetworksOptions = [
  'VK',
  'Telegram',
  'WhatsApp',
  'Viber',
  'Макс',
  'Instagram',
  'YouTube',
  'Facebook',
  'LinkedIn',
  'Twitter',
]

export const optionsWithCurrent = (options, current) => {
  if (!current || options.includes(current)) return options
  return [...options, current]
}
