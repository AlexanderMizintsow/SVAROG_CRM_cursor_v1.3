// src/routes/router.js
import { createBrowserRouter } from 'react-router-dom'
import Layout from '../routes/layout/Layout.jsx'
import NotFound from '../components/notFound/NotFound.jsx'
import AccountActivation from '../routes/adminMenu/accountActivation/AccountActivation.jsx'
import DataEntryComponent from '../routes/adminMenu/dataEntryComponent/DataEntryComponent.jsx'
import PermissionsManager from '../routes/adminMenu/permissionsManager/PermissionsManager.jsx'
import CompanyPassword from '../routes/adminMenu/companyPassword/companyPassword.jsx'
import Boards from '../routes/kanbanBoard/Boards/Boards.jsx'
import WorkGroup from '../routes/workGroup/WorkGroup.jsx'
import InboxMail from '../routes/mail/InboxMail.jsx'
import ComposeMail from '../routes/mail/ComposeMail.jsx'
import Mail from '../routes/mail/Mail.jsx'
import DealersData from '../routes/adminMenu/dealersData/DealersData.jsx'
import ProcessedCalls from '../routes/asterisk/processedCalls/ProcessedCalls.jsx'
import AcceptedCalls from '../routes/asterisk/acceptedCalls/AcceptedCalls.jsx'
import CallsSettingsUsers from '../routes/asterisk/callsSettingsUsers/CallsSettingsUsers.jsx'
import CompetitorForm from '../routes/CompetitorForm/CompetitorForm.jsx'
import SupplierForm from '../routes/SupplierForm/SupplierForm.jsx'
import HierarchyTreeEmployee from '../routes/references/hierarchy/HierarchyTreeEmployee.jsx'
import LeaveCalendar from '../routes/personnelDepartment/calendar/LeaveCalendar.jsx'
import DealerMap from '../routes/references/dealerMap/DealerMap.jsx'
import UpdatesApp from '../routes/updates/Changelog.jsx'
import MissedCall from '../routes/asterisk/missedCall/MissedCall.jsx'
import DayList from '../routes/asterisk/dayList/DayList.jsx'
import CallStats from '../routes/asterisk/callStats/CallStats.jsx'
// import { Mail } from '@mui/icons-material'
import RatingStats from '../components/RatingStats/RatingStats.jsx'
import MaterialSearchPage from '../routes/statistics/MaterialSearchPage.jsx'
import EditorHandle from '../routes/adminMenu/editorHandle/EditorHandle.jsx'
import MarketingAutomation from '../routes/adminMenu/marketingAutomation/MarketingAutomation.jsx'
import BusinessProcesses from '../routes/businessProcesses/BusinessProcesses.jsx'
import ProcessMonitoring from '../routes/statistics/ProcessMonitoring.jsx'
import MobileAppNewsManagement from '../routes/adminMenu/mobileAppNews/MobileAppNewsManagement.jsx'
import StaffNewsManagement from '../routes/adminMenu/staffNews/StaffNewsManagement.jsx'
import ManagerRequestsPage from '../routes/managerRequests/ManagerRequestsPage.jsx'
import KnowledgeBasePage from '../routes/knowledgeBase/KnowledgeBasePage.jsx'
import OrderSamplePage from '../routes/orderSample/OrderSamplePage.jsx'
import RequireMenuGroup from '../components/menuAccess/RequireMenuGroup.jsx'

const gate = (group, element) => (
  <RequireMenuGroup group={group}>{element}</RequireMenuGroup>
)

const routes = (bgSeason, roleAdministrator, roleAdminOrDirector, isConnectBD) => [
  {
    path: '/',
    element: <Layout isConnectBD={isConnectBD} />,
    errorElement: <NotFound />,
    children: [
      {
        path: 'add-employees',
        element: roleAdministrator ? gate('admin', <AccountActivation />) : <NotFound />,
      },
      {
        path: 'add-data',
        element: roleAdministrator ? gate('admin', <DataEntryComponent />) : <NotFound />,
      },
      {
        path: 'permissions-manager',
        element: roleAdministrator ? gate('admin', <PermissionsManager />) : <NotFound />,
      },
      {
        path: 'password-company',
        element: roleAdminOrDirector ? gate('crm', <CompanyPassword />) : <NotFound />,
      },

      {
        path: 'task-manager',
        element: gate(
          'main',
          (
          <div
            className="seasonal-board-bg"
            style={{
              overflowY: 'auto',
              height: '100%',
              backgroundImage: `url(${bgSeason})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }}
          >
            <Boards />
          </div>
          )
        ),
      },
      { path: 'work-groups', element: gate('main', <WorkGroup />) },
      { path: 'manager-requests', element: gate('main', <ManagerRequestsPage />) },
      {
        path: 'business-processes',
        element: gate(
          'main',
          (
          <div
            className="seasonal-board-bg"
            style={{
              overflowY: 'auto',
              height: '100%',
              backgroundImage: `url(${bgSeason})`,
              backgroundSize: 'cover',
              backgroundPosition: 'center',
            }}
          >
            <BusinessProcesses />
          </div>
          )
        ),
      },
      {
        path: 'application-mail',
        element: <Mail />,
        children: [
          { index: true, element: <InboxMail /> },
          { path: 'inbox', element: <InboxMail /> },
          { path: 'send', element: <ComposeMail /> },
        ],
      },
      { path: 'add-dealers', element: gate('crm', <DealersData />) },
      { path: 'suppliers', element: gate('crm', <SupplierForm />) },

      {
        path: '/notifications-asterisk-day',
        element: gate('crm', <DayList />),
      },
      {
        path: '/notifications-asterisk-stats',
        element: gate('crm', <CallStats />),
      },
      {
        path: '/notifications-asterisk-missed-calls',
        element: gate('crm', <MissedCall />),
      },
      {
        path: '/notifications-asterisk-processed-calls',
        element: gate('crm', <ProcessedCalls />),
      },
      {
        path: '/notifications-asterisk-accepted-calls',
        element: gate('crm', <AcceptedCalls />),
      },
      {
        path: '/notifications-asterisk-calls-settings',
        element: gate('crm', <CallsSettingsUsers />),
      },
      { path: 'add-competitor', element: gate('crm', <CompetitorForm />) },

      { path: 'reports-dealer-ratings', element: gate('statistics', <RatingStats />) },
      { path: 'material-search', element: gate('statistics', <MaterialSearchPage />) },
      { path: 'editor-handle', element: gate('references', <EditorHandle />) },
      { path: 'marketing-automation', element: gate('crm', <MarketingAutomation />) },
      { path: 'mobile-news-management', element: gate('crm', <MobileAppNewsManagement />) },
      { path: 'staff-news-management', element: gate('crm', <StaffNewsManagement />) },
      { path: 'process-monitoring', element: gate('statistics', <ProcessMonitoring />) },

      // ***
      // Отдел кадров
      {
        path: '/personnel-department-calendar',
        element: gate('personnel', <LeaveCalendar />),
      },
      // СПРАВОЧНИКИ
      // Иеархия сотрудников
      {
        path: '/hierarchy-tree-employee',
        element: gate('references', <HierarchyTreeEmployee />),
      },
      {
        path: 'knowledge-base',
        element: gate('references', <KnowledgeBasePage />),
      },
      {
        path: 'order-sample',
        element: gate('references', <OrderSamplePage />),
      },
      // карта дилеров
      {
        path: '/map-dealers',
        element: gate('references', <DealerMap />),
      },

      //***
      {
        path: '/changelog',
        element: <UpdatesApp />,
      },
    ],
  },
]

export const createRouter = (bgSeason, roleAdministrator, roleAdminOrDirector, isConnectBD) => {
  return createBrowserRouter(routes(bgSeason, roleAdministrator, roleAdminOrDirector, isConnectBD))
}
