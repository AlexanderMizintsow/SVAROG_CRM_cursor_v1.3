import { useEffect } from 'react'
import useUserStore from '../../store/userStore'
import useMenuAccessStore from '../../store/menuAccessStore'
import NotFound from '../notFound/NotFound'
import '../../routes/adminMenu/permissionsManager/PermissionsManager.scss'

const RequireMenuGroup = ({ group, children }) => {
  const { user } = useUserStore()
  const { groups, loaded, load } = useMenuAccessStore()

  useEffect(() => {
    if (user?.id && !loaded) load(user.id, user.role_name)
  }, [user?.id, user?.role_name, loaded, load])

  if (!user?.id) return children
  if (!loaded) {
    return <p className="menu-access-wait">Проверяем доступ…</p>
  }
  if (!groups[group]) return <NotFound />
  return children
}

export default RequireMenuGroup
