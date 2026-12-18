import { useEffect, useState } from 'react'
import axios from 'axios'
import Menu from './Menu'
import { API_BASE_URL } from '../../../config'
import useUserStore from '../../store/userStore'
import useCallNotifications from '../../hooks/useCallNotifications'
import CallStatusIndicator from '../CallStatusIndicator/CallStatusIndicator'
import { managerRequestsApi } from '../../routes/managerRequests/managerRequestsApi'
import { MdWork } from 'react-icons/md'
import { FaKey, FaUserFriends } from 'react-icons/fa'
import { FaRegMessage } from 'react-icons/fa6'
import { SiMaildotru } from 'react-icons/si'
import { CiDatabase } from 'react-icons/ci'
import { DiAsterisk } from 'react-icons/di'
import { MdPhoneMissed } from 'react-icons/md'
import { GrTest } from 'react-icons/gr'
import { SlCallIn } from 'react-icons/sl'
import { BsTelephonePlus } from 'react-icons/bs'
import { FiSettings } from 'react-icons/fi'
import { GiPalmTree } from 'react-icons/gi'
import { FaTasks, FaBookOpen } from 'react-icons/fa'
import { GiTeamIdea, GiSwordwoman } from 'react-icons/gi'
import { VscTypeHierarchySub } from 'react-icons/vsc'
import { HiOutlineChatBubbleLeftRight } from 'react-icons/hi2'
import { PiMapPinAreaLight } from 'react-icons/pi'
import { PiTelegramLogoLight } from 'react-icons/pi'
import { IoStarSharp } from 'react-icons/io5'
import { PiLockKeyOpenFill } from 'react-icons/pi'
import { TbApps } from 'react-icons/tb'
import { MdAssessment, MdSearch, MdEdit, MdCampaign, MdManageSearch } from 'react-icons/md'
import { FcFlowChart } from 'react-icons/fc'
import { HiOutlineMail } from 'react-icons/hi'
import useMenuAccessStore from '../../store/menuAccessStore'
import { fallbackMenuGroups } from '../../constants/menuGroups'

const NavBar = () => {
  const { user } = useUserStore()
  const { isConnected, currentCall } = useCallNotifications()
  const roleAdministrator = user?.role_name === 'Администратор' ? true : false
  const roleAdminOrDirector =
    user && ['Администратор', 'Директор'].includes(user?.role_name)
  const [canSeeManagerRequests, setCanSeeManagerRequests] = useState(
    Boolean(roleAdministrator || user?.role_name === 'Директор')
  )
  const [canViewCallStats, setCanViewCallStats] = useState(false)
  const { groups, loaded, load: loadMenuAccess, reset: resetMenuAccess } = useMenuAccessStore()
  const menuGroups = loaded ? groups : fallbackMenuGroups(user?.role_name)

  useEffect(() => {
    if (!user?.id) {
      resetMenuAccess()
      return undefined
    }
    loadMenuAccess(user.id, user.role_name)
    return undefined
  }, [user?.id, user?.role_name, loadMenuAccess, resetMenuAccess])

  useEffect(() => {
    let active = true
    if (!user?.id) {
      setCanViewCallStats(false)
      return undefined
    }
    axios
      .get(`${API_BASE_URL}5004/api/call-stats/access/${user.id}`)
      .then((response) => {
        if (active) setCanViewCallStats(Boolean(response.data.canView))
      })
      .catch(() => {
        if (active) setCanViewCallStats(false)
      })
    return () => {
      active = false
    }
  }, [user?.id])

  useEffect(() => {
    let active = true
    ;(async () => {
      if (!user?.id) {
        if (active) setCanSeeManagerRequests(false)
        return
      }
      if (roleAdministrator || user?.role_name === 'Директор') {
        if (active) setCanSeeManagerRequests(true)
        return
      }
      try {
        const { access } = await managerRequestsApi.getMyManager(user.id)
        if (active) setCanSeeManagerRequests(Boolean(access?.canAccess))
      } catch (_) {
        if (active) setCanSeeManagerRequests(false)
      }
    })()
    return () => {
      active = false
    }
  }, [user?.id, user?.role_name, roleAdministrator])

  const mainPortal = [
    {
      name: 'Менеджер задач',
      icon: FaTasks,
      link: '/task-manager',
    },
  ]
  const mainManager = [
    {
      name: 'Менеджер задач',
      icon: FaTasks,
      link: '/task-manager',
    },
    ...(canSeeManagerRequests
      ? [
          {
            name: 'Обращения',
            icon: HiOutlineMail,
            link: '/manager-requests',
          },
        ]
      : []),
    {
      name: 'Рабочие группы',
      icon: GiTeamIdea,
      link: '/work-groups',
    },
    {
      name: 'Бизнес-процессы',
      icon: FcFlowChart,
      link: '/business-processes',
    },
  ]

  const adminMenuItems = [
    {
      name: 'Сотрудники',
      icon: MdWork,
      subMenuItems: [
        {
          name: 'Активация аккаунтов',
          icon: FaKey,
          link: '/add-employees',
        },

        {
          name: 'Установка данных',
          icon: CiDatabase,
          link: '/add-data',
        },

        {
          name: 'Управление правами доступа',
          icon: PiLockKeyOpenFill,
          link: '/permissions-manager',
        },
      ],
    },
  ]

  const applicationMenuItems = [
    {
      name: 'Приложения',
      icon: TbApps,
      subMenuItems: [
        {
          name: 'Почта (mail.ru)',
          icon: SiMaildotru,
          link: '/application-mail',
        },
        {
          name: 'Чат',
          icon: HiOutlineChatBubbleLeftRight,
          link: '/messenger',
        },
      ],
    },
  ]

  const Notifications = [
    {
      name: 'Дилеры',
      icon: FaUserFriends,
      link: '/add-dealers',
    },
    {
      name: 'Поставщики',
      icon: FaUserFriends,
      link: '/suppliers',
    },
    ...(roleAdminOrDirector
      ? [
          {
            name: 'Управление доступом',
            icon: PiTelegramLogoLight,
            link: '/password-company',
          },
        ]
      : []),
    {
      name: 'Автоматизация маркетинга',
      icon: MdCampaign,
      link: '/marketing-automation',
    },
    {
      name: 'Управление мобильным приложением',
      icon: TbApps,
      subMenuItems: [
        {
          name: 'Управление новостями',
          icon: FaRegMessage,
          link: '/mobile-news-management',
        },
        {
          name: 'Управление новостями (сотрудники)',
          icon: FaRegMessage,
          link: '/staff-news-management',
        },
      ],
    },
    {
      name: 'Телефония (asterisk)',
      icon: DiAsterisk,
      subMenuItems: [
        {
          name: 'Дела на день',
          icon: FaTasks,
          link: '/notifications-asterisk-day',
        },
        ...(canViewCallStats
          ? [
              {
                name: 'Статистика',
                icon: MdAssessment,
                link: '/notifications-asterisk-stats',
              },
            ]
          : []),
        {
          name: 'Пропущенные звонки',
          icon: MdPhoneMissed,
          link: '/notifications-asterisk-missed-calls',
        },
        {
          name: 'Обработанные звонки',
          icon: BsTelephonePlus,
          link: '/notifications-asterisk-processed-calls',
        },
        {
          name: 'Принятые звонки',
          icon: SlCallIn,
          link: '/notifications-asterisk-accepted-calls',
        },
        {
          name: 'Настройки',
          icon: FiSettings,
          link: '/notifications-asterisk-calls-settings',
        },
      ],
    },
    {
      name: 'Конкуренты',
      icon: GiSwordwoman,
      link: '/add-competitor',
    },

   {/* {
      name: 'Поиск материалов',
      icon: MdSearch,
      link: '/material-search',
    }*/},
  ]

  const personnelDepartment = [
    {
      name: 'Статусы сотрудников',
      icon: GiPalmTree,
      link: '/personnel-department-calendar',
    },
  ]

  const references = [
    {
      name: 'База знаний',
      icon: FaBookOpen,
      link: '/knowledge-base',
    },
    {
      name: 'Выборка заказов',
      icon: MdManageSearch,
      link: '/order-sample',
    },
    {
      name: 'Иерархия сотрудников',
      icon: VscTypeHierarchySub,
      link: '/hierarchy-tree-employee',
    },
    {
      name: 'Редактор ручек',
      icon: MdEdit,
      link: '/editor-handle',
    },
    
   
    /* {
      name: 'Карта',
      icon: PiMapPinAreaLight,
      link: '/map-dealers',
    },*/
  ]
  const statistics = [
    {
      name: 'Мониторинг процессов',
      icon: MdAssessment,
      link: '/process-monitoring',
    },
    {
      name: 'Сервисные рейтинги',
      icon: IoStarSharp,
      link: '/reports-dealer-ratings',
    },
  ]

  return (
    <nav>
      {menuGroups.main ? <Menu title="МЕНЮ" menuItems={mainManager} /> : null}

      {menuGroups.admin ? <Menu title="Администратор" menuItems={adminMenuItems} /> : null}
     { /*<Menu title="Связь" menuItems={applicationMenuItems} />*/}
      {menuGroups.crm ? <Menu title="CRM" menuItems={Notifications} /> : null}

      {menuGroups.personnel ? <Menu title="Администрирование персонала" menuItems={personnelDepartment} /> : null}
      {menuGroups.references ? <Menu title="Справочники" menuItems={references} /> : null}
      {menuGroups.statistics ? <Menu title="Статистика" menuItems={statistics} /> : null}

      {/* Индикатор статуса звонков */}
      <div
        style={{
          position: 'fixed',
          bottom: '20px',
          right: '20px',
          zIndex: 1000,
        }}
      >
        <CallStatusIndicator isConnected={isConnected} currentCall={currentCall} />
      </div>
    </nav>
  )
}

export default NavBar
