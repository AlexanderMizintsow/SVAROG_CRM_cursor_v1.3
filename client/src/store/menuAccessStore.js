import { create } from 'zustand'
import axios from 'axios'
import { API_BASE_URL } from '../../config'
import { emptyMenuGroups, fallbackMenuGroups } from '../constants/menuGroups'

const useMenuAccessStore = create((set) => ({
  groups: emptyMenuGroups(),
  loaded: false,
  loading: false,

  reset: () => set({ groups: emptyMenuGroups(), loaded: false, loading: false }),

  load: async (userId, roleName) => {
    if (!userId) return
    set({ loading: true })
    try {
      const response = await axios.get(`${API_BASE_URL}5000/api/menu-access/my/${userId}`)
      set({
        groups: { ...emptyMenuGroups(), ...(response.data.groups || {}) },
        loaded: true,
        loading: false,
      })
    } catch (error) {
      console.error('Не удалось загрузить доступ к меню:', error)
      set({
        groups: fallbackMenuGroups(roleName),
        loaded: true,
        loading: false,
      })
    }
  },
}))

export default useMenuAccessStore
