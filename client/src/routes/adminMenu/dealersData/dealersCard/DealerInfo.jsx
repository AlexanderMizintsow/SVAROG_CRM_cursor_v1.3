import { FiPhone, FiMail } from 'react-icons/fi'
import { MdManageAccounts } from 'react-icons/md'
import { useState } from 'react'
import { CiEdit } from 'react-icons/ci'
import EditCompanyGeneralInfo from './EditCompanyGeneralInfo '
import EditCompanyManagerInfo from './EditCompanyManagerInfo'
import EditCompanyCompetitorsInfo from './EditCompanyCompetitorsInfo'
import EditCompanyManageAccounts from './EditCompanyManageAccounts'
import DealerDetailsEditor from './DealerDetailsEditor'
import useUserStore from '../../../../store/userStore'
import PlaceCall from '../../../asterisk/placeCall/PlaceCall'
import {
  formatAddressLine,
  formatEventDateRu,
  parseCompanyCard,
  socialHref,
} from './companyCardData'
import './EditCompanyForm.scss'

const STATUS_STYLES = {
  'Покупатели в работе': { bg: '#dcfce7', color: '#166534' },
  Уснувшие: { bg: '#fef9c3', color: '#854d0e' },
  Отвал: { bg: '#fee2e2', color: '#991b1b' },
  Холдинг: { bg: '#ffedd5', color: '#9a3412' },
  Потенциальные: { bg: '#dbeafe', color: '#1e40af' },
}

const asText = (value) => String(value || '').replace(/\s+/g, ' ').trim()

const ChipList = ({ items, empty, hideEmpty = true }) => {
  if (!items?.length) {
    if (hideEmpty) return null
    return <p className="dealer-empty">{empty}</p>
  }
  return <div className="dealer-chip-list">{items}</div>
}

const Fact = ({ label, value }) => {
  const text = asText(value)
  if (!text) return null
  return (
    <div className="dealer-fact">
      <span className="dealer-fact-label">{label}</span>
      <span className="dealer-fact-value">{text}</span>
    </div>
  )
}

const SectionHead = ({ title, onEdit, editTitle }) => (
  <div className="dealer-card-block-head">
    <h3>
      {title}
      <button
        type="button"
        className="dealer-section-edit"
        onClick={onEdit}
        title={editTitle || `Править: ${title}`}
        aria-label={editTitle || `Править: ${title}`}
      >
        <CiEdit className="icon-pointer" />
      </button>
    </h3>
  </div>
)

const DealerInfo = ({ company, setIsDelete }) => {
  const { user } = useUserStore((state) => state)
  const [activeEditor, setActiveEditor] = useState(null)

  const statusStyle = STATUS_STYLES[company.company_status] || { bg: '#e5e7eb', color: '#374151' }
  const roleConfirm = user && ['Администратор', 'Директор'].includes(user?.role_name)
  const card = parseCompanyCard(company)
  const closeEditor = () => setActiveEditor(null)
  const openEditor = (name) => setActiveEditor((current) => (current === name ? null : name))
  const blockClass = (name, extra = '') =>
    `dealer-card-block${extra}${activeEditor === name ? ' is-editing' : ''}`

  const flags = [
    company.has_availability && 'АВ',
    company.has_warehouse && 'Склад',
    company.is_self_service && 'Самостоятельный',
  ].filter(Boolean)

  const hasContacts = card.phones.length || card.emails.length || card.addresses.length
  const hasChannels = card.notificationMethods.length || card.socialNetworks.length
  const hasExtras = card.activities.length || card.contracts.length || card.importantDates.length

  return (
    <div className="card-section is-active" id="dealer">
      <div className="card-content">
        <div className="card-subtitle"></div>
        <div className="cardContent">
          <section className={blockClass('general', ' dealer-card-block-first')}>
            <SectionHead
              title="Компания"
              onEdit={() => openEditor('general')}
              editTitle="Править название, статус и реквизиты"
            />
            {activeEditor === 'general' ? (
              <EditCompanyGeneralInfo
                companyId={company.company_id}
                onClose={closeEditor}
                companyData={company}
              />
            ) : (
              <>
                <div className="dealer-status-row">
                  {company.company_status && (
                    <span
                      className="dealer-status"
                      style={{ backgroundColor: statusStyle.bg, color: statusStyle.color }}
                    >
                      {company.company_status}
                    </span>
                  )}
                  {card.industries.map((item) => (
                    <span key={item} className="dealer-chip">
                      {item}
                    </span>
                  ))}
                </div>
                <div className="dealer-facts">
                  <Fact label="ИНН" value={company.inn} />
                  <Fact label="Код продавца" value={company.seller_code} />
                  <Fact label="Бренд" value={company.trade_brand} />
                  <Fact label="Документы" value={company.document_transfer_department} />
                  <Fact label="Подъем на этаж" value={company.floor_rising_status} />
                </div>
                {flags.length > 0 && (
                  <div className="dealer-chip-list">
                    {flags.map((flag) => (
                      <span key={flag} className="dealer-chip is-flag">
                        {flag}
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}
          </section>

          <section className={blockClass('contacts')}>
            <SectionHead title="Контакты" onEdit={() => openEditor('contacts')} />
            {activeEditor === 'contacts' ? (
              <DealerDetailsEditor
                companyId={company.company_id}
                companyData={company}
                onClose={closeEditor}
                section="contacts"
                embedded
              />
            ) : (
              <>
                <ChipList
                  hideEmpty={hasContacts}
                  empty="Контакты не указаны"
                  items={card.phones.map((phone) => (
                    <span key={phone} className="dealer-chip">
                      <FiPhone />
                      <a href={`tel:${phone}`}>{phone}</a>
                      <PlaceCall
                        userId={user?.id}
                        companyId={company.company_id}
                        phone={phone}
                        inlineNote
                      />
                    </span>
                  ))}
                />
                <ChipList
                  items={card.emails.map((email) => (
                    <span key={email} className="dealer-chip">
                      <FiMail />
                      <a href={`mailto:${email}`}>{email}</a>
                    </span>
                  ))}
                />
                <ChipList
                  items={card.addresses.map((address) => (
                    <span
                      key={formatAddressLine(address)}
                      className={`dealer-chip ${address.is_primary ? 'is-primary' : ''}`}
                    >
                      {formatAddressLine(address)}
                      {address.comment ? ` — ${address.comment}` : ''}
                    </span>
                  ))}
                />
              </>
            )}
          </section>

          <section className={blockClass('channels')}>
            <SectionHead title="Каналы связи" onEdit={() => openEditor('channels')} />
            {activeEditor === 'channels' ? (
              <DealerDetailsEditor
                companyId={company.company_id}
                companyData={company}
                onClose={closeEditor}
                section="channels"
                embedded
              />
            ) : (
              <>
                {card.notificationMethods.length > 0 && (
                  <p className="dealer-block-label">Куда писать важное</p>
                )}
                <ChipList
                  hideEmpty={hasChannels}
                  empty="Каналы не указаны"
                  items={card.notificationMethods.map((method) => (
                    <span key={method} className="dealer-chip">
                      {method}
                    </span>
                  ))}
                />
                {card.socialNetworks.length > 0 && (
                  <p className="dealer-block-label">Соцсети</p>
                )}
                <ChipList
                  items={card.socialNetworks.map((network) => {
                    const href = socialHref(network.network_name, network.comment)
                    return (
                      <span key={`${network.network_name}-${network.comment}`} className="dealer-chip">
                        {href ? (
                          <a href={href} target="_blank" rel="noreferrer">
                            {network.network_name}
                            {network.comment ? `: ${network.comment}` : ''}
                          </a>
                        ) : (
                          <>
                            {network.network_name}
                            {network.comment ? `: ${network.comment}` : ''}
                          </>
                        )}
                      </span>
                    )
                  })}
                />
              </>
            )}
          </section>

          <section className={blockClass('managers')}>
            <SectionHead title="Сотрудники Сварог" onEdit={() => openEditor('managers')} />
            {activeEditor === 'managers' ? (
              <EditCompanyManagerInfo
                companyId={company.company_id}
                onClose={closeEditor}
                companyData={company}
              />
            ) : (
              <div className="dealer-facts">
                <Fact label="Рег. менеджер" value={company.regional_manager_name} />
                <Fact label="МПП" value={company.mpp_name} />
                <Fact label="МПР" value={company.mpr_name} />
                <Fact label="Зам. МПР" value={company.replacing_mpr_name} />
                <Fact label="Зам. МПП" value={company.replacing_mpp_name} />
              </div>
            )}
          </section>

          <section className={blockClass('logistics')}>
            <SectionHead title="Доставка" onEdit={() => openEditor('logistics')} />
            {activeEditor === 'logistics' ? (
              <DealerDetailsEditor
                companyId={company.company_id}
                companyData={company}
                onClose={closeEditor}
                section="logistics"
                embedded
              />
            ) : (
              <ChipList
                hideEmpty={false}
                empty="Условия не указаны"
                items={card.deliveryTerms.map((term) => (
                  <span key={`${term.term_name}-${term.term_comment}`} className="dealer-chip">
                    {term.term_name}
                    {term.term_comment ? `: ${term.term_comment}` : ''}
                  </span>
                ))}
              />
            )}
          </section>

          <section className={blockClass('extras')}>
            <SectionHead title="Договоры и даты" onEdit={() => openEditor('extras')} />
            {activeEditor === 'extras' ? (
              <DealerDetailsEditor
                companyId={company.company_id}
                companyData={company}
                onClose={closeEditor}
                section="extras"
                embedded
              />
            ) : (
              <>
                {card.activities.length > 0 && (
                  <p className="dealer-block-label">Сопутствующая деятельность</p>
                )}
                <ChipList
                  items={card.activities.map((item) => (
                    <span key={item} className="dealer-chip">
                      {item}
                    </span>
                  ))}
                />
                {card.contracts.length > 0 && <p className="dealer-block-label">Договор</p>}
                <ChipList
                  items={card.contracts.map((item) => (
                    <span key={item} className="dealer-chip">
                      {item}
                    </span>
                  ))}
                />
                {card.importantDates.length > 0 && (
                  <p className="dealer-block-label">Значимые даты</p>
                )}
                <ChipList
                  hideEmpty={hasExtras}
                  empty="Нет договоров и дат"
                  items={card.importantDates.map((item) => (
                    <span key={`${item.date_name}-${item.event_date}`} className="dealer-chip">
                      {item.date_name}: {formatEventDateRu(item.event_date)}
                    </span>
                  ))}
                />
              </>
            )}
          </section>

          <section className={blockClass('competitors')}>
            <SectionHead title="Конкуренты" onEdit={() => openEditor('competitors')} />
            {activeEditor === 'competitors' ? (
              <EditCompanyCompetitorsInfo
                companyId={company.company_id}
                onClose={closeEditor}
                companyData={company}
              />
            ) : asText(company.competitors) ? (
              <p className="dealer-plain">{company.competitors}</p>
            ) : (
              <p className="dealer-empty">Не указаны</p>
            )}
          </section>

          {roleConfirm && (
            <section className={blockClass('accounts')}>
              <SectionHead
                title="Учётные записи"
                onEdit={() => openEditor('accounts')}
                editTitle="Пароли и удаление карточки"
              />
              {activeEditor === 'accounts' ? (
                <EditCompanyManageAccounts
                  company={company}
                  onClose={closeEditor}
                  setIsDelete={setIsDelete}
                />
              ) : (
                <p className="dealer-empty">
                  <MdManageAccounts /> Пароли и удаление карточки
                </p>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}

export default DealerInfo
