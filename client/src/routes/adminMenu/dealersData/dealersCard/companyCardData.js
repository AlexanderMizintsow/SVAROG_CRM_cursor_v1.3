const asArray = (value) => {
  if (Array.isArray(value)) return value
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

const splitFallback = (value) => {
  if (typeof value !== 'string' || !value.trim()) return []
  return value
    .split(', ')
    .map((item) => item.trim())
    .filter(Boolean)
}

export const asTextList = (jsonValue, fallbackStr) => {
  const fromJson = asArray(jsonValue)
    .map((item) => String(item ?? '').trim())
    .filter(Boolean)
  if (fromJson.length) return fromJson
  return splitFallback(fallbackStr)
}

export const formatEventDate = (value) => {
  if (!value) return ''
  const text = String(value)
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10)
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime())) return ''
  const year = parsed.getFullYear()
  const month = String(parsed.getMonth() + 1).padStart(2, '0')
  const day = String(parsed.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export const formatEventDateRu = (value) => {
  const iso = formatEventDate(value)
  if (!iso) return ''
  const [year, month, day] = iso.split('-')
  return `${day}.${month}.${year}`
}

export const socialHref = (networkName, comment) => {
  const text = String(comment || '').trim()
  if (!text) return null
  if (/^https?:\/\//i.test(text)) return text

  const nick = text.replace(/^@/, '').replace(/^\//, '')
  const name = String(networkName || '').toLowerCase()

  if (name.includes('telegram')) return `https://t.me/${nick}`
  if (name === 'vk') return `https://vk.com/${nick}`
  if (name.includes('whatsapp')) {
    const digits = text.replace(/\D/g, '')
    return digits ? `https://wa.me/${digits}` : null
  }
  if (name.includes('viber')) {
    const digits = text.replace(/\D/g, '')
    return digits ? `viber://chat?number=${digits}` : null
  }
  if (name.includes('макс') || name.includes('max')) {
    return /^https?:\/\//i.test(text) ? text : null
  }
  if (name.includes('instagram')) return `https://instagram.com/${nick}`
  if (name.includes('youtube')) return `https://www.youtube.com/${nick}`
  if (name.includes('facebook')) return `https://facebook.com/${nick}`
  if (name.includes('linkedin')) return `https://www.linkedin.com/in/${nick}`
  if (name.includes('twitter')) return `https://x.com/${nick}`
  return null
}

export const parseCompanyCard = (company = {}) => {
  const phones = asTextList(company.phone_numbers_json, company.phone_number)
  const emails = asTextList(company.emails_json, company.email)
  const industries = asTextList(company.industries_json, company.industry_name)
  const contracts = asTextList(company.contracts_json, company.contract_name)
  const activities = asTextList(company.activities_json, company.activity_name)
  const notificationMethods = asTextList(
    company.notification_methods_json,
    company.notification_methods
  )

  const socialNetworks = asArray(company.social_networks_json)
    .filter((item) => item && item.network_name)
    .map((item) => ({
      network_name: String(item.network_name).trim(),
      comment: String(item.comment || '').trim(),
    }))

  const deliveryTerms = asArray(company.delivery_terms_json)
    .filter((item) => item && item.term_name)
    .map((item) => ({
      term_name: String(item.term_name).trim(),
      term_comment: String(item.term_comment || '').trim(),
    }))

  const importantDates = asArray(company.important_dates_json)
    .filter((item) => item && item.date_name)
    .map((item) => ({
      date_name: String(item.date_name).trim(),
      event_date: formatEventDate(item.event_date),
    }))

  const addresses = asArray(company.addresses)
    .filter((item) => item && item.region && item.city && item.street && item.building)
    .map((item) => ({
      region: String(item.region).trim(),
      city: String(item.city).trim(),
      street: String(item.street).trim(),
      building: String(item.building).trim(),
      is_primary: Boolean(item.is_primary),
      comment: String(item.comment || '').trim(),
    }))
    .sort((a, b) => Number(b.is_primary) - Number(a.is_primary))

  return {
    phones,
    emails,
    industries,
    contracts,
    activities,
    notificationMethods,
    socialNetworks,
    deliveryTerms,
    importantDates,
    addresses,
  }
}

export const emptyRow = {
  industries: '',
  phoneNumbers: '',
  emails: '',
  relatedActivities: '',
  contracts: '',
  notificationMethods: '',
  socialNetworks: { network_name: '', comment: '' },
  deliveryTerms: { term_name: '', term_comment: '' },
  importantDates: { date_name: '', event_date: '' },
  addresses: {
    region: '',
    city: '',
    street: '',
    building: '',
    is_primary: false,
    comment: '',
  },
}

export const detailsFromCompany = (company) => {
  const parsed = parseCompanyCard(company)
  return {
    industries: parsed.industries,
    phoneNumbers: parsed.phones,
    emails: parsed.emails,
    relatedActivities: parsed.activities,
    contracts: parsed.contracts,
    socialNetworks: parsed.socialNetworks,
    deliveryTerms: parsed.deliveryTerms,
    notificationMethods: parsed.notificationMethods,
    importantDates: parsed.importantDates,
    addresses: parsed.addresses,
  }
}

const cleanRows = {
  phoneNumbers: (rows) => rows.map((item) => String(item || '').trim()).filter(Boolean),
  emails: (rows) => rows.map((item) => String(item || '').trim()).filter(Boolean),
  industries: (rows) => rows.map((item) => String(item || '').trim()).filter(Boolean),
  relatedActivities: (rows) => rows.map((item) => String(item || '').trim()).filter(Boolean),
  contracts: (rows) => rows.map((item) => String(item || '').trim()).filter(Boolean),
  notificationMethods: (rows) => [
    ...new Set(rows.map((item) => String(item || '').trim()).filter(Boolean)),
  ],
  socialNetworks: (rows) =>
    rows
      .filter((item) => String(item?.network_name || '').trim())
      .map((item) => ({
        network_name: String(item.network_name).trim(),
        comment: String(item.comment || '').trim(),
      })),
  deliveryTerms: (rows) =>
    rows
      .filter((item) => String(item?.term_name || '').trim())
      .map((item) => ({
        term_name: String(item.term_name).trim(),
        term_comment: String(item.term_comment || '').trim(),
      })),
  importantDates: (rows) =>
    rows
      .filter((item) => String(item?.date_name || '').trim() && String(item?.event_date || '').trim())
      .map((item) => ({
        date_name: String(item.date_name).trim(),
        event_date: formatEventDate(item.event_date),
      })),
  addresses: (rows) =>
    rows
      .filter(
        (item) =>
          String(item?.region || '').trim() &&
          String(item?.city || '').trim() &&
          String(item?.street || '').trim() &&
          String(item?.building || '').trim()
      )
      .map((item) => ({
        region: String(item.region).trim(),
        city: String(item.city).trim(),
        street: String(item.street).trim(),
        building: String(item.building).trim(),
        is_primary: Boolean(item.is_primary),
        comment: String(item.comment || '').trim(),
      })),
}

export const SECTION_FIELDS = {
  contacts: ['phoneNumbers', 'emails', 'addresses'],
  channels: ['notificationMethods', 'socialNetworks'],
  logistics: ['deliveryTerms'],
  extras: ['industries', 'relatedActivities', 'contracts', 'importantDates'],
  all: [
    'phoneNumbers',
    'emails',
    'addresses',
    'notificationMethods',
    'socialNetworks',
    'deliveryTerms',
    'industries',
    'relatedActivities',
    'contracts',
    'importantDates',
  ],
}

export const buildSectionPayload = (formData, section) => {
  const fields = SECTION_FIELDS[section] || SECTION_FIELDS.all
  const payload = {}
  fields.forEach((field) => {
    const cleaner = cleanRows[field]
    payload[field] = cleaner ? cleaner(formData[field] || []) : formData[field] || []
  })
  return payload
}

export const formatAddressLine = (address) => {
  const line = [address.region, address.city, address.street, address.building]
    .filter(Boolean)
    .join(', ')
  if (address.is_primary) return `${line} (основной)`
  return line
}
