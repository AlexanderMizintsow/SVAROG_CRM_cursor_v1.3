import { useEffect, useState } from 'react'
import { LuDelete } from 'react-icons/lu'
import useCompanyStore from '../../../../store/useCompanyStore'
import {
  contractsList,
  industriesList,
  notificationMethodsOptions,
  optionsWithCurrent,
  relatedActivities,
  socialNetworksOptions,
} from '../company/dataListsCompany'
import {
  buildSectionPayload,
  detailsFromCompany,
  emptyRow,
} from './companyCardData'
import './EditCompanyForm.scss'

const TITLES = {
  contacts: 'Контакты',
  channels: 'Каналы связи',
  logistics: 'Доставка',
  extras: 'О компании',
  all: 'Контакты и детали',
}

const RemoveBtn = ({ onClick }) => (
  <button type="button" className="dealer-editor-remove" onClick={onClick} title="Удалить" aria-label="Удалить">
    <LuDelete />
  </button>
)

const FieldGroup = ({ title, hint, children, onAdd, addLabel }) => (
  <div className="dealer-editor-group">
    {title && <h4>{title}</h4>}
    {hint && <p className="dealer-editor-hint">{hint}</p>}
    {children}
    {onAdd && (
      <button type="button" className="dealer-editor-add" onClick={onAdd}>
        {addLabel}
      </button>
    )}
  </div>
)

const DealerDetailsEditor = ({
  companyId,
  companyData,
  onClose,
  section = 'all',
  embedded = false,
}) => {
  const [formData, setFormData] = useState(detailsFromCompany(companyData))
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    setFormData(detailsFromCompany(companyData))
  }, [companyData])

  const show = (field) => {
    const map = {
      contacts: ['phoneNumbers', 'emails', 'addresses'],
      channels: ['notificationMethods', 'socialNetworks'],
      logistics: ['deliveryTerms'],
      extras: ['industries', 'relatedActivities', 'contracts', 'importantDates'],
    }
    if (section === 'all') return true
    return (map[section] || []).includes(field)
  }

  const handleInputChange = (field, value) =>
    setFormData((prev) => ({ ...prev, [field]: value }))

  const handleAddField = (field) => {
    setFormData((prev) => ({
      ...prev,
      [field]: [...prev[field], emptyRow[field]],
    }))
  }

  const handleRemoveField = (field, index) => {
    setFormData((prev) => ({
      ...prev,
      [field]: prev[field].filter((_, i) => i !== index),
    }))
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    setSaveError('')
    setSaving(true)
    try {
      await useCompanyStore
        .getState()
        .updateCompanyDetails(companyId, buildSectionPayload(formData, section))
      onClose()
    } catch (error) {
      setSaveError('Не удалось сохранить. Данные не изменены.')
      console.error('Ошибка при обновлении данных компании:', error)
    } finally {
      setSaving(false)
    }
  }

  const renderSelectRows = (field, options, placeholder) => (
    <>
      {(formData[field] || []).map((value, index) => (
        <div key={`${field}-${index}`} className="dealer-editor-row">
          <select
            value={value}
            onChange={(e) =>
              handleInputChange(
                field,
                formData[field].map((item, i) => (i === index ? e.target.value : item))
              )
            }
          >
            <option value="" disabled>
              {placeholder}
            </option>
            {optionsWithCurrent(options, value).map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <RemoveBtn onClick={() => handleRemoveField(field, index)} />
        </div>
      ))}
    </>
  )

  return (
    <form
      className={`editor-card-element dealer-details-editor${embedded ? ' is-embedded' : ''}`}
      onSubmit={handleSubmit}
    >
      {!embedded && <h3>{TITLES[section] || TITLES.all}</h3>}
      <p className="dealer-editor-lead">Сохраняется только этот блок</p>

      {show('industries') && (
        <FieldGroup title="Отрасли" onAdd={() => handleAddField('industries')} addLabel="Добавить отрасль">
          {renderSelectRows('industries', industriesList, 'Выбрать отрасль')}
        </FieldGroup>
      )}

      {show('phoneNumbers') && (
        <FieldGroup title="Телефоны" onAdd={() => handleAddField('phoneNumbers')} addLabel="Добавить телефон">
          {(formData.phoneNumbers || []).map((phone, index) => (
            <div key={`phone-${index}`} className="dealer-editor-row">
              <input
                type="text"
                value={phone}
                placeholder="Номер"
                onChange={(e) =>
                  handleInputChange(
                    'phoneNumbers',
                    formData.phoneNumbers.map((item, i) => (i === index ? e.target.value : item))
                  )
                }
              />
              <RemoveBtn onClick={() => handleRemoveField('phoneNumbers', index)} />
            </div>
          ))}
        </FieldGroup>
      )}

      {show('emails') && (
        <FieldGroup title="Почта" onAdd={() => handleAddField('emails')} addLabel="Добавить email">
          {(formData.emails || []).map((email, index) => (
            <div key={`email-${index}`} className="dealer-editor-row">
              <input
                type="email"
                value={email}
                placeholder="email@company.ru"
                onChange={(e) =>
                  handleInputChange(
                    'emails',
                    formData.emails.map((item, i) => (i === index ? e.target.value : item))
                  )
                }
              />
              <RemoveBtn onClick={() => handleRemoveField('emails', index)} />
            </div>
          ))}
        </FieldGroup>
      )}

      {show('relatedActivities') && (
        <FieldGroup
          title="Сопутствующая деятельность"
          onAdd={() => handleAddField('relatedActivities')}
          addLabel="Добавить деятельность"
        >
          {renderSelectRows('relatedActivities', relatedActivities, 'Выберите деятельность')}
        </FieldGroup>
      )}

      {show('contracts') && (
        <FieldGroup title="Договоры" onAdd={() => handleAddField('contracts')} addLabel="Добавить договор">
          {renderSelectRows('contracts', contractsList, 'Выберите договор')}
        </FieldGroup>
      )}

      {show('socialNetworks') && (
        <FieldGroup
          title="Соцсети и мессенджеры"
          hint="Ссылка или ник аккаунта компании. Это не канал срочных сообщений."
          onAdd={() => handleAddField('socialNetworks')}
          addLabel="Добавить соцсеть"
        >
          {(formData.socialNetworks || []).map((social, index) => (
            <div key={`social-${index}`} className="dealer-editor-row dealer-editor-row-pair">
              <select
                value={social.network_name}
                onChange={(e) =>
                  handleInputChange(
                    'socialNetworks',
                    formData.socialNetworks.map((item, i) =>
                      i === index ? { ...item, network_name: e.target.value } : item
                    )
                  )
                }
              >
                <option value="" disabled>
                  Сеть
                </option>
                {optionsWithCurrent(socialNetworksOptions, social.network_name).map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
              <input
                type="text"
                placeholder="Ссылка или ник"
                value={social.comment}
                onChange={(e) =>
                  handleInputChange(
                    'socialNetworks',
                    formData.socialNetworks.map((item, i) =>
                      i === index ? { ...item, comment: e.target.value } : item
                    )
                  )
                }
              />
              <RemoveBtn onClick={() => handleRemoveField('socialNetworks', index)} />
            </div>
          ))}
        </FieldGroup>
      )}

      {show('deliveryTerms') && (
        <FieldGroup
          title="Условия доставки"
          onAdd={() => handleAddField('deliveryTerms')}
          addLabel="Добавить условие"
        >
          {(formData.deliveryTerms || []).map((term, index) => (
            <div key={`term-${index}`} className="dealer-editor-row dealer-editor-row-pair">
              <input
                type="text"
                placeholder="Условие"
                value={term.term_name}
                onChange={(e) =>
                  handleInputChange(
                    'deliveryTerms',
                    formData.deliveryTerms.map((item, i) =>
                      i === index ? { ...item, term_name: e.target.value } : item
                    )
                  )
                }
              />
              <input
                type="text"
                placeholder="Комментарий"
                value={term.term_comment}
                onChange={(e) =>
                  handleInputChange(
                    'deliveryTerms',
                    formData.deliveryTerms.map((item, i) =>
                      i === index ? { ...item, term_comment: e.target.value } : item
                    )
                  )
                }
              />
              <RemoveBtn onClick={() => handleRemoveField('deliveryTerms', index)} />
            </div>
          ))}
        </FieldGroup>
      )}

      {show('notificationMethods') && (
        <FieldGroup
          title="Куда писать важное"
          hint="Каналы срочных сообщений. Можно несколько, включая Макс, Telegram и VK."
          onAdd={() => handleAddField('notificationMethods')}
          addLabel="Добавить канал"
        >
          {renderSelectRows('notificationMethods', notificationMethodsOptions, 'Выберите канал')}
        </FieldGroup>
      )}

      {show('importantDates') && (
        <FieldGroup title="Значимые даты" onAdd={() => handleAddField('importantDates')} addLabel="Добавить дату">
          {(formData.importantDates || []).map((date, index) => (
            <div key={`date-${index}`} className="dealer-editor-row dealer-editor-row-pair">
              <input
                type="text"
                placeholder="Наименование"
                value={date.date_name}
                onChange={(e) =>
                  handleInputChange(
                    'importantDates',
                    formData.importantDates.map((item, i) =>
                      i === index ? { ...item, date_name: e.target.value } : item
                    )
                  )
                }
              />
              <input
                type="date"
                value={date.event_date}
                onChange={(e) =>
                  handleInputChange(
                    'importantDates',
                    formData.importantDates.map((item, i) =>
                      i === index ? { ...item, event_date: e.target.value } : item
                    )
                  )
                }
              />
              <RemoveBtn onClick={() => handleRemoveField('importantDates', index)} />
            </div>
          ))}
        </FieldGroup>
      )}

      {show('addresses') && (
        <FieldGroup title="Адреса" onAdd={() => handleAddField('addresses')} addLabel="Добавить адрес">
          {(formData.addresses || []).map((address, index) => (
            <div key={`address-${index}`} className="address-container">
              <div className="dealer-address-grid">
                <input
                  type="text"
                  placeholder="Регион"
                  value={address.region}
                  className="address-input"
                  onChange={(e) =>
                    handleInputChange(
                      'addresses',
                      formData.addresses.map((item, i) =>
                        i === index ? { ...item, region: e.target.value } : item
                      )
                    )
                  }
                />
                <input
                  type="text"
                  placeholder="Город"
                  value={address.city}
                  className="address-input"
                  onChange={(e) =>
                    handleInputChange(
                      'addresses',
                      formData.addresses.map((item, i) =>
                        i === index ? { ...item, city: e.target.value } : item
                      )
                    )
                  }
                />
                <input
                  type="text"
                  placeholder="Улица"
                  value={address.street}
                  className="address-input"
                  onChange={(e) =>
                    handleInputChange(
                      'addresses',
                      formData.addresses.map((item, i) =>
                        i === index ? { ...item, street: e.target.value } : item
                      )
                    )
                  }
                />
                <input
                  type="text"
                  placeholder="Строение"
                  value={address.building}
                  className="address-input"
                  onChange={(e) =>
                    handleInputChange(
                      'addresses',
                      formData.addresses.map((item, i) =>
                        i === index ? { ...item, building: e.target.value } : item
                      )
                    )
                  }
                />
              </div>
              <div className="checkbox-container">
                <label>
                  <input
                    type="checkbox"
                    checked={address.is_primary || false}
                    onChange={(e) =>
                      handleInputChange(
                        'addresses',
                        formData.addresses.map((item, i) =>
                          i === index ? { ...item, is_primary: e.target.checked } : item
                        )
                      )
                    }
                  />
                  Основной адрес
                </label>
              </div>
              <input
                type="text"
                placeholder="Комментарий"
                value={address.comment || ''}
                className="address-input"
                onChange={(e) =>
                  handleInputChange(
                    'addresses',
                    formData.addresses.map((item, i) =>
                      i === index ? { ...item, comment: e.target.value } : item
                    )
                  )
                }
              />
              <RemoveBtn onClick={() => handleRemoveField('addresses', index)} />
            </div>
          ))}
        </FieldGroup>
      )}

      {saveError && <p className="dealer-editor-error">{saveError}</p>}

      <div className="dealer-editor-actions">
        <button type="button" className="dealer-btn dealer-btn-secondary" onClick={onClose}>
          Отмена
        </button>
        <button type="submit" className="dealer-btn dealer-btn-primary" disabled={saving}>
          {saving ? 'Сохранение…' : 'Сохранить'}
        </button>
      </div>
    </form>
  )
}

export default DealerDetailsEditor
