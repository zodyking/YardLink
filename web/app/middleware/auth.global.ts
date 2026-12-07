/**
 * Route guard.
 *
 * This is a usability layer only — every API route independently enforces role
 * and tenant rules server-side (spec 21).
 *
 * Admins land on the admin pages. Everyone else signed in sees `/`, which
 * points them to the iPhone app, where all the day-to-day work happens.
 */
import { roleHomePath } from '#shared/utils/domain'

const PUBLIC_ROUTES = new Set(['/login', '/signup', '/setup', '/verify-email'])

export default defineNuxtRouteMiddleware(async (to) => {
  const { loggedIn, user } = useUserSession()

  // A fresh install has nobody to sign in as: every signed-out visit goes to
  // the setup wizard until the first dispatcher account exists. Asked once
  // per page load, and never again after setup is done.
  if (!loggedIn.value) {
    const needsSetup = useState<boolean | null>('needs-setup', () => null)
    if (needsSetup.value !== false) {
      try {
        needsSetup.value = (await $fetch<{ needsSetup: boolean }>('/api/setup/status')).needsSetup
      }
      catch {
        needsSetup.value = null
      }
    }
    if (needsSetup.value && to.path !== '/setup') return navigateTo('/setup')
    if (needsSetup.value === false && to.path === '/setup') return navigateTo('/login')
  }

  if (PUBLIC_ROUTES.has(to.path)) {
    if (loggedIn.value) {
      return navigateTo(roleHomePath(user.value?.role))
    }
    return
  }

  if (!loggedIn.value) {
    return navigateTo({ path: '/login', query: to.fullPath === '/' ? undefined : { redirect: to.fullPath } })
  }

  // The web is only for running the server. Admins get the admin pages;
  // everyone else gets the page that points them to the iPhone app.
  const isAdminRoute = to.path.startsWith('/admin')
  if (user.value?.role === 'ADMIN') {
    if (!isAdminRoute) return navigateTo('/admin')
    return
  }
  if (to.path !== '/') return navigateTo('/')
})
